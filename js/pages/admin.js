/**
 * admin.js — painel administrativo (somente papel 'admin').
 *
 * Tudo que é editado aqui grava nas coleções `professores`, `pacotes`,
 * `locais`, `avisos` e `config`. Como as telas leem esses dados por
 * precos.js, qualquer alteração propaga sozinha. A aba Alunos só cria
 * lançamentos de ajuste em `creditos` — o extrato nunca é editado.
 */

import { exigirAuth, sair } from '../auth.js';
import { listar, criar, atualizar, remover, obter, reiniciarDados } from '../store.js';
import { obterPacotes, obterLocais, obterConfig, MAX_CREDITOS_PACOTE } from '../precos.js';
import {
  listarEquipe, adicionarProfessor, removerProfessor, aulasFuturasDoProfessor, ErroEquipe,
} from '../equipe.js';
import {
  listarAvisos, criarAviso, alternarAviso, removerAviso, contarLeituras, descreverJanela,
  publicarAvisoSemAula, intervaloDeDatas,
} from '../avisos.js';
import {
  listarCupons, criarCupom, alternarCupom, removerCupom, descreverCupom, ErroCupom,
} from '../cupons.js';
import {
  listarJustificativas, aprovarJustificativa, recusarJustificativa, abrirAnexo, ErroJustificativa,
} from '../justificativas.js';
import { DEFAULTS } from '../config.js';
import { EVENTOS_ESCOLA, DESTINOS, configNotificacoes, lerListaEmails } from '../eventos-escola.js';
import { recalcularVagas } from '../agenda.js';
import { lotesVigentes, lancarCreditoAvulso, rotuloMotivo } from '../creditos.js';
import {
  qs, qsa, el, formatarBRL, formatarData, isoDeData, escapar, hojeISO, montarShellPainel,
  toast, confirmar, botaoCarregando, vazio, iconeEl, abrirModal, formatarDataExtenso,
} from '../ui.js';

let usuario = null;

/* --------------------------------------------------------------------------
   Visão geral
   -------------------------------------------------------------------------- */

async function montarEstatisticas() {
  const [usuarios, agendamentos, compras, lancamentos] = await Promise.all([
    listar('usuarios'),
    listar('agendamentos'),
    listar('compras', { status: 'pago' }),
    listar('creditos'),
  ]);

  // Contas de teste e compras desconsideradas (página Análise) ficam fora.
  const teste = new Set(usuarios.filter((u) => u.contaTeste === true).map((u) => u.id));
  const hoje = hojeISO();
  const futuras = agendamentos.filter((a) => a.status === 'confirmado' && a.data >= hoje && !teste.has(a.alunoId));
  const receita = compras
    .filter((c) => !c.anulada && !teste.has(c.alunoId))
    .reduce((t, c) => t + (Number(c.valor) || 0), 0);
  // Só créditos que ainda valem: somar todos os lançamentos contaria os vencidos.
  const porAluno = new Map();
  for (const l of lancamentos) {
    if (teste.has(l.alunoId)) continue;
    if (!porAluno.has(l.alunoId)) porAluno.set(l.alunoId, []);
    porAluno.get(l.alunoId).push(l);
  }
  const creditosAbertos = [...porAluno.values()].reduce((t, ls) => t + somaLotes(lotesVigentes(ls)), 0);

  qs('#stat-alunos').textContent = String(usuarios.filter((u) => u.papel === 'aluno' && !teste.has(u.id)).length);
  qs('#stat-aulas').textContent = String(futuras.length);
  qs('#stat-receita').textContent = formatarBRL(receita);
  qs('#stat-creditos').textContent = String(creditosAbertos);
}

/* --------------------------------------------------------------------------
   Professores
   -------------------------------------------------------------------------- */

let remuneracaoPadrao = { ...DEFAULTS.remuneracao };

async function montarProfessores() {
  const alvo = qs('#lista-professores');
  remuneracaoPadrao = (await obterConfig()).remuneracao;
  // Professores retirados não aparecem aqui; continuam só no histórico.
  const professores = await listarEquipe();

  alvo.innerHTML = '';
  if (!professores.length) {
    alvo.append(vazio('Nenhum professor no quadro.', 'prancha'));
    return;
  }

  for (const professor of professores) {
    const acoes = el('div', { class: 'flex gap-12 itens-centro quebra' }, [
      el('label', { class: 'checkbox-linha' }, [
        el('input', { type: 'checkbox', checked: professor.ativo !== false, dataset: { campo: 'ativo' } }),
        el('span', { text: 'Ativo' }),
      ]),
    ]);

    if (professor.ehAdmin) {
      acoes.append(el('span', { class: 'badge badge-laranja', text: 'Admin' }));
    } else {
      acoes.append(el('button', {
        type: 'button',
        class: 'btn btn-fantasma btn-peq texto-perigo',
        text: 'Retirar',
        onclick: () => retirarProfessor(professor),
      }));
    }

    alvo.append(el('div', { class: 'linha-editavel prof', dataset: { id: professor.id } }, [
      el('div', { class: 'campo' }, [
        el('label', { text: 'Nome do professor' }),
        el('input', { type: 'text', value: professor.nome, dataset: { campo: 'nome' } }),
        professor.email ? el('span', { class: 'dica', text: professor.email }) : null,
      ]),
      el('div', { class: 'campo' }, [
        el('label', { text: 'Ordem na grade' }),
        el('input', { type: 'number', min: '1', value: String(professor.ordem ?? 1), dataset: { campo: 'ordem' } }),
      ]),
      el('div', { class: 'campo' }, [
        el('label', { text: 'R$ por aluno (grupo)' }),
        el('input', {
          type: 'number', min: '0', step: '0.01', placeholder: `padrão ${remuneracaoPadrao.porAlunoGrupo}`,
          value: professor.remuneracao?.porAlunoGrupo ?? '', dataset: { campo: 'remGrupo' },
        }),
      ]),
      el('div', { class: 'campo' }, [
        el('label', { text: 'R$ por particular' }),
        el('input', {
          type: 'number', min: '0', step: '0.01', placeholder: `padrão ${remuneracaoPadrao.porAulaParticular}`,
          value: professor.remuneracao?.porAulaParticular ?? '', dataset: { campo: 'remParticular' },
        }),
      ]),
      acoes,
    ]));
  }
}

async function adicionarProfessorUI(ev) {
  ev.preventDefault();
  const btn = qs('#btn-adicionar-professor');
  const nome = qs('#novo-prof-nome').value;
  const email = qs('#novo-prof-email').value;
  const senha = qs('#novo-prof-senha').value;

  const restaurar = botaoCarregando(btn, 'Cadastrando...');
  try {
    const professor = await adicionarProfessor({ nome, email, senha });
    qs('#form-professor').reset();
    toast(`${professor.nome} entrou no quadro de professores.`, 'sucesso', 4500);
    await Promise.all([montarProfessores(), montarEstatisticas()]);
  } catch (err) {
    toast(err instanceof ErroEquipe ? err.message : 'Não foi possível adicionar o professor.', 'erro', 6000);
    // Validação (e-mail repetido, senha curta) já virou mensagem na tela;
    // no console só vale registrar o que for inesperado.
    if (!(err instanceof ErroEquipe)) console.error('[admin] erro ao adicionar professor:', err);
  } finally {
    restaurar();
  }
}

