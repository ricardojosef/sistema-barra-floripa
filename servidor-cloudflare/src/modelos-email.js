/**
 * modelos-email.js — textos e visual dos e-mails automáticos.
 *
 * Cada modelo devolve { assunto, html, texto }. O `texto` é a versão sem
 * formatação, exibida por leitores de e-mail que não mostram HTML (e que
 * ajuda a mensagem a não cair no spam).
 *
 * Cópia de functions/modelos-email.js em formato de módulo (Cloudflare Workers).
 * Para mudar um texto, edite aqui e rode `npx wrangler deploy` em servidor-cloudflare.
 */

let siteConfigurado = '';

/** Chamado pelo servidor antes de montar os e-mails (env.SITE_URL). */
export function configurarSite(url) {
  siteConfigurado = String(url || '');
}

const SITE_URL = () => siteConfigurado.replace(/\/+$/, '');

// Cópia dos dados de js/config.js (ESCOLA): o servidor não lê os arquivos do site.
const ESCOLA = {
  nome: 'Barra Floripa Surf School',
  whatsapp: '(48) 99900-2584',
  endereco: 'Tv. Manoel Florentino Vieira, 0030 - Barra da Lagoa, Florianópolis - SC',
};

const LARANJA = '#fd711d';

/* ---------- utilitários ---------- */

function escapar(texto) {
  return String(texto ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const primeiroNome = (nome) => String(nome || '').trim().split(/\s+/)[0] || 'aluno';
const plural = (n, um, varios) => `${n} ${Number(n) === 1 ? um : varios}`;

/** '2026-11-14' -> 'sábado, 14 de novembro de 2026' */
function dataExtenso(iso) {
  const [a, m, d] = String(iso).split('-').map(Number);
  return new Intl.DateTimeFormat('pt-BR', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(Date.UTC(a, m - 1, d)));
}

/** ISO completo -> '14/12/2026', no horário de Brasília. */
function dataCurta(isoCompleto) {
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Sao_Paulo',
  }).format(new Date(isoCompleto));
}

