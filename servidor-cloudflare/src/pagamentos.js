/**
 * pagamentos.js — regras de pagamento do Barra Floripa (versão Cloudflare Workers).
 *
 * Mesma lógica de functions/pagamentos.js (Cloud Functions), reescrita sem o
 * firebase-admin: o Firestore é acessado pela API REST (firestore.js) e o
 * login do aluno é conferido em google.js.
 *
 * Só este servidor emite crédito de compra em produção. O navegador nunca
 * decide se algo foi pago: ele cria a compra 'pendente' e este servidor
 * recalcula preço e cupom a partir do catálogo antes de cobrar.
 *
 * Segredos (npx wrangler secret put NOME):
 *   FIREBASE_SERVICE_ACCOUNT, MP_ACCESS_TOKEN, MP_WEBHOOK_SECRET,
 *   PAYPAL_CLIENT_ID / PAYPAL_SECRET (opcionais)
 * Variáveis (wrangler.toml → [vars]): SITE_URL, PAYPAL_API
 * Veja docs/PAGAMENTOS3.md.
 */

import { Firestore } from './firestore.js';
import { projetoFirebase, uidDoToken } from './google.js';

const enc = new TextEncoder();

export class ErroHttp extends Error {
  constructor(status, mensagem) {
    super(mensagem);
    this.status = status;
  }
}

function segredo(env, nome) {
  const valor = String(env[nome] || '').trim();
  if (!valor) throw new Error(`${nome} não configurada no Cloudflare.`);
  return valor;
}

const ID_VALIDO = /^[A-Za-z0-9_-]{1,128}$/;
const idValido = (id) => ID_VALIDO.test(String(id || ''));

/**
 * Catálogo de fábrica — cópia de DEFAULTS.pacotes (js/config.js). Só é usado
 * se o pacote não existir na coleção `pacotes` (escola que nunca salvou os
 * preços pelo painel). Mantenha os dois iguais.
 */
const PACOTES_PADRAO = {
  'pac-avulsa': { nome: 'Aula em Grupo Avulsa', tipo: 'avulsa', creditos: 1, preco: 150, validadeDias: null },
  'pac-4': { nome: 'Pacote 4 Aulas', tipo: 'pacote', creditos: 4, preco: 480, validadeDias: 30 },
  'pac-9': { nome: 'Pacote 9 Aulas', tipo: 'pacote', creditos: 9, preco: 990, validadeDias: 40 },
  'pac-12': { nome: 'Pacote 12 Aulas', tipo: 'pacote', creditos: 12, preco: 1300, validadeDias: 60 },
  'pac-individual': { nome: 'Aula Particular', tipo: 'individual', creditos: 1, preco: 250, validadeDias: null },
  'pac-mensal-1x': { nome: 'Mensalista 1x/semana', tipo: 'mensal', creditos: 4, preco: 400, validadeDias: 30, apenasFimDeSemana: true },
  'pac-mensal-2x': { nome: 'Mensalista 2x/semana', tipo: 'mensal', creditos: 8, preco: 720, validadeDias: 30, apenasFimDeSemana: true },
};

const siteUrl = (env) => String(env.SITE_URL || '').replace(/\/+$/, '');

/* ---------- Cupons (mesma regra de js/cupons.js) ---------- */

function hojeBrasilia() {
  return new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
}

function descontoDoCupom(cupom, pacoteId, original) {
  if (!cupom || cupom.ativo === false) throw new ErroHttp(400, 'Cupom inválido ou desativado.');
  if (cupom.validoAte && cupom.validoAte < hojeBrasilia()) throw new ErroHttp(400, 'Este cupom expirou.');
  if (cupom.usosMaximos && Number(cupom.usos || 0) >= Number(cupom.usosMaximos)) {
    throw new ErroHttp(400, 'Este cupom já atingiu o limite de usos.');
  }
  if (Array.isArray(cupom.pacotes) && cupom.pacotes.length && !cupom.pacotes.includes(pacoteId)) {
    throw new ErroHttp(400, 'Este cupom não vale para o plano escolhido.');
  }
  let desconto = cupom.tipo === 'percentual' ? (original * Number(cupom.valor)) / 100 : Number(cupom.valor);
  desconto = Math.max(0, Math.min(original, Math.round(desconto * 100) / 100));
  let valor = Math.round((original - desconto) * 100) / 100;
  if (valor > 0 && valor < 1) { valor = 1; desconto = original - 1; }
  return { desconto, valor };
}

/* ---------- Compras e créditos ---------- */

