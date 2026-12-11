/**
 * analise.js — números do painel de análise do administrador.
 *
 * Funções puras: recebem as coleções já lidas e devolvem os indicadores.
 * A tela (js/pages/analise.js) só lê o banco e desenha.
 *
 * O QUE FICA DE FORA DOS NÚMEROS
 *  - Compra desconsiderada pelo admin (`compra.anulada`): teste, reembolso
 *    ou outro motivo. Ela continua no banco e no log de movimentações.
 *  - Tudo de uma conta marcada como teste (`usuario.contaTeste`): compras,
 *    aulas e créditos.
 * O que é desconsiderado aparece somado à parte, para o admin conferir.
 *
 * PERÍODO
 *  - Vendas contam pela data do pagamento (`pagoEm`).
 *  - Aulas, pela data da aula.
 *  - Repasses, pela data do pagamento ao professor.
 *  - Cadastros, pela data de criação da conta.
 * Créditos em aberto e "a pagar aos professores" são fotografias de agora.
 */

import { todosOsLotes, loteVencido } from './creditos.js';
import { turmasComValor, aulaAconteceu, tabelaDoProfessor } from './financeiro.js';

/* --------------------------------------------------------------------------
   Utilidades
   -------------------------------------------------------------------------- */

const arred = (n) => Math.round((Number(n) || 0) * 100) / 100;
const soma = (lista, f) => lista.reduce((t, x) => t + (Number(f(x)) || 0), 0);
const pct = (parte, todo) => (todo > 0 ? parte / todo : null);