/** ('08:00', 90) -> '09:30' */
function horarioFim(horario, duracaoMin) {
  const [h, m] = String(horario).split(':').map(Number);
  const total = h * 60 + m + Number(duracaoMin || 0);
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

const faixa = (aula) => `${aula.horario} às ${horarioFim(aula.horario, aula.duracaoMin || 90)}`;
const tipoAula = (aula) => (aula.tipo === 'individual' ? 'Aula particular' : 'Aula em grupo');

/* ---------- moldura comum ---------- */

/**
 * Monta o e-mail com cabeçalho, corpo, botão e rodapé.
 * `blocos` é uma lista de strings HTML já escapadas (use `p()` e `tabela()`).
 */
function moldura({ titulo, blocos, botao = null, rodape = 'Este é um e-mail automático sobre a sua conta na escola.' }) {
  const botaoHtml = botao
    ? `<p style="margin:28px 0 8px">
         <a href="${escapar(botao.url)}" style="background:${LARANJA};color:#fff;text-decoration:none;font-weight:bold;padding:12px 24px;border-radius:6px;display:inline-block">${escapar(botao.texto)}</a>
       </p>`
    : '';

  return `<!doctype html>
<html lang="pt-BR">
<body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#333">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:8px;overflow:hidden">
        <tr><td style="background:${LARANJA};padding:20px 24px;color:#fff;font-size:20px;font-weight:bold">${escapar(ESCOLA.nome)}</td></tr>
        <tr><td style="padding:24px;font-size:15px;line-height:1.55">
          <h1 style="font-size:20px;margin:0 0 16px;color:#111">${escapar(titulo)}</h1>
          ${blocos.join('\n')}
          ${botaoHtml}
        </td></tr>
        <tr><td style="padding:16px 24px;background:#fdf8f2;font-size:12px;color:#888;line-height:1.5">
          ${escapar(ESCOLA.nome)} · WhatsApp ${escapar(ESCOLA.whatsapp)}<br>
          ${escapar(ESCOLA.endereco)}<br>
          ${escapar(rodape)}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

const p = (html) => `<p style="margin:0 0 12px">${html}</p>`;

/** Tabela de detalhes: [['Data', 'sábado...'], ...]. Valores são escapados aqui. */
function tabela(linhas) {
  const tr = linhas
    .filter(([, valor]) => valor)
    .map(([rotulo, valor]) => `<tr>
        <td style="padding:6px 12px 6px 0;color:#888;white-space:nowrap;vertical-align:top">${escapar(rotulo)}</td>
        <td style="padding:6px 0;font-weight:bold;color:#111">${escapar(valor)}</td>
      </tr>`)
    .join('');
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 16px;border-top:1px solid #eee;border-bottom:1px solid #eee;width:100%">${tr}</table>`;
}

/** Versão texto da mesma tabela. */
const tabelaTexto = (linhas) => linhas.filter(([, v]) => v).map(([r, v]) => `${r}: ${v}`).join('\n');

const linhasAula = (aula) => [
  ['Data', dataExtenso(aula.data)],
  ['Horário', faixa(aula)],
  ['Tipo', tipoAula(aula)],
  ['Local', aula.localNome],
];

/* ---------- alunos ---------- */

function boasVindas({ aluno }) {
  const url = `${SITE_URL()}/agendar.html`;
  const nome = primeiroNome(aluno.nome);
  return {
    assunto: `Boas-vindas à ${ESCOLA.nome}, ${nome}!`,
    html: moldura({
      titulo: `Que bom ter você com a gente, ${nome}!`,
      blocos: [
        p('Sua conta na Barra Floripa está criada. Pelo site você compra seus créditos, escolhe dia e horário das aulas e acompanha tudo pelo seu painel.'),
        p('<strong>Como marcar a primeira aula:</strong>'),
        `<ol style="margin:0 0 12px;padding-left:20px">
          <li>Escolha um plano em <em>Comprar Plano</em> (a aula avulsa é ótima para começar);</li>
          <li>Em <em>Agendar Aula</em>, toque no dia e no horário que preferir;</li>
          <li>Pronto: você recebe a confirmação por e-mail.</li>
        </ol>`,
        p('As turmas têm no máximo 5 alunos por professor, para cada um ter atenção de verdade dentro da água.'),
      ],
      botao: { texto: 'Marcar minha primeira aula', url },
    }),
    texto: `Olá, ${nome}!\n\nSua conta na ${ESCOLA.nome} está criada.\n\n`
      + 'Para marcar a primeira aula: escolha um plano em "Comprar Plano" e depois o dia e horário em "Agendar Aula".\n\n'
      + `Marcar agora: ${url}\n\nDúvidas? WhatsApp ${ESCOLA.whatsapp}`,
  };
}

function creditosAdicionados({ aluno, lancamento }) {
  const url = `${SITE_URL()}/agendar.html`;
  const nome = primeiroNome(aluno.nome);
  const qtd = Number(lancamento.delta);
  const ehCompra = lancamento.motivo === 'compra';

  const linhas = [
    ['Créditos', plural(qtd, 'crédito', 'créditos')],
    ['Plano', ehCompra ? lancamento.nomePacote : null],
    ['Tipo', lancamento.tipoPacote === 'individual' ? 'Aula particular' : 'Aula em grupo'],
    ['Usar até', lancamento.expiraEm ? dataCurta(lancamento.expiraEm) : 'Sem prazo'],
    ['Dias permitidos', lancamento.apenasFimDeSemana ? 'Somente sábado e domingo' : null],
    ['Motivo', ehCompra ? null : lancamento.observacao],
  ];

  const abertura = ehCompra
    ? `Recebemos o seu pagamento. ${plural(qtd, 'crédito foi adicionado', 'créditos foram adicionados')} à sua conta.`
    : `A escola adicionou ${plural(qtd, 'crédito', 'créditos')} à sua conta.`;

  return {
    assunto: ehCompra
      ? `Pagamento confirmado: ${plural(qtd, 'crédito', 'créditos')} na sua conta`
      : `Você ganhou ${plural(qtd, 'crédito', 'créditos')} na Barra Floripa`,
    html: moldura({
      titulo: ehCompra ? 'Pagamento confirmado' : 'Créditos adicionados',
      blocos: [
        p(`Olá, ${escapar(nome)}! ${escapar(abertura)}`),
        tabela(linhas),
        p('Cada crédito vale uma aula. Agende quando quiser, dentro do prazo.'),
      ],
      botao: { texto: 'Agendar uma aula', url },
    }),
    texto: `Olá, ${nome}! ${abertura}\n\n${tabelaTexto(linhas)}\n\nAgendar: ${url}`,
  };
}

function agendamentoConfirmado({ aluno, aula, horasCancelamento }) {
  const url = `${SITE_URL()}/dashboard.html`;
  const nome = primeiroNome(aluno.nome);
  const linhas = linhasAula(aula);
  const prazo = `Precisa desmarcar? Pelo site, até ${horasCancelamento}h antes da aula, e o crédito volta na hora. Depois disso o site não cancela mais: falta sem justificativa aprovada faz perder o crédito (envie a justificativa pelo painel). Leve seu CPF ou passaporte — a presença é conferida na praia.`;

  return {
    assunto: `Aula confirmada: ${dataExtenso(aula.data)}, ${aula.horario}`,
    html: moldura({
      titulo: 'Sua aula está confirmada',
      blocos: [
        p(`Olá, ${escapar(nome)}! Está tudo certo com a sua aula:`),
        tabela(linhas),
        p(`<span style="color:#888;font-size:13px">${escapar(prazo)}</span>`),
      ],
      botao: { texto: 'Ver minhas aulas', url },
    }),
    texto: `Olá, ${nome}! Sua aula está confirmada.\n\n${tabelaTexto(linhas)}\n\n${prazo}\n\nMinhas aulas: ${url}`,
  };
}

function aulaCanceladaAluno({ aluno, aula }) {
  const url = `${SITE_URL()}/agendar.html`;
  const nome = primeiroNome(aluno.nome);
  const peloAluno = aula.canceladoPorPapel === 'aluno';
  const linhas = [
    ...linhasAula(aula),
    ['Cancelada por', peloAluno ? 'Você' : 'Barra Floripa'],
    ['Motivo', aula.motivoCancelamento],
  ];
  const abertura = peloAluno
    ? 'O cancelamento da sua aula foi registrado.'
    : 'A escola precisou cancelar a sua aula.';

  return {
    assunto: `Aula cancelada: ${dataExtenso(aula.data)}, ${aula.horario}`,
    html: moldura({
      titulo: 'Aula cancelada',
      blocos: [
        p(`Olá, ${escapar(nome)}! ${escapar(abertura)}`),
        tabela(linhas),
        p('<strong>O crédito já voltou para a sua conta</strong>, com o mesmo prazo de antes. É só escolher outro horário.'),
      ],
      botao: { texto: 'Remarcar aula', url },
    }),
    texto: `Olá, ${nome}! ${abertura}\n\n${tabelaTexto(linhas)}\n\nO crédito já voltou para a sua conta. Remarcar: ${url}`,
  };
}

function novaMensagem({ aluno, mensagem, turma }) {
  const url = `${SITE_URL()}/mensagens.html`;
  const nome = primeiroNome(aluno.nome);
  const remetente = mensagem.remetenteNome || 'A equipe';
  const contexto = turma ? `Sobre a aula de ${dataExtenso(turma.data)}, ${turma.horario}` : null;

  // Quebras de linha do recado viram <br>, depois de escapar o texto.
  const textoHtml = escapar(mensagem.texto).replace(/\n/g, '<br>');

  return {
    assunto: `Mensagem de ${remetente} (Barra Floripa)`,
    html: moldura({
      titulo: `${remetente} enviou uma mensagem`,
      blocos: [
        p(`Olá, ${escapar(nome)}!`),
        contexto ? p(`<span style="color:#888">${escapar(contexto)}</span>`) : '',
        `<div style="border-left:4px solid ${LARANJA};background:#fff3e9;padding:12px 16px;margin:0 0 16px">${textoHtml}</div>`,
      ],
      botao: { texto: 'Ver no site', url },
    }),
    texto: `Olá, ${nome}!\n\n${remetente} enviou uma mensagem${contexto ? ` (${contexto})` : ''}:\n\n${mensagem.texto}\n\nVer no site: ${url}`,
  };
}

/* ---------- professores ---------- */

function professorNovoAluno({ professor, aula, totalNaTurma }) {
  const url = `${SITE_URL()}/professor.html`;
  const nome = primeiroNome(professor.nome);
  const linhas = [
    ['Aluno', aula.alunoNome],
    ['Data', dataExtenso(aula.data)],
    ['Horário', faixa(aula)],
    ['Tipo', tipoAula(aula)],
    ['Local', aula.localNome],
    ['Alunos na turma', String(totalNaTurma)],
  ];

  return {
    assunto: `Novo aluno: ${aula.alunoNome} — ${dataExtenso(aula.data)}, ${aula.horario}`,
    html: moldura({
      titulo: 'Novo agendamento na sua turma',
      blocos: [p(`Olá, ${escapar(nome)}! Um aluno acabou de marcar aula com você:`), tabela(linhas)],
      botao: { texto: 'Ver minhas turmas', url },
    }),
    texto: `Olá, ${nome}! Novo agendamento na sua turma:\n\n${tabelaTexto(linhas)}\n\nMinhas turmas: ${url}`,
  };
}

function professorCancelamento({ professor, aula, totalNaTurma }) {
  const url = `${SITE_URL()}/professor.html`;
  const nome = primeiroNome(professor.nome);
  const linhas = [
    ['Aluno', aula.alunoNome],
    ['Data', dataExtenso(aula.data)],
    ['Horário', faixa(aula)],
    ['Tipo', tipoAula(aula)],
    ['Motivo', aula.motivoCancelamento],
    ['Alunos que continuam', String(totalNaTurma)],
  ];

  return {
    assunto: `Cancelamento: ${aula.alunoNome} — ${dataExtenso(aula.data)}, ${aula.horario}`,
    html: moldura({
      titulo: 'Um aluno cancelou a aula',
      blocos: [p(`Olá, ${escapar(nome)}! Este aluno desmarcou a aula com você:`), tabela(linhas)],
      botao: { texto: 'Ver minhas turmas', url },
    }),
    texto: `Olá, ${nome}! Um aluno cancelou a aula:\n\n${tabelaTexto(linhas)}\n\nMinhas turmas: ${url}`,
  };
}

function justificativaRecebida({ admin, justificativa }) {
  const url = `${SITE_URL()}/admin.html#justificativas`;
  const linhas = [
    ['Aluno', justificativa.alunoNome],
    ['Aula', `${dataExtenso(justificativa.aula.data)}, ${justificativa.aula.horario}`],
    ['Anexo', justificativa.anexo ? (justificativa.anexo.tipo === 'application/pdf' ? 'PDF' : 'Imagem') : 'Sem anexo'],
  ];
  return {
    assunto: `Justificativa de falta: ${justificativa.alunoNome}`,
    html: moldura({
      titulo: 'Nova justificativa para analisar',
      blocos: [
        p(`${ola(admin?.nome)}Um aluno enviou uma justificativa:`),
        tabela(linhas),
        `<div style="border-left:4px solid ${LARANJA};background:#fff3e9;padding:12px 16px;margin:0 0 16px">${escapar(justificativa.texto).replace(/\n/g, '<br>')}</div>`,
      ],
      botao: { texto: 'Analisar no painel', url },
      rodape: RODAPE_ESCOLA,
    }),
    texto: `Nova justificativa de ${justificativa.alunoNome}:\n\n${tabelaTexto(linhas)}\n\n${justificativa.texto}\n\nAnalisar: ${url}`,
  };
}

function professorReatribuido({ professor, aula, entrou }) {
  const url = `${SITE_URL()}/professor.html`;
  const linhas = [
    ['Aluno', aula.alunoNome],
    ['Data', dataExtenso(aula.data)],
    ['Horário', faixa(aula)],
    ['Tipo', tipoAula(aula)],
    ['Local', aula.localNome],
  ];
  return {
    assunto: entrou
      ? `Aluno passado para você: ${aula.alunoNome} — ${dataExtenso(aula.data)}, ${aula.horario}`
      : `Aluno saiu da sua turma: ${aula.alunoNome} — ${dataExtenso(aula.data)}, ${aula.horario}`,
    html: moldura({
      titulo: entrou ? 'A escola passou um aluno para a sua turma' : 'A escola passou um aluno para outro professor',
      blocos: [p(`Olá, ${escapar(primeiroNome(professor.nome))}!`), tabela(linhas)],
      botao: { texto: 'Ver minhas turmas', url },
    }),
    texto: `Olá, ${primeiroNome(professor.nome)}! ${entrou ? 'Aluno passado para a sua turma' : 'Aluno saiu da sua turma'}:\n\n${tabelaTexto(linhas)}\n\n${url}`,
  };
}

/* ---------- avisos para a escola (Admin → Notificações) ---------- */

const RODAPE_ESCOLA = 'Aviso automático do sistema da escola. Para mudar quem recebe: Admin → Notificações.';
const brl = (v) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(v) || 0);
const ola = (nome) => (nome ? `Olá, ${escapar(primeiroNome(nome))}! ` : '');

