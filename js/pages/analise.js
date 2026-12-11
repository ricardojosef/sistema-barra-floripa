/**
 * analise.js (página) — painel de análise do administrador.
 *
 * Lê as coleções uma vez, calcula com js/analise.js e desenha. O filtro de
 * período recalcula tudo sem ler o banco de novo. As ações do log
 * (desconsiderar compra, anular crédito, conta de teste, excluir repasse)
 * gravam e recarregam.
 *
 * Nada é apagado do histórico financeiro: uma compra desconsiderada ganha
 * o campo `anulada` (e some dos números); créditos são retirados com um
 * lançamento de ajuste ligado ao lote, como manda o extrato imutável.
 */

import { exigirAuth, sair } from '../auth.js';
import { listar, atualizar } from '../store.js';
import { obterProfessores, obterLocais, obterConfig } from '../precos.js';
import { lotesVigentes, todosOsLotes, lancarCreditoAvulso } from '../creditos.js';
import { removerRepasse } from '../financeiro.js';
import {
  prepararBase, financeiro, receitaPorMes, vendas, creditos, alunos, aulas,
  movimentacoes, paraCsv, diaLocal, noPeriodo, MOTIVOS_ANULACAO,
} from '../analise.js';
import {
  qs, qsa, el, escapar, formatarBRL, formatarData, hojeISO, isoDeData, montarShellPainel,
  toast, confirmar, abrirModal, botaoCarregando, vazio,
} from '../ui.js';

let usuario = null;
let dados = null;
let base = null;
let periodo = { de: null, ate: null };
let logLimite = 50;

/* --------------------------------------------------------------------------
   Formatação
   -------------------------------------------------------------------------- */

const fmtPct = (x) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)}%`);
const fmtNum = (n) => new Intl.NumberFormat('pt-BR').format(Number(n) || 0);
const plural = (n, um, varios) => `${fmtNum(n)} ${Number(n) === 1 ? um : varios}`;

/** R$ curto para eixo de gráfico: R$ 950 · R$ 1,2 mil · R$ 15 mil. */
function brlCurto(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) < 1000) return `R$ ${Math.round(n)}`;
  const mil = n / 1000;
  return `R$ ${mil.toLocaleString('pt-BR', { maximumFractionDigits: mil < 10 ? 1 : 0 })} mil`;
}

/* --------------------------------------------------------------------------
   Período
   -------------------------------------------------------------------------- */

function intervalo(chave) {
  const hoje = new Date();
  const dia = (d) => isoDeData(d);
  const voltar = (n) => { const d = new Date(); d.setDate(d.getDate() - (n - 1)); return dia(d); };
  switch (chave) {
    case '7': return { de: voltar(7), ate: hojeISO() };
    case '30': return { de: voltar(30), ate: hojeISO() };
    case '90': return { de: voltar(90), ate: hojeISO() };
    case 'mes': return { de: dia(new Date(hoje.getFullYear(), hoje.getMonth(), 1)), ate: hojeISO() };
    case 'mesPassado': return {
      de: dia(new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1)),
      ate: dia(new Date(hoje.getFullYear(), hoje.getMonth(), 0)),
    };
    case 'ano': return { de: dia(new Date(hoje.getFullYear(), 0, 1)), ate: hojeISO() };
    default: return { de: null, ate: null };
  }
}

function escolherPeriodo(chave) {
  periodo = intervalo(chave);
  qsa('.chip-periodo').forEach((b) => b.classList.toggle('ativo', b.dataset.periodo === chave));
  qs('#periodo-de').value = periodo.de || '';
  qs('#periodo-ate').value = periodo.ate || '';
  logLimite = 50;
  desenhar();
}

function periodoPersonalizado() {
  const de = qs('#periodo-de').value || null;
  const ate = qs('#periodo-ate').value || null;
  if (de && ate && de > ate) { toast('A data inicial é depois da final.', 'aviso'); return; }
  periodo = { de, ate };
  qsa('.chip-periodo').forEach((b) => b.classList.remove('ativo'));
  logLimite = 50;
  desenhar();
}

const textoPeriodo = () => {
  if (!periodo.de && !periodo.ate) return 'todo o histórico';
  return `${periodo.de ? formatarData(periodo.de, { br: true }) : 'início'} a ${periodo.ate ? formatarData(periodo.ate, { br: true }) : 'hoje'}`;
};

/* --------------------------------------------------------------------------
   Componentes: indicador, barras, colunas
   -------------------------------------------------------------------------- */

/** Indicador (número em destaque). `ajuda` explica como é calculado. */
function tile({ rotulo, valor, extra = '', ajuda = '', destaque = false }) {
  return el('div', { class: `card-stat ${destaque ? 'laranja' : ''}`, title: ajuda || null }, [
    el('span', { class: 'stat-rotulo', text: rotulo }),
    el('span', { class: 'stat-valor', text: valor }),
    extra ? el('span', { class: 'stat-extra', text: extra }) : null,
  ]);
}

function preencher(id, filhos) {
  const alvo = qs(`#${id}`);
  alvo.innerHTML = '';
  alvo.append(...filhos.filter(Boolean));
}

/**
 * Barras horizontais em forma de tabela: rótulo, barra e valor. A tabela já
 * é a versão acessível do gráfico (leitor de tela lê as linhas).
 */
