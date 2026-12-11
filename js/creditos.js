/**
 * creditos.js — saldo e extrato de créditos do aluno.
 *
 * Regra central: o saldo NUNCA é um campo armazenado. Ele é sempre a soma
 * dos lançamentos da coleção `creditos`. Cada lançamento tem um `delta`:
 *
 *   +N  motivo 'compra'        -> pacote pago
 *   -1  motivo 'agendamento'   -> aula marcada
 *   +1  motivo 'cancelamento'  -> aula cancelada, crédito devolvido
 *   ±N  motivo 'ajuste'        -> correção manual do administrador
 *
 * Assim o saldo e o histórico nunca divergem: se um deles estiver errado,
 * os dois estão, e dá para auditar lançamento por lançamento.
 *
 * VALIDADE E RESTRIÇÕES
 * Os pacotes têm prazo para uso (4 aulas = 30 dias, 9 = 40, 12 = 60) e os
 * planos mensais só valem para sábado e domingo. Por isso os créditos são
 * organizados em LOTES: cada compra gera um lote com a própria data de
 * expiração e as próprias regras. Os débitos consomem os lotes que vencem
 * primeiro (FEFO), para o aluno não perder crédito à toa.
 */

import { listar, criar } from './store.js';
import { dataDeISO } from './ui.js';

/* --------------------------------------------------------------------------
   Lotes de crédito
   -------------------------------------------------------------------------- */

/** Um lote está vencido se passou da data de expiração. */
export function loteVencido(lote, agora = new Date()) {
  return !!lote.expiraEm && new Date(lote.expiraEm) < agora;
}

/** Tipo de aula de um crédito: 'grupo' (inclui mensalista) ou 'individual'. */
export const tipoDoCredito = (tipo) => (tipo === 'individual' ? 'individual' : 'grupo');

/** Vence primeiro sai primeiro; sem prazo vai para o fim da fila. */
function ordemDeUso(a, b) {
  if (a.expiraEm && b.expiraEm) return String(a.expiraEm).localeCompare(String(b.expiraEm));
  if (a.expiraEm) return -1;
  if (b.expiraEm) return 1;
  return String(a.criadoEm).localeCompare(String(b.criadoEm));
}

/**
 * Monta os lotes de crédito do aluno, já descontando o que foi usado.
 *
 * Cada lançamento positivo vira um lote. Os débitos são aplicados em ordem
 * cronológica, cada um no lote que existia e estava válido NAQUELA data:
 *  - débito com `loteId` (agendamentos novos) sai exatamente daquele lote;
 *  - débito com `tipoPacote` só sai de lote do mesmo tipo (crédito de grupo
 *    nunca paga aula particular, e vice-versa);
 *  - débito antigo, sem tipo, sai do lote que vence primeiro.
 * Assim um lote que venceu depois de usado não "devolve" os débitos para
 * os lotes mais novos.
 */
function montarLotes(lancamentos) {
  const ordenados = [...lancamentos]
    .filter((l) => Number(l.delta))
    .sort((a, b) => String(a.criadoEm || '').localeCompare(String(b.criadoEm || ''))
      // No mesmo instante, a entrada vem antes do débito.
      || Number(b.delta) - Number(a.delta));

  const lotes = [];
  for (const l of ordenados) {
    const delta = Number(l.delta);
    if (delta > 0) {
      lotes.push({
        id: l.id || null,
        // compra | cancelamento | justificativa | ajuste
        origem: l.motivo || null,
        compraId: l.compraId || null,
        nomePacote: l.nomePacote || null,
        pacoteId: l.pacoteId || null,
        tipo: tipoDoCredito(l.tipoPacote),
        apenasFimDeSemana: l.apenasFimDeSemana === true,
        expiraEm: l.expiraEm || null,
        criadoEm: l.criadoEm,
        restante: delta,
        total: delta,
      });
      continue;
    }

    const quando = l.criadoEm ? new Date(l.criadoEm) : new Date();
    const tipo = l.tipoPacote ? tipoDoCredito(l.tipoPacote) : null;
    for (let i = 0; i < Math.abs(delta); i += 1) {
      const comSaldo = lotes.filter((x) => x.restante > 0);
      const validos = comSaldo.filter((x) => !loteVencido(x, quando));
      const doTipo = (lista) => (tipo ? lista.filter((x) => x.tipo === tipo) : lista);
      const lote = (l.loteId && validos.find((x) => x.id === l.loteId))
        || doTipo(validos).sort(ordemDeUso)[0]
        // Dados inconsistentes (ex.: lote vencido no mesmo instante): tira
        // do que houver do mesmo tipo, nunca de outro tipo.
        || doTipo(comSaldo).sort(ordemDeUso)[0];
      if (!lote) break;
      lote.restante -= 1;
    }
  }

  return lotes.sort(ordemDeUso);
}