async function retirarProfessor(professor) {
  // Mostra o impacto antes de confirmar: quantas aulas serão canceladas.
  const futuras = await aulasFuturasDoProfessor(professor.id);
  const impacto = futuras.length
    ? `${futuras.length} ${futuras.length === 1 ? 'aula futura será passada' : 'aulas futuras serão passadas'} para outro professor do mesmo horário (sem vaga, é cancelada com o crédito devolvido).`
    : 'Ele não tem aulas futuras marcadas.';

  const confirmou = await confirmar({
    titulo: `Retirar ${professor.nome}?`,
    mensagem: `${professor.nome} perde o acesso ao sistema e sai da grade de agendamento. ${impacto} O histórico de aulas já dadas é preservado.`,
    textoOk: 'Retirar professor',
    perigo: true,
  });
  if (!confirmou) return;

  try {
    const { aulasCanceladas, aulasRealocadas } = await removerProfessor(professor.id);
    const partes = [];
    if (aulasRealocadas) partes.push(`${aulasRealocadas} aula(s) passaram para outros professores`);
    if (aulasCanceladas) partes.push(`${aulasCanceladas} cancelada(s) com estorno`);
    toast(`${professor.nome} saiu do quadro.${partes.length ? ` ${partes.join('; ')}.` : ''}`, 'sucesso', 6000);
    await Promise.all([montarProfessores(), montarEstatisticas()]);
  } catch (err) {
    toast(err instanceof ErroEquipe ? err.message : 'Não foi possível retirar o professor.', 'erro', 6000);
    if (!(err instanceof ErroEquipe)) console.error('[admin] erro ao retirar professor:', err);
  }
}

async function salvarProfessores(btn) {
  const restaurar = botaoCarregando(btn, 'Salvando...');
  try {
    for (const linha of qsa('#lista-professores .linha-editavel')) {
      const id = linha.dataset.id;
      const nome = qs('[data-campo="nome"]', linha).value.trim();
      const ordem = Number(qs('[data-campo="ordem"]', linha).value) || 1;
      const ativo = qs('[data-campo="ativo"]', linha).checked;

      if (!nome) {
        toast('O nome do professor não pode ficar vazio.', 'erro');
        restaurar();
        return;
      }

      // Remuneração própria: campo em branco volta ao padrão da escola.
      const numeroOuNulo = (v) => (String(v).trim() === '' ? null : Math.max(0, Number(v)));
      const remGrupo = numeroOuNulo(qs('[data-campo="remGrupo"]', linha).value);
      const remParticular = numeroOuNulo(qs('[data-campo="remParticular"]', linha).value);
      const remuneracao = {};
      if (remGrupo !== null) remuneracao.porAlunoGrupo = remGrupo;
      if (remParticular !== null) remuneracao.porAulaParticular = remParticular;

      await atualizar('professores', id, { nome, ordem, ativo, remuneracao });

      // Mantém o nome do usuário em sincronia com o do professor.
      // Se o usuário correspondente não existir (dado inconsistente), o
      // professor já foi salvo — não vale abortar o restante por isso.
      const professor = await obter('professores', id);
      if (professor?.usuarioId) {
        try {
          await atualizar('usuarios', professor.usuarioId, { nome });
        } catch (err) {
          console.warn(`[admin] não foi possível sincronizar o nome do usuário ${professor.usuarioId}:`, err);
        }
      }
    }
    toast('Professores atualizados.', 'sucesso');
    await montarProfessores();
  } catch (err) {
    console.error('[admin] erro ao salvar professores:', err);
    toast('Não foi possível salvar os professores.', 'erro');
  } finally {
    restaurar();
  }
}

/* --------------------------------------------------------------------------
   Alunos e ajuste de créditos
   -------------------------------------------------------------------------- */

let alunos = [];
let lancamentosPorAluno = new Map();
let alunoSelecionado = null;

const somaLotes = (lotes) => lotes.reduce((t, l) => t + l.restante, 0);
const saldoDe = (alunoId) => somaLotes(lotesVigentes(lancamentosPorAluno.get(alunoId) || []));
const textoCreditos = (n) => `${n} ${Math.abs(n) === 1 ? 'crédito' : 'créditos'}`;