function barras(lista, { valor = (x) => x.qtd, formatar = fmtNum, detalhe = null, vazioTexto = 'Nada no período.' } = {}) {
  if (!lista.length) return el('p', { class: 'texto-peq texto-cinza', text: vazioTexto });
  const max = Math.max(...lista.map(valor), 0) || 1;
  const total = lista.reduce((t, x) => t + (Number(valor(x)) || 0), 0);
  const tabela = el('table', { class: 'tabela-barras' });
  const corpo = el('tbody');
  for (const x of lista) {
    const v = Number(valor(x)) || 0;
    const dica = `${x.chave}: ${formatar(v)}${detalhe ? ` · ${detalhe(x)}` : ''}${total ? ` · ${fmtPct(v / total)} do total` : ''}`;
    corpo.append(el('tr', { title: dica }, [
      el('th', { scope: 'row', text: x.chave }),
      el('td', { class: 'barra-celula' }, [
        el('span', { class: 'barra-trilho' }, [
          el('span', { class: 'barra-valor', style: `width:${Math.max(v > 0 ? 2 : 0, (v / max) * 100)}%` }),
        ]),
      ]),
      el('td', { class: 'barra-numero' }, [
        formatar(v),
        detalhe ? el('span', { class: 'barra-detalhe', text: detalhe(x) }) : null,
      ]),
    ]));
  }
  tabela.append(corpo);
  return tabela;
}

/** Colunas da receita mensal, com dica no hover/foco e tabela equivalente. */
function graficoMeses(meses) {
  const max = Math.max(...meses.map((m) => m.valor), 0);
  const topo = max > 0 ? max * 1.15 : 1;
  const nomeMes = (d) => d.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '');
  const ultimo = meses.length - 1;
  const iMax = meses.findIndex((m) => m.valor === max);

  const area = el('div', { class: 'grafico-colunas', role: 'img', 'aria-label': 'Receita por mês nos últimos 12 meses' });
  // Linhas de grade: 0, metade e topo (rótulos arredondados).
  const grade = el('div', { class: 'grafico-grade', 'aria-hidden': 'true' });
  [1, 0.5, 0].forEach((f) => grade.append(el('div', { class: 'grafico-linha' }, [el('span', { text: brlCurto(topo * f) })])));
  area.append(grade);

  const colunas = el('div', { class: 'grafico-barras' });
  const dica = el('div', { class: 'grafico-dica oculto', role: 'status' });
  meses.forEach((m, i) => {
    const altura = (m.valor / topo) * 100;
    const texto = `${m.mes.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })}: ${formatarBRL(m.valor)} · ${plural(m.qtd, 'venda', 'vendas')}`;
    const col = el('div', { class: 'grafico-col', tabindex: '0', 'aria-label': texto }, [
      // Só o maior mês e o atual levam o número escrito; o resto fica na dica.
      (i === iMax || i === ultimo) && m.valor > 0
        ? el('span', { class: 'grafico-rotulo', style: `bottom:calc(${altura}% + 4px)`, text: brlCurto(m.valor) }) : null,
      el('span', { class: 'grafico-barra', style: `height:${altura}%` }),
      el('span', { class: 'grafico-mes', text: nomeMes(m.mes) }),
    ]);
    const mostrar = () => {
      dica.textContent = texto;
      dica.classList.remove('oculto');
      const r = col.getBoundingClientRect();
      const pai = area.getBoundingClientRect();
      dica.style.left = `${Math.min(Math.max(r.left - pai.left + r.width / 2, 80), pai.width - 80)}px`;
    };
    const esconder = () => dica.classList.add('oculto');
    col.addEventListener('mouseenter', mostrar);
    col.addEventListener('focus', mostrar);
    col.addEventListener('mouseleave', esconder);
    col.addEventListener('blur', esconder);
    colunas.append(col);
  });
  area.append(colunas, dica);

  const tabela = el('details', { class: 'mt-16' }, [
    el('summary', { class: 'texto-peq', text: 'Ver em tabela' }),
    el('table', { class: 'tabela mt-8' }, [
      el('thead', {}, [el('tr', {}, [el('th', { text: 'Mês' }), el('th', { text: 'Vendas' }), el('th', { text: 'Receita' })])]),
      el('tbody', {}, meses.map((m) => el('tr', {}, [
        el('td', { text: m.mes.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }) }),
        el('td', { text: fmtNum(m.qtd) }),
        el('td', { text: formatarBRL(m.valor) }),
      ]))),
    ]),
  ]);
  return [area, tabela];
}

/* --------------------------------------------------------------------------
   Seções
   -------------------------------------------------------------------------- */