/** Todos os lotes do aluno, inclusive vencidos e esgotados (análise do admin). */
export const todosOsLotes = (lancamentos) => montarLotes(lancamentos);

/** Lotes ainda utilizáveis: têm saldo e não venceram. Com `tipo`, só os daquele tipo de aula. */
export function lotesVigentes(lancamentos, agora = new Date(), tipo = null) {
  return montarLotes(lancamentos)
    .filter((l) => l.restante > 0 && !loteVencido(l, agora) && (!tipo || l.tipo === tipoDoCredito(tipo)));
}

/** Saldo vigente separado por tipo de aula: { total, grupo, individual }. */
export function saldoPorTipo(lancamentos, agora = new Date()) {
  const saldo = { total: 0, grupo: 0, individual: 0 };
  for (const l of lotesVigentes(lancamentos, agora)) {
    saldo[l.tipo] += l.restante;
    saldo.total += l.restante;
  }
  return saldo;
}

/* --------------------------------------------------------------------------
   Saldo
   -------------------------------------------------------------------------- */

/** Soma apenas os créditos vigentes (não vencidos). Com `tipo`, só os daquele tipo de aula. */
export async function saldoCreditos(alunoId, tipo = null) {
  const lancamentos = await listar('creditos', { alunoId });
  return lotesVigentes(lancamentos, new Date(), tipo).reduce((t, l) => t + l.restante, 0);
}

/**
 * Versão para uso DENTRO de uma transação — recebe o contexto de operações
 * para ler o estado corrente sem escapar do bloco atômico.
 */
export async function saldoCreditosEm(ops, alunoId) {
  const lancamentos = await ops.listar('creditos', { alunoId });
  return lotesVigentes(lancamentos).reduce((t, l) => t + l.restante, 0);
}

/** Quantos créditos o aluno perdeu por vencimento. */
export async function creditosVencidos(alunoId) {
  const lancamentos = await listar('creditos', { alunoId });
  const agora = new Date();
  return montarLotes(lancamentos)
    .filter((l) => l.restante > 0 && loteVencido(l, agora))
    .reduce((t, l) => t + l.restante, 0);
}

/* --------------------------------------------------------------------------
   Uso dos créditos em uma data
   -------------------------------------------------------------------------- */

const ehFimDeSemana = (dataISO) => [0, 6].includes(dataDeISO(dataISO).getDay());

/**
 * Verifica se o aluno pode agendar uma aula do `tipo` ('grupo' ou
 * 'individual') na data indicada e devolve o lote que seria usado.
 * Crédito de grupo só paga aula em grupo; crédito particular, só particular.
 * Créditos de plano mensal só valem para sábado e domingo.
 *
 * Retorna { pode, lote, motivo }. Motivos: SEM_CREDITOS,
 * CREDITO_DE_OUTRO_TIPO (tem saldo, mas do outro tipo), APENAS_FIM_DE_SEMANA.
 */