function formaDePagamento(referencia) {
  const r = String(referencia || '');
  if (r.startsWith('MP-')) return 'Mercado Pago';
  if (r.startsWith('PAYPAL-')) return 'PayPal';
  if (r.startsWith('CUPOM-')) return 'Cupom de 100% (sem cobrança)';
  return r || null;
}

/** Aula curta numa linha: 'sábado, 20 de dezembro de 2026, 08:00'. */
const aulaEmLinha = (a) => `${dataExtenso(a.data)}, ${a.horario}`;

function escolaNovaVenda({ destinatario, aluno, compra, lancamento }) {
  const url = `${SITE_URL()}/admin.html#alunos`;
  const aulas = (compra?.reservas || []).map(aulaEmLinha);
  const linhas = [
    ['Aluno', aluno?.nome],
    ['E-mail', aluno?.email],
    ['Telefone', aluno?.telefone],
    ['Plano', lancamento.nomePacote || compra?.nomePacote],
    ['Créditos', plural(Number(lancamento.delta), 'crédito', 'créditos')],
    ['Valor pago', compra ? brl(compra.valor) : null],
    ['Desconto', compra?.desconto ? `${brl(compra.desconto)}${compra.cupomCodigo ? ` (cupom ${compra.cupomCodigo})` : ''}` : null],
    ['Forma de pagamento', formaDePagamento(compra?.referenciaPagamento)],
    ['Aulas escolhidas', aulas.length ? aulas.join(' · ') : 'Nenhuma ainda (vai agendar depois)'],
  ];
  return {
    assunto: `Nova venda: ${lancamento.nomePacote || 'plano'} — ${aluno?.nome || 'aluno'}${compra ? ` (${brl(compra.valor)})` : ''}`,
    html: moldura({
      titulo: 'Nova venda confirmada',
      blocos: [p(`${ola(destinatario?.nome)}Um pagamento foi confirmado e os créditos já estão na conta do aluno:`), tabela(linhas)],
      botao: { texto: 'Abrir o painel', url },
      rodape: RODAPE_ESCOLA,
    }),
    texto: `Nova venda confirmada:\n\n${tabelaTexto(linhas)}\n\nPainel: ${url}`,
  };
}

