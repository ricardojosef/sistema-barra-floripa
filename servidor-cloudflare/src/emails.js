/**
 * emails.js — e-mails automáticos sem o plano Blaze (Cloudflare Workers).
 *
 * Na versão Firebase (functions/emails.js), cada gravação no banco disparava
 * um gatilho. Sem Blaze não existem gatilhos, então este Worker roda sozinho
 * a cada 2 minutos (Cron Trigger, ver wrangler.toml), procura no Firestore (últimos 20 min)
 * o que aconteceu desde a última volta e manda os e-mails pela API do Brevo.
 *
 *   usuarios      criado (papel aluno)          -> boas-vindas ao aluno
 *   creditos      criado (+N, compra ou ajuste) -> créditos adicionados ao aluno
 *   agendamentos  criado (confirmado)           -> confirmação ao aluno + aviso ao professor
 *   agendamentos  cancelado (canceladoEm)       -> aviso ao aluno (+ professor, se foi o aluno)
 *   agendamentos  professor trocado (atribuidoEm) -> professor novo e antigo
 *   mensagens     criada                        -> recado da equipe ao aluno
 *   justificativas criada                       -> escola (Admin → Notificações)
 *   compras       aula paga não agendada        -> escola (Admin → Notificações)
 *
 * Além do aluno e do professor, a escola recebe avisos de venda, cadastro,
 * agendamento, cancelamento etc. Quem recebe cada um (professor da aula,
 * administradores, e-mails extras) é escolhido em Admin → Notificações e fica
 * em configPrivada/notificacoes — ver js/eventos-escola.js.
 *
 * O site não muda nada e não manda e-mail: continua só gravando no banco.
 *
 * Duas proteções contra e-mail em dobro:
 *  1. emailsControle/estado guarda os eventos já tratados nas últimas horas;
 *  2. cada envio cria emails/{id} só se ainda não existir (mesmo registro
 *     que o painel do admin já lê: status, destinatário, erro).
 */

import { Firestore } from './firestore.js';
import * as modelos from './modelos-email.js';
import { configNotificacoes } from '../../js/eventos-escola.js';

// Procura eventos dos últimos 20 min: cobre voltas que falharam e celulares
// com relógio um pouco errado, sem gastar leituras demais (cada evento é
// relido ~10 vezes enquanto está na janela; plano grátis = 50 mil leituras/dia).
const JANELA_MIN = 20;
const MEMORIA_H = 2; // por quanto tempo lembra que um evento já foi tratado
const MAX_ENVIOS = 40; // por volta; o resto fica para a próxima (limite de CPU do plano grátis)
const ID_VALIDO = /^[A-Za-z0-9_-]{1,128}$/;
const idValido = (id) => ID_VALIDO.test(String(id || ''));

/* ---------- envio (Brevo) ---------- */

/** 'Barra Floripa <contato@x.com>' -> { name, email } */
function remetente(texto) {
  const t = String(texto || '').trim();
  const m = t.match(/^"?([^"<]*?)"?\s*<([^>]+)>$/);
  return m ? { name: m[1].trim() || undefined, email: m[2].trim() } : { email: t };
}