/** Lê alunos e lançamentos uma vez só; o saldo de cada um sai daqui. */
async function carregarAlunos() {
  const [usuarios, lancamentos] = await Promise.all([listar('usuarios'), listar('creditos')]);

  alunos = usuarios
    .filter((u) => u.papel === 'aluno')
    .sort((a, b) => String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR'));

  lancamentosPorAluno = new Map();
  for (const lancamento of lancamentos) {
    if (!lancamentosPorAluno.has(lancamento.alunoId)) lancamentosPorAluno.set(lancamento.alunoId, []);
    lancamentosPorAluno.get(lancamento.alunoId).push(lancamento);
  }

  if (alunoSelecionado) alunoSelecionado = alunos.find((a) => a.id === alunoSelecionado.id) || null;
}

function renderizarAlunos() {
  const alvo = qs('#lista-alunos');
  const termo = qs('#busca-aluno').value.trim().toLowerCase();
  const filtrados = alunos.filter((a) => !termo
    || String(a.nome || '').toLowerCase().includes(termo)
    || String(a.email || '').toLowerCase().includes(termo));

  alvo.innerHTML = '';
  if (!filtrados.length) {
    alvo.append(vazio(termo ? 'Nenhum aluno encontrado.' : 'Nenhum aluno cadastrado ainda.', 'grupo'));
    return;
  }

  for (const aluno of filtrados) {
    const saldo = saldoDe(aluno.id);
    alvo.append(el('div', { class: 'mini-pacote' }, [
      el('div', {}, [
        el('div', { class: 'negrito texto-peq', text: aluno.nome || '(sem nome)' }),
        el('div', { class: 'texto-min texto-cinza', text: aluno.email || '' }),
      ]),
      el('div', { class: 'flex gap-8 itens-centro' }, [
        el('span', { class: `badge ${saldo > 0 ? 'badge-sucesso' : 'badge-neutro'}`, text: textoCreditos(saldo) }),
        el('button', {
          type: 'button',
          class: `btn ${aluno.id === alunoSelecionado?.id ? 'btn-primario' : 'btn-claro'} btn-peq`,
          text: 'Gerenciar',
          onclick: () => selecionarAluno(aluno.id),
        }),
      ]),
    ]));
  }
}

function renderizarDetalheAluno() {
  const alvo = qs('#aluno-detalhe');
  const form = qs('#form-ajuste');
  alvo.innerHTML = '';

  if (!alunoSelecionado) {
    qs('#aluno-titulo').textContent = 'Créditos do aluno';
    form.classList.add('oculto');
    alvo.append(vazio('Escolha um aluno na lista para ver e ajustar os créditos.', 'creditos'));
    return;
  }

  const lancamentos = lancamentosPorAluno.get(alunoSelecionado.id) || [];
  const lotes = lotesVigentes(lancamentos);

  qs('#aluno-titulo').textContent = alunoSelecionado.nome || 'Aluno';
  form.classList.remove('oculto');

  alvo.append(el('p', { class: 'mb-16' }, [
    'Saldo disponível: ',
    el('strong', { text: textoCreditos(somaLotes(lotes)) }),
  ]));

  if (lotes.length) {
    alvo.append(el('h4', { class: 'mb-8', text: 'Créditos em aberto' }));
    for (const lote of lotes) {
      const condicoes = [
        lote.tipo === 'individual' ? 'Particular' : 'Grupo',
        lote.expiraEm ? `vence em ${formatarData(isoDeData(new Date(lote.expiraEm)))}` : 'sem prazo',
        lote.apenasFimDeSemana ? 'só sábado e domingo' : null,
      ].filter(Boolean).join(' · ');

      alvo.append(el('div', { class: 'mini-pacote' }, [
        el('div', {}, [
          el('div', { class: 'negrito texto-peq', text: lote.nomePacote || 'Crédito avulso' }),
          el('div', { class: 'texto-min texto-cinza', text: condicoes }),
        ]),
        el('span', { class: 'negrito', text: String(lote.restante) }),
      ]));
    }
  }

  const recentes = [...lancamentos]
    .sort((a, b) => String(b.criadoEm).localeCompare(String(a.criadoEm)))
    .slice(0, 10);

  alvo.append(el('h4', { class: 'mt-24 mb-8', text: 'Últimas movimentações' }));
  if (!recentes.length) {
    alvo.append(el('p', { class: 'texto-peq texto-cinza', text: 'Nenhuma movimentação ainda.' }));
    return;
  }
  for (const lancamento of recentes) {
    const delta = Number(lancamento.delta) || 0;
    alvo.append(el('div', { class: 'mini-pacote' }, [
      el('div', {}, [
        el('div', { class: 'texto-peq', text: rotuloMotivo(lancamento.motivo) }),
        el('div', {
          class: 'texto-min texto-cinza',
          text: [
            formatarData(String(lancamento.criadoEm).slice(0, 10)),
            lancamento.observacao || lancamento.nomePacote,
          ].filter(Boolean).join(' · '),
        }),
      ]),
      el('span', { class: delta > 0 ? 'negrito texto-sucesso' : 'negrito', text: `${delta > 0 ? '+' : ''}${delta}` }),
    ]));
  }
}

function selecionarAluno(id) {
  alunoSelecionado = alunos.find((a) => a.id === id) || null;
  renderizarAlunos();
  renderizarDetalheAluno();
  qs('#card-aluno').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** Fim do dia, `dias` dias a partir de hoje — mesma regra da compra. */
function fimDoPrazo(dias) {
  if (!dias) return null;
  const limite = new Date();
  limite.setDate(limite.getDate() + dias);
  limite.setHours(23, 59, 59, 999);
  return limite.toISOString();
}

async function lancarAjuste(ev) {
  ev.preventDefault();
  if (!alunoSelecionado) return;

  const retirar = qs('#ajuste-operacao').value === 'retirar';
  const quantidade = Number(qs('#ajuste-quantidade').value);
  const motivo = qs('#ajuste-motivo').value.trim();
  const validadeDias = Number(qs('#ajuste-validade').value) || null;
  const tipo = qs('#ajuste-tipo').value === 'individual' ? 'individual' : 'grupo';
  const nomeTipo = tipo === 'individual' ? 'particular' : 'em grupo';
  // Retirada sai só de créditos do tipo escolhido.
  const saldo = somaLotes(lotesVigentes(lancamentosPorAluno.get(alunoSelecionado.id) || [], new Date(), tipo));

  if (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 50) {
    toast('A quantidade precisa ser um número inteiro de 1 a 50.', 'erro');
    return;
  }
  if (motivo.length < 3) {
    toast('Escreva o motivo do ajuste. Ele aparece no extrato do aluno.', 'aviso');
    return;
  }
  // Um débito maior que o saldo ficaria "pendurado" e comeria a próxima
  // compra do aluno, já que o saldo é a soma de todos os lançamentos.
  if (retirar && quantidade > saldo) {
    toast(`${alunoSelecionado.nome} tem só ${textoCreditos(saldo)} de aula ${nomeTipo} disponível(is) para retirar.`, 'erro', 5000);
    return;
  }

  const confirmou = await confirmar({
    titulo: retirar ? 'Retirar créditos' : 'Adicionar créditos',
    mensagem: `${retirar ? 'Retirar' : 'Adicionar'} ${textoCreditos(quantidade)} de aula ${nomeTipo} ${retirar ? 'de' : 'para'} ${alunoSelecionado.nome}? Motivo: "${motivo}". O lançamento fica no extrato e não pode ser apagado.`,
    textoOk: retirar ? 'Retirar' : 'Adicionar',
    perigo: retirar,
  });
  if (!confirmou) return;

  const dados = {
    alunoId: alunoSelecionado.id,
    delta: retirar ? -quantidade : quantidade,
    motivo: 'ajuste',
    observacao: motivo,
    criadoPor: usuario.id,
    // Na retirada, o tipo diz de quais créditos o débito sai.
    tipoPacote: tipo,
  };
  if (!retirar) {
    // Uma entrada vira um lote próprio, com tipo, prazo e restrição de dia.
    Object.assign(dados, {
      nomePacote: 'Crédito da escola',
      apenasFimDeSemana: qs('#ajuste-fds').checked,
      expiraEm: fimDoPrazo(validadeDias),
    });
  }

  const btn = qs('#btn-ajustar');
  const restaurar = botaoCarregando(btn, 'Lançando...');
  try {
    await lancarCreditoAvulso(dados);
    toast(`Ajuste lançado: ${retirar ? '-' : '+'}${textoCreditos(quantidade)} para ${alunoSelecionado.nome}.`, 'sucesso', 4500);
    qs('#ajuste-quantidade').value = '1';
    qs('#ajuste-motivo').value = '';
    await carregarAlunos();
    renderizarAlunos();
    renderizarDetalheAluno();
    await montarEstatisticas();
  } catch (err) {
    console.error('[admin] erro ao lançar ajuste:', err);
    toast('Não foi possível lançar o ajuste.', 'erro');
  } finally {
    restaurar();
  }
}

async function montarAlunos() {
  await carregarAlunos();
  renderizarAlunos();
  renderizarDetalheAluno();
}

/* --------------------------------------------------------------------------
   Preços
   -------------------------------------------------------------------------- */

async function montarPrecos() {
  const alvo = qs('#lista-precos');
  const pacotes = await obterPacotes({ incluirInativos: true });

  alvo.innerHTML = '';
  for (const pacote of pacotes) {
    alvo.append(el('div', { class: 'linha-editavel precos', dataset: { id: pacote.id } }, [
      el('div', { class: 'campo' }, [
        el('label', { text: 'Nome do plano' }),
        el('input', { type: 'text', value: pacote.nome, dataset: { campo: 'nome' } }),
      ]),
      el('div', { class: 'campo' }, [
        el('label', { text: 'Preço (R$)' }),
        el('input', {
          type: 'number', min: '0', step: '10',
          value: String(pacote.preco), dataset: { campo: 'preco' },
        }),
      ]),
      el('div', { class: 'campo' }, [
        el('label', { text: 'Créditos' }),
        el('input', {
          type: 'number', min: '1', max: String(MAX_CREDITOS_PACOTE), step: '1',
          value: String(pacote.creditos), dataset: { campo: 'creditos' },
        }),
      ]),
      el('div', { class: 'flex-col gap-4' }, [
        el('label', { class: 'checkbox-linha' }, [
          el('input', { type: 'checkbox', checked: pacote.destaque === true, dataset: { campo: 'destaque' } }),
          el('span', { text: 'Destaque' }),
        ]),
        el('label', { class: 'checkbox-linha' }, [
          el('input', { type: 'checkbox', checked: pacote.ativo !== false, dataset: { campo: 'ativo' } }),
          el('span', { text: 'Ativo' }),
        ]),
      ]),
    ]));
  }
}

async function salvarPrecos(btn) {
  const restaurar = botaoCarregando(btn, 'Salvando...');
  try {
    for (const linha of qsa('#lista-precos .linha-editavel')) {
      const id = linha.dataset.id;
      const nome = qs('[data-campo="nome"]', linha).value.trim();
      const preco = Number(qs('[data-campo="preco"]', linha).value);
      const creditos = Number(qs('[data-campo="creditos"]', linha).value);

      if (!nome || !Number.isFinite(preco) || preco < 0 || !Number.isInteger(creditos) || creditos < 1) {
        toast(`Confira os dados do plano "${nome || id}". Preço e créditos precisam ser válidos.`, 'erro', 5000);
        restaurar();
        return;
      }
      // Erro comum: o preço digitado também no campo de créditos (ex.: 1300 créditos).
      if (creditos > MAX_CREDITOS_PACOTE) {
        qs('[data-campo="creditos"]', linha).closest('.campo')?.classList.add('erro');
        toast(`O plano "${nome}" está com ${creditos} créditos. O máximo é ${MAX_CREDITOS_PACOTE} — confira se o preço não foi digitado no campo de créditos.`, 'erro', 8000);
        restaurar();
        return;
      }

      await atualizar('pacotes', id, {
        nome,
        preco,
        creditos,
        destaque: qs('[data-campo="destaque"]', linha).checked,
        ativo: qs('[data-campo="ativo"]', linha).checked,
      });
    }
    toast('Preços atualizados. A página inicial já mostra os novos valores.', 'sucesso', 4500);
    await montarPrecos();
  } catch (err) {
    console.error('[admin] erro ao salvar preços:', err);
    toast('Não foi possível salvar os preços.', 'erro');
  } finally {
    restaurar();
  }
}

/* --------------------------------------------------------------------------
   Locais
   -------------------------------------------------------------------------- */

async function montarLocais() {
  const [locais, config] = await Promise.all([
    obterLocais({ incluirInativos: true }),
    obterConfig(),
  ]);

  const alvo = qs('#lista-locais');
  alvo.innerHTML = '';

  for (const local of locais) {
    alvo.append(el('div', { class: 'linha-editavel', dataset: { id: local.id } }, [
      el('div', { class: 'campo' }, [
        el('label', { text: 'Nome' }),
        el('input', { type: 'text', value: local.nome, dataset: { campo: 'nome' } }),
      ]),
      el('div', { class: 'campo' }, [
        el('label', { text: 'Ponto de encontro' }),
        el('input', { type: 'text', value: local.descricao || '', dataset: { campo: 'descricao' } }),
      ]),
      el('div', { class: 'flex gap-12 itens-centro' }, [
        el('label', { class: 'checkbox-linha' }, [
          el('input', { type: 'checkbox', checked: local.ativo !== false, dataset: { campo: 'ativo' } }),
          el('span', { text: 'Ativo' }),
        ]),
        el('button', {
          class: 'btn btn-fantasma btn-peq',
          text: 'Excluir',
          type: 'button',
          onclick: () => excluirLocal(local),
        }),
      ]),
    ]));
  }

  // Seletor de local padrão
  const select = qs('#local-padrao');
  select.innerHTML = '';
  for (const local of locais.filter((l) => l.ativo !== false)) {
    select.append(el('option', {
      value: local.id,
      text: local.nome,
      selected: local.id === config.localPadraoId,
    }));
  }
}

async function excluirLocal(local) {
  const confirmou = await confirmar({
    titulo: 'Excluir local',
    mensagem: `Excluir "${local.nome}"? As aulas já marcadas neste local continuam registradas, mas ele deixa de aparecer nas opções.`,
    textoOk: 'Excluir',
    perigo: true,
  });
  if (!confirmou) return;

  try {
    await remover('locais', local.id);
    toast('Local excluído.', 'sucesso');
    await montarLocais();
  } catch (err) {
    console.error('[admin] erro ao excluir local:', err);
    toast('Não foi possível excluir o local.', 'erro');
  }
}

async function adicionarLocal(ev) {
  ev.preventDefault();
  const nome = qs('#novo-local-nome').value.trim();
  const descricao = qs('#novo-local-desc').value.trim();

  if (!nome) {
    toast('Informe o nome do local.', 'aviso');
    return;
  }

  try {
    await criar('locais', { nome, descricao, ativo: true });
    qs('#novo-local-nome').value = '';
    qs('#novo-local-desc').value = '';
    toast('Local adicionado.', 'sucesso');
    await montarLocais();
  } catch (err) {
    console.error('[admin] erro ao adicionar local:', err);
    toast('Não foi possível adicionar o local.', 'erro');
  }
}

async function salvarLocais(btn) {
  const restaurar = botaoCarregando(btn, 'Salvando...');
  try {
    for (const linha of qsa('#lista-locais .linha-editavel')) {
      const nome = qs('[data-campo="nome"]', linha).value.trim();
      if (!nome) {
        toast('O nome do local não pode ficar vazio.', 'erro');
        restaurar();
        return;
      }
      await atualizar('locais', linha.dataset.id, {
        nome,
        descricao: qs('[data-campo="descricao"]', linha).value.trim(),
        ativo: qs('[data-campo="ativo"]', linha).checked,
      });
    }

    await salvarConfig({ localPadraoId: qs('#local-padrao').value });
    toast('Locais atualizados.', 'sucesso');
    await montarLocais();
  } catch (err) {
    console.error('[admin] erro ao salvar locais:', err);
    toast('Não foi possível salvar os locais.', 'erro');
  } finally {
    restaurar();
  }
}

/* --------------------------------------------------------------------------
   Avisos
   -------------------------------------------------------------------------- */

const ICONES_AVISO = { info: 'info', aviso: 'alerta', urgente: 'urgente' };

async function montarAvisos() {
  const alvo = qs('#lista-avisos');
  const avisos = await listarAvisos();

  alvo.innerHTML = '';
  if (!avisos.length) {
    alvo.append(vazio('Nenhum aviso publicado ainda.', 'megafone'));
    return;
  }

  for (const aviso of avisos) {
    const leituras = await contarLeituras(aviso.id);

    const card = el('div', { class: 'card mb-16', style: 'box-shadow:none' }, [
      el('div', { class: 'flex entre itens-centro gap-8 mb-8' }, [
        el('h4', { class: `com-icone aviso-${aviso.tipo}` }, [iconeEl(ICONES_AVISO[aviso.tipo] || 'info'), aviso.titulo]),
        el('span', {
          class: `badge ${aviso.vigente ? 'badge-sucesso' : 'badge-neutro'}`,
          text: aviso.vigente ? 'No ar' : 'Inativo',
        }),
      ]),
      el('p', { class: 'texto-peq texto-cinza', text: aviso.mensagem }),
      aviso.datasSemAula?.length
        ? el('p', { class: 'texto-min texto-perigo mt-8', text: `Sem aulas em ${aviso.datasSemAula.map(formatarData).join(', ')} (agendamento bloqueado). Excluir o aviso libera as datas.` })
        : null,
      el('p', {
        class: 'texto-min texto-cinza mt-8',
        text: `${descreverJanela(aviso)} · ${leituras} ${leituras === 1 ? 'aluno confirmou' : 'alunos confirmaram'} a leitura`,
      }),
    ]);

    card.append(el('div', { class: 'flex gap-8 mt-8' }, [
      el('button', {
        class: 'btn btn-claro btn-peq',
        type: 'button',
        text: aviso.ativo === false ? 'Reativar' : 'Desativar',
        onclick: async () => {
          await alternarAviso(aviso.id, aviso.ativo === false);
          toast(aviso.ativo === false ? 'Aviso reativado.' : 'Aviso desativado.', 'sucesso');
          await montarAvisos();
        },
      }),
      el('button', {
        class: 'btn btn-fantasma btn-peq',
        type: 'button',
        text: 'Excluir',
        onclick: async () => {
          const confirmou = await confirmar({
            titulo: 'Excluir aviso',
            mensagem: `Excluir o aviso "${aviso.titulo}"?`,
            textoOk: 'Excluir',
            perigo: true,
          });
          if (!confirmou) return;
          await removerAviso(aviso.id);
          toast('Aviso excluído.', 'sucesso');
          await montarAvisos();
        },
      }),
    ]));

    alvo.append(card);
  }
}

async function publicarAviso(ev) {
  ev.preventDefault();

  const titulo = qs('#aviso-titulo').value.trim();
  const mensagem = qs('#aviso-mensagem').value.trim();
  const tipo = qs('#aviso-tipo').value;
  const inicio = qs('#aviso-inicio').value;
  const fim = qs('#aviso-fim').value;

  if (!titulo || !mensagem) {
    toast('Preencha o título e a mensagem do aviso.', 'aviso');
    return;
  }
  if (inicio && fim && fim < inicio) {
    toast('A data final não pode ser anterior à inicial.', 'erro');
    return;
  }

  // "Não haverá aulas": datas bloqueadas + aulas canceladas com estorno.
  const semAula = qs('#aviso-sem-aula').checked;
  const datas = semAula ? intervaloDeDatas(qs('#sem-aula-de').value, qs('#sem-aula-ate').value) : [];
  if (semAula && !datas.length) {
    toast('Informe a data em que não haverá aulas.', 'aviso');
    return;
  }
  if (semAula && datas[0] < hojeISO()) {
    toast('A data sem aulas não pode estar no passado.', 'erro');
    return;
  }

  if (semAula) {
    const afetadas = (await listar('agendamentos', { status: 'confirmado' })).filter((a) => datas.includes(a.data));
    const confirmou = await confirmar({
      titulo: 'Cancelar as aulas dessas datas?',
      mensagem: `Não haverá aulas em ${datas.map(formatarData).join(', ')}. ${afetadas.length} ${afetadas.length === 1 ? 'aula marcada será cancelada' : 'aulas marcadas serão canceladas'} com o crédito devolvido, e cada aluno receberá mensagem para reagendar.`,
      textoOk: 'Publicar e cancelar',
      perigo: true,
    });
    if (!confirmou) return;
  }

  const btn = qs('#form-aviso button[type=submit]');
  const restaurar = botaoCarregando(btn, semAula ? 'Cancelando aulas...' : 'Publicando...');
  try {
    const aviso = await criarAviso({
      titulo,
      mensagem,
      tipo: semAula && tipo === 'info' ? 'urgente' : tipo,
      // Fim do dia, para o aviso valer durante toda a data escolhida.
      inicioEm: inicio ? new Date(`${inicio}T00:00:00`).toISOString() : null,
      // Sem data final, o aviso de "sem aula" some depois do último dia bloqueado.
      fimEm: fim ? new Date(`${fim}T23:59:59`).toISOString()
        : (semAula ? new Date(`${datas[datas.length - 1]}T23:59:59`).toISOString() : null),
      criadoPor: usuario.id,
      datasSemAula: datas,
    });

    if (semAula) {
      const r = await publicarAvisoSemAula({ aviso, datas, admin: usuario });
      toast(`Aviso publicado. ${r.canceladas} aula(s) cancelada(s), ${r.alunos} aluno(s) avisado(s)${r.falhas ? ` — ${r.falhas} falha(s), confira a aba Turmas` : ''}.`, r.falhas ? 'aviso' : 'sucesso', 8000);
    } else {
      toast('Aviso publicado! Os alunos verão no próximo acesso.', 'sucesso', 4500);
    }

    qs('#form-aviso').reset();
    qs('#campos-sem-aula').classList.add('oculto');
    await Promise.all([montarAvisos(), montarEstatisticas()]);
  } catch (err) {
    console.error('[admin] erro ao publicar aviso:', err);
    toast(err.message || 'Não foi possível publicar o aviso.', 'erro');
  } finally {
    restaurar();
  }
}

/* --------------------------------------------------------------------------
   Horários e configuração
   -------------------------------------------------------------------------- */

let horariosEditaveis = [];

function renderizarHorarios() {
  const alvo = qs('#lista-horarios');
  alvo.innerHTML = '';

  if (!horariosEditaveis.length) {
    alvo.append(el('span', { class: 'texto-peq texto-cinza', text: 'Nenhum horário configurado.' }));
    return;
  }

  for (const horario of horariosEditaveis) {
    alvo.append(el('span', { class: 'badge badge-laranja', style: 'padding:8px 12px' }, [
      el('span', { text: horario }),
      el('button', {
        type: 'button',
        style: 'background:none;border:none;color:inherit;font-size:1rem;padding:0 0 0 6px',
        'aria-label': `Remover horário ${horario}`,
        text: '✕',
        onclick: () => {
          horariosEditaveis = horariosEditaveis.filter((h) => h !== horario);
          renderizarHorarios();
        },
      }),
    ]));
  }
}

async function montarHorarios() {
  const config = await obterConfig();
  horariosEditaveis = [...config.horarios];
  renderizarHorarios();

  qs('#cfg-capacidade').value = String(config.capacidadeGrupo);
  qs('#cfg-duracao').value = String(config.duracaoMin);
  qs('#cfg-cancelamento').value = String(config.horasMinimasCancelamento);
  qs('#cfg-rem-grupo').value = String(config.remuneracao.porAlunoGrupo);
  qs('#cfg-rem-particular').value = String(config.remuneracao.porAulaParticular);
  qs('#cfg-rem-ausentes').checked = config.remuneracao.contarAusentes !== false;
  qs('#cfg-grupo-whatsapp').value = config.grupoWhatsapp || '';
  qs('#cfg-validade-declaracao').value = String(config.validadeDeclaracaoMeses);
}

/** Grava campos no documento `config/app`, criando-o se ainda não existir. */
async function salvarConfig(campos) {
  const existente = await obter('config', 'app');
  const dados = { ...campos, atualizadoEm: new Date().toISOString() };

  if (existente) await atualizar('config', 'app', dados);
  else await criar('config', { id: 'app', ...dados });
}

async function salvarHorarios(btn) {
  const capacidade = Number(qs('#cfg-capacidade').value);
  const duracao = Number(qs('#cfg-duracao').value);
  const cancelamento = Number(qs('#cfg-cancelamento').value);

  if (!horariosEditaveis.length) {
    toast('Configure pelo menos um horário de aula.', 'erro');
    return;
  }
  if (!Number.isFinite(capacidade) || capacidade < 1) {
    toast('A capacidade precisa ser de pelo menos 1 aluno.', 'erro');
    return;
  }
  if (!Number.isFinite(duracao) || duracao < 30) {
    toast('A duração precisa ser de pelo menos 30 minutos.', 'erro');
    return;
  }

  const restaurar = botaoCarregando(btn, 'Salvando...');
  try {
    await salvarConfig({
      horarios: [...horariosEditaveis].sort(),
      capacidadeGrupo: capacidade,
      duracaoMin: duracao,
      horasMinimasCancelamento: Number.isFinite(cancelamento) ? cancelamento : 12,
      remuneracao: {
        porAlunoGrupo: Math.max(0, Number(qs('#cfg-rem-grupo').value) || 0),
        porAulaParticular: Math.max(0, Number(qs('#cfg-rem-particular').value) || 0),
        contarAusentes: qs('#cfg-rem-ausentes').checked,
      },
      grupoWhatsapp: qs('#cfg-grupo-whatsapp').value.trim(),
      validadeDeclaracaoMeses: Math.min(24, Math.max(1, Number(qs('#cfg-validade-declaracao').value) || 6)),
    });
    toast('Configurações salvas.', 'sucesso');
    await montarHorarios();
  } catch (err) {
    console.error('[admin] erro ao salvar configurações:', err);
    toast('Não foi possível salvar as configurações.', 'erro');
  } finally {
    restaurar();
  }
}

async function recalcularVagasUI(btn) {
  const restaurar = botaoCarregando(btn, 'Recontando...');
  try {
    const { turmas, corrigidas } = await recalcularVagas();
    toast(
      corrigidas
        ? `Lotação recontada: ${corrigidas} de ${turmas} turma(s) futura(s) corrigida(s).`
        : `Tudo certo: as ${turmas} turma(s) futura(s) já estavam com a lotação correta.`,
      'sucesso',
      6000,
    );
  } catch (err) {
    console.error('[admin] erro ao recalcular vagas:', err);
    toast('Não foi possível recalcular as vagas. Confira se as regras novas do Firestore foram publicadas.', 'erro', 7000);
  } finally {
    restaurar();
  }
}

async function reiniciarDemo() {
  const confirmou = await confirmar({
    titulo: 'Reiniciar dados de demonstração',
    mensagem: 'Todos os cadastros, agendamentos e compras feitos neste navegador serão apagados e substituídos pelos dados de exemplo. Esta ação não pode ser desfeita.',
    textoOk: 'Sim, reiniciar',
    perigo: true,
  });
  if (!confirmou) return;

  try {
    await reiniciarDados();
    toast('Dados reiniciados. Recarregando...', 'sucesso', 1500);
    setTimeout(() => location.reload(), 1200);
  } catch (err) {
    console.error('[admin] erro ao reiniciar:', err);
    toast('Não foi possível reiniciar os dados.', 'erro');
  }
}

/* --------------------------------------------------------------------------
   Cupons de desconto
   -------------------------------------------------------------------------- */

async function montarCupons() {
  // Planos que o cupom pode limitar.
  const pacotes = await obterPacotes({ incluirInativos: false });
  qs('#cupom-pacotes').innerHTML = '';
  for (const p of pacotes) {
    qs('#cupom-pacotes').append(el('label', { class: 'checkbox-linha chip-check' }, [
      el('input', { type: 'checkbox', value: p.id }),
      el('span', { text: p.nome }),
    ]));
  }

  const alvo = qs('#lista-cupons');
  const cupons = await listarCupons();
  alvo.innerHTML = '';
  if (!cupons.length) {
    alvo.append(vazio('Nenhum cupom criado ainda.', 'cupom'));
    return;
  }
  const nomes = new Map(pacotes.map((p) => [p.id, p.nome]));
  for (const c of cupons) {
    const esgotado = c.usosMaximos && Number(c.usos || 0) >= Number(c.usosMaximos);
    const vencido = c.validoAte && c.validoAte < hojeISO();
    const ativo = c.ativo !== false && !esgotado && !vencido;
    alvo.append(el('div', { class: 'linha-cupom' }, [
      el('div', { class: 'cresce' }, [
        el('div', { class: 'flex itens-centro gap-8 quebra' }, [
          el('strong', { class: 'codigo-cupom', text: c.codigo }),
          el('span', { class: `badge ${ativo ? 'badge-sucesso' : 'badge-neutro'}`, text: ativo ? 'Ativo' : (esgotado ? 'Esgotado' : vencido ? 'Vencido' : 'Desativado') }),
        ]),
        el('div', { class: 'texto-peq', text: `${descreverCupom(c)}${c.descricao ? ` · ${c.descricao}` : ''}` }),
        el('div', {
          class: 'texto-min texto-cinza',
          text: [
            `${c.usos || 0}${c.usosMaximos ? `/${c.usosMaximos}` : ''} uso(s)`,
            c.validoAte ? `até ${formatarData(c.validoAte)}` : 'sem prazo',
            c.pacotes?.length ? `só ${c.pacotes.map((id) => nomes.get(id) || id).join(', ')}` : 'todos os planos',
          ].join(' · '),
        }),
      ]),
      el('button', {
        type: 'button', class: 'btn btn-claro btn-peq', text: c.ativo === false ? 'Reativar' : 'Desativar',
        onclick: async () => { await alternarCupom(c.id, c.ativo === false); await montarCupons(); },
      }),
      el('button', {
        type: 'button', class: 'btn btn-fantasma btn-peq', text: 'Excluir',
        onclick: async () => {
          if (!(await confirmar({ titulo: 'Excluir cupom', mensagem: `Excluir o cupom ${c.codigo}?`, textoOk: 'Excluir', perigo: true }))) return;
          await removerCupom(c.id);
          toast('Cupom excluído.', 'sucesso');
          await montarCupons();
        },
      }),
    ]));
  }
}

async function criarCupomUI(ev) {
  ev.preventDefault();
  const btn = qs('#form-cupom button[type=submit]');
  const restaurar = botaoCarregando(btn, 'Criando...');
  try {
    const cupom = await criarCupom({
      codigo: qs('#cupom-codigo').value,
      tipo: qs('#cupom-tipo').value,
      valor: qs('#cupom-valor').value,
      validoAte: qs('#cupom-validade').value || null,
      usosMaximos: qs('#cupom-limite').value || null,
      descricao: qs('#cupom-descricao').value,
      pacotes: qsa('#cupom-pacotes input:checked').map((i) => i.value),
    });
    qs('#form-cupom').reset();
    toast(`Cupom ${cupom.codigo} criado.`, 'sucesso');
    await montarCupons();
  } catch (err) {
    toast(err instanceof ErroCupom ? err.message : 'Não foi possível criar o cupom.', 'erro', 6000);
    if (!(err instanceof ErroCupom)) console.error('[admin] erro ao criar cupom:', err);
  } finally {
    restaurar();
  }
}

/* --------------------------------------------------------------------------
   Justificativas (análise do administrador)
   -------------------------------------------------------------------------- */

let justificativas = [];
let filtroJustificativas = 'pendente';

async function montarJustificativas() {
  justificativas = await listarJustificativas();
  const pendentes = justificativas.filter((j) => j.status === 'pendente').length;
  const badge = qs('#badge-justificativas');
  badge.textContent = String(pendentes);
  badge.classList.toggle('oculto', pendentes === 0);
  renderizarJustificativas();
}

function renderizarJustificativas() {
  const alvo = qs('#lista-justificativas');
  const lista = justificativas.filter((j) => j.status === filtroJustificativas);
  alvo.innerHTML = '';
  if (!lista.length) {
    alvo.append(vazio(filtroJustificativas === 'pendente' ? 'Nenhuma justificativa esperando análise.' : 'Nada por aqui.', 'anexo'));
    return;
  }
  for (const j of lista) {
    const card = el('article', { class: 'card-justificativa' }, [
      el('div', { class: 'flex entre itens-centro gap-8 quebra' }, [
        el('strong', { text: j.alunoNome }),
        el('span', { class: 'texto-min texto-cinza', text: `enviada em ${formatarData(String(j.criadoEm).slice(0, 10))}` }),
      ]),
      el('div', { class: 'texto-peq mt-8', text: `Aula de ${formatarDataExtenso(j.aula.data)} às ${j.aula.horario}${j.aula.tipo === 'individual' ? ' (particular)' : ''}` }),
      el('p', { class: 'mensagem-texto mt-8', text: j.texto }),
      j.anexo ? el('button', {
        type: 'button', class: 'btn btn-claro btn-peq com-icone mt-8', onclick: () => abrirAnexo(j.anexo),
      }, [iconeEl('anexo'), `Ver anexo (${j.anexo.tipo === 'application/pdf' ? 'PDF' : 'imagem'})`]) : el('p', { class: 'texto-min texto-cinza mt-8', text: 'Sem anexo.' }),
      j.resposta ? el('p', { class: 'texto-min mt-8', text: `Resposta: ${j.resposta}` }) : null,
    ]);

    if (j.status === 'pendente') {
      card.append(el('div', { class: 'flex gap-8 quebra mt-16' }, [
        el('button', { type: 'button', class: 'btn btn-primario btn-peq', text: 'Aprovar e devolver crédito', onclick: () => analisar(j, true) }),
        el('button', { type: 'button', class: 'btn btn-fantasma btn-peq texto-perigo', text: 'Recusar', onclick: () => analisar(j, false) }),
      ]));
    }
    alvo.append(card);
  }
}

async function analisar(j, aprovar) {
  const corpo = el('div');
  corpo.innerHTML = `
    <p class="texto-peq mb-16">${aprovar
    ? 'A aula será cancelada pela escola e o crédito volta para o aluno.'
    : 'O crédito continua como usado. Explique o motivo ao aluno.'}</p>
    <div class="campo">
      <label for="resposta-just">${aprovar ? 'Mensagem ao aluno (opcional)' : 'Motivo da recusa'}</label>
      <textarea id="resposta-just" rows="3" maxlength="600"></textarea>
    </div>`;
  const { caixa, fechar } = abrirModal({
    titulo: aprovar ? `Aprovar justificativa de ${j.alunoNome}` : `Recusar justificativa de ${j.alunoNome}`,
    corpo,
    botoes: [
      { texto: 'Voltar', classe: 'btn-claro' },
      {
        texto: aprovar ? 'Aprovar' : 'Recusar',
        classe: aprovar ? 'btn-primario' : 'btn-perigo',
        autoFechar: false,
        onClick: async () => {
          const btn = caixa.querySelector('.modal-rodape .btn:last-child');
          const restaurar = botaoCarregando(btn, 'Salvando...');
          const resposta = qs('#resposta-just', caixa).value;
          try {
            if (aprovar) await aprovarJustificativa(j, usuario, resposta);
            else await recusarJustificativa(j, usuario, resposta);
            fechar();
            toast(aprovar ? 'Justificativa aprovada. Crédito devolvido.' : 'Justificativa recusada.', 'sucesso');
            await Promise.all([montarJustificativas(), montarEstatisticas()]);
          } catch (err) {
            restaurar();
            toast(err instanceof ErroJustificativa || err?.name === 'ErroAgenda' ? err.message : 'Não foi possível salvar a análise.', 'erro', 6000);
            console.error('[admin] erro ao analisar justificativa:', err);
          }
        },
      },
    ],
  });
}

/* --------------------------------------------------------------------------
   Notificações da escola (quem recebe cada aviso por e-mail)
   -------------------------------------------------------------------------- */

/** O banco recusou por regra (regras do Firestore ainda não publicadas). */
const semPermissao = (err) => /permission|insufficient/i.test(`${err?.code} ${err?.message}`);
const AVISO_REGRAS = 'O banco ainda não permite esta área. Publique as regras novas com '
  + '"firebase deploy --only firestore:rules" (docs/NOTIFICACOES2.md) e recarregue a página.';

async function montarNotificacoes() {
  const aviso = qs('#notif-erro');
  aviso.classList.add('oculto');
  let salva = null;
  try {
    salva = await obter('configPrivada', 'notificacoes');
  } catch (err) {
    // Mesmo sem conseguir ler, a tabela aparece com o padrão de cada aviso.
    console.error('[admin] não foi possível ler as notificações:', err);
    aviso.textContent = semPermissao(err) ? AVISO_REGRAS : 'Não foi possível carregar as escolhas salvas. Recarregue a página.';
    aviso.classList.remove('oculto');
  }
  let usuarios = [];
  try {
    usuarios = await listar('usuarios', { papel: 'admin' });
  } catch (err) {
    console.error('[admin] não foi possível listar os administradores:', err);
  }
  const config = configNotificacoes(salva || {});
  const colunas = Object.keys(DESTINOS);

  const tabela = qs('#tabela-notificacoes');
  tabela.innerHTML = '';
  tabela.append(el('thead', {}, [el('tr', {}, [
    el('th', { text: 'Acontecimento' }),
    ...colunas.map((d) => el('th', { text: DESTINOS[d] })),
  ])]));
  const corpo = el('tbody');
  for (const evento of EVENTOS_ESCOLA) {
    corpo.append(el('tr', {}, [
      el('th', { scope: 'row' }, [evento.nome, el('span', { class: 'notif-desc', text: evento.descricao })]),
      ...colunas.map((d) => el('td', {}, [
        evento.destinos.includes(d)
          ? el('input', {
            type: 'checkbox',
            'aria-label': `${evento.nome}: ${DESTINOS[d]}`,
            dataset: { evento: evento.id, destino: d },
            checked: config.eventos[evento.id][d] ? 'checked' : false,
          })
          : el('span', { class: 'notif-na', title: 'Não se aplica a este acontecimento', text: '—' }),
      ])),
    ]));
  }
  tabela.append(corpo);

  qs('#notif-extras').value = config.emailsExtras.join(', ');
  const admins = usuarios.filter((u) => u.ativo !== false && u.email);
  qs('#notif-admins').textContent = admins.length
    ? `Administradores hoje: ${admins.map((a) => `${a.nome} (${a.email})`).join(', ')}.`
    : 'Nenhum administrador com e-mail cadastrado.';
}

async function salvarNotificacoes(btn) {
  const { validos, invalidos } = lerListaEmails(qs('#notif-extras').value);
  if (invalidos.length) {
    toast(`E-mail inválido: ${invalidos.join(', ')}`, 'erro', 6000);
    return;
  }

  const eventos = {};
  qsa('#tabela-notificacoes input[type="checkbox"]').forEach((caixa) => {
    eventos[caixa.dataset.evento] ??= {};
    eventos[caixa.dataset.evento][caixa.dataset.destino] = caixa.checked;
  });
  const usaExtras = Object.values(eventos).some((e) => e.extras);

  const restaurar = botaoCarregando(btn, 'Salvando...');
  try {
    const dados = { emailsExtras: validos, eventos, atualizadoEm: new Date().toISOString() };
    if (await obter('configPrivada', 'notificacoes')) await atualizar('configPrivada', 'notificacoes', dados);
    else await criar('configPrivada', { id: 'notificacoes', ...dados });
    restaurar();
    qs('#notif-extras').value = validos.join(', ');
    toast(usaExtras && !validos.length
      ? 'Salvo. Atenção: a coluna "E-mails extras" está marcada, mas nenhum e-mail extra foi informado.'
      : 'Notificações salvas.', usaExtras && !validos.length ? 'aviso' : 'sucesso', 6000);
  } catch (err) {
    restaurar();
    console.error('[admin] erro ao salvar notificações:', err);
    if (semPermissao(err)) {
      qs('#notif-erro').textContent = AVISO_REGRAS;
      qs('#notif-erro').classList.remove('oculto');
    }
    toast(semPermissao(err) ? AVISO_REGRAS : 'Não foi possível salvar as notificações.', 'erro', 9000);
  }
}

/* --------------------------------------------------------------------------
   Inicialização
   -------------------------------------------------------------------------- */

async function iniciar() {
  usuario = await exigirAuth(['admin']);

  montarShellPainel({
    usuario,
    paginaAtual: 'admin',
    aoSair: () => sair(),
  });

  // Abas
  qsa('#abas-admin .aba').forEach((btn) => {
    btn.addEventListener('click', () => {
      qsa('#abas-admin .aba').forEach((b) => b.classList.toggle('ativa', b === btn));
      qsa('.painel-conteudo > .painel-aba').forEach((p) => p.classList.toggle('ativo', p.dataset.painel === btn.dataset.aba));
      history.replaceState(null, '', `admin.html#${btn.dataset.aba}`);
      // Com muitas abas a barra rola de lado: traz a aba escolhida para a vista.
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  });

  // Ações
  qs('#btn-salvar-professores').addEventListener('click', (ev) => salvarProfessores(ev.currentTarget));
  qs('#btn-salvar-precos').addEventListener('click', (ev) => salvarPrecos(ev.currentTarget));
  qs('#btn-salvar-locais').addEventListener('click', (ev) => salvarLocais(ev.currentTarget));
  qs('#btn-salvar-horarios').addEventListener('click', (ev) => salvarHorarios(ev.currentTarget));
  qs('#btn-salvar-notificacoes').addEventListener('click', (ev) => salvarNotificacoes(ev.currentTarget));
  qs('#form-professor').addEventListener('submit', adicionarProfessorUI);
  qs('#form-local').addEventListener('submit', adicionarLocal);
  qs('#form-aviso').addEventListener('submit', publicarAviso);
  qs('#aviso-sem-aula').addEventListener('change', (ev) => {
    qs('#campos-sem-aula').classList.toggle('oculto', !ev.target.checked);
  });
  qs('#form-cupom').addEventListener('submit', criarCupomUI);
  qsa('#filtro-justificativas .aba').forEach((b) => b.addEventListener('click', () => {
    filtroJustificativas = b.dataset.status;
    qsa('#filtro-justificativas .aba').forEach((x) => x.classList.toggle('ativa', x === b));
    renderizarJustificativas();
  }));
  qs('#btn-reiniciar').addEventListener('click', reiniciarDemo);
  qs('#btn-recalcular-vagas').addEventListener('click', (ev) => recalcularVagasUI(ev.currentTarget));
  qs('#form-ajuste').addEventListener('submit', lancarAjuste);
  qs('#busca-aluno').addEventListener('input', renderizarAlunos);
  qs('#ajuste-operacao').addEventListener('change', (ev) => {
    // Prazo e restrição de dia só fazem sentido para créditos que entram;
    // o tipo vale para os dois (de quais créditos a retirada sai).
    document.querySelectorAll('.ajuste-so-entrada').forEach((e) => e.classList.toggle('oculto', ev.target.value === 'retirar'));
  });

  qs('#btn-add-horario').addEventListener('click', () => {
    const input = qs('#novo-horario');
    const valor = input.value;
    if (!valor) {
      toast('Escolha um horário para adicionar.', 'aviso');
      return;
    }
    if (horariosEditaveis.includes(valor)) {
      toast('Este horário já está na grade.', 'aviso');
      return;
    }
    horariosEditaveis = [...horariosEditaveis, valor].sort();
    renderizarHorarios();
    input.value = '';
  });

  // Fora do Promise.all: se falhar, o resto do painel carrega normalmente.
  montarNotificacoes().catch((err) => console.error('[admin] notificações:', err));

  try {
    await Promise.all([
      montarEstatisticas(),
      montarProfessores(),
      montarAlunos(),
      montarPrecos(),
      montarLocais(),
      montarAvisos(),
      montarHorarios(),
      montarCupons(),
      montarJustificativas(),
    ]);
    // Link direto para uma aba (ex.: e-mail "nova justificativa" -> admin.html#justificativas).
    const aba = location.hash.replace('#', '');
    qs(`#abas-admin .aba[data-aba="${aba}"]`)?.click();
  } catch (err) {
    console.error('[admin] falha ao carregar o painel:', err);
    toast('Alguns dados não carregaram. Recarregue a página.', 'erro');
  }
}

iniciar();
