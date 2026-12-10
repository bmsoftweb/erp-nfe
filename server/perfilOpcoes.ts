import { pool } from './db.js';

const SIGLA = 'NFE';

/** Opções do menu deste módulo que o perfil do operador libera (sys_perfis.acessos, do BM-Master); null = todas */
export async function opcoesDoPerfil(usuarioId: number): Promise<string[] | null> {
  try {
    const [[r]]: any = await pool.query(
      `SELECT p.acessos, m.id, m.pai_id FROM sys_usuarios u JOIN sys_perfis p ON p.id = u.perfil_id JOIN sys_modulos m ON m.sigla = ?
        WHERE u.id = ? AND u.nivel = 'user' AND p.acessos IS NOT NULL LIMIT 1`,
      [SIGLA, usuarioId],
    );
    if (!r) return null;
    const a = typeof r.acessos === 'string' ? JSON.parse(r.acessos) : r.acessos;
    const v = a?.[r.id] ?? a?.[r.pai_id];
    return Array.isArray(v) ? v : null;
  } catch (err: any) {
    if (err?.code === 'ER_BAD_FIELD_ERROR') return null; // banco sem o script 2026-12-10_perfis_por_grupo.sql
    throw err;
  }
}