function desenharDinheiro(fin) {
  preencher('tiles-dinheiro', [
    tile({
      rotulo: 'Receita', valor: formatarBRL(fin.receita), destaque: true,
      extra: `${plural(fin.vendas, 'venda', 'vendas')} · ticket médio ${formatarBRL(fin.ticketMedio)}`,
      ajuda: 'Soma das compras pagas no período (pela data do pagamento), já com desconto de cupom. Não inclui compras desconsideradas nem de contas de teste.',
    }),
    tile({
      rotulo: 'Custo com professores', valor: formatarBRL(fin.custoProfessores),
      extra: 'pelas aulas dadas no período',
      ajuda: 'Remuneração devida pelas aulas realizadas no período, pela tabela de cada professor (aba Horários / Professores).',
    }),
    tile({
      rotulo: 'Resultado', valor: formatarBRL(fin.resultado),
      extra: `margem ${fmtPct(fin.margem)}`,
      ajuda: 'Receita menos o custo com professores no período. Não inclui outras despesas da escola.',
    }),
    tile({
      rotulo: 'Saldo de caixa', valor: formatarBRL(fin.caixa),
      extra: `entrou ${formatarBRL(fin.receita)} · saiu ${formatarBRL(fin.repassesPagos)}`,
      ajuda: 'Dinheiro que entrou (vendas) menos o que saiu (pagamentos lançados para os professores) no período.',
    }),
    tile({
      rotulo: 'A pagar aos professores', valor: formatarBRL(fin.aPagarTotal),
      extra: 'saldo de hoje, todas as aulas dadas',
      ajuda: 'Tudo que os professores já ganharam menos o que já foi pago a eles. É o mesmo saldo que cada um vê no painel.',
    }),
    tile({
      rotulo: 'Descontos de cupom', valor: formatarBRL(fin.descontos),
      extra: `preço cheio ${formatarBRL(fin.bruta)}`,
      ajuda: 'Quanto os cupons deixaram de cobrar nas vendas do período.',
    }),
    tile({
      rotulo: 'Reembolsos', valor: formatarBRL(fin.reembolsos.valor),
      extra: plural(fin.reembolsos.qtd, 'compra devolvida', 'compras devolvidas'),
      ajuda: 'Compras pagas que você marcou como "reembolsada" no log. Não entram na receita.',
    }),
    tile({
      rotulo: 'Desconsiderado', valor: formatarBRL(fin.desconsideradas.valor),
      extra: plural(fin.desconsideradas.qtd, 'compra de teste/outra', 'compras de teste/outras'),
      ajuda: 'Compras marcadas como teste (ou de contas de teste). Ficam fora de todos os números.',
    }),
  ]);

  preencher('grafico-meses', graficoMeses(receitaPorMes(base)));

  const linhas = fin.aPagar;
  const custo = new Map(fin.custoPorProfessor.map((c) => [c.chave, c]));
  preencher('tabela-professores', [linhas.length ? el('div', { class: 'tabela-wrap' }, [
    el('table', { class: 'tabela' }, [
      el('thead', {}, [el('tr', {}, ['Professor', 'Ganho no período', 'A pagar hoje']
        .map((t) => el('th', { text: t })))]),
      el('tbody', {}, linhas.map((x) => el('tr', {}, [
        el('td', { text: x.professor.nome }),
        el('td', {}, [
          formatarBRL(custo.get(x.professor.nome)?.valor || 0),
          el('div', { class: 'texto-min texto-cinza', text: plural(custo.get(x.professor.nome)?.qtd || 0, 'turma', 'turmas') }),
        ]),
        el('td', { class: x.saldo > 0 ? 'negrito' : '', text: formatarBRL(x.saldo) }),
      ]))),
    ]),
  ]) : el('p', { class: 'texto-peq texto-cinza', text: 'Nenhuma aula dada ainda.' })]);
}

function desenharVendas(v, fin) {
  const f = v.funil;
  preencher('tiles-vendas', [
    tile({
      rotulo: 'Aulas vendidas', valor: fmtNum(v.creditosVendidos),
      extra: `preço médio ${formatarBRL(v.precoMedioAula)} por aula`,
      ajuda: 'Créditos (aulas) das compras pagas no período e quanto cada aula saiu, em média, já com desconto.',
    }),
    tile({
      rotulo: 'Conversão do checkout', valor: fmtPct(f.conversao),
      extra: `${fmtNum(f.pagas)} pagas de ${fmtNum(f.iniciadas - f.aguardando)} iniciadas`,
      ajuda: 'Das compras iniciadas no período, quantas foram pagas. Compras iniciadas há menos de 1 hora ainda não contam.',
    }),
    tile({
      rotulo: 'Não concluídas', valor: fmtNum(f.abandonadas),
      extra: `${fmtNum(f.recusadas)} recusadas · ${fmtNum(f.canceladas)} canceladas`,
      ajuda: 'Compras que ficaram pendentes por mais de 1 hora (o aluno desistiu ou o pagamento não chegou). Veja no log, em "Compras não concluídas".',
    }),
    tile({
      rotulo: 'Vendas com cupom', valor: fmtNum(v.porCupom.reduce((t, c) => t + c.qtd, 0)),
      extra: `${formatarBRL(fin.descontos)} em descontos`,
    }),
  ]);
  preencher('vendas-plano', [barras(v.porPlano, { valor: (x) => x.valor, formatar: formatarBRL, detalhe: (x) => plural(x.qtd, 'venda', 'vendas') })]);
  preencher('vendas-metodo', [barras(v.porMetodo, { valor: (x) => x.valor, formatar: formatarBRL, detalhe: (x) => plural(x.qtd, 'venda', 'vendas') })]);
  preencher('vendas-tipo', [barras(v.porTipo, { valor: (x) => x.valor, formatar: formatarBRL, detalhe: (x) => plural(x.qtd, 'venda', 'vendas') })]);
  preencher('vendas-cupom', [barras(v.porCupom, {
    valor: (x) => x.qtd, formatar: (n) => plural(n, 'uso', 'usos'),
    detalhe: (x) => `${formatarBRL(x.valor)} de desconto`, vazioTexto: 'Nenhum cupom usado no período.',
  })]);
}

function desenharCreditos(c) {
  preencher('tiles-creditos', [
    tile({
      rotulo: 'Créditos em aberto', valor: fmtNum(c.abertos), destaque: true,
      extra: `${fmtNum(c.grupo)} em grupo · ${fmtNum(c.individual)} particular`,
      ajuda: 'Aulas que os alunos já têm e ainda podem agendar (não vencidas). Fotografia de hoje.',
    }),
    tile({
      rotulo: 'Valor a realizar', valor: formatarBRL(c.aRealizar),
      extra: c.cortesia ? `inclui ${plural(c.cortesia, 'cortesia', 'cortesias')} (sem valor)` : 'aulas pagas ainda não dadas',
      ajuda: 'Quanto os alunos pagaram pelos créditos em aberto (preço por aula de cada compra). É dinheiro recebido por aulas que a escola ainda vai dar.',
    }),
    tile({
      rotulo: 'Vencem em 7 dias', valor: fmtNum(c.vencendo7),
      extra: 'créditos perto do prazo',
      ajuda: 'Créditos em aberto que vencem nos próximos 7 dias. Os alunos com créditos parados aparecem em Alunos.',
    }),
    tile({
      rotulo: 'Vencidos sem uso', valor: fmtNum(c.vencidos.qtd),
      extra: `${formatarBRL(c.vencidos.valor)} · no período`,
      ajuda: 'Créditos que venceram no período sem o aluno agendar. O valor já foi recebido; a aula não será dada.',
    }),
  ]);
}

