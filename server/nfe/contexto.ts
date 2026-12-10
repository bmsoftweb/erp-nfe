/**
 * Reúne o que toda operação com a SEFAZ precisa: configuração, emitente e
 * certificado da empresa. O certificado fica em cache na memória porque abrir o
 * PKCS#12 custa caro e ele só muda quando é trocado na tela.
 */
import { pool } from '../db.js';
import { bancoAtual } from '../banco.js';
import { ConfigNFe, lerConfig } from '../config.js';
import { carregarPfx, CertificadoCarregado } from './certificado.js';
import { ModeloDFe } from './servicos.js';
import { dataHoraMysql } from './datas.js';

export interface Emitente {
  id: number;
  cnpj: string;
  inscricao_estadual: string;
  razao_social: string;
  nome_fantasia: string;
  logradouro: string;
  numero: string;
  complemento: string;
  bairro: string;
  codigo_municipio: string;
  municipio: string;
  uf: string;
  cep: string;
  fone: string;
  crt: number;
}

/**
 * NT 2026.007: emitente sem IE (e sem "ISENTO") é contribuinte exclusivo do IBS/CBS.
 * A NF-e sai sem a tag IE, sem ICMS, com IBS/CBS em todo item, e é autorizada só na SVRS.
 */
export function emitenteSemIE(emit: Emitente): boolean {
  const ie = (emit.inscricao_estadual || '').trim();
  return !/ISENTO/i.test(ie) && !/\d/.test(ie);
}

export interface Contexto {
  empresaId: number;
  config: ConfigNFe;
  emitente: Emitente;
  certificado: CertificadoCarregado;
  modelo: ModeloDFe;
  /** PAF-NFC-e de SC (Ato DIAT 54/2026): todo DF-e do emitente de SC sai identificado com ele, inclusive o da tela do BMNFe */
  paf?: { nome: string; versao: string; /** estado do PAF: as regras específicas de cada um testam ele */ uf: string } | null;
}

/** Nome do PAF-NFC-e único do ERP (o mesmo PAF.nome do erp-pdv e do erp-vendas) */
const NOME_PAF = 'BM-PDV';

/** Estados cujo PAF-NFC-e o sistema atende (o mesmo PAF_UFS do erp-master): cada estado tem os seus requisitos */
const PAF_UFS = ['SC'];

/**
 * UF do PAF-NFC-e que a filial do emitente segue (sys_empresas.paf_uf, pelo id: o CNPJ pode se repetir; null = não usa PAF).
 * Antes do script extras/2026-11-29_sys_empresas_paf_uf.sql do erp-pdv vale a regra antiga: emitente de SC usa o PAF.
 */
export async function pafUfDo(emitente: Emitente): Promise<string | null> {
  const [[e]] = await pool
    .query<any[]>('SELECT paf_uf FROM sys_empresas WHERE id = ?', [emitente.id])
    .catch((err) => {
      if (err?.code === 'ER_BAD_FIELD_ERROR') return [[{ paf_uf: String(emitente.uf).toUpperCase() === 'SC' ? 'SC' : null }]] as any;
      throw err;
    });
  return e?.paf_uf ? String(e.paf_uf).toUpperCase() : null;
}

/**
 * PAF-NFC-e da filial (sys_empresas.paf_uf). No de SC, o Anexo 11 do RICMS/SC (arts. 94, § 8º, e 95-B) quer NF-e e
 * NFC-e do varejo saindo só pelo PAF, então a nota digitada na tela também leva o verProc e o obsFisco "PAF"
 * (Requisito IV, § 4º). A versão vem da sys_paf (extras/2026-11-23_sys_paf_versao.sql do erp-pdv); sem a tabela,
 * fica sem PAF.
 */
