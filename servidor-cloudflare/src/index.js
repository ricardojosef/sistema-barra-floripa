/**
 * Porta de entrada do servidor de pagamentos no Cloudflare Workers.
 *
 * Rotas (todas POST), por exemplo:
 *   https://barra-floripa-servidor.<sua-conta>.workers.dev/mercadopago/preference
 *   https://barra-floripa-servidor.<sua-conta>.workers.dev/mercadopago/webhook
 * Também aceita o prefixo /api (…/api/mercadopago/preference).
 * O site usa as mesmas rotas da versão Firebase; só muda o CONFIG.backendUrl.
 *
 * Além das rotas, o Worker roda sozinho a cada 2 minutos (Cron Trigger) para
 * mandar os e-mails automáticos — veja src/emails.js e docs/NOTIFICACOES2.md.
 */

import { ROTAS } from './pagamentos.js';
import { verificarEmails } from './emails.js';

function cabecalhosCors(request) {
  // O login é conferido pelo token do Firebase, então qualquer origem pode chamar.
  return {
    'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

const json = (dados, status, cors) => new Response(JSON.stringify(dados), {
  status,
  headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
});

export default {
  async fetch(request, env) {
    const cors = cabecalhosCors(request);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    const caminho = url.pathname.replace(/^\/api(?=\/)/, '').replace(/\/+$/, '') || '/';
    const rota = ROTAS[caminho];
    if (request.method !== 'POST' || !rota) return json({ erro: 'Rota não encontrada.' }, 404, cors);

    let corpo = {};
    try { corpo = await request.json(); } catch { /* corpo vazio ou não-JSON */ }

    const req = {
      env,
      corpo,
      query: Object.fromEntries(url.searchParams),
      cabecalho: (nome) => request.headers.get(nome) || '',
    };
    try {
      return json(await rota(req), 200, cors);
    } catch (erro) {
      console.error(caminho, erro?.stack || erro);
      return json({ erro: erro.status ? erro.message : 'Erro no servidor de pagamentos.' }, erro.status || 500, cors);
    }
  },

  /** Cron Trigger (wrangler.toml → [triggers]): e-mails automáticos. */
  async scheduled(evento, env, ctx) {
    ctx.waitUntil(verificarEmails(env).catch((erro) => console.error('[emails] volta falhou:', erro?.stack || erro)));
  },
};