function linkWhatsapp(telefone) {
  const numero = String(telefone || '').replace(/\D/g, '');
  if (numero.length < 10) return null;
  const completo = numero.length <= 11 ? `55${numero}` : numero;
  return el('a', { href: `https://wa.me/${completo}`, target: '_blank', rel: 'noopener', class: 'texto-peq negrito', text: 'WhatsApp' });
}

function desenharAlunos(a) {
  preencher('tiles-alunos', [
    tile({
      rotulo: 'Alunos cadastrados', valor: fmtNum(a.total), destaque: true,
      extra: `${fmtNum(a.novos)} novos no período`,
      ajuda: 'Contas de aluno (sem contas de teste). "Novos" pela data de cadastro.',
    }),
    tile({
      rotulo: 'Compraram no período', valor: fmtNum(a.compradores),
      extra: `${fmtNum(a.novosCompradores)} pela primeira vez`,
      ajuda: 'Alunos diferentes com pelo menos uma compra paga no período.',
    }),
    tile({
      rotulo: 'Fizeram aula no período', valor: fmtNum(a.ativos),
      extra: `${fmtNum(a.comCredito)} com crédito hoje`,
      ajuda: 'Alunos com pelo menos uma aula já realizada no período.',
    }),
    tile({
      rotulo: 'Voltam a comprar', valor: fmtPct(a.recompra),
      extra: `gasto médio ${formatarBRL(a.receitaMediaPorAluno)} por aluno`,
      ajuda: 'Dos alunos que já compraram, quantos compraram 2 vezes ou mais (todo o histórico). Gasto médio: receita total ÷ alunos que compraram.',
    }),
    tile({
      rotulo: 'Nunca compraram', valor: fmtNum(a.nuncaCompraram),
      extra: 'cadastrados sem compra paga',
      ajuda: 'Criaram a conta mas não concluíram nenhuma compra. Muitos desistem no pagamento: veja "Compras não concluídas" no log.',
    }),
  ]);

  preencher('alunos-parados', [a.parados.length ? el('div', { class: 'tabela-wrap' }, [
    el('table', { class: 'tabela' }, [
      el('thead', {}, [el('tr', {}, ['Aluno', 'Créditos', 'Vence', 'Última aula', ''].map((t) => el('th', { text: t })))]),
      el('tbody', {}, a.parados.slice(0, 30).map((x) => el('tr', {}, [
        el('td', { text: x.usuario.nome }),
        el('td', { text: fmtNum(x.creditos) }),
        el('td', { text: x.venceEm ? formatarData(diaLocal(x.venceEm), { br: true }) : 'sem prazo' }),
        el('td', { text: x.ultimaAula ? formatarData(x.ultimaAula, { br: true }) : 'nunca' }),
        el('td', { class: 'col-acoes' }, [linkWhatsapp(x.usuario.telefone)]),
      ]))),
    ]),
  ]) : el('p', { class: 'texto-peq texto-cinza', text: 'Ninguém com crédito parado. 🎉' })]);

  preencher('alunos-melhores', [a.melhores.length ? el('div', { class: 'tabela-wrap' }, [
    el('table', { class: 'tabela' }, [
      el('thead', {}, [el('tr', {}, ['Aluno', 'Compras', 'Aulas dadas', 'Total gasto'].map((t) => el('th', { text: t })))]),
      el('tbody', {}, a.melhores.map((x) => el('tr', {}, [
        el('td', { text: x.usuario.nome }),
        el('td', { text: fmtNum(x.compras) }),
        el('td', { text: fmtNum(x.realizadas) }),
        el('td', { class: 'negrito', text: formatarBRL(x.receita) }),
      ]))),
    ]),
  ]) : el('p', { class: 'texto-peq texto-cinza', text: 'Nenhuma compra ainda.' })]);

  preencher('alunos-nacionalidade', [barras(a.nacionalidades.slice(0, 10), { formatar: (n) => plural(n, 'aluno', 'alunos') })]);
  preencher('alunos-idioma', [barras(a.idiomas, { formatar: (n) => plural(n, 'aluno', 'alunos') })]);
}

function desenharAulas(x) {
  const c = x.cancelamentos;
  preencher('tiles-aulas', [
    tile({
      rotulo: 'Aulas dadas', valor: fmtNum(x.realizadas), destaque: true,
      extra: `${fmtNum(x.turmasGrupo)} turmas em grupo · ${fmtNum(x.particulares)} particulares`,
      ajuda: 'Vagas de aluno em aulas que já aconteceram no período (cada aluno numa turma conta 1).',
    }),
    tile({
      rotulo: 'Ocupação das turmas', valor: fmtPct(x.ocupacao),
      extra: `${String(x.alunosPorTurma).replace('.', ',')} alunos por turma em média`,
      ajuda: 'Média de alunos por turma em grupo dada no período, dividida pela capacidade da turma.',
    }),
    tile({
      rotulo: 'Faltas', valor: fmtPct(x.taxaFalta),
      extra: `${fmtNum(x.ausentes)} faltas · ${fmtNum(x.semChamada)} sem chamada`,
      ajuda: 'Das aulas com presença registrada, quantas o aluno faltou. "Sem chamada": aulas em que o professor não marcou presença.',
    }),
    tile({
      rotulo: 'Cancelamentos', valor: fmtPct(x.taxaCancelamento),
      extra: `${fmtNum(c.aluno)} pelo aluno · ${fmtNum(c.condicoes)} pelo mar · ${fmtNum(c.escola)} pela escola`,
      ajuda: 'Aulas do período que foram canceladas, sobre todas as marcadas para o período.',
    }),
    tile({
      rotulo: 'Agendadas', valor: fmtNum(x.proximos7),
      extra: `próximos 7 dias · ${fmtNum(x.proximos30)} em 30 dias`,
      ajuda: 'Aulas confirmadas a partir de hoje (não depende do período escolhido).',
    }),
    x.justificativasPendentes ? el('a', { href: 'admin.html#justificativas', class: 'card-stat card-stat-link' }, [
      el('span', { class: 'stat-rotulo', text: 'Justificativas pendentes' }),
      el('span', { class: 'stat-valor', text: fmtNum(x.justificativasPendentes) }),
      el('span', { class: 'stat-extra', text: 'abrir para aprovar →' }),
    ]) : null,
  ]);
  const formato = { formatar: (n) => plural(n, 'aluno', 'alunos') };
  preencher('aulas-horario', [barras(x.porHorario, formato)]);
  preencher('aulas-dia', [barras(x.porDiaSemana, formato)]);
  preencher('aulas-local', [barras(x.porLocal, formato)]);
  preencher('aulas-professor', [barras(x.porProfessor, formato)]);
}