/** Data local (AAAA-MM-DD) de um ISO com hora — no fuso do navegador, não em UTC. */
export function diaLocal(iso) {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** O dia está dentro do período? `de`/`ate` inclusivos; null = sem limite. */
export const noPeriodo = (dia, { de = null, ate = null } = {}) => !!dia && (!de || dia >= de) && (!ate || dia <= ate);

/** Agrupa e soma: devolve [{ chave, qtd, valor }] do maior para o menor. */
function agrupar(lista, chaveDe, valorDe = () => 0) {
  const mapa = new Map();
  for (const x of lista) {
    const chave = chaveDe(x);
    const atual = mapa.get(chave) || { chave, qtd: 0, valor: 0 };
    atual.qtd += 1;
    atual.valor += Number(valorDe(x)) || 0;
    mapa.set(chave, atual);
  }
  return [...mapa.values()]
    .map((g) => ({ ...g, valor: arred(g.valor) }))
    .sort((a, b) => b.valor - a.valor || b.qtd - a.qtd);
}

export const NOMES_METODO = {
  pix: 'PIX', cartao: 'Cartão', mercadopago: 'Mercado Pago', paypal: 'PayPal', gratuito: 'Cupom 100%',
};
export const nomeDoMetodo = (m) => NOMES_METODO[m] || (m ? String(m) : 'Não informado');

export const MOTIVOS_ANULACAO = {
  teste: 'Teste',
  reembolso: 'Reembolsada',
  outro: 'Desconsiderada',
};

const DIAS_SEMANA = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

/** Tipo comercial da compra: em grupo, mensalista ou particular. */
export function tipoDaCompra(c) {
  if (c.tipoPacote === 'individual') return 'Particular';
  if (c.apenasFimDeSemana) return 'Mensalista';
  return 'Em grupo';
}

/* --------------------------------------------------------------------------
   O que conta e o que não conta
   -------------------------------------------------------------------------- */

/**
 * Prepara as coleções: separa contas de teste e compras desconsideradas.
 * `dados`: { usuarios, compras, creditos, agendamentos, repasses,
 *            justificativas, professores, locais, config }
 */
export function prepararBase(dados) {
  const usuarios = dados.usuarios || [];
  const contasTeste = new Set(usuarios.filter((u) => u.contaTeste === true).map((u) => u.id));
  const porId = new Map(usuarios.map((u) => [u.id, u]));
  const compras = dados.compras || [];
  const comprasPorId = new Map(compras.map((c) => [c.id, c]));

  /** Por que a compra não entra nos números (null = entra). */
  const motivoFora = (c) => {
    if (contasTeste.has(c.alunoId)) return 'contaTeste';
    return c.anulada?.motivo ? c.anulada.motivo : null;
  };

  return {
    ...dados,
    usuarios,
    compras,
    contasTeste,
    porId,
    comprasPorId,
    motivoFora,
    alunos: usuarios.filter((u) => u.papel === 'aluno' && !contasTeste.has(u.id)),
    pagas: compras.filter((c) => c.status === 'pago'),
    validas: compras.filter((c) => c.status === 'pago' && !motivoFora(c)),
    aulas: (dados.agendamentos || []).filter((a) => !contasTeste.has(a.alunoId)),
    creditos: (dados.creditos || []).filter((l) => !contasTeste.has(l.alunoId)),
    capacidade: Number(dados.config?.capacidadeGrupo) || 5,
  };
}

const diaDaVenda = (c) => diaLocal(c.pagoEm || c.criadoEm);

/* --------------------------------------------------------------------------
   Financeiro
   -------------------------------------------------------------------------- */

/** Remuneração devida pelas aulas dadas, por professor. */
function custoComProfessores(base, periodo, { incluirTeste = false } = {}) {
  const todasAulas = incluirTeste ? (base.agendamentos || []) : base.aulas;
  return (base.professores || []).map((p) => {
    const tabela = tabelaDoProfessor(p, base.config || {});
    const turmas = turmasComValor(todasAulas.filter((a) => a.professorId === p.id), tabela, periodo);
    return { professor: p, turmas, valor: arred(soma(turmas, (t) => t.valor)) };
  });
}

export function financeiro(base, periodo, agora = new Date()) {
  const vendas = base.validas.filter((c) => noPeriodo(diaDaVenda(c), periodo));
  const receita = arred(soma(vendas, (c) => c.valor));
  const descontos = arred(soma(vendas, (c) => c.desconto));
  const bruta = arred(soma(vendas, (c) => c.valorOriginal ?? c.valor));

  const fora = base.pagas.filter((c) => base.motivoFora(c) && noPeriodo(diaDaVenda(c), periodo));
  const reembolsos = fora.filter((c) => base.motivoFora(c) === 'reembolso');
  const testes = fora.filter((c) => base.motivoFora(c) !== 'reembolso');

  const custo = custoComProfessores(base, { ...periodo, agora });
  const custoTotal = arred(soma(custo, (c) => c.valor));
  const repasses = (base.repasses || []).filter((r) => noPeriodo(r.data, periodo));
  const repassesPagos = arred(soma(repasses, (r) => r.valor));

  // Fotografia de agora: o mesmo número que cada professor vê em "Meu saldo"
  // (lá contam todas as aulas dadas, inclusive de contas de teste).
  const devidoTotal = custoComProfessores(base, { agora }, { incluirTeste: true });
  const aPagar = devidoTotal.map((d) => {
    const pago = soma((base.repasses || []).filter((r) => r.professorId === d.professor.id), (r) => r.valor);
    return { professor: d.professor, devido: d.valor, pago: arred(pago), saldo: arred(d.valor - pago) };
  }).filter((x) => x.devido || x.pago);

  return {
    receita,
    vendas: vendas.length,
    ticketMedio: vendas.length ? arred(receita / vendas.length) : 0,
    bruta,
    descontos,
    reembolsos: { qtd: reembolsos.length, valor: arred(soma(reembolsos, (c) => c.valor)) },
    desconsideradas: { qtd: testes.length, valor: arred(soma(testes, (c) => c.valor)) },
    custoProfessores: custoTotal,
    custoPorProfessor: custo.filter((c) => c.valor > 0)
      .map((c) => ({ chave: c.professor.nome, qtd: c.turmas.length, valor: c.valor }))
      .sort((a, b) => b.valor - a.valor),
    resultado: arred(receita - custoTotal),
    margem: pct(receita - custoTotal, receita),
    repassesPagos,
    caixa: arred(receita - repassesPagos),
    aPagar,
    aPagarTotal: arred(soma(aPagar, (x) => Math.max(0, x.saldo))),
  };
}

/** Receita dos últimos `meses` meses (inclui o atual), para o gráfico. */
export function receitaPorMes(base, meses = 12, agora = new Date()) {
  const lista = [];
  for (let i = meses - 1; i >= 0; i -= 1) {
    const d = new Date(agora.getFullYear(), agora.getMonth() - i, 1);
    const chave = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    lista.push({ chave, mes: d, valor: 0, qtd: 0 });
  }
  const porChave = new Map(lista.map((m) => [m.chave, m]));
  for (const c of base.validas) {
    const m = porChave.get(diaDaVenda(c).slice(0, 7));
    if (m) { m.valor += Number(c.valor) || 0; m.qtd += 1; }
  }
  return lista.map((m) => ({ ...m, valor: arred(m.valor) }));
}

/* --------------------------------------------------------------------------
   Vendas
   -------------------------------------------------------------------------- */

export function vendas(base, periodo, agora = new Date()) {
  const lista = base.validas.filter((c) => noPeriodo(diaDaVenda(c), periodo));
  const receita = soma(lista, (c) => c.valor);

  // Funil do checkout: toda compra iniciada no período (de contas reais).
  // Pendente há mais de 1 hora = abandonada (o aluno não terminou de pagar).
  const umaHora = 3600000;
  const iniciadas = base.compras.filter((c) => !base.contasTeste.has(c.alunoId)
    && c.anulada?.motivo !== 'teste' && noPeriodo(diaLocal(c.criadoEm), periodo));
  const funil = {
    iniciadas: iniciadas.length,
    pagas: iniciadas.filter((c) => c.status === 'pago').length,
    abandonadas: iniciadas.filter((c) => c.status === 'pendente' && agora - new Date(c.criadoEm) > umaHora).length,
    aguardando: iniciadas.filter((c) => c.status === 'pendente' && agora - new Date(c.criadoEm) <= umaHora).length,
    recusadas: iniciadas.filter((c) => c.status === 'recusado').length,
    canceladas: iniciadas.filter((c) => c.status === 'cancelado').length,
  };
  funil.conversao = pct(funil.pagas, funil.iniciadas - funil.aguardando);

  const comCupom = lista.filter((c) => c.cupomCodigo);
  return {
    porPlano: agrupar(lista, (c) => c.nomePacote || 'Sem nome', (c) => c.valor),
    porTipo: agrupar(lista, tipoDaCompra, (c) => c.valor),
    porMetodo: agrupar(lista, (c) => nomeDoMetodo(c.metodo), (c) => c.valor),
    porCupom: agrupar(comCupom, (c) => c.cupomCodigo, (c) => c.desconto)
      .map((g) => ({ ...g, receita: arred(soma(comCupom.filter((c) => c.cupomCodigo === g.chave), (c) => c.valor)) })),
    creditosVendidos: soma(lista, (c) => c.creditos),
    precoMedioAula: soma(lista, (c) => c.creditos) ? arred(receita / soma(lista, (c) => c.creditos)) : 0,
    funil,
  };
}

/* --------------------------------------------------------------------------
   Créditos (aulas já pagas e ainda não dadas)
   -------------------------------------------------------------------------- */

/** Valor de UM crédito do lote: o que o aluno pagou por aula naquela compra. */
function valorDoCredito(base, lote, precoMedio) {
  const compra = lote.compraId ? base.comprasPorId.get(lote.compraId) : null;
  if (compra && Number(compra.creditos) > 0) {
    return base.motivoFora(compra) ? 0 : Number(compra.valor) / Number(compra.creditos);
  }
  // Crédito devolvido por cancelamento/justificativa: foi pago, mas o lote
  // novo não guarda de qual compra veio — usa o preço médio por aula.
  if (['cancelamento', 'justificativa'].includes(lote.origem)) return precoMedio;
  return 0; // cortesia da escola (ajuste)
}

export function creditos(base, periodo, agora = new Date()) {
  const vendidos = soma(base.validas, (c) => c.creditos);
  const precoMedio = vendidos ? soma(base.validas, (c) => c.valor) / vendidos : 0;

  const porAluno = new Map();
  for (const l of base.creditos) {
    if (!porAluno.has(l.alunoId)) porAluno.set(l.alunoId, []);
    porAluno.get(l.alunoId).push(l);
  }

  const total = { grupo: 0, individual: 0 };
  let aRealizar = 0;
  let cortesia = 0;
  let vencendo7 = 0;
  const vencidos = { qtd: 0, valor: 0 };
  const lotesPorAluno = new Map();
  const daqui7 = new Date(agora.getTime() + 7 * 86400000);

  for (const [alunoId, lancamentos] of porAluno) {
    const lotes = todosOsLotes(lancamentos)
      // Lote de compra desconsiderada não é crédito de verdade.
      .filter((l) => !(l.compraId && base.comprasPorId.get(l.compraId) && base.motivoFora(base.comprasPorId.get(l.compraId))));
    lotesPorAluno.set(alunoId, lotes);
    for (const lote of lotes) {
      if (lote.restante <= 0) continue;
      const valor = valorDoCredito(base, lote, precoMedio);
      if (loteVencido(lote, agora)) {
        if (noPeriodo(diaLocal(lote.expiraEm), periodo)) {
          vencidos.qtd += lote.restante;
          vencidos.valor += lote.restante * valor;
        }
        continue;
      }
      total[lote.tipo] += lote.restante;
      aRealizar += lote.restante * valor;
      if (lote.origem === 'ajuste') cortesia += lote.restante;
      if (lote.expiraEm && new Date(lote.expiraEm) <= daqui7) vencendo7 += lote.restante;
    }
  }

  return {
    abertos: total.grupo + total.individual,
    grupo: total.grupo,
    individual: total.individual,
    aRealizar: arred(aRealizar),
    cortesia,
    vencendo7,
    vencidos: { qtd: vencidos.qtd, valor: arred(vencidos.valor) },
    precoMedio: arred(precoMedio),
    lotesPorAluno,
  };
}

/* --------------------------------------------------------------------------
   Alunos
   -------------------------------------------------------------------------- */

export function alunos(base, periodo, agora = new Date(), lotesPorAluno = new Map()) {
  const hoje = diaLocal(agora.toISOString());
  const ha30 = diaLocal(new Date(agora.getTime() - 30 * 86400000).toISOString());

  const comprasDe = new Map();
  for (const c of base.validas) {
    if (!comprasDe.has(c.alunoId)) comprasDe.set(c.alunoId, []);
    comprasDe.get(c.alunoId).push(c);
  }
  const aulasDe = new Map();
  for (const a of base.aulas) {
    if (!aulasDe.has(a.alunoId)) aulasDe.set(a.alunoId, []);
    aulasDe.get(a.alunoId).push(a);
  }

  const vendasPeriodo = base.validas.filter((c) => noPeriodo(diaDaVenda(c), periodo));
  const compradores = new Set(vendasPeriodo.map((c) => c.alunoId));
  const novosCompradores = [...compradores].filter((id) => {
    const primeira = [...(comprasDe.get(id) || [])].map(diaDaVenda).sort()[0];
    return noPeriodo(primeira, periodo);
  });

  const lista = base.alunos.map((u) => {
    const compras = comprasDe.get(u.id) || [];
    const aulas = aulasDe.get(u.id) || [];
    const lotes = (lotesPorAluno.get(u.id) || []).filter((l) => l.restante > 0 && !loteVencido(l, agora));
    const realizadas = aulas.filter((a) => aulaAconteceu(a, agora));
    const futuras = aulas.filter((a) => a.status === 'confirmado' && a.data >= hoje);
    const ultimaAula = realizadas.map((a) => a.data).sort().pop() || null;
    return {
      usuario: u,
      compras: compras.length,
      receita: arred(soma(compras, (c) => c.valor)),
      realizadas: realizadas.length,
      futuras: futuras.length,
      creditos: soma(lotes, (l) => l.restante),
      venceEm: lotes.map((l) => l.expiraEm).filter(Boolean).sort()[0] || null,
      ultimaAula,
      ativoNoPeriodo: realizadas.some((a) => noPeriodo(a.data, periodo)),
    };
  });

  const compraram = lista.filter((a) => a.compras > 0);
  return {
    total: lista.length,
    novos: base.alunos.filter((u) => noPeriodo(diaLocal(u.criadoEm), periodo)).length,
    compradores: compradores.size,
    novosCompradores: novosCompradores.length,
    ativos: lista.filter((a) => a.ativoNoPeriodo).length,
    comCredito: lista.filter((a) => a.creditos > 0).length,
    nuncaCompraram: lista.filter((a) => a.compras === 0).length,
    recompra: pct(compraram.filter((a) => a.compras >= 2).length, compraram.length),
    receitaMediaPorAluno: compraram.length ? arred(soma(compraram, (a) => a.receita) / compraram.length) : 0,
    // Têm crédito, nada marcado e nenhuma aula nos últimos 30 dias: vale um contato.
    parados: lista.filter((a) => a.creditos > 0 && a.futuras === 0 && (!a.ultimaAula || a.ultimaAula < ha30))
      .sort((a, b) => String(a.venceEm || '9999').localeCompare(String(b.venceEm || '9999'))),
    melhores: [...compraram].sort((a, b) => b.receita - a.receita).slice(0, 10),
    nacionalidades: agrupar(base.alunos, (u) => u.nacionalidade || '—'),
    idiomas: agrupar(base.alunos, (u) => ({ pt: 'Português', en: 'Inglês', es: 'Espanhol' }[u.idioma] || '—')),
  };
}

/* --------------------------------------------------------------------------
   Aulas
   -------------------------------------------------------------------------- */

export function aulas(base, periodo, agora = new Date(), nomeLocal = (id) => id || '—') {
  const doPeriodo = base.aulas.filter((a) => noPeriodo(a.data, periodo));
  const realizadas = doPeriodo.filter((a) => aulaAconteceu(a, agora));
  const canceladas = doPeriodo.filter((a) => a.status === 'cancelado');
  const marcadas = doPeriodo.filter((a) => a.status !== 'cancelado');

  // Turmas em grupo já dadas: alunos por turma ÷ capacidade.
  const turmas = new Map();
  for (const a of realizadas.filter((x) => x.tipo !== 'individual')) {
    const chave = `${a.data}_${a.horario}_${a.professorId}`;
    turmas.set(chave, (turmas.get(chave) || 0) + 1);
  }
  const alunosPorTurma = turmas.size ? soma([...turmas.values()], (n) => n) / turmas.size : 0;

  const presentes = realizadas.filter((a) => a.presenca === 'presente').length;
  const ausentes = realizadas.filter((a) => a.presenca === 'ausente').length;

  const hoje = diaLocal(agora.toISOString());
  const em = (dias) => diaLocal(new Date(agora.getTime() + dias * 86400000).toISOString());
  const futuras = base.aulas.filter((a) => a.status === 'confirmado' && a.data >= hoje);
  const nomesProf = new Map((base.professores || []).map((p) => [p.id, p.nome]));

  return {
    realizadas: realizadas.length,
    particulares: realizadas.filter((a) => a.tipo === 'individual').length,
    turmasGrupo: turmas.size,
    alunosPorTurma: Math.round(alunosPorTurma * 10) / 10,
    ocupacao: pct(alunosPorTurma, base.capacidade),
    presentes,
    ausentes,
    semChamada: realizadas.length - presentes - ausentes,
    taxaFalta: pct(ausentes, presentes + ausentes),
    canceladas: canceladas.length,
    taxaCancelamento: pct(canceladas.length, doPeriodo.length),
    cancelamentos: {
      aluno: canceladas.filter((a) => a.canceladoPorPapel === 'aluno').length,
      condicoes: canceladas.filter((a) => a.canceladoPorAviso).length,
      escola: canceladas.filter((a) => a.canceladoPorPapel !== 'aluno' && !a.canceladoPorAviso).length,
    },
    proximos7: futuras.filter((a) => a.data <= em(7)).length,
    proximos30: futuras.filter((a) => a.data <= em(30)).length,
    porHorario: agrupar(marcadas, (a) => a.horario, () => 1).sort((a, b) => a.chave.localeCompare(b.chave)),
    porDiaSemana: DIAS_SEMANA.map((nome, i) => ({
      chave: nome, qtd: marcadas.filter((a) => new Date(`${a.data}T12:00:00`).getDay() === i).length,
    })),
    porLocal: agrupar(marcadas, (a) => nomeLocal(a.localId), () => 1),
    porProfessor: agrupar(realizadas, (a) => nomesProf.get(a.professorId) || 'Sem professor', () => 1),
    justificativasPendentes: (base.justificativas || []).filter((j) => j.status === 'pendente'
      && !base.contasTeste.has(j.alunoId)).length,
  };
}

/* --------------------------------------------------------------------------
   Log de movimentações (entradas e saídas)
   -------------------------------------------------------------------------- */

const ROTULOS_CREDITO = {
  compra: 'Créditos da compra',
  agendamento: 'Aula agendada',
  cancelamento: 'Aula cancelada — crédito devolvido',
  justificativa: 'Falta justificada — crédito devolvido',
  ajuste: 'Ajuste da escola',
};

const STATUS_TENTATIVA = { pendente: 'Não concluída', recusado: 'Recusada', cancelado: 'Cancelada' };

/**
 * Uma linha por acontecimento, do mais novo para o mais antigo.
 *  - venda:     compra paga (entrada de dinheiro)
 *  - repasse:   pagamento a professor (saída de dinheiro)
 *  - tentativa: compra que não foi paga (sem dinheiro; mostra o funil)
 *  - credito:   lançamento no extrato de créditos de um aluno
 */
export function movimentacoes(dados) {
  const base = dados.contasTeste ? dados : prepararBase(dados);
  const nome = (id) => base.porId.get(id)?.nome || 'Aluno removido';
  const nomesProf = new Map((base.professores || []).map((p) => [p.id, p.nome]));
  const todosCreditos = dados.creditosTodos || base.creditos;
  const anulados = new Map(todosCreditos.filter((l) => l.anulaLancamentoId).map((l) => [l.anulaLancamentoId, l]));
  const linhas = [];

  for (const c of base.compras) {
    const fora = base.motivoFora(c);
    if (c.status === 'pago') {
      linhas.push({
        id: `venda_${c.id}`,
        tipo: 'venda',
        quando: c.pagoEm || c.criadoEm,
        pessoa: nome(c.alunoId),
        alunoId: c.alunoId,
        descricao: `${c.nomePacote || 'Compra'}${c.cupomCodigo ? ` · cupom ${c.cupomCodigo}` : ''}`,
        detalhe: `${nomeDoMetodo(c.metodo)}${c.referenciaPagamento ? ` · ${c.referenciaPagamento}` : ''}`,
        valor: Number(c.valor) || 0,
        creditos: Number(c.creditos) || 0,
        fora,
        rotuloFora: fora === 'contaTeste' ? 'Conta de teste' : (fora ? MOTIVOS_ANULACAO[fora] || 'Desconsiderada' : null),
        compra: c,
      });
    } else {
      linhas.push({
        id: `tentativa_${c.id}`,
        tipo: 'tentativa',
        quando: c.criadoEm,
        pessoa: nome(c.alunoId),
        alunoId: c.alunoId,
        descricao: c.nomePacote || 'Compra',
        detalhe: `${nomeDoMetodo(c.metodo)} · ${STATUS_TENTATIVA[c.status] || c.status}`,
        valor: 0,
        valorTentado: Number(c.valor) || 0,
        fora: base.contasTeste.has(c.alunoId) ? 'contaTeste' : null,
        rotuloFora: base.contasTeste.has(c.alunoId) ? 'Conta de teste' : null,
        compra: c,
      });
    }
  }

  for (const r of base.repasses || []) {
    linhas.push({
      id: `repasse_${r.id}`,
      tipo: 'repasse',
      quando: r.data,
      pessoa: nomesProf.get(r.professorId) || 'Professor',
      descricao: 'Pagamento ao professor',
      detalhe: r.observacao || (r.criadoPorNome ? `Lançado por ${r.criadoPorNome}` : ''),
      valor: -(Number(r.valor) || 0),
      repasse: r,
    });
  }

  for (const l of todosCreditos) {
    const anulacao = anulados.get(l.id);
    linhas.push({
      id: `credito_${l.id}`,
      tipo: 'credito',
      quando: l.criadoEm,
      pessoa: nome(l.alunoId),
      alunoId: l.alunoId,
      descricao: l.anulaLancamentoId ? 'Anulação de lançamento' : (ROTULOS_CREDITO[l.motivo] || 'Lançamento'),
      detalhe: [l.tipoPacote === 'individual' ? 'Particular' : (l.tipoPacote ? 'Em grupo' : ''), l.observacao || l.nomePacote || '']
        .filter(Boolean).join(' · '),
      valor: 0,
      creditos: Number(l.delta) || 0,
      fora: base.contasTeste.has(l.alunoId) ? 'contaTeste' : (anulacao ? 'anulado' : null),
      rotuloFora: base.contasTeste.has(l.alunoId) ? 'Conta de teste' : (anulacao ? 'Anulado' : null),
      lancamento: l,
    });
  }

  return linhas.sort((a, b) => String(b.quando || '').localeCompare(String(a.quando || '')));
}

/* --------------------------------------------------------------------------
   Exportação
   -------------------------------------------------------------------------- */

/** CSV com ";" (abre direto no Excel em português) e BOM para os acentos. */
export function paraCsv(cabecalho, linhas) {
  const celula = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `﻿${[cabecalho, ...linhas].map((l) => l.map(celula).join(';')).join('\r\n')}`;
}