async function enviarPeloBrevo(env, { para, assunto, html, texto }) {
  const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      sender: remetente(env.EMAIL_REMETENTE),
      to: [{ email: para }],
      replyTo: env.EMAIL_RESPOSTA ? { email: env.EMAIL_RESPOSTA } : undefined,
      subject: assunto,
      htmlContent: html,
      textContent: texto,
    }),
  });
  if (!resp.ok) throw new Error(`Brevo ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
}

/** Id do registro em `emails`: um por evento e destinatário. */
function idRegistro(chaveEvento, tipo) {
  const id = `${chaveEvento}-${tipo}`.replace(/[^A-Za-z0-9_-]/g, '_');
  return id.length <= 128 ? id : id.slice(-128);
}

/**
 * Envia um e-mail uma única vez por evento e registra o resultado.
 * `tipo` diferencia dois e-mails do mesmo evento (aluno e professor).
 */
async function enviar(ctx, chaveEvento, tipo, para, { assunto, html, texto }) {
  if (!para) {
    console.warn(`[emails] ${tipo}: destinatário sem e-mail, envio ignorado.`);
    return;
  }
  const id = idRegistro(chaveEvento, tipo);
  const novo = await ctx.db.criarSeNovo('emails', id, {
    tipo, para, assunto, status: 'enviando', criadoEm: new Date().toISOString(),
  });
  if (!novo) return; // já enviado numa volta anterior

  ctx.enviados++;
  try {
    await enviarPeloBrevo(ctx.env, { para, assunto, html, texto });
    await ctx.db.atualizar('emails', id, { status: 'enviado', enviadoEm: new Date().toISOString() });
  } catch (erro) {
    console.error(`[emails] falha ao enviar ${tipo} para ${para}:`, erro.message);
    await ctx.db.atualizar('emails', id, { status: 'erro', erro: String(erro.message || erro) });
  }
}

/* ---------- leitura de apoio (com cache por volta) ---------- */

async function lerComCache(ctx, colecao, id) {
  if (!idValido(id)) return null;
  const chave = `${colecao}/${id}`;
  if (!ctx.cache.has(chave)) ctx.cache.set(chave, ctx.db.ler(colecao, id));
  return ctx.cache.get(chave);
}

async function usuario(ctx, id) {
  const dados = await lerComCache(ctx, 'usuarios', id);
  return dados ? { id, ...dados } : null;
}

/** Professor com nome e e-mail (o e-mail fica no usuário ligado a ele). */
async function professor(ctx, professorId) {
  const dados = await lerComCache(ctx, 'professores', professorId);
  if (!dados) return null;
  const conta = await usuario(ctx, dados.usuarioId);
  return { id: professorId, nome: dados.nome, email: conta?.email || dados.email || null };
}

async function nomeDoLocal(ctx, localId) {
  return (await lerComCache(ctx, 'locais', localId))?.nome || null;
}

async function horasMinimasCancelamento(ctx) {
  return Number((await lerComCache(ctx, 'config', 'app'))?.horasMinimasCancelamento) || 12;
}

/** Quantos alunos seguem confirmados na turma (mesmo dia, horário e professor). */
function alunosNaTurma(ctx, aula) {
  return ctx.db.contar('agendamentos', [
    ['data', '==', aula.data],
    ['professorId', '==', aula.professorId],
    ['horario', '==', aula.horario],
    ['status', '==', 'confirmado'],
  ]);
}

/** Aula com nome do professor e do local, pronta para os modelos. */
async function detalharAula(ctx, aula) {
  const [prof, localNome] = await Promise.all([professor(ctx, aula.professorId), nomeDoLocal(ctx, aula.localId)]);
  return { aula: { ...aula, professorNome: prof?.nome || null, localNome }, prof };
}

/* ---------- avisos para a escola (Admin → Notificações) ---------- */

/** Escolha do admin + padrões de cada evento (lida uma vez por volta). */
async function configEscola(ctx) {
  if (!ctx.configEscola) {
    ctx.configEscola = (async () => configNotificacoes(await lerComCache(ctx, 'configPrivada', 'notificacoes')))();
  }
  return ctx.configEscola;
}

async function administradores(ctx) {
  if (!ctx.admins) {
    ctx.admins = ctx.db.consultar('usuarios', [['papel', '==', 'admin'], ['ativo', '==', true]]);
  }
  return ctx.admins;
}

/** Hash curto e estável do e-mail: identifica o destinatário no registro `emails`. */
function hashCurto(texto) {
  let h = 0x811c9dc5;
  for (const c of String(texto)) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return h.toString(36);
}

/**
 * Quem da escola recebe `eventoId`: administradores e/ou e-mails extras,
 * conforme Admin → Notificações. `jaAvisados` (e-mails) evita mandar dois
 * e-mails à mesma pessoa no mesmo evento (ex.: professor que também é admin).
 */
async function destinatariosEscola(ctx, eventoId, jaAvisados = []) {
  const config = await configEscola(ctx);
  const escolha = config.eventos[eventoId] || {};
  const lista = [];
  if (escolha.admins) {
    for (const admin of await administradores(ctx)) {
      if (admin.email) lista.push({ email: String(admin.email).toLowerCase(), nome: admin.nome });
    }
  }
  if (escolha.extras) config.emailsExtras.forEach((email) => lista.push({ email, nome: null }));

  const vistos = new Set(jaAvisados.filter(Boolean).map((e) => String(e).toLowerCase()));
  return lista.filter((d) => !vistos.has(d.email) && vistos.add(d.email));
}

/** Manda o aviso da escola a cada destinatário (um registro em `emails` por pessoa). */
async function avisarEscola(ctx, chave, eventoId, montar, jaAvisados = []) {
  for (const destinatario of await destinatariosEscola(ctx, eventoId, jaAvisados)) {
    await enviar(ctx, chave, `escola-${eventoId}-${hashCurto(destinatario.email)}`, destinatario.email, montar(destinatario));
  }
}

/** O professor da aula recebe o aviso deste evento? (Admin → Notificações) */
async function professorRecebe(ctx, eventoId) {
  return (await configEscola(ctx)).eventos[eventoId]?.professor === true;
}

/* ---------- eventos ---------- */

async function boasVindas(ctx, chave, aluno) {
  await enviar(ctx, chave, 'boas-vindas', aluno.email, modelos.boasVindas({ aluno }));
  await avisarEscola(ctx, chave, 'cadastro', (destinatario) => modelos.escolaNovoCadastro({ destinatario, aluno }));
}

async function creditos(ctx, chave, lancamento) {
  const aluno = await usuario(ctx, lancamento.alunoId);
  if (aluno) {
    await enviar(ctx, chave, 'creditos', aluno.email, modelos.creditosAdicionados({ aluno, lancamento }));
  }
  if (lancamento.motivo === 'compra') {
    const compra = idValido(lancamento.compraId) ? await ctx.db.ler('compras', lancamento.compraId) : null;
    await avisarEscola(ctx, chave, 'venda', (destinatario) =>
      modelos.escolaNovaVenda({ destinatario, aluno, compra, lancamento }));
  }
}

async function agendamento(ctx, chave, dados) {
  const [aluno, { aula, prof }, horas, total, avisaProfessor] = await Promise.all([
    usuario(ctx, dados.alunoId),
    detalharAula(ctx, dados),
    horasMinimasCancelamento(ctx),
    alunosNaTurma(ctx, dados),
    professorRecebe(ctx, 'agendamento'),
  ]);
  const professorAvisado = avisaProfessor && prof?.email ? prof.email : null;
  await Promise.all([
    aluno && enviar(ctx, chave, 'agendamento-aluno', aluno.email,
      modelos.agendamentoConfirmado({ aluno, aula, horasCancelamento: horas })),
    professorAvisado && enviar(ctx, chave, 'agendamento-professor', prof.email,
      modelos.professorNovoAluno({ professor: prof, aula, totalNaTurma: total })),
  ]);
  await avisarEscola(ctx, chave, 'agendamento', (destinatario) =>
    modelos.escolaAgendamento({ destinatario, aula, totalNaTurma: total }), [professorAvisado]);
}

async function cancelamento(ctx, chave, dados) {
  const [aluno, { aula, prof }] = await Promise.all([usuario(ctx, dados.alunoId), detalharAula(ctx, dados)]);
  if (aluno) {
    await enviar(ctx, chave, 'cancelamento-aluno', aluno.email, modelos.aulaCanceladaAluno({ aluno, aula }));
  }
  // A escola só é avisada quando o cancelamento partiu do aluno: quando foi
  // a equipe, ela já sabe.
  if (dados.canceladoPorPapel !== 'aluno') return;

  const total = await alunosNaTurma(ctx, dados);
  const professorAvisado = (await professorRecebe(ctx, 'cancelamento')) && prof?.email ? prof.email : null;
  if (professorAvisado) {
    await enviar(ctx, chave, 'cancelamento-professor', prof.email,
      modelos.professorCancelamento({ professor: prof, aula, totalNaTurma: total }));
  }
  await avisarEscola(ctx, chave, 'cancelamento', (destinatario) =>
    modelos.escolaCancelamento({ destinatario, aula, totalNaTurma: total }), [professorAvisado]);
}

async function reatribuicao(ctx, chave, dados) {
  const [novo, antigo, localNome] = await Promise.all([
    professor(ctx, dados.professorId), professor(ctx, dados.professorAnteriorId), nomeDoLocal(ctx, dados.localId),
  ]);
  const aula = { ...dados, localNome };
  await Promise.all([
    novo && enviar(ctx, chave, 'reatribuicao-novo', novo.email,
      modelos.professorReatribuido({ professor: novo, aula, entrou: true })),
    antigo && enviar(ctx, chave, 'reatribuicao-antigo', antigo.email,
      modelos.professorReatribuido({ professor: antigo, aula, entrou: false })),
  ]);
}

async function mensagem(ctx, chave, dados) {
  const aluno = await usuario(ctx, dados.destinatarioId);
  if (!aluno) return;
  await enviar(ctx, chave, 'mensagem', aluno.email,
    modelos.novaMensagem({ aluno, mensagem: dados, turma: dados.turma || null }));
}

async function justificativa(ctx, chave, dados) {
  await avisarEscola(ctx, chave, 'justificativa', (destinatario) =>
    modelos.justificativaRecebida({ admin: destinatario, justificativa: dados }));
}

async function reservaFalhou(ctx, chave, compra) {
  const aluno = await usuario(ctx, compra.alunoId);
  await avisarEscola(ctx, chave, 'reservaFalhou', (destinatario) =>
    modelos.escolaReservaFalhou({ destinatario, aluno, compra }));
}

/** Lê o banco e devolve a lista de eventos recentes, do mais antigo ao mais novo. */
async function eventosRecentes(db, desde) {
  const [usuarios, lancamentos, criados, cancelados, trocados, mensagens, justificativas, compras] = await Promise.all([
    db.consultar('usuarios', [['criadoEm', '>=', desde]]),
    db.consultar('creditos', [['criadoEm', '>=', desde]]),
    db.consultar('agendamentos', [['criadoEm', '>=', desde]]),
    db.consultar('agendamentos', [['canceladoEm', '>=', desde]]),
    db.consultar('agendamentos', [['atribuidoEm', '>=', desde]]),
    db.consultar('mensagens', [['criadoEm', '>=', desde]]),
    db.consultar('justificativas', [['criadoEm', '>=', desde]]),
    db.consultar('compras', [['atualizadoEm', '>=', desde]]),
  ]);

  const eventos = [];
  const add = (chave, quando, tratar, dados) => eventos.push({ chave, quando: String(quando || ''), tratar, dados });

  // Professores são cadastrados pelo admin e recebem a senha pessoalmente.
  for (const u of usuarios) if (u.papel === 'aluno') add(`usuarios/${u.id}`, u.criadoEm, boasVindas, u);

  // Só entradas de compra ou ajuste. A devolução por cancelamento já vai no
  // e-mail do cancelamento, e o débito do agendamento, na confirmação.
  for (const l of lancamentos) {
    if (Number(l.delta) > 0 && ['compra', 'ajuste'].includes(l.motivo)) add(`creditos/${l.id}`, l.criadoEm, creditos, l);
  }

  for (const a of criados) if (a.status === 'confirmado') add(`agendamentos/${a.id}`, a.criadoEm, agendamento, a);

  // Aula cancelada por aviso de 'sem aulas': o aluno já recebe a mensagem
  // pedindo para reagendar, com todas as aulas dele juntas.
  for (const a of cancelados) {
    if (a.status === 'cancelado' && !a.canceladoPorAviso) {
      add(`agendamentos/${a.id}/cancelado`, a.canceladoEm, cancelamento, a);
    }
  }

  for (const a of trocados) {
    if (a.status === 'confirmado' && a.professorAnteriorId && a.professorAnteriorId !== a.professorId) {
      // A data entra na chave: a mesma aula pode trocar de professor mais de uma vez.
      add(`agendamentos/${a.id}/troca/${a.atribuidoEm}`, a.atribuidoEm, reatribuicao, a);
    }
  }

  for (const m of mensagens) add(`mensagens/${m.id}`, m.criadoEm, mensagem, m);
  for (const j of justificativas) add(`justificativas/${j.id}`, j.criadoEm, justificativa, j);

  // Compra paga cujas aulas escolhidas não couberam mais na turma.
  for (const c of compras) {
    if (['falhou', 'parcial'].includes(c.reservaStatus) && c.reservaFalhas?.length) {
      add(`compras/${c.id}/reserva`, c.atualizadoEm, reservaFalhou, c);
    }
  }

  return eventos.sort((a, b) => a.quando.localeCompare(b.quando));
}

/**
 * Uma volta: chamada pelo Cron Trigger a cada 2 minutos.
 * Devolve um resumo (aparece nos Logs do Cloudflare).
 */
export async function verificarEmails(env) {
  if (!env.BREVO_API_KEY) {
    console.warn('[emails] BREVO_API_KEY não configurada: e-mails automáticos desligados.');
    return { desligado: true };
  }
  modelos.configurarSite(env.SITE_URL);
  const db = new Firestore(env);
  const agora = Date.now();
  const desde = new Date(agora - JANELA_MIN * 60_000).toISOString();

  const estado = (await db.ler('emailsControle', 'estado')) || {};
  const tratados = estado.tratados || {};
  const ctx = { env, db, cache: new Map(), enviados: 0 };

  const eventos = await eventosRecentes(db, desde);
  let novos = 0;
  let adiados = 0;
  let falhas = 0;
  for (const evento of eventos) {
    const chave = idRegistro(evento.chave, '');
    if (tratados[chave]) continue;
    if (ctx.enviados >= MAX_ENVIOS) { adiados++; continue; }
    try {
      await evento.tratar(ctx, chave, evento.dados);
      tratados[chave] = new Date().toISOString();
      novos++;
    } catch (erro) {
      // Não marca como tratado: tenta de novo na próxima volta. O registro
      // em `emails` impede que quem já recebeu receba outra vez.
      falhas++;
      console.error(`[emails] evento ${evento.chave}:`, erro?.stack || erro);
    }
  }

  // Esquece eventos antigos (já saíram da janela de busca).
  const limite = new Date(agora - MEMORIA_H * 3_600_000).toISOString();
  for (const [chave, quando] of Object.entries(tratados)) if (quando < limite) delete tratados[chave];

  if (novos || Object.keys(tratados).length !== Object.keys(estado.tratados || {}).length) {
    await db.gravar('emailsControle', 'estado', { tratados, ultimaVolta: new Date().toISOString() });
  }
  const resumo = { eventos: eventos.length, novos, enviados: ctx.enviados, adiados, falhas };
  if (novos || adiados || falhas) console.log('[emails]', JSON.stringify(resumo));
  return resumo;
}
