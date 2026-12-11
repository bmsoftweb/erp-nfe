import { Emitente, Usuario } from '../types';

/**
 * Sessão e "Manter Conectado":
 * ligado grava no localStorage (token de 30 dias), desligado no sessionStorage (12 h). A senha nunca
 * é guardada; o que autentica as chamadas é o token do login, que vence em 12 horas.
 */

const SESSAO_USUARIO = 'bmnfe_session_user';
const SESSAO_EMPRESA = 'bmnfe_session_empresa';
const SESSAO_TOKEN = 'bmnfe_session_token';
const CHAVES_SESSAO = [SESSAO_USUARIO, SESSAO_EMPRESA, SESSAO_TOKEN];

export interface LoginSalvo {
  cnpj: string;
  usuario: string;
}

/** O acesso ao storage pode lançar exceção (modo privado, bloqueio de cookies) */
function seguro<T>(fn: () => T, padrao: T): T {
  try {
    return fn();
  } catch {
    return padrao;
  }
}

function lerJson<T>(chave: string): T | null {
  return seguro(() => {
    const bruto = localStorage.getItem(chave) ?? sessionStorage.getItem(chave);
    return bruto ? (JSON.parse(bruto) as T) : null;
  }, null);
}

export function lerSessao(): { usuario: Usuario | null; empresa: Emitente | null; token: string | null } {
  const token = lerJson<string>(SESSAO_TOKEN);
  // Sessão guardada antes da autenticação existir não tem token: vale como deslogado
  if (!token) return { usuario: null, empresa: null, token: null };
  return {
    usuario: lerJson<Usuario>(SESSAO_USUARIO),
    empresa: lerJson<Emitente>(SESSAO_EMPRESA),
    token,
  };
}

export function salvarSessao(usuario: Usuario, empresa: Emitente, token: string, lembrar: boolean) {
  seguro(() => {
    const destino = lembrar ? localStorage : sessionStorage;
    const outro = lembrar ? sessionStorage : localStorage;
    destino.setItem(SESSAO_USUARIO, JSON.stringify(usuario));
    destino.setItem(SESSAO_EMPRESA, JSON.stringify(empresa));
    destino.setItem(SESSAO_TOKEN, JSON.stringify(token));
    // Evita que sobre uma cópia no armazenamento que não foi escolhido
    for (const chave of CHAVES_SESSAO) outro.removeItem(chave);
  }, undefined);
}

export function limparSessao() {
  seguro(() => {
    for (const s of [localStorage, sessionStorage]) {
      for (const chave of CHAVES_SESSAO) s.removeItem(chave);
    }
  }, undefined);
}

/** Última escolha do "Manter Conectado" (o toggle do login começa nela) */
const CHAVE_MANTER = 'bmnfe_manter';

export const manterConectado = () => seguro(() => localStorage.getItem(CHAVE_MANTER) === '1', false);

export function escolherManter(v: boolean) {
  seguro(() => localStorage.setItem(CHAVE_MANTER, v ? '1' : '0'), undefined);
}

/** Último CNPJ e usuário que entraram neste navegador: o login já vem com eles */
const CHAVE_LOGIN = 'bmnfe_ultimo_login';

export function ultimoLogin(): LoginSalvo | null {
  return seguro(() => JSON.parse(localStorage.getItem(CHAVE_LOGIN) || 'null') as LoginSalvo | null, null);
}

export function guardarLogin(dados: LoginSalvo) {
  seguro(() => localStorage.setItem(CHAVE_LOGIN, JSON.stringify(dados)), undefined);
}

/**
 * Senha lembrada: o que o servidor devolve no login (a senha cifrada por ele, presa ao cnpj:usuário). Não se lê aqui;
 * o login manda isto no lugar da senha. Some ao entrar com outra senha ou quando o servidor recusar.
 */
const CHAVE_LEMBRETE = 'bmnfe_lembrete';
const idLogin = (cnpj: string, usuario: string) => `${cnpj.replace(/\D/g, '')}:${usuario.trim().toLowerCase()}`;

export function lembreteDe(cnpj: string, usuario: string): string {
  return seguro(() => {
    const l = JSON.parse(localStorage.getItem(CHAVE_LEMBRETE) || 'null') as { login: string; lembrete: string } | null;
    return l && l.login === idLogin(cnpj, usuario) ? l.lembrete : '';
  }, '');
}

export function guardarLembrete(cnpj: string, usuario: string, lembrete: string | null) {
  seguro(() => {
    if (lembrete) localStorage.setItem(CHAVE_LEMBRETE, JSON.stringify({ login: idLogin(cnpj, usuario), lembrete }));
    else localStorage.removeItem(CHAVE_LEMBRETE);
  }, undefined);
}

/** "Limpar" da tela de login: esquece o último login e a senha lembrada */
export function esquecerLogin() {
  seguro(() => {
    localStorage.removeItem(CHAVE_LOGIN);
    localStorage.removeItem(CHAVE_LEMBRETE);
  }, undefined);
}
