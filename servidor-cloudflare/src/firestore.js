/**
 * firestore.js — acesso ao Firestore pela API REST, com a conta de serviço.
 *
 * Substitui o firebase-admin no Cloudflare Workers. Cobre só o que o
 * servidor de pagamentos usa: ler documento, atualizar campos e transações
 * (com nova tentativa automática quando duas gravações disputam o mesmo
 * documento, como o SDK oficial faz).
 */

import { contaDeServico, tokenDeAcesso } from './google.js';

const API = 'https://firestore.googleapis.com/v1';

/* ---------- conversão JS <-> formato do Firestore ---------- */

export function codificar(valor) {
  if (valor === null || valor === undefined) return { nullValue: null };
  if (typeof valor === 'boolean') return { booleanValue: valor };
  if (typeof valor === 'number') {
    return Number.isInteger(valor) ? { integerValue: String(valor) } : { doubleValue: valor };
  }
  if (typeof valor === 'string') return { stringValue: valor };
  if (Array.isArray(valor)) return { arrayValue: { values: valor.map(codificar) } };
  if (typeof valor === 'object') return { mapValue: { fields: codificarCampos(valor) } };
  throw new Error(`Valor não suportado no Firestore: ${typeof valor}`);
}

export const codificarCampos = (obj) =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, codificar(v)]));

export function decodificar(v) {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return decodificarCampos(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodificar);
  return Object.values(v)[0]; // referência, geoponto, bytes: devolve como veio
}

export const decodificarCampos = (fields = {}) =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodificar(v)]));

/* ---------- filtros de consulta ---------- */

const OPERADORES = {
  '==': 'EQUAL', '!=': 'NOT_EQUAL', '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL',
  '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL',
};

function montarFiltro(filtros) {
  const lista = filtros.map(([campo, op, valor]) => ({
    fieldFilter: { field: { fieldPath: campo }, op: OPERADORES[op], value: codificar(valor) },
  }));
  if (!lista.length) return undefined;
  return lista.length === 1 ? lista[0] : { compositeFilter: { op: 'AND', filters: lista } };
}

/* ---------- cliente ---------- */

const ID_VALIDO = /^[A-Za-z0-9_-]{1,128}$/;

export class Firestore {
  constructor(env) {
    this.env = env;
    this.raiz = `projects/${contaDeServico(env).project_id}/databases/(default)/documents`;
  }

  nome(colecao, id) {
    if (!ID_VALIDO.test(String(id))) throw new Error(`Id inválido em ${colecao}: ${id}`);
    return `${this.raiz}/${colecao}/${id}`;
  }

  async chamar(metodo, caminho, corpo) {
    const resp = await fetch(`${API}/${caminho}`, {
      method: metodo,
      headers: { Authorization: `Bearer ${await tokenDeAcesso(this.env)}`, 'Content-Type': 'application/json' },
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    if (resp.status === 404 && metodo === 'GET') return null;
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const erro = new Error(`Firestore ${resp.status}: ${dados.error?.message || 'erro'}`);
      erro.codigo = dados.error?.status; // ex.: ABORTED, FAILED_PRECONDITION
      throw erro;
    }
    return dados;
  }

  /** Lê um documento; null se não existir. */
  async ler(colecao, id, transacao) {
    const q = transacao ? `?transaction=${encodeURIComponent(transacao)}` : '';
    const doc = await this.chamar('GET', `${this.nome(colecao, id)}${q}`);
    return doc ? decodificarCampos(doc.fields) : null;
  }

  /** Escrita "update": muda só os campos dados; falha se o documento não existir. */
  escritaAtualizar(colecao, id, campos) {
    return {
      update: { name: this.nome(colecao, id), fields: codificarCampos(campos) },
      updateMask: { fieldPaths: Object.keys(campos) },
      currentDocument: { exists: true },
    };
  }

  /** Escrita "set": grava o documento inteiro (cria ou substitui). */
  escritaGravar(colecao, id, campos) {
    return { update: { name: this.nome(colecao, id), fields: codificarCampos(campos) } };
  }

  async gravar(colecao, id, campos) {
    await this.chamar('POST', `${this.raiz}:commit`, { writes: [this.escritaGravar(colecao, id, campos)] });
  }

  /** Cria o documento só se ele não existir. Devolve false se já existia. */
  async criarSeNovo(colecao, id, campos) {
    try {
      await this.chamar('POST', `${this.raiz}:commit`, {
        writes: [{ ...this.escritaGravar(colecao, id, campos), currentDocument: { exists: false } }],
      });
      return true;
    } catch (erro) {
      if (['ALREADY_EXISTS', 'FAILED_PRECONDITION'].includes(erro.codigo)) return false;
      throw erro;
    }
  }

  /**
   * Consulta simples. filtros = [['campo', '>=', valor], ['campo', '==', valor]].
   * Devolve [{ id, ...campos }].
   */
  async consultar(colecao, filtros = [], limite = 500) {
    const resposta = await this.chamar('POST', `${this.raiz}:runQuery`, {
      structuredQuery: { from: [{ collectionId: colecao }], where: montarFiltro(filtros), limit: limite },
    });
    return resposta
      .filter((linha) => linha.document)
      .map(({ document }) => ({ id: document.name.split('/').pop(), ...decodificarCampos(document.fields) }));
  }

  /** Conta documentos (agregação no servidor: custa 1 leitura a cada 1000). */
  async contar(colecao, filtros = []) {
    const resposta = await this.chamar('POST', `${this.raiz}:runAggregationQuery`, {
      structuredAggregationQuery: {
        structuredQuery: { from: [{ collectionId: colecao }], where: montarFiltro(filtros) },
        aggregations: [{ alias: 'total', count: {} }],
      },
    });
    return Number(resposta[0]?.result?.aggregateFields?.total?.integerValue || 0);
  }

  async atualizar(colecao, id, campos) {
    await this.chamar('POST', `${this.raiz}:commit`, { writes: [this.escritaAtualizar(colecao, id, campos)] });
  }

  /**
   * Executa fn({ ler, escrever }) dentro de uma transação. As leituras travam
   * os documentos; as escritas só valem se ninguém mexeu neles no meio.
   */
  async transacao(fn, tentativas = 5) {
    for (let tentativa = 1; ; tentativa++) {
      const { transaction } = await this.chamar('POST', `${this.raiz}:beginTransaction`, {
        options: { readWrite: {} },
      });
      const escritas = [];
      let resultado;
      try {
        resultado = await fn({
          ler: (colecao, id) => this.ler(colecao, id, transaction),
          escrever: (escrita) => escritas.push(escrita),
        });
      } catch (erro) {
        await this.chamar('POST', `${this.raiz}:rollback`, { transaction }).catch(() => {});
        throw erro;
      }
      try {
        await this.chamar('POST', `${this.raiz}:commit`, { writes: escritas, transaction });
        return resultado;
      } catch (erro) {
        if (erro.codigo === 'ABORTED' && tentativa < tentativas) continue;
        throw erro;
      }
    }
  }
}
