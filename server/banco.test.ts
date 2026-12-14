// Banco por requisição. Rodar:  npx tsx server/banco.test.ts
import assert from 'node:assert/strict';
import { BANCO_PADRAO, acharBanco, bancoAtual, bancoDeQuemEntra, bancoDoLogin, comBanco, lerRef, poolPorBanco, refBanco } from './banco.js';

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pool = poolPorBanco((banco) => ({ query: async () => (await espera(5), [[{ banco }]]) }) as any);
const ler = async () => ((await pool.query('')) as any)[0][0].banco;

assert.equal(await ler(), BANCO_PADRAO);
// Requisições simultâneas não se misturam, nem depois de esperas
await Promise.all(
  Array.from({ length: 50 }, (_, i) => {
    const b = `bmerp_${String(i).padStart(6, '0')}`;
    return comBanco(b, async () => {
      await espera(Math.random() * 10);
      assert.equal(await ler(), b);
      assert.equal(bancoAtual(), b);
    });
  }),
);
assert.equal(bancoAtual(), BANCO_PADRAO);
assert.equal(comBanco(undefined, bancoAtual), BANCO_PADRAO); // sessão aberta antes desta versão
assert.throws(() => comBanco('mysql', bancoAtual), /Banco inválido/);

const falso = (r: any) => ({ query: async () => { if (r.code) throw r; return [r]; } }) as any;
assert.equal(await bancoDoLogin(falso([{ banco: 'bmerp_999999' }]), ' Admin@X '), 'bmerp_999999');
assert.equal(await bancoDoLogin(falso([]), 'a'), BANCO_PADRAO);
assert.equal(await bancoDoLogin(falso({ code: 'ER_NO_SUCH_TABLE' }), 'a'), BANCO_PADRAO);
await assert.rejects(bancoDoLogin(falso({ code: 'ER_TABLEACCESS_DENIED_ERROR' }), 'a'));

// Id entre apps: número no padrão; nos outros leva o banco, e quem não conhece o formato não acha registro nenhum
assert.equal(refBanco(7), 7);
assert.deepEqual(lerRef(refBanco(7)), { id: 7 });
const ref = comBanco('bmerp_999999', () => refBanco(7));
assert.deepEqual(lerRef(ref), { id: 7, banco: 'bmerp_999999' });
assert.ok(Number.isNaN(Number(ref)) && Number.isNaN(parseInt(String(ref))));
assert.ok(Number.isNaN(lerRef('mysql:7').id));

// Token sem login: procura em todos os bancos
const variosBancos = poolPorBanco((b) => ({ query: async (sql: string) => [sql.includes('login_banco') ? [{ banco: 'bmerp_999999' }] : b === 'bmerp_999999' && sql === 'demo' ? [1] : []] }) as any);
assert.equal(await acharBanco(variosBancos, 'demo', []), 'bmerp_999999');
assert.equal(await acharBanco(variosBancos, 'nada', []), undefined);

// Login da tela, link do Master e link de outro app
const entrar = (req: any) => new Promise((ok) => void bancoDeQuemEntra({ query: async (_s: string, [l]: any) => [l === 'demo' ? [{ banco: 'bmerp_999999' }] : []] } as any)({ query: {}, ...req }, {} as any, () => ok(bancoAtual())));
for (const body of [{ login: 'Demo ' }, { email: 'demo' }, { usuario: 'demo' }]) assert.equal(await entrar({ body }), 'bmerp_999999');
assert.equal(await entrar({ body: { login: 'outro' } }), BANCO_PADRAO);
assert.equal(await entrar({ query: { user: Buffer.from('demo:a:b').toString('base64') } }), 'bmerp_999999');
assert.equal(await entrar({ query: { sso: `${Buffer.from(JSON.stringify({ uid: ref })).toString('base64url')}.x` } }), 'bmerp_999999');
assert.equal(await entrar({ query: { sso: 'lixo' } }), BANCO_PADRAO);
// Sessão antiga de um banco apagado (o bancoDaSessao já abriu a requisição nele): o login é procurado no padrão
const soPadrao = poolPorBanco((b) => ({ query: async () => { if (b !== BANCO_PADRAO) throw new Error(`Unknown database '${b}'`); return [[]]; } }) as any);
assert.equal(await comBanco('bmerp_000000', () => new Promise((ok) => void bancoDeQuemEntra(soPadrao)({ query: {}, body: { login: 'a' } } as any, {} as any, () => ok(bancoAtual())))), BANCO_PADRAO);
// Teste que simula o banco (pool.query = ...) não pode cair no banco de verdade
const simulado: any = poolPorBanco(() => assert.fail('abriu conexão') as never);
simulado.query = async () => 'simulado';
assert.equal(await comBanco('bmerp_999999', () => simulado.query()), 'simulado');

console.log('banco: ok');