/* --------------------------------------------------------------------------
   Log de movimentações
   -------------------------------------------------------------------------- */

const ROTULO_TIPO = {
  venda: ['Entrada', 'badge-sucesso'],
  repasse: ['Saída', 'badge-perigo'],
  tentativa: ['Não paga', 'badge-neutro'],
  credito: ['Crédito', 'badge-info'],
};

function linhasDoLog() {
  const tipo = qs('#log-tipo').value;
  const busca = qs('#log-busca').value.trim().toLowerCase();
  return movimentacoes(base)
    .filter((l) => noPeriodo(diaLocal(l.quando), periodo))
    .filter((l) => {
      if (tipo === 'tudo') return true;
      if (tipo === 'dinheiro') return l.tipo === 'venda' || l.tipo === 'repasse';
      if (tipo === 'fora') return !!l.fora;
      return l.tipo === tipo;
    })
    .filter((l) => !busca || `${l.pessoa} ${l.descricao} ${l.detalhe}`.toLowerCase().includes(busca));
}

function valorDaLinha(l) {
  if (l.tipo === 'credito') {
    const n = l.creditos;
    return el('span', { class: n < 0 ? 'texto-perigo' : 'texto-sucesso', text: `${n > 0 ? '+' : '−'}${plural(Math.abs(n), 'crédito', 'créditos')}` });
  }
  if (l.tipo === 'tentativa') return el('span', { class: 'texto-cinza riscado', text: formatarBRL(l.valorTentado) });
  return el('span', { class: `negrito ${l.valor < 0 ? 'texto-perigo' : 'texto-sucesso'}`, text: `${l.valor < 0 ? '−' : '+'}${formatarBRL(Math.abs(l.valor))}` });
}

function acoesDaLinha(l) {
  const botao = (texto, onclick, classe = 'btn-claro') => el('button', { type: 'button', class: `btn ${classe} btn-peq`, text: texto, onclick });
  if (l.tipo === 'venda') {
    if (!l.fora) return botao('Desconsiderar', () => abrirDesconsiderar(l.compra));
    if (l.compra.anulada) return botao('Restaurar', () => abrirRestaurar(l.compra));
    return null; // conta de teste: desfaz em "Contas de teste"
  }
  if (l.tipo === 'credito' && l.lancamento.motivo === 'ajuste' && Number(l.lancamento.delta) > 0
      && !l.lancamento.anulaLancamentoId && l.fora !== 'anulado') {
    return botao('Anular', () => anularLancamento(l.lancamento));
  }
  if (l.tipo === 'repasse') return botao('Excluir', () => excluirRepasse(l.repasse), 'btn-fantasma');
  return null;
}

function desenharLog() {
  const linhas = linhasDoLog();
  const entradas = linhas.filter((l) => l.tipo === 'venda' && !l.fora).reduce((t, l) => t + l.valor, 0);
  const saidas = linhas.filter((l) => l.tipo === 'repasse').reduce((t, l) => t - l.valor, 0);
  qs('#log-resumo').textContent = `${plural(linhas.length, 'movimentação', 'movimentações')} · ${textoPeriodo()}`
    + (entradas || saidas ? ` · entradas ${formatarBRL(entradas)} · saídas ${formatarBRL(saidas)}` : '');

  const alvo = qs('#log-tabela');
  alvo.innerHTML = '';
  if (!linhas.length) {
    alvo.append(vazio('Nenhuma movimentação neste período.', 'recibo'));
    qs('#btn-log-mais').classList.add('oculto');
    return;
  }
  const corpo = el('tbody');
  for (const l of linhas.slice(0, logLimite)) {
    const [rotulo, classe] = ROTULO_TIPO[l.tipo];
    const anul = l.compra?.anulada;
    corpo.append(el('tr', { class: l.fora ? 'linha-fora' : '' }, [
      el('td', { class: 'nowrap', text: l.quando ? formatarData(diaLocal(l.quando), { br: true }) : '—' }),
      el('td', {}, [el('span', { class: `badge ${classe}`, text: rotulo })]),
      el('td', { text: l.pessoa }),
      el('td', {}, [
        el('div', { text: l.descricao }),
        l.detalhe ? el('div', { class: 'texto-min texto-cinza', text: l.detalhe }) : null,
      ]),
      el('td', { class: 'nowrap' }, [valorDaLinha(l)]),
      el('td', {}, [l.rotuloFora ? el('span', {
        class: 'badge badge-aviso',
        title: anul ? `${anul.observacao || ''} — por ${anul.porNome || 'admin'} em ${formatarData(diaLocal(anul.em), { br: true })}${anul.creditosRetirados ? ` · ${anul.creditosRetirados} crédito(s) retirado(s)` : ''}` : null,
        text: l.rotuloFora,
      }) : null]),
      el('td', { class: 'col-acoes' }, [acoesDaLinha(l)]),
    ]));
  }
  alvo.append(el('div', { class: 'tabela-wrap' }, [el('table', { class: 'tabela tabela-log' }, [
    el('thead', {}, [el('tr', {}, ['Data', 'Tipo', 'Quem', 'Descrição', 'Valor', 'Situação', ''].map((t) => el('th', { text: t })))]),
    corpo,
  ])]));
  const restam = linhas.length - logLimite;
  const mais = qs('#btn-log-mais');
  mais.classList.toggle('oculto', restam <= 0);
  mais.textContent = `Mostrar mais (${fmtNum(restam)})`;
}

