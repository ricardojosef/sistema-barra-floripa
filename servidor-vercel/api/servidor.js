/**
 * Porta de entrada do servidor de pagamentos na Vercel.
 *
 * O vercel.json manda toda chamada /api/<rota> para cá, por exemplo:
 *   POST https://<projeto>.vercel.app/api/mercadopago/preference
 *   POST https://<projeto>.vercel.app/api/mercadopago/webhook
 * Assim o site continua usando as mesmas rotas da versão Firebase; só muda o
 * CONFIG.backendUrl (js/config.js).
 */

const { ROTAS } = require('../lib/pagamentos');

/** Descobre a rota (/mercadopago/preference etc.) a partir do endereço chamado. */
function rotaDe(req) {
  const daReescrita = req.query?.rota;
  if (daReescrita) return '/' + String(Array.isArray(daReescrita) ? daReescrita.join('/') : daReescrita).replace(/^\/+/, '');
  const caminho = new URL(req.url, 'http://local').pathname;
  return caminho.replace(/^\/api(\/servidor)?/, '') || '/';
}

/** Junta os parâmetros do endereço original (ex.: ?type=payment&data.id=123). */
function completarQuery(req) {
  const parametros = Object.fromEntries(new URL(req.url, 'http://local').searchParams);
  req.query = { ...parametros, ...(req.query || {}) };
}

function liberarCors(req, res) {
  // O login é conferido pelo token do Firebase, então qualquer origem pode chamar.
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

module.exports = async (req, res) => {
  liberarCors(req, res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  completarQuery(req);
  const caminho = rotaDe(req);
  const rota = ROTAS[caminho];
  if (req.method !== 'POST' || !rota) {
    res.status(404).json({ erro: 'Rota não encontrada.' });
    return;
  }

  if (typeof req.body === 'string') {
    try { req.body = JSON.parse(req.body); } catch { req.body = {}; }
  }

  try {
    res.status(200).json(await rota(req));
  } catch (err) {
    console.error(caminho, err);
    res.status(err.status || 500).json({ erro: err.status ? err.message : 'Erro no servidor de pagamentos.' });
  }
};
