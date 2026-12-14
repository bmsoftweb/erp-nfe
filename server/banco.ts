import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'mysql2/promise';

/**
 * Banco do ERP de cada usuário (bmerp_000001, bmerp_999999…), escolhido pelo login sem ele informar nada.
 * `bmsoft.login_banco` guarda só as exceções: login fora dela abre o banco padrão (MYSQL_DATABASE). O banco vai dentro
 * da sessão assinada e vale para a requisição inteira (AsyncLocalStorage): as consultas continuam usando o mesmo pool.
 * Fora de uma requisição com sessão (cron, webhook), vale o padrão.
 * Este arquivo se repete igual em todos os apps do ERP (lista no CLAUDE.md do erp-master): mudou aqui, copie para os outros.
 * Teste: npx tsx server/banco.test.ts
 */
export const BANCO_PADRAO = process.env.MYSQL_DATABASE || 'bmerp_000001';

const contexto = new AsyncLocalStorage<string>();

export const bancoAtual = (): string => contexto.getStore() ?? BANCO_PADRAO;
export const noBancoPadrao = (): boolean => bancoAtual() === BANCO_PADRAO;

/** Roda fn (e tudo o que ela chamar) no banco; sem banco (sessão antiga), no padrão */
export function comBanco<T>(banco: string | null | undefined, fn: () => T): T {
  const b = banco || BANCO_PADRAO;
  if (b !== BANCO_PADRAO && !/^bmerp_\d{6}$/.test(b)) throw new Error(`Banco inválido: ${b}`);
  return contexto.run(b, fn);
}

/** Um pool por banco, criado no primeiro uso, atrás de um só objeto: cada chamada vai para o do banco atual */
export function poolPorBanco(criar: (banco: string) => Pool): Pool {
  const pools = new Map<string, Pool>();
  const atual = (): any => {
    const b = bancoAtual();
    if (!pools.has(b)) pools.set(b, criar(b));
    return pools.get(b);
  };
  return new Proxy({} as Pool, {
    get: (alvo: any, nome) => {
      if (Object.hasOwn(alvo, nome)) return alvo[nome]; // trocado por um teste (pool.query = simulação): nunca vai ao banco
      const p = atual();
      return typeof p[nome] === 'function' ? p[nome].bind(p) : p[nome];
    },
  });
}

/** Banco do login. Falha de acesso à tabela é erro, não "padrão": um usuário da demonstração não pode cair na produção */
export async function bancoDoLogin(pool: Pool, login: string): Promise<string> {
  try {
    const [l]: any = await pool.query('SELECT banco FROM bmsoft.login_banco WHERE login = ?', [login.trim().toLowerCase()]);
    return l[0]?.banco ?? BANCO_PADRAO;
  } catch (err: any) {
    // Antes do script sqls/bmsoft/2026-12-08_login_banco.sql: um banco só, como era
    if (err?.code === 'ER_NO_SUCH_TABLE') return BANCO_PADRAO;
    throw err;
  }
}

/**
 * Id mandado a outro app (token, chave de API, link): no banco padrão é o número, como sempre foi; nos outros leva o banco
 * junto ("bmerp_999999:123"). App que não conhece o formato recusa, em vez de agir sobre o registro de mesmo id do padrão.
 */
export const refBanco = (id: number): number | string => (noBancoPadrao() ? id : `${bancoAtual()}:${id}`);

/** Lê o id de refBanco; `banco` só vem quando não é o padrão de quem mandou */
export function lerRef(v: unknown): { id: number; banco?: string } {
  const m = /^(bmerp_\d{6}):(\d+)$/.exec(String(v));
  return m ? { id: Number(m[2]), banco: m[1] } : { id: Number(v) };
}

/** Primeiro banco (o padrão antes) em que a consulta acha alguma linha: para quem chega só com um token, sem login */
export async function acharBanco(pool: Pool, sql: string, params: unknown[]): Promise<string | undefined> {
  const achou = (b: string) => comBanco(b, async () => ((await pool.query(sql, params)) as any)[0].length > 0);
  if (await achou(BANCO_PADRAO)) return BANCO_PADRAO;
  const [l]: any = await pool.query('SELECT DISTINCT banco FROM bmsoft.login_banco').catch((err: any) => {
    if (err?.code === 'ER_NO_SUCH_TABLE') return [[]];
    throw err;
  });
  for (const { banco } of l) if (banco !== BANCO_PADRAO && (await achou(banco))) return banco;
  return undefined;
}

/** Login informado na tela (login, email ou usuario) ou no link do Master (user=base64(login:senha)) */
function loginDe(req: Request): string {
  if (req.query.user) return Buffer.from(String(req.query.user), 'base64').toString('utf8').split(':')[0];
  return String(req.body?.login ?? req.body?.email ?? req.body?.usuario ?? '');
}

/**
 * Rotas de entrar (login e /api/entrar): o resto da rota roda no banco do login. Link de outro app (sso) já traz o banco
 * no token; a assinatura é conferida pela rota, antes de consultar qualquer coisa.
 */
export const bancoDeQuemEntra = (pool: Pool) => async (req: Request, res: Response, next: NextFunction) => {
  let banco: string | undefined;
  try {
    if (req.query.sso) {
      try {
        banco = lerRef(JSON.parse(Buffer.from(String(req.query.sso).split('.')[0], 'base64url').toString('utf8')).uid).banco;
      } catch {
        // token estragado: a rota recusa
      }
      // No padrão: a sessão antiga do navegador (de outro banco, até de um que não existe mais) não vale para quem entra
    } else banco = await comBanco(BANCO_PADRAO, () => bancoDoLogin(pool, loginDe(req)));
  } catch (err) {
    console.error('Banco do login:', err);
    return void res.status(503).json({ success: false, error: 'Banco de dados indisponível. Tente novamente.' });
  }
  comBanco(banco, next);
};