export function avaliarUsoNaData(lancamentos, dataISO, agora = new Date(), tipo = 'grupo') {
  const todos = lotesVigentes(lancamentos, agora);
  if (!todos.length) {
    return { pode: false, lote: null, motivo: 'SEM_CREDITOS' };
  }
  const vigentes = todos.filter((l) => l.tipo === tipoDoCredito(tipo));
  if (!vigentes.length) {
    return { pode: false, lote: null, motivo: 'CREDITO_DE_OUTRO_TIPO' };
  }

  const fds = ehFimDeSemana(dataISO);
  const utilizaveis = vigentes.filter((l) => !l.apenasFimDeSemana || fds);

  if (!utilizaveis.length) {
    return { pode: false, lote: null, motivo: 'APENAS_FIM_DE_SEMANA' };
  }

  // Prioriza o crédito mais restrito que serve para a data (assim o aluno
  // gasta primeiro o que tem menos flexibilidade) e, depois, o que vence antes.
  const escolhido = [...utilizaveis].sort((a, b) => {
    if (a.apenasFimDeSemana !== b.apenasFimDeSemana) return a.apenasFimDeSemana ? -1 : 1;
    return ordemDeUso(a, b);
  })[0];

  return { pode: true, lote: escolhido, motivo: null };
}

/** Mesma avaliação, buscando os lançamentos do aluno. */
export async function avaliarUsoNaDataDoAluno(alunoId, dataISO, tipo = 'grupo') {
  const lancamentos = await listar('creditos', { alunoId });
  return avaliarUsoNaData(lancamentos, dataISO, new Date(), tipo);
}

/* --------------------------------------------------------------------------
   Lançamentos
   -------------------------------------------------------------------------- */

/**
 * Registra um lançamento. Use `ops` quando estiver dentro de uma transação
 * (agendamento, cancelamento, confirmação de pagamento).
 */
export function lancarCredito(ops, {
  alunoId, delta, motivo, compraId = null, agendamentoId = null, observacao = null,
  // Metadados do lote: prazo de uso e restrições do pacote de origem.
  nomePacote = null, pacoteId = null, tipoPacote = null,
  apenasFimDeSemana = false, expiraEm = null,
  // Débito: lote de onde o crédito sai (id do lançamento de entrada).
  loteId = null,
  // Id determinístico (ex.: `estorno_<agendamentoId>`). Como lançamentos são
  // imutáveis, um segundo estorno da mesma aula esbarra no id já existente —
  // no navegador e nas regras do Firestore.
  id = undefined,
}) {
  return ops.criar('creditos', {
    ...(id ? { id } : {}),
    alunoId,
    delta: Number(delta),
    motivo,
    nomePacote,
    pacoteId,
    tipoPacote,
    apenasFimDeSemana,
    expiraEm,
    ...(loteId ? { loteId } : {}),
    compraId,
    agendamentoId,
    observacao,
    criadoEm: new Date().toISOString(),
  });
}

/** Mesma coisa, fora de transação (ajuste manual do admin). */
export function lancarCreditoAvulso(dados) {
  return criar('creditos', {
    ...dados,
    delta: Number(dados.delta),
    criadoEm: new Date().toISOString(),
  });
}

/* --------------------------------------------------------------------------
   Extrato
   -------------------------------------------------------------------------- */

const ROTULOS_MOTIVO = {
  compra: 'Compra de pacote',
  agendamento: 'Aula agendada',
  cancelamento: 'Aula cancelada — crédito devolvido',
  justificativa: 'Falta justificada — crédito devolvido',
  ajuste: 'Ajuste da escola',
};

export const rotuloMotivo = (motivo) => ROTULOS_MOTIVO[motivo] || 'Lançamento';

/** Extrato do aluno, do mais recente para o mais antigo. */
export async function extratoCreditos(alunoId, limite = null) {
  const lancamentos = await listar('creditos', { alunoId }, {
    ordenarPor: 'criadoEm',
    direcao: 'desc',
    ...(limite ? { limite } : {}),
  });
  return lancamentos.map((l) => ({ ...l, rotulo: rotuloMotivo(l.motivo) }));
}

/* --------------------------------------------------------------------------
   Créditos por origem (exibição no dashboard)
   -------------------------------------------------------------------------- */