function escolaNovoCadastro({ destinatario, aluno }) {
  const url = `${SITE_URL()}/admin.html#alunos`;
  const linhas = [
    ['Nome', aluno.nome],
    ['E-mail', aluno.email],
    ['Telefone', aluno.telefone],
    ['Nacionalidade', aluno.nacionalidade],
    ['Idioma', { pt: 'Português', en: 'Inglês', es: 'Espanhol' }[aluno.idioma] || aluno.idioma],
    ['Entrou com', aluno.googleId ? 'Conta Google' : 'E-mail e senha'],
  ];
  return {
    assunto: `Novo aluno cadastrado: ${aluno.nome}`,
    html: moldura({
      titulo: 'Novo aluno cadastrado',
      blocos: [p(`${ola(destinatario?.nome)}Uma nova conta de aluno foi criada no site:`), tabela(linhas)],
      botao: { texto: 'Ver alunos no painel', url },
      rodape: RODAPE_ESCOLA,
    }),
    texto: `Novo aluno cadastrado:\n\n${tabelaTexto(linhas)}\n\nPainel: ${url}`,
  };
}

function escolaAgendamento({ destinatario, aula, totalNaTurma }) {
  const url = `${SITE_URL()}/professor.html`;
  const linhas = [
    ['Aluno', aula.alunoNome],
    ['Data', dataExtenso(aula.data)],
    ['Horário', faixa(aula)],
    ['Tipo', tipoAula(aula)],
    ['Local', aula.localNome],
    ['Professor', aula.professorNome],
    ['Alunos na turma', String(totalNaTurma)],
  ];
  return {
    assunto: `Aula agendada: ${aula.alunoNome} — ${aulaEmLinha(aula)}`,
    html: moldura({
      titulo: 'Nova aula agendada',
      blocos: [p(`${ola(destinatario?.nome)}Um aluno marcou aula:`), tabela(linhas)],
      botao: { texto: 'Ver as turmas', url },
      rodape: RODAPE_ESCOLA,
    }),
    texto: `Nova aula agendada:\n\n${tabelaTexto(linhas)}\n\nTurmas: ${url}`,
  };
}

