/**
 * eventos-escola.js — avisos por e-mail para a ESCOLA (não para o aluno).
 *
 * Usado em dois lugares:
 *  - no site, pela aba Admin → Notificações (para escolher quem recebe);
 *  - no servidor (servidor-cloudflare/src/emails.js), que importa este mesmo
 *    arquivo ao publicar com `npx wrangler deploy`.
 * Por isso este arquivo não pode importar nada do site: só dados e funções puras.
 *
 * A escolha da escola fica em `configPrivada/notificacoes` (só admin lê e
 * grava; os e-mails não ficam públicos):
 *   {
 *     emailsExtras: ['contato@escola.com', ...],
 *     eventos: { venda: { admins: true, extras: true }, agendamento: { professor: true }, ... }
 *   }
 *
 * Os e-mails do ALUNO (boas-vindas, créditos, aula confirmada/cancelada,
 * mensagens) não dependem desta configuração: sempre vão para o aluno.
 */

/** Quem pode receber. */
export const DESTINOS = {
  professor: 'Professor da aula',
  admins: 'Administradores',
  extras: 'E-mails extras',
};

/**
 * Eventos que geram aviso à escola. `destinos` lista quem faz sentido receber
 * aquele evento; `padrao` é o que vale enquanto o admin não salvar nada.
 */
export const EVENTOS_ESCOLA = [
  {
    id: 'venda',
    nome: 'Nova venda (pagamento confirmado)',
    descricao: 'Aluno, plano, valor pago, cupom e as aulas que ele já escolheu.',
    destinos: ['admins', 'extras'],
    padrao: { admins: true, extras: true },
  },
  {
    id: 'cadastro',
    nome: 'Novo aluno cadastrado',
    descricao: 'Nome, contato e nacionalidade de quem acabou de criar a conta.',
    destinos: ['admins', 'extras'],
    padrao: { admins: true, extras: false },
  },
  {
    id: 'agendamento',
    nome: 'Aula agendada',
    descricao: 'Aluno, dia, horário, local, professor e quantos alunos a turma já tem.',
    destinos: ['professor', 'admins', 'extras'],
    padrao: { professor: true, admins: false, extras: false },
  },
  {
    id: 'cancelamento',
    nome: 'Aluno cancelou a aula',
    descricao: 'Quando o próprio aluno desmarca. Cancelamentos feitos pela equipe não geram aviso.',
    destinos: ['professor', 'admins', 'extras'],
    padrao: { professor: true, admins: true, extras: false },
  },
  {
    id: 'reservaFalhou',
    nome: 'Aula paga que não foi agendada',
    descricao: 'O aluno pagou, mas a turma lotou antes de confirmar: é preciso remarcar com ele.',
    destinos: ['admins', 'extras'],
    padrao: { admins: true, extras: true },
  },
  {
    id: 'justificativa',
    nome: 'Justificativa de falta enviada',
    descricao: 'Para aprovar ou recusar no painel (aba Justificativas).',
    destinos: ['admins', 'extras'],
    padrao: { admins: true, extras: false },
  },
];

const EMAIL_VALIDO = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** Separa, limpa e valida uma lista de e-mails (vírgula, ponto e vírgula ou linha). */
export function lerListaEmails(texto) {
  const itens = (Array.isArray(texto) ? texto : String(texto || '').split(/[\s,;]+/))
    .map((e) => String(e).trim().toLowerCase())
    .filter(Boolean);
  const validos = [...new Set(itens.filter((e) => EMAIL_VALIDO.test(e)))];
  const invalidos = itens.filter((e) => !EMAIL_VALIDO.test(e));
  return { validos, invalidos };
}

/** Junta o que o admin salvou com o padrão de cada evento. */
export function configNotificacoes(salva = {}) {
  const eventos = {};
  for (const evento of EVENTOS_ESCOLA) {
    const escolha = salva?.eventos?.[evento.id] || {};
    eventos[evento.id] = Object.fromEntries(evento.destinos.map((d) => [
      d, typeof escolha[d] === 'boolean' ? escolha[d] : evento.padrao[d] === true,
    ]));
  }
  return { emailsExtras: lerListaEmails(salva?.emailsExtras || []).validos, eventos };
}