function exportarCsv() {
  const linhas = linhasDoLog();
  const csv = paraCsv(
    ['Data', 'Tipo', 'Quem', 'Descrição', 'Detalhe', 'Valor (R$)', 'Créditos', 'Situação'],
    linhas.map((l) => [
      diaLocal(l.quando), ROTULO_TIPO[l.tipo][0], l.pessoa, l.descricao, l.detalhe,
      l.tipo === 'credito' ? '' : String(l.tipo === 'tentativa' ? 0 : l.valor).replace('.', ','),
      l.tipo === 'credito' || l.tipo === 'venda' ? l.creditos : '',
      l.rotuloFora || '',
    ]),
  );
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = el('a', { href: url, download: `movimentacoes-${periodo.de || 'inicio'}-a-${periodo.ate || hojeISO()}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* --------------------------------------------------------------------------
   Ações do log
   -------------------------------------------------------------------------- */

const lancamentosDoAluno = (alunoId) => dados.creditos.filter((l) => l.alunoId === alunoId);

/** Lote de créditos gerado pela compra (vigente, com o que ainda não foi usado). */
const loteDaCompra = (compra) => lotesVigentes(lancamentosDoAluno(compra.alunoId))
  .find((l) => l.compraId === compra.id && l.origem === 'compra');

function abrirDesconsiderar(compra) {
  const lote = loteDaCompra(compra);
  const restam = lote?.restante || 0;
  const usados = Math.max(0, (Number(compra.creditos) || 0) - restam);
  const aluno = base.porId.get(compra.alunoId);
  const corpo = el('div');
  corpo.innerHTML = `
    <p class="mb-16"><strong>${escapar(compra.nomePacote || 'Compra')}</strong> de ${escapar(aluno?.nome || 'aluno')}
      · ${escapar(formatarBRL(compra.valor))} · ${escapar(formatarData(diaLocal(compra.pagoEm), { br: true }))}</p>
    <div class="campo">
      <label>Motivo</label>
      <label class="checkbox-linha"><input type="radio" name="motivo" value="teste" checked> <span>Foi um teste</span></label>
      <label class="checkbox-linha"><input type="radio" name="motivo" value="reembolso"> <span>O dinheiro foi devolvido ao aluno (reembolso)</span></label>
      <label class="checkbox-linha"><input type="radio" name="motivo" value="outro"> <span>Outro motivo</span></label>
    </div>
    <div class="campo">
      <label for="anul-obs">Observação</label>
      <input type="text" id="anul-obs" maxlength="160" placeholder="Ex.: compra feita para testar o PIX">
    </div>
    ${restam ? `<label class="checkbox-linha mb-8"><input type="checkbox" id="anul-creditos" checked>
      <span>Retirar ${escapar(plural(restam, 'crédito não usado', 'créditos não usados'))} desta compra da conta do aluno</span></label>` : ''}
    ${usados ? `<p class="texto-min texto-cinza mb-8">${escapar(plural(usados, 'crédito desta compra já foi usado', 'créditos desta compra já foram usados'))} em aula.
      Se a aula também foi teste, cancele-a pela agenda.</p>` : ''}
    ${aluno && !aluno.contaTeste ? `<label class="checkbox-linha"><input type="checkbox" id="anul-conta">
      <span>Marcar também a conta de ${escapar(aluno.nome)} como conta de teste (tudo dela sai da análise)</span></label>` : ''}
    <p class="texto-min texto-cinza mt-16">A compra continua no log, marcada, e pode ser restaurada depois.</p>`;

  const modal = abrirModal({
    titulo: 'Desconsiderar venda',
    corpo,
    botoes: [
      { texto: 'Cancelar', classe: 'btn-claro' },
      {
        texto: 'Desconsiderar', classe: 'btn-perigo', autoFechar: false,
        onClick: async (fechar) => {
          const btn = qsa('.modal-rodape .btn-perigo').pop();
          const restaurar = botaoCarregando(btn, 'Salvando...');
          try {
            await desconsiderarCompra(compra, {
              motivo: qs('input[name="motivo"]:checked', corpo).value,
              observacao: qs('#anul-obs', corpo).value.trim(),
              retirar: !!qs('#anul-creditos', corpo)?.checked,
              contaTeste: !!qs('#anul-conta', corpo)?.checked,
            });
            fechar(true);
            toast('Venda desconsiderada. Os números foram atualizados.', 'sucesso');
            await recarregar();
          } catch (err) {
            restaurar();
            console.error('[analise] desconsiderar:', err);
            toast('Não foi possível salvar. Tente de novo.', 'erro');
          }
        },
      },
    ],
  });
  return modal;
}

async function desconsiderarCompra(compra, { motivo, observacao, retirar, contaTeste }) {
  const lote = retirar ? loteDaCompra(compra) : null;
  const retirados = lote?.restante || 0;
  const agora = new Date().toISOString();
  await atualizar('compras', compra.id, {
    anulada: {
      motivo,
      observacao: observacao || null,
      porId: usuario.id,
      porNome: usuario.nome,
      em: agora,
      creditosRetirados: retirados,
    },
    atualizadoEm: agora,
  });
  if (retirados > 0) {
    await lancarCreditoAvulso({
      alunoId: compra.alunoId,
      delta: -retirados,
      motivo: 'ajuste',
      observacao: `Compra desconsiderada (${MOTIVOS_ANULACAO[motivo].toLowerCase()})${observacao ? `: ${observacao}` : ''}`.slice(0, 160),
      tipoPacote: lote.tipo,
      loteId: lote.id,
      compraId: compra.id,
      criadoPor: usuario.id,
    });
  }
  if (contaTeste) await atualizar('usuarios', compra.alunoId, { contaTeste: true, atualizadoEm: agora });
}

function abrirRestaurar(compra) {
  const retirados = Number(compra.anulada?.creditosRetirados) || 0;
  const corpo = el('div');
  corpo.innerHTML = `
    <p>A venda <strong>${escapar(compra.nomePacote || '')}</strong> (${escapar(formatarBRL(compra.valor))}) volta a contar na análise.</p>
    ${retirados ? `<label class="checkbox-linha mt-16"><input type="checkbox" id="rest-creditos" checked>
      <span>Devolver ${escapar(plural(retirados, 'crédito retirado', 'créditos retirados'))} ao aluno, com o mesmo prazo</span></label>` : ''}`;
  abrirModal({
    titulo: 'Restaurar venda',
    corpo,
    botoes: [
      { texto: 'Cancelar', classe: 'btn-claro' },
      {
        texto: 'Restaurar', classe: 'btn-primario', autoFechar: false,
        onClick: async (fechar) => {
          const devolver = !!qs('#rest-creditos', corpo)?.checked;
          try {
            await restaurarCompra(compra, devolver);
            fechar(true);
            toast('Venda restaurada.', 'sucesso');
            await recarregar();
          } catch (err) {
            console.error('[analise] restaurar:', err);
            toast('Não foi possível salvar. Tente de novo.', 'erro');
          }
        },
      },
    ],
  });
}

async function restaurarCompra(compra, devolver) {
  const retirados = Number(compra.anulada?.creditosRetirados) || 0;
  const agora = new Date().toISOString();
  await atualizar('compras', compra.id, { anulada: null, atualizadoEm: agora });
  if (devolver && retirados > 0) {
    // Volta com as condições do lote original (tipo, prazo e restrição de dia).
    const original = todosOsLotes(lancamentosDoAluno(compra.alunoId)).find((l) => l.compraId === compra.id && l.origem === 'compra');
    await lancarCreditoAvulso({
      alunoId: compra.alunoId,
      delta: retirados,
      motivo: 'ajuste',
      observacao: 'Compra restaurada na análise: créditos devolvidos',
      nomePacote: compra.nomePacote || 'Crédito da escola',
      tipoPacote: original?.tipo || compra.tipoPacote || 'grupo',
      apenasFimDeSemana: original?.apenasFimDeSemana === true,
      expiraEm: original?.expiraEm || null,
      compraId: compra.id,
      criadoPor: usuario.id,
    });
  }
}

async function anularLancamento(lancamento) {
  const lote = lotesVigentes(lancamentosDoAluno(lancamento.alunoId)).find((l) => l.id === lancamento.id);
  const restam = lote?.restante || 0;
  const total = Number(lancamento.delta) || 0;
  if (!restam) {
    toast('Estes créditos já foram usados em aulas ou venceram — não há o que retirar.', 'aviso', 6000);
    return;
  }
  const aluno = base.porId.get(lancamento.alunoId);
  const ok = await confirmar({
    titulo: 'Anular lançamento',
    mensagem: `Retirar ${plural(restam, 'crédito', 'créditos')} de ${aluno?.nome || 'aluno'} (${lancamento.observacao || 'ajuste da escola'})?`
      + (restam < total ? ` ${plural(total - restam, 'já foi usado', 'já foram usados')} e fica.` : '')
      + ' O lançamento original continua no extrato, com a anulação logo depois.',
    textoOk: 'Anular',
    perigo: true,
  });
  if (!ok) return;
  try {
    await lancarCreditoAvulso({
      alunoId: lancamento.alunoId,
      delta: -restam,
      motivo: 'ajuste',
      observacao: `Anulação: ${lancamento.observacao || 'ajuste da escola'}`.slice(0, 160),
      tipoPacote: lote.tipo,
      loteId: lote.id,
      anulaLancamentoId: lancamento.id,
      criadoPor: usuario.id,
    });
    toast('Lançamento anulado.', 'sucesso');
    await recarregar();
  } catch (err) {
    console.error('[analise] anular:', err);
    toast('Não foi possível anular. Tente de novo.', 'erro');
  }
}

async function excluirRepasse(repasse) {
  const prof = (dados.professores || []).find((p) => p.id === repasse.professorId);
  const ok = await confirmar({
    titulo: 'Excluir pagamento ao professor',
    mensagem: `Excluir o pagamento de ${formatarBRL(repasse.valor)} a ${prof?.nome || 'professor'} em ${formatarData(repasse.data, { br: true })}? O saldo a pagar dele aumenta nesse valor.`,
    textoOk: 'Excluir',
    perigo: true,
  });
  if (!ok) return;
  try {
    await removerRepasse(repasse.id);
    toast('Pagamento excluído.', 'sucesso');
    await recarregar();
  } catch (err) {
    console.error('[analise] excluir repasse:', err);
    toast('Não foi possível excluir.', 'erro');
  }
}

/* --------------------------------------------------------------------------
   Contas de teste
   -------------------------------------------------------------------------- */

function desenharContasTeste() {
  const contas = dados.usuarios.filter((u) => u.papel === 'aluno');
  const select = qs('#teste-aluno');
  select.innerHTML = '<option value="">Escolha a conta…</option>';
  contas.filter((u) => !u.contaTeste)
    .sort((a, b) => String(a.nome).localeCompare(String(b.nome)))
    .forEach((u) => select.append(el('option', { value: u.id, text: `${u.nome} — ${u.email || ''}` })));

  const marcadas = contas.filter((u) => u.contaTeste);
  const alvo = qs('#lista-contas-teste');
  alvo.innerHTML = '';
  if (!marcadas.length) {
    alvo.append(el('p', { class: 'texto-peq texto-cinza', text: 'Nenhuma conta marcada como teste.' }));
    return;
  }
  alvo.append(el('ul', { class: 'lista-contas-teste' }, marcadas.map((u) => el('li', {}, [
    el('span', { class: 'cresce' }, [el('strong', { text: u.nome }), ` · ${u.email || ''}`]),
    el('button', {
      type: 'button', class: 'btn btn-claro btn-peq', text: 'Voltar a contar',
      onclick: () => marcarContaTeste(u, false),
    }),
  ]))));
}

async function marcarContaTeste(u, teste) {
  if (teste) {
    const ok = await confirmar({
      titulo: 'Conta de teste',
      mensagem: `Tirar da análise tudo de ${u.nome} (compras, aulas e créditos)? A conta continua funcionando normalmente; só sai dos números.`,
      textoOk: 'Marcar como teste',
    });
    if (!ok) return;
  }
  try {
    await atualizar('usuarios', u.id, { contaTeste: teste, atualizadoEm: new Date().toISOString() });
    toast(teste ? 'Conta marcada como teste.' : 'A conta volta a contar na análise.', 'sucesso');
    await recarregar();
  } catch (err) {
    console.error('[analise] conta de teste:', err);
    toast('Não foi possível salvar.', 'erro');
  }
}

/* --------------------------------------------------------------------------
   Carga e desenho
   -------------------------------------------------------------------------- */

async function carregar() {
  const [usuarios, compras, lancamentos, agendamentos, repasses, justificativas, professores, locais, config] = await Promise.all([
    listar('usuarios'),
    listar('compras'),
    listar('creditos'),
    listar('agendamentos'),
    listar('repasses'),
    listar('justificativas'),
    obterProfessores({ incluirInativos: true }),
    obterLocais({ incluirInativos: true }),
    obterConfig(),
  ]);
  dados = { usuarios, compras, creditos: lancamentos, agendamentos, repasses, justificativas, professores, locais, config };
  base = prepararBase({ ...dados, creditosTodos: lancamentos });
}

async function recarregar() {
  await carregar();
  desenhar();
}

function desenhar() {
  if (!base) return;
  const agora = new Date();
  const mapaLocais = new Map((dados.locais || []).map((l) => [l.id, l.nome]));

  const fin = financeiro(base, periodo, agora);
  const cred = creditos(base, periodo, agora);
  desenharDinheiro(fin);
  desenharVendas(vendas(base, periodo, agora), fin);
  desenharCreditos(cred);
  desenharAlunos(alunos(base, periodo, agora, cred.lotesPorAluno));
  desenharAulas(aulas(base, periodo, agora, (id) => mapaLocais.get(id) || 'A definir'));
  desenharLog();
  desenharContasTeste();

  const fora = fin.desconsideradas.qtd + fin.reembolsos.qtd;
  const aviso = qs('#aviso-fora');
  aviso.classList.toggle('oculto', !fora && !base.contasTeste.size);
  aviso.textContent = `Período: ${textoPeriodo()}. Fora dos números: ${plural(fora, 'venda desconsiderada', 'vendas desconsideradas')}`
    + `${base.contasTeste.size ? ` e ${plural(base.contasTeste.size, 'conta de teste', 'contas de teste')}` : ''}.`;
}

async function iniciar() {
  usuario = await exigirAuth(['admin']);
  montarShellPainel({ usuario, paginaAtual: 'analise', aoSair: () => sair() });

  qsa('.chip-periodo').forEach((b) => b.addEventListener('click', () => escolherPeriodo(b.dataset.periodo)));
  qs('#periodo-de').addEventListener('change', periodoPersonalizado);
  qs('#periodo-ate').addEventListener('change', periodoPersonalizado);
  qs('#log-tipo').addEventListener('change', () => { logLimite = 50; desenharLog(); });
  qs('#log-busca').addEventListener('input', () => { logLimite = 50; desenharLog(); });
  qs('#btn-log-mais').addEventListener('click', () => { logLimite += 100; desenharLog(); });
  qs('#btn-csv').addEventListener('click', exportarCsv);
  qs('#btn-marcar-teste').addEventListener('click', () => {
    const u = dados?.usuarios.find((x) => x.id === qs('#teste-aluno').value);
    if (!u) { toast('Escolha a conta.', 'aviso'); return; }
    marcarContaTeste(u, true);
  });

  try {
    await carregar();
    periodo = intervalo('30');
    qs('#periodo-de').value = periodo.de;
    qs('#periodo-ate').value = periodo.ate;
    desenhar();
    qs('#analise-carregando').classList.add('oculto');
    qs('#analise-conteudo').classList.remove('oculto');
    if (location.hash === '#log') qs('#log').scrollIntoView();
  } catch (err) {
    console.error('[analise] falha ao carregar:', err);
    qs('#analise-carregando').replaceChildren(vazio('Não foi possível carregar os dados. Recarregue a página.', 'alerta'));
  }
}

iniciar();