/** Confere o login do aluno pelo token do Firebase que o site envia. */
async function uidDoAluno(req) {
  const token = req.cabecalho('Authorization').replace(/^Bearer /, '');
  if (!token) throw new ErroHttp(401, 'Faça login novamente.');
  try {
    return await uidDoToken(token, projetoFirebase(req.env));
  } catch (erro) {
    console.warn('Token recusado:', erro.message);
    throw new ErroHttp(401, 'Sessão expirada. Faça login novamente.');
  }
}

const MAX_CREDITOS_PACOTE = 60;
const MAX_QUANTIDADE = 12;

/**
 * Carrega a compra do aluno e regrava preço, cupom e créditos a partir do
 * catálogo. Quem cria a compra é o navegador, então valor e créditos dela
 * só passam a ser confiáveis depois daqui.
 */
async function prepararCompra(req) {
  const db = new Firestore(req.env);
  const uid = await uidDoAluno(req);
  const compraId = String(req.corpo?.compraId || '');
  if (!compraId) throw new ErroHttp(400, 'Compra não informada.');
  if (!idValido(compraId)) throw new ErroHttp(404, 'Compra não encontrada.');

  const compra = await db.ler('compras', compraId);
  if (!compra || compra.alunoId !== uid) throw new ErroHttp(404, 'Compra não encontrada.');
  if (compra.status === 'pago') throw new ErroHttp(409, 'Esta compra já foi paga.');

  const pacoteId = compra.pacoteId;
  const pacoteDoBanco = idValido(pacoteId) ? await db.ler('pacotes', pacoteId) : null;
  const pacote = pacoteDoBanco || PACOTES_PADRAO[pacoteId];
  if (!pacote || pacote.ativo === false) throw new ErroHttp(400, 'Este plano não está mais disponível.');
  if (!(Number(pacote.creditos) >= 1 && Number(pacote.creditos) <= MAX_CREDITOS_PACOTE)) {
    throw new ErroHttp(400, 'Este plano está com o cadastro inválido. Avise a escola.');
  }

  // Aula avulsa/particular pode ser comprada em quantidade (ex.: 2 avulsas).
  const quantidade = Number(pacote.creditos) === 1
    ? Math.min(MAX_QUANTIDADE, Math.max(1, Math.trunc(Number(compra.quantidade) || 1)))
    : 1;
  const original = Number(pacote.preco) * quantidade;
  let desconto = 0;
  let valor = original;
  const cupomCodigo = compra.cupomCodigo || null;
  if (cupomCodigo) {
    const cupom = idValido(cupomCodigo) ? await db.ler('cupons', cupomCodigo) : null;
    ({ desconto, valor } = descontoDoCupom(cupom, pacoteId, original));
  }

  const usuario = (await db.ler('usuarios', uid)) || {};
  const confiavel = {
    nomePacote: quantidade > 1 ? `${quantidade}× ${pacote.nome}` : pacote.nome,
    quantidade,
    valorOriginal: original,
    desconto,
    valor,
    creditos: Number(pacote.creditos) * quantidade,
    validadeDias: pacote.validadeDias ?? null,
    apenasFimDeSemana: pacote.apenasFimDeSemana === true,
    tipoPacote: pacote.tipo === 'individual' ? 'individual' : 'grupo',
    status: 'pendente',
    atualizadoEm: new Date().toISOString(),
  };
  await db.atualizar('compras', compraId, confiavel);
  return { id: compraId, ...compra, ...confiavel, pagador: { email: usuario.email, nome: usuario.nome, cpf: usuario.cpf || null } };
}

/** Fim do dia, N dias após o pagamento, no horário de Brasília (UTC-3). */
function expiraEmISO(pagoEm, validadeDias) {
  if (!validadeDias) return null;
  const FUSO = 3 * 60 * 60 * 1000;
  const local = new Date(pagoEm.getTime() - FUSO);
  local.setUTCDate(local.getUTCDate() + Number(validadeDias));
  local.setUTCHours(23, 59, 59, 999);
  return new Date(local.getTime() + FUSO).toISOString();
}

/**
 * Marca a compra como paga, lança os créditos e conta o uso do cupom.
 * Idempotente: avisos repetidos do gateway não dobram o saldo (a compra já
 * paga é ignorada e o lançamento tem id fixo `compra_<id>`).
 */