function escolaCancelamento({ destinatario, aula, totalNaTurma }) {
  const url = `${SITE_URL()}/professor.html`;
  const linhas = [
    ['Aluno', aula.alunoNome],
    ['Data', dataExtenso(aula.data)],
    ['Horário', faixa(aula)],
    ['Tipo', tipoAula(aula)],
    ['Professor', aula.professorNome],
    ['Motivo', aula.motivoCancelamento],
    ['Cancelado em', aula.canceladoEm ? dataCurta(aula.canceladoEm) : null],
    ['Alunos que continuam', String(totalNaTurma)],
  ];
  return {
    assunto: `Aluno cancelou: ${aula.alunoNome} — ${aulaEmLinha(aula)}`,
    html: moldura({
      titulo: 'Um aluno cancelou a aula',
      blocos: [p(`${ola(destinatario?.nome)}Este aluno desmarcou a aula pelo site (o crédito voltou para ele):`), tabela(linhas)],
      botao: { texto: 'Ver as turmas', url },
      rodape: RODAPE_ESCOLA,
    }),
    texto: `Um aluno cancelou a aula:\n\n${tabelaTexto(linhas)}\n\nTurmas: ${url}`,
  };
}

function escolaReservaFalhou({ destinatario, aluno, compra }) {
  const url = `${SITE_URL()}/admin.html#alunos`;
  const falhas = (compra.reservaFalhas || []).map((f) => `${aulaEmLinha(f)}${f.erro ? ` (${f.erro})` : ''}`);
  const linhas = [
    ['Aluno', aluno?.nome],
    ['E-mail', aluno?.email],
    ['Telefone', aluno?.telefone],
    ['Plano', compra.nomePacote],
    ['Aulas não agendadas', falhas.join(' · ')],
  ];
  return {
    assunto: `Atenção: aula paga não agendada — ${aluno?.nome || 'aluno'}`,
    html: moldura({
      titulo: 'Aula paga que não foi agendada',
      blocos: [
        p(`${ola(destinatario?.nome)}O pagamento foi confirmado e os créditos estão na conta do aluno, mas estas aulas não puderam ser agendadas (a turma lotou antes da confirmação). Vale entrar em contato para remarcar:`),
        tabela(linhas),
      ],
      botao: { texto: 'Abrir o painel', url },
      rodape: RODAPE_ESCOLA,
    }),
    texto: `Aula paga que não foi agendada:\n\n${tabelaTexto(linhas)}\n\nPainel: ${url}`,
  };
}

export {
  escolaNovaVenda,
  escolaNovoCadastro,
  escolaAgendamento,
  escolaCancelamento,
  escolaReservaFalhou,
  justificativaRecebida,
  professorReatribuido,
  boasVindas,
  creditosAdicionados,
  agendamentoConfirmado,
  aulaCanceladaAluno,
  novaMensagem,
  professorNovoAluno,
  professorCancelamento,
};
