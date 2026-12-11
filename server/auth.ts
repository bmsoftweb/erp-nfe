/**
 * Autenticação do BMNFe.
 *
 * Antes, o login conferia a senha mas não emitia credencial nenhuma: toda chamada
 * depois dele só mandava o header `x-empresa-id`, e o servidor confiava. Qualquer um
 * com a URL podia cancelar notas, inutilizar numeração ou apagar o certificado.
 *
 * Agora, como no estoqueWeb, o login devolve um token assinado com HMAC-SHA256
 * (SESSION_SECRET). A empresa sai do token — nunca de um header que o cliente
 * controla — e o usuário é relido do banco a cada requisição (com cache curto),
 * então desativar o usuário ou o emitente derruba a sessão em até 30 segundos.
 */
import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { bancoAtual, comBanco, lerRef, refBanco } from './banco.js';
import { pool } from './db.js';

export interface UsuarioSessao {
  id: number;
  empresaId: number;
  nome: string;
  email: string;
  /** sys_usuarios.nivel: super, admin ou user */
  nivel: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      usuario?: UsuarioSessao;
    }
  }
}

const VALIDADE_MS = 1000 * 60 * 60 * 12; // 12 horas
const VALIDADE_MANTER_MS = 1000 * 60 * 60 * 24 * 30; // "Manter Conectado" no login: 30 dias
const CACHE_MS = 30_000;

function segredo(): string {
  const valor = process.env.SESSION_SECRET || '';
  // Segredo curto permitiria forjar token por força bruta
  if (valor.length < 32) {
    throw new Error('SESSION_SECRET não configurado (mínimo de 32 caracteres) no .env ou na Vercel.');
  }
  return valor;
}

function assinarTexto(conteudo: string): string {
  return crypto.createHmac('sha256', segredo()).update(conteudo).digest('base64url');
}

/**
 * Senha lembrada no login (o navegador embutido não tem cofre de senhas): a senha cifrada aqui (AES-256-GCM, chave
 * derivada do SESSION_SECRET), presa ao login (cnpj:usuário). O navegador guarda só isto, que não se lê.
 */
const chaveCifra = () => crypto.createHash('sha256').update(`bmnfe-lembrete:${segredo()}`).digest();

export function cifrarLembrete(login: string, senha: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', chaveCifra(), iv);
  const dados = Buffer.concat([c.update(`lembrete:${login}:${senha}`, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), dados]).toString('base64url');
}

/** A senha do lembrete, se ele for deste login; senão null */
export function abrirLembrete(login: string, lembrete: string): string | null {
  try {
    const b = Buffer.from(lembrete, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', chaveCifra(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    const t = Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    const prefixo = `lembrete:${login}:`;
    return t.startsWith(prefixo) ? t.slice(prefixo.length) : null;
  } catch {
    return null;
  }
}

/** O token leva o usuário (com o banco dele, se não for o padrão), a empresa e a validade, assinados */
export function criarToken(usuarioId: number, empresaId: number, agoraMs = Date.now(), manter = false): string {
  const corpo = Buffer.from(
    JSON.stringify({ uid: refBanco(usuarioId), emp: empresaId, exp: agoraMs + (manter ? VALIDADE_MANTER_MS : VALIDADE_MS) }),
  ).toString('base64url');
  return `${corpo}.${assinarTexto(corpo)}`;
}

/** Devolve o conteúdo do token, ou null se for inválido, adulterado ou vencido */
export function lerToken(token: string, agoraMs = Date.now()): { uid: number; emp: number; banco?: string } | null {
  const [corpo, assinatura] = String(token || '').split('.');
  if (!corpo || !assinatura) return null;

  // Comparação em tempo constante: não deixa medir quantos bytes da assinatura bateram
  const recebida = Buffer.from(assinatura);
  const esperada = Buffer.from(assinarTexto(corpo));
  if (recebida.length !== esperada.length || !crypto.timingSafeEqual(recebida, esperada)) return null;

  try {
    const dados = JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8'));
    // A empresa 0 (testes) é válida: só o id ausente ou fora do formato invalida
    if (!dados?.uid || !Number.isInteger(dados?.emp) || dados.emp < 0 || Number(dados.exp) < agoraMs) return null;
    const { id, banco } = lerRef(dados.uid);
    if (!Number.isInteger(id)) return null;
    return { uid: id, emp: Number(dados.emp), ...(banco && { banco }) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Usuário da sessão
// ---------------------------------------------------------------------------

const cacheUsuarios = new Map<string, { usuario: UsuarioSessao | null; ate: number }>();

async function carregarUsuario(id: number): Promise<UsuarioSessao | null> {
  const chave = `${bancoAtual()}:${id}`; // o mesmo id existe em cada banco
  const emCache = cacheUsuarios.get(chave);
  if (emCache && emCache.ate > Date.now()) return emCache.usuario;

  // Usuário do ERP (sys_usuarios); o emitente é a nfe_empresas da empresa dele (mesmo id: o CNPJ pode se repetir,
  // como a empresa de testes e a verdadeira com o mesmo certificado)
  const [linhas] = await pool.query<any[]>(
    `SELECT u.id, e.id AS empresa_id, u.login AS nome, u.login AS email, u.nivel
       FROM sys_usuarios u
       JOIN sys_empresas se ON se.id = u.empresa_id
       JOIN nfe_empresas e ON e.id = se.id
      WHERE u.id = ? AND u.ativo = 1 AND se.ativo = 1 AND e.ativo = 1
      LIMIT 1`,
    [id],
  );

  const usuario = linhas.length
    ? {
        id: Number(linhas[0].id),
        empresaId: Number(linhas[0].empresa_id),
        nome: String(linhas[0].nome || ''),
        email: String(linhas[0].email || ''),
        nivel: String(linhas[0].nivel || ''),
      }
    : null;

  cacheUsuarios.set(chave, { usuario, ate: Date.now() + CACHE_MS });
  return usuario;
}

/**
 * Exige sessão válida e preenche req.usuario. Tudo em /api passa por aqui, menos
 * o login.
 */
export async function exigirSessao(req: Request, res: Response, next: NextFunction) {
  try {
    const bruto = req.header('authorization') || '';
    const dados = lerToken(bruto.startsWith('Bearer ') ? bruto.slice(7) : '');
    if (!dados) {
      return res.status(401).json({ success: false, error: 'Sessão expirada ou inválida. Entre novamente.' });
    }

    const usuario = await comBanco(dados.banco, () => carregarUsuario(dados.uid));
    // O usuário mudou de empresa, foi desativado ou o emitente foi desativado
    if (!usuario || usuario.empresaId !== dados.emp) {
      return res.status(401).json({ success: false, error: 'Acesso não está mais ativo. Entre novamente.' });
    }

    req.usuario = usuario;
    comBanco(dados.banco, next);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}