async function creditarCompra(env, compraId, referencia, valorPago) {
  if (!idValido(compraId)) throw new Error(`Compra com id inválido: ${compraId}`);
  const db = new Firestore(env);
  await db.transacao(async (tx) => {
    const compra = await tx.ler('compras', compraId);
    if (!compra) throw new Error(`Compra ${compraId} não encontrada.`);
    if (compra.status === 'pago') return;
    if (Math.abs(Number(valorPago) - Number(compra.valor)) > 0.01) {
      throw new Error(`Compra ${compraId}: pago ${valorPago}, esperado ${compra.valor}.`);
    }
    const cupomCodigo = idValido(compra.cupomCodigo) ? compra.cupomCodigo : null;
    const cupom = cupomCodigo ? await tx.ler('cupons', cupomCodigo) : null;

    const pagoEm = new Date();
    tx.escrever(db.escritaAtualizar('compras', compraId, {
      status: 'pago',
      pagoEm: pagoEm.toISOString(),
      referenciaPagamento: referencia,
      atualizadoEm: pagoEm.toISOString(),
    }));
    tx.escrever(db.escritaGravar('creditos', `compra_${compraId}`, {
      alunoId: compra.alunoId,
      delta: Number(compra.creditos) || 0,
      motivo: 'compra',
      nomePacote: compra.nomePacote ?? null,
      pacoteId: compra.pacoteId ?? null,
      tipoPacote: compra.tipoPacote || 'grupo',
      apenasFimDeSemana: compra.apenasFimDeSemana === true,
      expiraEm: expiraEmISO(pagoEm, compra.validadeDias),
      compraId,
      agendamentoId: null,
      observacao: compra.cupomCodigo ? `Cupom ${compra.cupomCodigo}` : null,
      criadoEm: pagoEm.toISOString(),
    }));
    if (cupom) {
      tx.escrever(db.escritaAtualizar('cupons', cupomCodigo, {
        usos: Number(cupom.usos || 0) + 1,
        atualizadoEm: pagoEm.toISOString(),
      }));
    }
  });
}

/** Pagamento recusado/cancelado: a compra pendente sai do caminho. */
async function marcarRecusada(env, compraId, motivo) {
  if (!idValido(compraId)) return;
  const db = new Firestore(env);
  await db.transacao(async (tx) => {
    const compra = await tx.ler('compras', compraId);
    if (!compra || compra.status !== 'pendente') return;
    tx.escrever(db.escritaAtualizar('compras', compraId, {
      status: 'recusado',
      motivoRecusa: motivo,
      atualizadoEm: new Date().toISOString(),
    }));
  });
}

/* ---------- Mercado Pago ---------- */