/**
 * Agrupa os créditos ainda não usados por compra de origem, para mostrar
 * cartões como "2 Créditos Grupo — Pacote 4 aulas".
 *
 * Consome as compras em ordem cronológica (FIFO): os créditos mais antigos
 * são considerados usados primeiro, que é o que o aluno espera ver.
 */
export async function creditosPorOrigem(alunoId) {
  const [lancamentos, compras] = await Promise.all([
    listar('creditos', { alunoId }),
    listar('compras', { alunoId, status: 'pago' }),
  ]);

  const mapaCompras = new Map(compras.map((c) => [c.id, c]));

  // Usa a mesma montagem de lotes do saldo, para não haver duas verdades.
  const vigentes = lotesVigentes(lancamentos);

  const agrupado = new Map();
  for (const lote of vigentes) {
    const compra = lote.compraId ? mapaCompras.get(lote.compraId) : null;
    const nomePacote = lote.nomePacote
      || compra?.nomePacote
      || 'Crédito avulso';
    const tipo = lote.tipo
      || (compra?.pacoteId === 'pac-individual' ? 'individual' : 'grupo');

    const chave = `${tipo}::${nomePacote}::${lote.expiraEm || 'sem-prazo'}`;
    const atual = agrupado.get(chave);

    if (atual) {
      atual.quantidade += lote.restante;
    } else {
      agrupado.set(chave, {
        tipo,
        nomePacote,
        quantidade: lote.restante,
        expiraEm: lote.expiraEm || null,
        apenasFimDeSemana: lote.apenasFimDeSemana === true,
      });
    }
  }

  return Array.from(agrupado.values()).sort((a, b) => {
    // Mostra primeiro o que vence antes, para o aluno usar na ordem certa.
    if (a.expiraEm && b.expiraEm) return String(a.expiraEm).localeCompare(String(b.expiraEm));
    if (a.expiraEm) return -1;
    if (b.expiraEm) return 1;
    return b.quantidade - a.quantidade;
  });
}

/** Dias restantes até o vencimento (null quando não há prazo). */
export function diasAteVencer(expiraEm) {
  if (!expiraEm) return null;
  const ms = new Date(expiraEm).getTime() - Date.now();
  return Math.ceil(ms / 86400000);
}

/* --------------------------------------------------------------------------
   Resumo para o dashboard
   -------------------------------------------------------------------------- */

/** Saldo, total de aulas realizadas e agendadas — em uma passada só. */
export async function resumoAluno(alunoId) {
  const [lancamentos, agendamentos] = await Promise.all([
    listar('creditos', { alunoId }),
    listar('agendamentos', { alunoId }),
  ]);

  const agora = new Date();
  const lotes = lotesVigentes(lancamentos, agora);
  const saldo = lotes.reduce((t, l) => t + l.restante, 0);

  // Créditos prestes a vencer (7 dias) merecem destaque no painel.
  const vencendoEmBreve = lotes
    .filter((l) => {
      const dias = diasAteVencer(l.expiraEm);
      return dias !== null && dias <= 7;
    })
    .reduce((t, l) => t + l.restante, 0);

  const proximoVencimento = lotes
    .filter((l) => l.expiraEm)
    .sort((a, b) => String(a.expiraEm).localeCompare(String(b.expiraEm)))[0]?.expiraEm || null;

  const confirmados = agendamentos.filter((a) => a.status === 'confirmado');
  const realizados = agendamentos.filter((a) => a.status === 'realizado');

  // Aulas deste mês (confirmadas ou já realizadas).
  const inicioMes = new Date();
  inicioMes.setDate(1);
  inicioMes.setHours(0, 0, 0, 0);
  const inicioMesISO = inicioMes.toISOString().slice(0, 10);

  const noMes = [...confirmados, ...realizados].filter((a) => a.data >= inicioMesISO).length;

  return {
    saldo,
    vencendoEmBreve,
    proximoVencimento,
    totalAgendadas: confirmados.length,
    totalRealizadas: realizados.length,
    aulasNoMes: noMes,
  };
}