async function pafDo(emitente: Emitente) {
  const uf = await pafUfDo(emitente);
  if (!uf) return null;
  // Estado sem as regras no sistema (gravado direto no banco): recusa, para não emitir como se não usasse PAF
  if (!PAF_UFS.includes(uf)) throw new Error(`A filial está marcada para o PAF-NFC-e de ${uf}, que o sistema ainda não atende. Ajuste no Master (Empresas).`);
  // Só a falta da tabela é "sem PAF"; outro erro do banco não pode desligar as proteções do PAF
  let semTabela = false;
  const [[p]] = await pool.query<any[]>('SELECT versao FROM sys_paf WHERE id = 1').catch((e) => {
    if (e?.code === 'ER_NO_SUCH_TABLE') { semTabela = true; return [[]] as any; }
    throw e;
  });
  if (semTabela) return null;
  // Tabela criada sem a linha (ou sem versão): erro, para o PAF não ser desligado em silêncio
  if (!String(p?.versao ?? '').trim()) throw new Error('PAF-NFC-e: a tabela sys_paf existe, mas sem a versão (linha id = 1). Grave a versão do PAF antes de emitir.');
  return { nome: NOME_PAF, versao: String(p.versao).trim(), uf };
}

/** Cache pela data de atualização: um certificado novo gravado no BM-Master vale na próxima operação */
const cacheCertificado = new Map<string, { atualizadoEm: string; cert: CertificadoCarregado }>();

export async function carregarCertificado(empresaId: number): Promise<CertificadoCarregado> {
  const [linhas] = await pool.query<any[]>(
    'SELECT arquivo, senha, atualizado_em FROM sys_empresas_certificados WHERE empresa_id = ? LIMIT 1',
    [empresaId],
  );
  if (!linhas.length) {
    throw new Error('Nenhum certificado digital cadastrado. Grave o arquivo .pfx no BM-Master (Grupos › Empresas › Configurações).');
  }

  const { arquivo, senha, atualizado_em } = linhas[0];
  const emCache = cacheCertificado.get(`${bancoAtual()}:${empresaId}`);
  if (emCache && emCache.atualizadoEm === String(atualizado_em)) return emCache.cert;

  const cert = carregarPfx(Buffer.from(arquivo), senha);
  cacheCertificado.set(`${bancoAtual()}:${empresaId}`, { atualizadoEm: String(atualizado_em), cert });
  return cert;
}

export async function carregarEmitente(empresaId: number): Promise<Emitente> {
  const [linhas] = await pool.query<any[]>('SELECT * FROM nfe_empresas WHERE id = ? LIMIT 1', [empresaId]);
  if (!linhas.length) throw new Error('Emitente não encontrado.');
  return linhas[0] as Emitente;
}

export async function montarContexto(empresaId: number): Promise<Contexto> {
  const [config, emitente, certificado] = await Promise.all([
    lerConfig(empresaId),
    carregarEmitente(empresaId),
    carregarCertificado(empresaId),
  ]);

  if (certificado.info.diasParaVencer < 0) {
    throw new Error(
      `O certificado digital venceu em ${certificado.info.validoAte.toLocaleDateString('pt-BR')}.`,
    );
  }

  return {
    empresaId,
    config,
    emitente,
    certificado,
    modelo: config.geral.modeloDF === '65' ? 'NFCe' : 'NFe',
    paf: await pafDo(emitente),
  };
}

export interface RegistroLog {
  operacao: string;
  url?: string;
  chave?: string;
  sucesso: boolean;
  codigoStatus?: number;
  motivo?: string;
  duracaoMs?: number;
  envio?: string;
  retorno?: string;
}

export async function registrarLog(empresaId: number, reg: RegistroLog) {
  try {
    await pool.query(
      `INSERT INTO nfe_log
         (empresa_id, operacao, url, chave, sucesso, codigo_status, motivo, duracao_ms, envio, retorno, criado_em)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        empresaId,
        reg.operacao,
        reg.url?.slice(0, 255) || null,
        reg.chave || null,
        reg.sucesso ? 1 : 0,
        reg.codigoStatus ?? null,
        reg.motivo?.slice(0, 255) || null,
        reg.duracaoMs ?? null,
        reg.envio || null,
        reg.retorno || null,
        dataHoraMysql(),
      ],
    );
  } catch (err) {
    // O log nunca pode derrubar a operação que ele está registrando
    console.warn('Falha ao gravar o log da operação:', err);
  }
}