async function mercadoPago(env, caminho, opcoes = {}) {
  const resp = await fetch(`https://api.mercadopago.com${caminho}`, {
    ...opcoes,
    headers: {
      Authorization: `Bearer ${segredo(env, 'MP_ACCESS_TOKEN')}`,
      'Content-Type': 'application/json',
      ...(opcoes.method === 'POST' ? { 'X-Idempotency-Key': crypto.randomUUID() } : {}),
    },
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`Mercado Pago ${resp.status}: ${JSON.stringify(dados)}`);
  return dados;
}

async function criarPreferenciaMP(req) {
  const compra = await prepararCompra(req);
  if (compra.valor <= 0) throw new ErroHttp(400, 'Compra sem valor: use a confirmação gratuita.');
  const voltar = `${siteUrl(req.env)}/checkout.html?compra=${encodeURIComponent(compra.id)}`;

  const preferencia = await mercadoPago(req.env, '/checkout/preferences', {
    method: 'POST',
    body: JSON.stringify({
      items: [{
        id: compra.pacoteId,
        title: compra.nomePacote + (compra.cupomCodigo ? ` (cupom ${compra.cupomCodigo})` : ''),
        quantity: 1,
        unit_price: compra.valor,
        currency_id: 'BRL',
      }],
      payer: compra.pagador?.email ? { email: compra.pagador.email, name: compra.pagador.nome } : undefined,
      external_reference: compra.id,
      back_urls: { success: voltar, pending: voltar, failure: voltar },
      auto_return: 'approved',
      payment_methods: { installments: 12 },
      statement_descriptor: 'BARRA FLORIPA',
    }),
  });
  return { initPoint: preferencia.init_point };
}

async function hmacHex(chave, texto) {
  const k = await crypto.subtle.importKey('raw', enc.encode(chave), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const assinatura = await crypto.subtle.sign('HMAC', k, enc.encode(texto));
  return [...new Uint8Array(assinatura)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Comparação em tempo constante (não revela quantos caracteres batem). */
function iguais(a, b) {
  if (a.length !== b.length) return false;
  let diferenca = 0;
  for (let i = 0; i < a.length; i++) diferenca |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diferenca === 0;
}

/** Confere a assinatura x-signature: prova que o aviso veio do Mercado Pago. */
async function assinaturaMPValida(req, dataId) {
  const partes = Object.fromEntries(
    req.cabecalho('x-signature').split(',').map((p) => p.trim().split('=')),
  );
  if (!partes.ts || !partes.v1) return false;
  const manifesto = `id:${dataId};request-id:${req.cabecalho('x-request-id')};ts:${partes.ts};`;
  return iguais(partes.v1, await hmacHex(segredo(req.env, 'MP_WEBHOOK_SECRET'), manifesto));
}

async function webhookMP(req) {
  const tipo = req.query.type || req.corpo?.type;
  const dataId = String(req.query['data.id'] || req.corpo?.data?.id || '').toLowerCase();
  if (tipo !== 'payment' || !dataId) return { ok: true }; // outros avisos: ignora
  if (!(await assinaturaMPValida(req, dataId))) throw new ErroHttp(401, 'Assinatura inválida.');

  let pagamento;
  try {
    pagamento = await mercadoPago(req.env, `/v1/payments/${encodeURIComponent(dataId)}`);
  } catch (erro) {
    // O botão "Simular" do painel manda um id que não existe.
    console.warn('Pagamento não encontrado no Mercado Pago', erro.message);
    return { ok: true };
  }

  const compraId = pagamento.external_reference;
  if (!compraId) return { ok: true };

  // PIX e boleto chegam primeiro como 'pending' e depois como 'approved'.
  if (pagamento.status === 'approved') {
    await creditarCompra(req.env, compraId, `MP-${pagamento.id}`, pagamento.transaction_amount);
  } else if (['rejected', 'cancelled'].includes(pagamento.status)) {
    await marcarRecusada(req.env, compraId, `${pagamento.status}: ${pagamento.status_detail || ''}`);
  }
  return { ok: true };
}

/* ---------- Mercado Pago: Checkout Bricks (pagamento dentro do site) ---------- */

const texto = (v, max = 120) => (v === undefined || v === null || v === '' ? undefined : String(v).slice(0, max));

/**
 * Copia só os campos de pagador que o Mercado Pago usa. Os dados do cartão
 * nunca chegam aqui: o Brick os troca por um `token` no navegador.
 */
function pagadorDoFormulario(payer = {}, compra) {
  const [primeiro, ...resto] = String(compra.pagador?.nome || '').trim().split(/\s+/);
  const doc = payer.identification?.number
    ? { type: texto(payer.identification.type, 10) || 'CPF', number: String(payer.identification.number).replace(/\D/g, '').slice(0, 20) }
    : (compra.pagador?.cpf ? { type: 'CPF', number: String(compra.pagador.cpf).replace(/\D/g, '') } : undefined);
  const end = payer.address || {};
  const endereco = end.zip_code ? {
    zip_code: texto(end.zip_code, 12),
    street_name: texto(end.street_name),
    street_number: texto(end.street_number, 20),
    neighborhood: texto(end.neighborhood),
    city: texto(end.city),
    federal_unit: texto(end.federal_unit, 2),
  } : undefined;
  return {
    email: texto(payer.email, 200) || compra.pagador?.email,
    first_name: texto(payer.first_name) || primeiro || undefined,
    last_name: texto(payer.last_name) || resto.join(' ') || undefined,
    identification: doc,
    address: endereco,
  };
}

/**
 * Recebe o formulário do Payment Brick e cria o pagamento.
 * O valor cobrado é sempre o recalculado aqui (o do navegador é ignorado).
 * Cartão aprovado já credita na hora; PIX e boleto devolvem o QR Code / link
 * e o crédito entra pelo webhook quando o pagamento cair.
 */
async function criarPagamentoMP(req) {
  const compra = await prepararCompra(req);
  if (compra.valor <= 0) throw new ErroHttp(400, 'Compra sem valor: use a confirmação gratuita.');

  const form = req.corpo?.formData || {};
  const metodo = String(form.payment_method_id || '');
  if (!/^[a-z_]{2,30}$/.test(metodo)) throw new ErroHttp(400, 'Escolha a forma de pagamento.');

  const corpo = {
    transaction_amount: compra.valor,
    description: compra.nomePacote,
    payment_method_id: metodo,
    external_reference: compra.id,
    statement_descriptor: 'BARRA FLORIPA',
    payer: pagadorDoFormulario(form.payer, compra),
    metadata: { compra_id: compra.id },
  };
  if (form.token) {
    corpo.token = String(form.token).slice(0, 100);
    corpo.installments = Math.min(12, Math.max(1, Math.trunc(Number(form.installments) || 1)));
    if (form.issuer_id) corpo.issuer_id = String(form.issuer_id).slice(0, 20);
  } else if (metodo === 'pix') {
    // O QR Code vale 30 minutos; depois o aluno gera outro.
    // Formato pedido pelo MP: 2026-12-06T15:30:00.000-03:00 (horário de Brasília).
    const limite = new Date(Date.now() + 30 * 60_000 - 3 * 3_600_000);
    corpo.date_of_expiration = `${limite.toISOString().slice(0, 23)}-03:00`;
  } else if (!['bolbradesco', 'pec'].includes(metodo)) {
    throw new ErroHttp(400, 'Forma de pagamento indisponível.');
  }

  const pagamento = await mercadoPago(req.env, '/v1/payments', { method: 'POST', body: JSON.stringify(corpo) });

  if (pagamento.status === 'approved') {
    await creditarCompra(req.env, compra.id, `MP-${pagamento.id}`, pagamento.transaction_amount);
  } else if (['rejected', 'cancelled'].includes(pagamento.status)) {
    await marcarRecusada(req.env, compra.id, `${pagamento.status}: ${pagamento.status_detail || ''}`);
  }

  const dadosPix = pagamento.point_of_interaction?.transaction_data;
  return {
    id: pagamento.id,
    status: pagamento.status, // approved | pending | in_process | rejected
    statusDetail: pagamento.status_detail || null,
    pix: metodo === 'pix' && dadosPix ? {
      qrCode: dadosPix.qr_code || null,
      qrCodeBase64: dadosPix.qr_code_base64 || null,
      ticketUrl: dadosPix.ticket_url || null,
      expiraEm: pagamento.date_of_expiration || null,
    } : null,
    boletoUrl: pagamento.transaction_details?.external_resource_url || null,
  };
}

/* ---------- Cupom de 100% ---------- */

async function compraGratuita(req) {
  const compra = await prepararCompra(req);
  if (compra.valor !== 0) throw new ErroHttp(400, 'Esta compra tem valor a pagar.');
  await creditarCompra(req.env, compra.id, `CUPOM-${compra.cupomCodigo || 'GRATIS'}`, 0);
  return { ok: true };
}

/* ---------- PayPal ---------- */

async function paypal(env, caminho, corpo = {}) {
  const base = env.PAYPAL_API || 'https://api-m.paypal.com';
  const basic = btoa(`${segredo(env, 'PAYPAL_CLIENT_ID')}:${segredo(env, 'PAYPAL_SECRET')}`);
  const respToken = await fetch(`${base}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const { access_token: token } = await respToken.json();

  const resp = await fetch(`${base}${caminho}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(corpo),
  });
  const dados = await resp.json();
  if (!resp.ok) throw new Error(`PayPal ${resp.status}: ${JSON.stringify(dados)}`);
  return dados;
}

async function criarOrdemPaypal(req) {
  const compra = await prepararCompra(req);
  const ordem = await paypal(req.env, '/v2/checkout/orders', {
    intent: 'CAPTURE',
    purchase_units: [{
      custom_id: compra.id,
      description: compra.nomePacote,
      amount: { currency_code: 'BRL', value: compra.valor.toFixed(2) },
    }],
  });
  return { id: ordem.id };
}

async function capturarPaypal(req) {
  await uidDoAluno(req);
  const orderId = String(req.corpo?.orderId || '');
  if (!/^[A-Z0-9]+$/.test(orderId)) throw new ErroHttp(400, 'Ordem inválida.');

  const captura = await paypal(req.env, `/v2/checkout/orders/${orderId}/capture`);
  const pagamento = captura.purchase_units?.[0]?.payments?.captures?.[0];
  if (captura.status !== 'COMPLETED' || pagamento?.status !== 'COMPLETED'
      || pagamento.amount.currency_code !== 'BRL') {
    throw new ErroHttp(402, 'O PayPal não confirmou o pagamento.');
  }
  await creditarCompra(req.env, pagamento.custom_id, `PAYPAL-${pagamento.id}`, pagamento.amount.value);
  return { ok: true };
}

/* ---------- Rotas ---------- */

export const ROTAS = {
  '/mercadopago/preference': criarPreferenciaMP,
  '/mercadopago/pagamento': criarPagamentoMP,
  '/mercadopago/webhook': webhookMP,
  '/paypal/ordem': criarOrdemPaypal,
  '/paypal/capturar': capturarPaypal,
  '/compra/gratuita': compraGratuita,
};
