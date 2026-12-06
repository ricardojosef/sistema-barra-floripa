/**
 * google.js — conversa com o Google sem o firebase-admin (que não roda no
 * Cloudflare Workers). Usa só Web Crypto e fetch:
 *
 *  - contaDeServico(env)     lê o JSON da conta de serviço do Firebase
 *  - tokenDeAcesso(env)      troca a conta de serviço por um token OAuth
 *                            (usado nas chamadas REST ao Firestore)
 *  - uidDoToken(token, id)   confere o token de login que o site envia
 *                            (o mesmo que admin.auth().verifyIdToken faz)
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

/* ---------- base64 ---------- */

export function bytesDeBase64(texto) {
  let s = String(texto).replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function base64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const base64urlTexto = (texto) => base64url(enc.encode(texto));

/* ---------- conta de serviço ---------- */

let contaCache = null;

/** Aceita o JSON colado direto ou o mesmo JSON em base64. */
export function contaDeServico(env) {
  if (contaCache) return contaCache;
  const bruto = String(env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!bruto) throw new Error('FIREBASE_SERVICE_ACCOUNT não configurada no Cloudflare.');
  const json = bruto.startsWith('{') ? bruto : dec.decode(bytesDeBase64(bruto));
  const conta = JSON.parse(json);
  if (!conta.client_email || !conta.private_key || !conta.project_id) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT incompleta: use o arquivo .json inteiro.');
  }
  contaCache = conta;
  return conta;
}

/** Id do projeto Firebase (o mesmo do site). */
export const projetoFirebase = (env) => env.FIREBASE_PROJECT_ID || contaDeServico(env).project_id;

/* ---------- token OAuth para o Firestore ---------- */

let chavePrivadaCache = null;
let tokenCache = null;

async function chavePrivada(pem) {
  if (!chavePrivadaCache) {
    const corpo = pem.replace(/-----[^-]+-----/g, '').replace(/\\n/g, '').replace(/\s+/g, '');
    chavePrivadaCache = await crypto.subtle.importKey('pkcs8', bytesDeBase64(corpo), RSA, false, ['sign']);
  }
  return chavePrivadaCache;
}

/** Token de acesso da conta de serviço (válido por 1 h; fica em cache). */
export async function tokenDeAcesso(env) {
  if (tokenCache && tokenCache.expira > Date.now() + 60_000) return tokenCache.valor;
  const conta = contaDeServico(env);
  const agora = Math.floor(Date.now() / 1000);
  const cabeca = base64urlTexto(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = base64urlTexto(JSON.stringify({
    iss: conta.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: agora,
    exp: agora + 3600,
  }));
  const assinatura = await crypto.subtle.sign(RSA, await chavePrivada(conta.private_key), enc.encode(`${cabeca}.${corpo}`));

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${cabeca}.${corpo}.${base64url(assinatura)}`,
    }),
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok || !dados.access_token) {
    throw new Error(`Google OAuth ${resp.status}: ${dados.error_description || dados.error || 'sem token'}`);
  }
  tokenCache = { valor: dados.access_token, expira: Date.now() + Number(dados.expires_in || 3600) * 1000 };
  return tokenCache.valor;
}

/* ---------- token de login do aluno (Firebase Auth) ---------- */

const CHAVES_LOGIN = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let chavesCache = null;

async function chavePublica(kid) {
  if (!chavesCache || chavesCache.expira < Date.now() || !chavesCache.chaves.has(kid)) {
    const resp = await fetch(CHAVES_LOGIN);
    if (!resp.ok) throw new Error(`Chaves do Firebase Auth: ${resp.status}`);
    const { keys = [] } = await resp.json();
    const maxAge = Number((resp.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
    const chaves = new Map();
    for (const jwk of keys) {
      chaves.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, RSA, false, ['verify']));
    }
    chavesCache = { chaves, expira: Date.now() + maxAge * 1000 };
  }
  return chavesCache.chaves.get(kid);
}

/**
 * Confere assinatura, projeto, emissor e validade do token de login.
 * Devolve o uid do aluno ou lança erro.
 */
export async function uidDoToken(token, projeto, buscarChave = chavePublica) {
  const partes = String(token).split('.');
  if (partes.length !== 3) throw new Error('Token mal formado.');
  const cabeca = JSON.parse(dec.decode(bytesDeBase64(partes[0])));
  const corpo = JSON.parse(dec.decode(bytesDeBase64(partes[1])));
  if (cabeca.alg !== 'RS256' || !cabeca.kid) throw new Error('Algoritmo inesperado.');

  const chave = await buscarChave(cabeca.kid);
  if (!chave) throw new Error('Chave do token desconhecida.');
  const valido = await crypto.subtle.verify(RSA, chave, bytesDeBase64(partes[2]), enc.encode(`${partes[0]}.${partes[1]}`));
  if (!valido) throw new Error('Assinatura do token inválida.');

  const agora = Date.now() / 1000;
  const folga = 300; // relógios ligeiramente diferentes
  if (corpo.aud !== projeto || corpo.iss !== `https://securetoken.google.com/${projeto}`) {
    throw new Error('Token de outro projeto.');
  }
  if (!(Number(corpo.exp) > agora) || !(Number(corpo.iat) <= agora + folga)) throw new Error('Token expirado.');
  if (typeof corpo.sub !== 'string' || !corpo.sub || corpo.sub.length > 128) throw new Error('Token sem usuário.');
  return corpo.sub;
}
