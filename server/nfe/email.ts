/**
 * Envio da NF-e por e-mail — o "Enviar NFe Email" do exemplo, que lá era o
 * ACBrMail. O XML vai sempre anexado; o PDF do DANFE, quando gerado.
 * O servidor SMTP é o da empresa, gravado no BM-Master (sys_empresas_smtp, Grupos › Empresas ›
 * Configurações › E-mail); aqui ficam só o assunto e a mensagem (Configurações › Email).
 */
import nodemailer from 'nodemailer';
import { pool } from '../db.js';
import { ConfigEmail } from '../config.js';
import { paraBR } from './datas.js';

/** sys_empresas_smtp, só leitura (quem grava é o BM-Master): a conta 'nfe' da empresa ou, sem ela, a 'padrao' */
interface Smtp { host: string; porta: number; usuario: string | null; senha: string | null; remetente: string | null; responder_para: string | null; usa_ssl: number; usa_tls: number }

async function smtpDa(empresaId: number): Promise<Smtp> {
  const [linhas] = await pool.query<any[]>(
    `SELECT host, porta, usuario, senha, remetente, responder_para, usa_ssl, usa_tls FROM sys_empresas_smtp
      WHERE empresa_id = ? AND finalidade IN ('nfe', 'padrao') ORDER BY finalidade = 'padrao' LIMIT 1`,
    [empresaId],
  );
  if (!linhas[0]?.host) {
    throw new Error('O servidor SMTP da empresa não está configurado: grave-o no BM-Master (Grupos › Empresas › Configurações › E-mail).');
  }
  return linhas[0];
}

export interface Anexo {
  nome: string;
  conteudo: Buffer | string;
  tipo?: string;
}

export interface PedidoEmail {
  para: string | string[];
  copia?: string[];
  assunto?: string;
  mensagem?: string;
  anexos?: Anexo[];
  /** Valores para os marcadores {numero}, {chave} etc. do texto configurado */
  variaveis?: Record<string, string>;
}

/** Troca {numero}, {chave}, {dataEmissao}, {razaoSocial}... pelo valor */
function aplicarVariaveis(texto: string, variaveis: Record<string, string> = {}): string {
  return texto.replace(/\{(\w+)\}/g, (_todo, nome) => variaveis[nome] ?? '');
}

export async function enviarEmail(empresaId: number, config: ConfigEmail, pedido: PedidoEmail): Promise<{ messageId: string }> {
  const s = await smtpDa(empresaId);
  const porta = Number(s.porta) || (s.usa_ssl ? 465 : 587);
  const transporte = nodemailer.createTransport({
    host: s.host,
    port: porta,
    secure: !!s.usa_ssl || porta === 465,
    requireTLS: !!s.usa_tls && !s.usa_ssl,
    auth: s.usuario ? { user: s.usuario, pass: s.senha ?? '' } : undefined,
    connectionTimeout: 15_000,
  });

  const variaveis = {
    dataEnvio: paraBR(new Date()),
    ...pedido.variaveis,
  };

  const info = await transporte.sendMail({
    from: s.remetente || s.usuario || undefined,
    replyTo: s.responder_para || undefined,
    to: pedido.para,
    cc: pedido.copia,
    subject: aplicarVariaveis(pedido.assunto || config.assunto, variaveis),
    text: aplicarVariaveis(pedido.mensagem || config.mensagem, variaveis),
    attachments: (pedido.anexos || []).map((a) => ({
      filename: a.nome,
      content: a.conteudo,
      contentType: a.tipo,
    })),
  });

  return { messageId: info.messageId };
}
