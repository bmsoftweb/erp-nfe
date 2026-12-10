/**
 * DANFE em PDF, gerado com pdfkit.
 *
 * O exemplo Delphi delega para o FortesReport (ACBrNFeDANFeRL); aqui o desenho é
 * feito direto, seguindo o Manual de Integração: o mesmo conjunto de quadros
 * obrigatórios, canhoto, código de barras CODE128C da chave e tabela de itens.
 * O formato do modelo 55 segue o tpImp (retrato, paisagem ou DANFE simplificado);
 * para a NFC-e sai o DANFE NFC-e em bobina, com o QR-Code.
 */
import fs from 'node:fs/promises';
import PDFDocument from 'pdfkit';
import bwipjs from 'bwip-js/node';
import { lerXml, valorTag } from './xml.js';
import { paraBR } from './datas.js';
import { situacaoPeloStatus } from './concentrador.js';

const MM = 2.834645669; // 1 mm em pontos
const CINZA = '#444444';
/** Espessura das bordas: 0,25 pt é cerca de um ponto de impressora a 300 dpi (linha bem fina) */
const LINHA = 0.25;
/** Raio dos cantos arredondados dos quadros */
const RAIO = 2;
/** Altura das maiúsculas e dígitos em relação ao tamanho da fonte (Helvetica): base da centralização vertical */
const ALTURA_MAIUSCULA = 0.72;

/** Valor com casas fixas; zero ou ausente sai "0,00", como pede o quadro do DANFE */
function moeda(valor: any, casas = 2): string {
  const n = Number(valor ?? 0);
  if (!Number.isFinite(n)) return '';
  return n.toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });
}

function chaveFormatada(chave: string): string {
  return (chave.match(/.{1,4}/g) || []).join(' ');
}

function comoLista<T>(valor: T | T[] | undefined): T[] {
  if (!valor) return [];
  return Array.isArray(valor) ? valor : [valor];
}

async function codigoDeBarras(texto: string, largura: number, altura: number): Promise<Buffer> {
  return bwipjs.toBuffer({
    bcid: 'code128',
    text: texto,
    scale: 3,
    height: altura,
    includetext: false,
    width: largura,
  });
}

async function qrcode(texto: string): Promise<Buffer> {
  return bwipjs.toBuffer({ bcid: 'qrcode', text: texto, scale: 4, includetext: false });
}

/** Imagem da logomarca (URL, data: URI ou caminho no servidor); sem ela o DANFE sai só com o texto */
async function carregarLogo(origem?: string): Promise<Buffer | null> {
  const s = origem?.trim();
  if (!s) return null;
  try {
    if (s.startsWith('data:')) return Buffer.from(s.slice(s.indexOf(',') + 1), 'base64');
    if (/^https?:\/\//i.test(s)) {
      const r = await fetch(s, { signal: AbortSignal.timeout(10000) });
      return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
    }
    return await fs.readFile(s);
  } catch {
    return null;
  }
}

/** modFrete no quadro do transportador */
const MODALIDADE_FRETE: Record<string, string> = {
  '0': '0 - Remetente (CIF)',
  '1': '1 - Destinatário (FOB)',
  '2': '2 - Terceiros',
  '3': '3 - Próprio Remetente',
  '4': '4 - Próprio Destinatário',
  '9': '9 - Sem Frete',
};

export interface OpcoesDanfe {
  /** URL, data: URI ou caminho de imagem da logomarca (PNG ou JPEG) */
  logo?: string;
  /** A logomarca já traz nome e endereço: ocupa o quadro do emitente inteiro, sem os dados dele */
  expandirLogo?: boolean;
  /** Imprime a tarja de homologação */
  homologacao?: boolean;
  /** Formato atual da série (1 retrato, 2 paisagem, 3 simplificado); sem ele vale o tpImp do XML */
  formato?: number;
  /** NFC-e: rodapé do caixa (o erp-pdv manda operador, número do caixa e versão) */
  rodape?: { operador?: string; empresa?: number | string; caixa?: number | string; versao?: string };
  /** NFC-e: 'estabelecimento' imprime a marca da 2ª via da contingência (RICMS/SC Anexo 11, art. 104, § 6º) */
  via?: 'estabelecimento';
}

/**
 * @param xml nfeProc (NF-e + protocolo) ou a própria NFe, quando ainda não autorizada
 */
export async function gerarDanfe(xml: string, opcoes: OpcoesDanfe = {}): Promise<Buffer> {
  const doc = lerXml(xml);
  const nfe = doc?.nfeProc?.NFe || doc?.NFe;
  if (!nfe?.infNFe) throw new Error('O XML informado não contém uma NF-e.');

  const inf = nfe.infNFe;
  const chave = String(inf['@Id'] || '').replace(/\D/g, '');
  const modelo = String(inf.ide?.mod || '55');

  if (modelo === '65') return danfceBobina(inf, chave, xml, opcoes);
  // Formato atual da série ou, sem ele, o tpImp gravado na emissão: 1 retrato, 2 paisagem, 3 simplificado
  const tpImp = String(opcoes.formato ?? inf.ide?.tpImp ?? '1');
  return tpImp === '3' ? danfeSimplificado(inf, chave, xml, opcoes) : danfeRetrato(inf, chave, xml, opcoes, tpImp === '2');
}

// ---------------------------------------------------------------------------
// DANFE modelo 55
// ---------------------------------------------------------------------------

async function danfeRetrato(inf: any, chave: string, xml: string, opcoes: OpcoesDanfe, paisagem: boolean): Promise<Buffer> {
  const pdf = new PDFDocument({
    size: 'A4',
    layout: paisagem ? 'landscape' : 'portrait',
    margin: 5 * MM,
    info: { Title: `DANFE ${inf.ide?.nNF || ''}`, Author: inf.emit?.xNome || '' },
  });

  const pedacos: Buffer[] = [];
  pdf.on('data', (d) => pedacos.push(d));
  const pronto = new Promise<Buffer>((resolve) => pdf.on('end', () => resolve(Buffer.concat(pedacos))));

  const esq = pdf.page.margins.left;
  const larg = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
  const protocolo = valorTag(xml, 'nProt');
  const dataProtocolo = valorTag(xml, 'dhRecbto');

  const quadro = (x: number, y: number, w: number, h: number) => {
    pdf.lineWidth(LINHA).strokeColor(CINZA).roundedRect(x, y, w, h, RAIO).stroke();
  };

  /** Topo do texto para as maiúsculas ficarem no meio do espaço entre `de` e `ate` */
  const centroVertical = (de: number, ate: number, tamanho: number) => de + (ate - de - tamanho * ALTURA_MAIUSCULA) / 2;

  const campo = (x: number, y: number, w: number, h: number, rotulo: string, valor: string, opts: { tamanho?: number; centro?: boolean; direita?: boolean } = {}) => {
    quadro(x, y, w, h);
    const tamRotulo = 4.6;
    pdf.fontSize(tamRotulo).fillColor(CINZA).font('Helvetica').text(rotulo.toUpperCase(), x + 2, y + 1.5, { width: w - 4, lineBreak: false });
    // O valor fica centrado no espaço que sobra abaixo do rótulo
    const tamanho = opts.tamanho ?? 7;
    pdf.fontSize(tamanho).fillColor('#000').font('Helvetica-Bold').text(valor || '', x + 2, centroVertical(y + 1.5 + tamRotulo * ALTURA_MAIUSCULA, y + h, tamanho), {
      width: w - 4,
      align: opts.centro ? 'center' : opts.direita ? 'right' : 'left',
      lineBreak: false,
    });
  };

  let y = pdf.page.margins.top;

  // ---- Canhoto ----
  const alturaCanhoto = 12 * MM;
  quadro(esq, y, larg - 35 * MM, alturaCanhoto);
  pdf.fontSize(5.5).font('Helvetica').fillColor('#000')
    .text(
      `RECEBEMOS DE ${inf.emit?.xNome || ''} OS PRODUTOS CONSTANTES DA NOTA FISCAL INDICADA AO LADO. `,
      esq + 2, y + 2, { width: larg - 39 * MM, continued: true },
    )
    .font('Helvetica-Bold').text(`VALOR TOTAL: R$ ${moeda(inf.total?.ICMSTot?.vNF)}`);
  pdf.fontSize(5).font('Helvetica').text('DATA DE RECEBIMENTO', esq + 2, y + alturaCanhoto - 6 * MM);
  pdf.text('IDENTIFICAÇÃO E ASSINATURA DO RECEBEDOR', esq + 30 * MM, y + alturaCanhoto - 6 * MM);
  pdf.moveTo(esq + 2, y + alturaCanhoto - 2 * MM).lineTo(esq + larg - 37 * MM, y + alturaCanhoto - 2 * MM).stroke();

  quadro(esq + larg - 35 * MM, y, 35 * MM, alturaCanhoto);
  pdf.fontSize(8).font('Helvetica-Bold').text('NF-e', esq + larg - 35 * MM, y + 2, { width: 35 * MM, align: 'center' });
  pdf.fontSize(7).text(
    `Nº ${String(inf.ide?.nNF || '').padStart(9, '0')}\nSÉRIE ${String(inf.ide?.serie || '').padStart(3, '0')}`,
    esq + larg - 35 * MM, y + 12, { width: 35 * MM, align: 'center' },
  );

  y += alturaCanhoto + 2 * MM;

  // ---- Identificação do emitente / chave ----
  const alturaCab = 28 * MM;
  const largEmit = larg * 0.42;
  const largDanfe = larg * 0.22;

  quadro(esq, y, largEmit, alturaCab);
  // Logomarca: ou ocupa o quadro inteiro (já traz nome e endereço), ou fica à esquerda dos dados do emitente
  const logo = await carregarLogo(opcoes.logo);
  let larguraLogo = 0;
  if (logo) {
    const expandir = !!opcoes.expandirLogo;
    const caixa: [number, number] = expandir ? [largEmit - 6, alturaCab - 6] : [alturaCab - 6, alturaCab - 6];
    try {
      pdf.image(logo, esq + 3, y + 3, { fit: caixa, align: 'center', valign: 'center' });
      larguraLogo = expandir ? largEmit : caixa[0] + 3;
    } catch {
      // Não é PNG nem JPEG: sai só o texto
    }
  }
  if (larguraLogo < largEmit) {
    const xTexto = esq + 3 + larguraLogo;
    const largTexto = largEmit - 6 - larguraLogo;
    pdf.fontSize(9).font('Helvetica-Bold').fillColor('#000')
      .text(inf.emit?.xNome || '', xTexto, y + 3, { width: largTexto });
    const ender = inf.emit?.enderEmit || {};
    pdf.fontSize(6).font('Helvetica').text(
      [
        `${ender.xLgr || ''}, ${ender.nro || ''} ${ender.xCpl || ''}`.trim(),
        `${ender.xBairro || ''} - ${ender.xMun || ''}/${ender.UF || ''}`,
        `CEP ${ender.CEP || ''}   Fone ${ender.fone || ''}`,
        `CNPJ ${inf.emit?.CNPJ || ''}   IE ${inf.emit?.IE || ''}`,
      ].join('\n'),
      xTexto, pdf.y + 4, { width: largTexto },
    );
  }

  quadro(esq + largEmit, y, largDanfe, alturaCab);
  pdf.fontSize(12).font('Helvetica-Bold').text('DANFE', esq + largEmit, y + 3, { width: largDanfe, align: 'center' });
  pdf.fontSize(5.5).font('Helvetica').text(
    'Documento Auxiliar da Nota Fiscal Eletrônica',
    esq + largEmit, y + 18, { width: largDanfe, align: 'center' },
  );
  pdf.fontSize(6).font('Helvetica-Bold').text(
    `${inf.ide?.tpNF === '0' ? '0 - ENTRADA' : '1 - SAÍDA'}`,
    esq + largEmit, y + 30, { width: largDanfe, align: 'center' },
  );
  pdf.fontSize(8).text(
    `Nº ${String(inf.ide?.nNF || '').padStart(9, '0')}\nSÉRIE ${String(inf.ide?.serie || '').padStart(3, '0')}`,
    esq + largEmit, y + 42, { width: largDanfe, align: 'center' },
  );

  // Código de barras da chave
  const xBarras = esq + largEmit + largDanfe;
  const largBarras = larg - largEmit - largDanfe;
  quadro(xBarras, y, largBarras, alturaCab * 0.45);
  try {
    const barras = await codigoDeBarras(chave, 90, 10);
    pdf.image(barras, xBarras + 4, y + 3, { width: largBarras - 8, height: alturaCab * 0.45 - 8 });
  } catch {
    pdf.fontSize(6).text(chave, xBarras + 4, y + 10, { width: largBarras - 8 });
  }

  campo(xBarras, y + alturaCab * 0.45, largBarras, alturaCab * 0.27, 'Chave de Acesso', chaveFormatada(chave), { tamanho: 6, centro: true });
  campo(xBarras, y + alturaCab * 0.72, largBarras, alturaCab * 0.28, 'Protocolo de Autorização de Uso',
    protocolo ? `${protocolo} - ${paraBR(dataProtocolo)}` : 'NÃO AUTORIZADA', { tamanho: 6, centro: true });

  y += alturaCab;

  campo(esq, y, larg, 7 * MM, 'Natureza da Operação', inf.ide?.natOp || '');
  y += 7 * MM;

  campo(esq, y, larg / 3, 7 * MM, 'Inscrição Estadual', inf.emit?.IE || '');
  campo(esq + larg / 3, y, larg / 3, 7 * MM, 'Inscr. Estadual do Subst. Tributário', inf.emit?.IEST || '');
  campo(esq + (2 * larg) / 3, y, larg / 3, 7 * MM, 'CNPJ', inf.emit?.CNPJ || '');
  y += 7 * MM + 2 * MM;

  // ---- Destinatário ----
  pdf.fontSize(6).font('Helvetica-Bold').fillColor('#000').text('DESTINATÁRIO / REMETENTE', esq, y + 1);
  y += 5 * MM;

  const dest = inf.dest || {};
  const enderDest = dest.enderDest || {};
  campo(esq, y, larg * 0.6, 7 * MM, 'Nome / Razão Social', dest.xNome || '');
  campo(esq + larg * 0.6, y, larg * 0.22, 7 * MM, 'CNPJ / CPF', dest.CNPJ || dest.CPF || dest.idEstrangeiro || '');
  campo(esq + larg * 0.82, y, larg * 0.18, 7 * MM, 'Data de Emissão', paraBR(inf.ide?.dhEmi, false), { centro: true });
  y += 7 * MM;

  campo(esq, y, larg * 0.45, 7 * MM, 'Endereço', `${enderDest.xLgr || ''}, ${enderDest.nro || ''}`);
  campo(esq + larg * 0.45, y, larg * 0.2, 7 * MM, 'Bairro', enderDest.xBairro || '');
  campo(esq + larg * 0.65, y, larg * 0.17, 7 * MM, 'CEP', enderDest.CEP || '');
  campo(esq + larg * 0.82, y, larg * 0.18, 7 * MM, 'Data Saída/Entrada', paraBR(inf.ide?.dhSaiEnt, false), { centro: true });
  y += 7 * MM;

  campo(esq, y, larg * 0.45, 7 * MM, 'Município', `${enderDest.xMun || ''}`);
  campo(esq + larg * 0.45, y, larg * 0.1, 7 * MM, 'UF', enderDest.UF || '', { centro: true });
  campo(esq + larg * 0.55, y, larg * 0.27, 7 * MM, 'Inscrição Estadual', dest.IE || '');
  campo(esq + larg * 0.82, y, larg * 0.18, 7 * MM, 'Fone', enderDest.fone || '', { centro: true });
  y += 7 * MM + 2 * MM;

  // ---- Totais ----
  pdf.fontSize(6).font('Helvetica-Bold').fillColor('#000').text('CÁLCULO DO IMPOSTO', esq, y + 1);
  y += 5 * MM;

  const tot = inf.total?.ICMSTot || {};
  // Três linhas de seis, como no quadro "Cálculo do Imposto" do MOC
  const colunas: [string, string][][] = [
    [
      ['Base de Cálculo do ICMS', moeda(tot.vBC)],
      ['Valor do ICMS', moeda(tot.vICMS)],
      ['Base de Cálculo do ICMS ST', moeda(tot.vBCST)],
      ['Valor do ICMS ST', moeda(tot.vST)],
      ['Valor do FCP', moeda(tot.vFCP)],
      ['Valor do FCP ST', moeda(tot.vFCPST)],
    ],
    [
      ['Valor do Imp. Importação', moeda(tot.vII)],
      ['Valor Total do IPI', moeda(tot.vIPI)],
      ['V. ICMS UF Destino', moeda(tot.vICMSUFDest)],
      ['V. FCP UF Destino', moeda(tot.vFCPUFDest)],
      ['Valor do ICMS Desonerado', moeda(tot.vICMSDeson)],
      ['V. Aprox. dos Tributos', moeda(tot.vTotTrib)],
    ],
    [
      ['Valor Total dos Produtos', moeda(tot.vProd)],
      ['Valor do Frete', moeda(tot.vFrete)],
      ['Valor do Seguro', moeda(tot.vSeg)],
      ['Desconto', moeda(tot.vDesc)],
      ['Outras Despesas', moeda(tot.vOutro)],
      ['Valor Total da Nota', moeda(tot.vNF)],
    ],
  ];

  const linhaDeCampos = (linha: [string, string][]) => {
    const largCampo = larg / linha.length;
    linha.forEach(([rotulo, valor], i) => {
      campo(esq + i * largCampo, y, largCampo, 7 * MM, rotulo, valor, { direita: true });
    });
    y += 7 * MM;
  };

  colunas.forEach(linhaDeCampos);
  y += 2 * MM;

  // ---- ICMS monofásico (combustíveis) ----
  // As tags só existem no XML quando algum item é monofásico
  if (tot.qBCMono !== undefined) {
    pdf.fontSize(6).font('Helvetica-Bold').fillColor('#000').text('ICMS MONOFÁSICO — COMBUSTÍVEIS', esq, y + 1);
    y += 5 * MM;
    linhaDeCampos([
      ['Quantidade Tributada', moeda(tot.qBCMono)],
      ['Valor do ICMS Monofásico', moeda(tot.vICMSMono)],
      ['Qtd. Tributada c/ Retenção', moeda(tot.qBCMonoReten)],
      ['ICMS Monofásico Retido', moeda(tot.vICMSMonoReten)],
      ['Qtd. Retida Anteriormente', moeda(tot.qBCMonoRet)],
      ['ICMS Retido Anteriormente', moeda(tot.vICMSMonoRet)],
    ]);
    y += 2 * MM;
  }

  // ---- IBS / CBS / IS (reforma tributária) ----
  const ibscbs = inf.total?.IBSCBSTot;
  const seletivo = inf.total?.ISTot;
  if (ibscbs || seletivo) {
    pdf.fontSize(6).font('Helvetica-Bold').fillColor('#000').text('IBS / CBS / IS — REFORMA TRIBUTÁRIA', esq, y + 1);
    y += 5 * MM;
    const ibs = ibscbs?.gIBS || {};
    linhaDeCampos([
      ['Base de Cálculo IBS/CBS', moeda(ibscbs?.vBCIBSCBS)],
      ['Valor do IBS UF', moeda(ibs.gIBSUF?.vIBSUF)],
      ['Valor do IBS Município', moeda(ibs.gIBSMun?.vIBSMun)],
      ['Valor Total do IBS', moeda(ibs.vIBS)],
      ['Valor da CBS', moeda(ibscbs?.gCBS?.vCBS)],
      ['Valor do Imposto Seletivo', moeda(seletivo?.vIS)],
    ]);
    y += 2 * MM;
  }

  // ---- Transportador / volumes ----
  const transp = inf.transp || {};
  const transporta = transp.transporta || {};
  const veiculo = transp.veicTransp || {};
  const volumes = comoLista<any>(transp.vol);
  // Vários grupos de volume viram uma linha: quantidades e pesos somados, textos diferentes juntados
  const somaVolumes = (tag: string) => volumes.reduce((s, v) => s + Number(v[tag] || 0), 0);
  const textoVolumes = (tag: string) => [...new Set(volumes.map((v) => v[tag]).filter(Boolean))].join(' / ');

  pdf.fontSize(6).font('Helvetica-Bold').fillColor('#000').text('TRANSPORTADOR / VOLUMES TRANSPORTADOS', esq, y + 1);
  y += 5 * MM;
  const linhaTransp = (linha: [string, string, number, ('centro' | 'direita')?][]) => {
    let x = esq;
    for (const [rotulo, valor, fracao, alinhar] of linha) {
      campo(x, y, larg * fracao, 7 * MM, rotulo, valor, { centro: alinhar === 'centro', direita: alinhar === 'direita' });
      x += larg * fracao;
    }
    y += 7 * MM;
  };
  linhaTransp([
    ['Nome / Razão Social', transporta.xNome || '', 0.3],
    ['Frete por Conta', MODALIDADE_FRETE[String(transp.modFrete ?? '')] || String(transp.modFrete ?? ''), 0.16],
    ['Código ANTT', veiculo.RNTC || '', 0.11],
    ['Placa do Veículo', veiculo.placa || '', 0.11, 'centro'],
    ['UF', veiculo.UF || '', 0.05, 'centro'],
    ['CNPJ / CPF', transporta.CNPJ || transporta.CPF || '', 0.27],
  ]);
  linhaTransp([
    ['Endereço', transporta.xEnder || '', 0.41],
    ['Município', transporta.xMun || '', 0.27],
    ['UF', transporta.UF || '', 0.05, 'centro'],
    ['Inscrição Estadual', transporta.IE || '', 0.27],
  ]);
  linhaTransp([
    ['Quantidade', volumes.length ? String(somaVolumes('qVol')) : '', 0.12, 'direita'],
    ['Espécie', textoVolumes('esp'), 0.18],
    ['Marca', textoVolumes('marca'), 0.18],
    ['Numeração', textoVolumes('nVol'), 0.18],
    ['Peso Bruto', volumes.length ? moeda(somaVolumes('pesoB'), 3) : '', 0.17, 'direita'],
    ['Peso Líquido', volumes.length ? moeda(somaVolumes('pesoL'), 3) : '', 0.17, 'direita'],
  ]);
  y += 2 * MM;

  // ---- Itens ----
  pdf.fontSize(6).font('Helvetica-Bold').fillColor('#000').text('DADOS DOS PRODUTOS / SERVIÇOS', esq, y + 1);
  y += 5 * MM;

  // Colunas do quadro de produtos do MOC; `icms` é o grupo variável (ICMS00, ICMSSN102...)
  const ipiDe = (imp: any) => imp?.IPI?.IPITrib;
  const cols = [
    { titulo: 'CÓDIGO', largura: 0.07, campo: (p: any) => p.cProd },
    { titulo: 'DESCRIÇÃO', largura: 0.255, campo: (p: any) => p.xProd },
    { titulo: 'NCM/SH', largura: 0.06, campo: (p: any) => p.NCM },
    { titulo: 'O/CST', largura: 0.045, campo: (_p: any, icms: any) => (icms ? `${icms.orig ?? ''}${icms.CST ?? icms.CSOSN ?? ''}` : '') },
    { titulo: 'CFOP', largura: 0.04, campo: (p: any) => p.CFOP },
    { titulo: 'UN', largura: 0.035, campo: (p: any) => p.uCom },
    { titulo: 'QTD', largura: 0.065, campo: (p: any) => moeda(p.qCom, 4), direita: true },
    { titulo: 'VL. UNIT.', largura: 0.075, campo: (p: any) => moeda(p.vUnCom), direita: true },
    { titulo: 'VL. TOTAL', largura: 0.075, campo: (p: any) => moeda(p.vProd), direita: true },
    { titulo: 'BC ICMS', largura: 0.07, campo: (_p: any, icms: any) => moeda(icms?.vBC), direita: true },
    { titulo: 'VL. ICMS', largura: 0.065, campo: (_p: any, icms: any) => moeda(icms?.vICMS), direita: true },
    { titulo: 'VL. IPI', largura: 0.06, campo: (_p: any, _i: any, imp: any) => moeda(ipiDe(imp)?.vIPI), direita: true },
    { titulo: '% ICMS', largura: 0.045, campo: (_p: any, icms: any) => moeda(icms?.pICMS), direita: true },
    { titulo: '% IPI', largura: 0.04, campo: (_p: any, _i: any, imp: any) => moeda(ipiDe(imp)?.pIPI), direita: true },
  ];

  const alturaLinha = 4.5 * MM;
  const desenharCabecalhoItens = () => {
    quadro(esq, y, larg, alturaLinha);
    let x = esq;
    for (const c of cols) {
      const w = larg * c.largura;
      pdf.fontSize(5).font('Helvetica-Bold').fillColor(CINZA).text(c.titulo, x + 1, centroVertical(y, y + alturaLinha, 5), { width: w - 2, lineBreak: false });
      if (x > esq) pdf.moveTo(x, y).lineTo(x, y + alturaLinha).stroke();
      x += w;
    }
    y += alturaLinha;
  };

  desenharCabecalhoItens();

  for (const det of comoLista(inf.det)) {
    if (y > pdf.page.height - pdf.page.margins.bottom - 30 * MM) {
      pdf.addPage();
      y = pdf.page.margins.top;
      desenharCabecalhoItens();
    }

    const prod = det.prod || {};
    // O ICMS vem dentro de um grupo variável (ICMS00, ICMSSN102, ...)
    const icms = Object.values(det.imposto?.ICMS || {})[0] as any;

    // A descrição quebra em quantas linhas precisar e a linha do item cresce junto;
    // as outras colunas ficam na altura da primeira linha da descrição
    pdf.fontSize(5.2).font('Helvetica');
    const larguraDescricao = larg * cols[1].largura - 2;
    const descricao = String(prod.xProd ?? '');
    const altura = alturaLinha + pdf.heightOfString(descricao, { width: larguraDescricao }) - pdf.heightOfString('X', { width: larguraDescricao });
    const topoTexto = centroVertical(y, y + alturaLinha, 5.2);

    quadro(esq, y, larg, altura);
    let x = esq;
    for (const c of cols) {
      const w = larg * c.largura;
      const quebra = c === cols[1];
      pdf.fontSize(5.2).font('Helvetica').fillColor('#000')
        .text(String(c.campo(prod, icms, det.imposto) ?? ''), x + 1, topoTexto, {
          width: w - 2,
          align: (c as any).direita ? 'right' : 'left',
          lineBreak: quebra,
        });
      if (x > esq) pdf.moveTo(x, y).lineTo(x, y + altura).stroke();
      x += w;
    }
    y += altura;
  }

  y += 2 * MM;

  // ---- ISSQN (NF-e conjugada) ----
  const issqn = inf.total?.ISSQNtot;
  if (issqn) {
    pdf.fontSize(6).font('Helvetica-Bold').fillColor('#000').text('CÁLCULO DO ISSQN', esq, y + 1);
    y += 5 * MM;
    campo(esq, y, larg / 4, 7 * MM, 'Inscrição Municipal', inf.emit?.IM || '');
    campo(esq + larg / 4, y, larg / 4, 7 * MM, 'Valor Total dos Serviços', moeda(issqn.vServ), { direita: true });
    campo(esq + larg / 2, y, larg / 4, 7 * MM, 'Base de Cálculo do ISSQN', moeda(issqn.vBC), { direita: true });
    campo(esq + (3 * larg) / 4, y, larg / 4, 7 * MM, 'Valor do ISSQN', moeda(issqn.vISS), { direita: true });
    y += 9 * MM;
  }

  // ---- Informações complementares ----
  const complemento = [inf.infAdic?.infCpl, inf.infAdic?.infAdFisco].filter(Boolean).join(' | ');
  const alturaInfo = Math.max(14 * MM, pdf.page.height - pdf.page.margins.bottom - y);
  quadro(esq, y, larg, alturaInfo);
  pdf.fontSize(5).font('Helvetica').fillColor(CINZA).text('DADOS ADICIONAIS', esq + 2, y + 1.5);
  pdf.fontSize(6).fillColor('#000').text(complemento, esq + 2, y + 7, { width: larg - 4, height: alturaInfo - 10 });

  if (opcoes.homologacao) {
    pdf.save()
      .fontSize(28)
      .fillColor('#d92d20')
      .opacity(0.25)
      .rotate(-35, { origin: [pdf.page.width / 2, pdf.page.height / 2] })
      .text('SEM VALOR FISCAL', 0, pdf.page.height / 2, { width: pdf.page.width, align: 'center' })
      .restore();
  }

  pdf.end();
  return pronto;
}

// ---------------------------------------------------------------------------
// DANFE Simplificado (tpImp 3): faixa de 80 mm com os blocos do
// ACBrNFeDANFeRLSimplificado — chave e protocolo, emitente, número/série,
// destinatário, itens, totais, duplicatas, tributos e dados adicionais.
// ---------------------------------------------------------------------------

async function danfeSimplificado(inf: any, chave: string, xml: string, opcoes: OpcoesDanfe): Promise<Buffer> {
  const largura = 80 * MM;
  const margem = 3 * MM;
  const barras = await codigoDeBarras(chave, 90, 10).catch(() => null);
  const logo = await carregarLogo(opcoes.logo);

  // A faixa tem a altura do conteúdo: a 1ª passada só mede, a 2ª desenha na página do tamanho certo
  const rascunho = new PDFDocument({ size: [largura, 3000 * MM], margin: margem });
  const fim = desenharSimplificado(rascunho, inf, chave, xml, opcoes, barras, logo);
  rascunho.end();

  const pdf = new PDFDocument({
    size: [largura, fim + margem + 2],
    margin: margem,
    info: { Title: `DANFE ${inf.ide?.nNF || ''}`, Author: inf.emit?.xNome || '' },
  });
  const pedacos: Buffer[] = [];
  pdf.on('data', (d) => pedacos.push(d));
  const pronto = new Promise<Buffer>((resolve) => pdf.on('end', () => resolve(Buffer.concat(pedacos))));
  desenharSimplificado(pdf, inf, chave, xml, opcoes, barras, logo);
  pdf.end();
  return pronto;
}

/** Desenha a faixa e devolve onde ela termina */
function desenharSimplificado(
  pdf: PDFKit.PDFDocument, inf: any, chave: string, xml: string, opcoes: OpcoesDanfe,
  barras: Buffer | null, logo: Buffer | null,
): number {
  const esq = pdf.page.margins.left;
  const w = pdf.page.width - esq - pdf.page.margins.right;
  let y = pdf.page.margins.top;

  const texto = (s: string, o: { tamanho?: number; negrito?: boolean; alinhar?: 'left' | 'center' | 'right'; cor?: string } = {}) => {
    pdf.fontSize(o.tamanho ?? 7).font(o.negrito ? 'Helvetica-Bold' : 'Helvetica').fillColor(o.cor ?? '#000')
      .text(s, esq, y, { width: w, align: o.alinhar ?? 'left' });
    y = pdf.y;
  };
  const separador = () => {
    y += 3;
    pdf.lineWidth(LINHA).strokeColor(CINZA).moveTo(esq, y).lineTo(esq + w, y).stroke();
    y += 3;
  };
  /** Uma linha de colunas fixas: [texto, fração da largura, alinhamento] */
  const colunas = (cols: [string, number, ('left' | 'right' | 'center')?][], tamanho = 6.5, negrito = false) => {
    pdf.fontSize(tamanho).font(negrito ? 'Helvetica-Bold' : 'Helvetica').fillColor('#000');
    let x = esq;
    for (const [s, fracao, alinhar] of cols) {
      pdf.text(s, x, y, { width: w * fracao - 2, align: alinhar ?? 'left', lineBreak: false });
      x += w * fracao;
    }
    y += pdf.currentLineHeight(true) + 1;
  };

  // ---- Chave de acesso e protocolo ----
  texto('DANFE Simplificado da NF-e', { tamanho: 9, negrito: true, alinhar: 'center' });
  y += 2;
  texto('CHAVE DE ACESSO', { tamanho: 6.5, negrito: true, alinhar: 'center' });
  texto(chaveFormatada(chave), { tamanho: 7, alinhar: 'center' });
  y += 2;
  if (barras) {
    pdf.image(barras, esq + w * 0.05, y, { width: w * 0.9, height: 11 * MM });
    y += 11 * MM + 2;
  }
  const cStat = Number(valorTag(xml, 'cStat'));
  const protocolo = valorTag(xml, 'nProt');
  const situacao = cStat ? situacaoPeloStatus(cStat) : null;
  texto(
    situacao === 'cancelada' ? 'Protocolo de Homologação de Cancelamento'
      : situacao === 'denegada' ? 'Protocolo de Denegação de Uso'
      : 'Protocolo de Autorização',
    { tamanho: 6.5, negrito: true, alinhar: 'center' },
  );
  texto(protocolo ? `${protocolo} - ${paraBR(valorTag(xml, 'dhRecbto'))}` : 'NÃO AUTORIZADA', { alinhar: 'center' });

  // ---- Emitente ----
  separador();
  const expandir = !!opcoes.expandirLogo;
  let comLogo = false;
  if (logo) {
    const alto = expandir ? 28 * MM : 16 * MM;
    try {
      pdf.image(logo, esq, y, { fit: [w, alto], align: 'center', valign: 'center' });
      y += alto + 2;
      comLogo = true;
    } catch {
      // Não é PNG nem JPEG: sai só o texto
    }
  }
  // A logomarca expandida já traz nome e endereço
  if (!(comLogo && expandir)) {
    const emit = inf.emit || {};
    const ender = emit.enderEmit || {};
    texto(emit.xNome || '', { tamanho: 8, negrito: true, alinhar: 'center' });
    texto(
      [ender.xLgr, ender.nro, ender.xCpl, ender.xBairro].filter(Boolean).join(', ') + ` - ${ender.xMun || ''}/${ender.UF || ''}`,
      { tamanho: 6.5, alinhar: 'center' },
    );
    texto(`CNPJ: ${emit.CNPJ || emit.CPF || ''}   IE: ${emit.IE || ''}`, { tamanho: 6.5, alinhar: 'center' });
  }

  // ---- Dados gerais ----
  separador();
  const tpEmis = String(inf.ide?.tpEmis ?? '1');
  texto(tpEmis === '1' ? 'EMISSÃO NORMAL' : 'EMISSÃO EM CONTINGÊNCIA', { tamanho: 8, negrito: true, alinhar: 'center' });
  y += 2;
  // Quadrinho com o tipo da operação, como no DANFE: 0 entrada, 1 saída
  const lado = 5 * MM;
  const legenda = '0 - ENTRADA / 1 - SAÍDA';
  pdf.fontSize(6.5).font('Helvetica');
  const xCaixa = esq + (w - lado - 3 - pdf.widthOfString(legenda)) / 2;
  pdf.lineWidth(LINHA).strokeColor(CINZA).roundedRect(xCaixa, y, lado, lado, 1).stroke();
  pdf.fontSize(9).font('Helvetica-Bold').fillColor('#000')
    .text(String(inf.ide?.tpNF ?? ''), xCaixa, y + (lado - 9 * ALTURA_MAIUSCULA) / 2, { width: lado, align: 'center', lineBreak: false });
  pdf.fontSize(6.5).font('Helvetica')
    .text(legenda, xCaixa + lado + 3, y + (lado - 6.5 * ALTURA_MAIUSCULA) / 2, { lineBreak: false });
  y += lado + 3;
  texto(
    `Número: ${String(inf.ide?.nNF || '').padStart(9, '0')} - Série: ${String(inf.ide?.serie ?? '').padStart(3, '0')}`,
    { tamanho: 7.5, negrito: true, alinhar: 'center' },
  );
  texto(`Emissão: ${paraBR(inf.ide?.dhEmi)}`, { alinhar: 'center' });

  // ---- Destinatário ----
  separador();
  texto('DESTINATÁRIO', { tamanho: 7.5, negrito: true, alinhar: 'center' });
  const aviso = situacao === 'cancelada' ? 'NF-e CANCELADA'
    : situacao === 'denegada' ? 'NF-e DENEGADA'
    : opcoes.homologacao ? 'EMITIDA EM HOMOLOGAÇÃO - SEM VALOR FISCAL'
    : '';
  if (aviso) texto(aviso, { tamanho: 7, negrito: true, alinhar: 'center', cor: '#d92d20' });
  const dest = inf.dest || {};
  const enderDest = dest.enderDest || {};
  if (dest.xNome) texto(dest.xNome, { tamanho: 7, negrito: true });
  if (enderDest.xLgr) {
    texto(
      [enderDest.xLgr, enderDest.nro, enderDest.xCpl, enderDest.xBairro].filter(Boolean).join(', ') +
        ` - ${enderDest.xMun || ''}/${enderDest.UF || ''}`,
      { tamanho: 6.5 },
    );
  }
  texto(`CPF/CNPJ: ${dest.CNPJ || dest.CPF || dest.idEstrangeiro || ''}   IE: ${dest.IE || ''}`, { tamanho: 6.5 });

  // ---- Itens ----
  separador();
  colunas([['Item', 0.1], ['Código', 0.22], ['Descrição do Produto', 0.68]], 6, true);
  colunas([['CFOP', 0.11], ['CST', 0.11], ['Qtd', 0.18, 'right'], ['Und', 0.12, 'center'], ['V.Unit. (R$)', 0.23, 'right'], ['V.Item (R$)', 0.25, 'right']], 6, true);
  for (const det of comoLista<any>(inf.det)) {
    const p = det.prod || {};
    const icms = Object.values(det.imposto?.ICMS || {})[0] as any;
    y += 1;
    const topo = y;
    pdf.fontSize(6.5).font('Helvetica').fillColor('#000');
    pdf.text(String(det['@nItem'] ?? ''), esq, topo, { width: w * 0.1 - 2, lineBreak: false });
    pdf.text(String(p.cProd ?? ''), esq + w * 0.1, topo, { width: w * 0.22 - 2, lineBreak: false, ellipsis: true });
    pdf.text(String(p.xProd ?? ''), esq + w * 0.32, topo, { width: w * 0.68 });
    y = Math.max(pdf.y, topo + pdf.currentLineHeight(true));
    colunas([
      [String(p.CFOP ?? ''), 0.11],
      [icms ? `${icms.orig ?? ''}${icms.CST ?? icms.CSOSN ?? ''}` : '', 0.11],
      [moeda(p.qCom, 4), 0.18, 'right'],
      [String(p.uCom ?? ''), 0.12, 'center'],
      [moeda(p.vUnCom), 0.23, 'right'],
      [moeda(p.vProd), 0.25, 'right'],
    ]);
  }

  // ---- Totais ----
  separador();
  const tot = inf.total?.ICMSTot || {};
  colunas([['Qtde Total de Itens', 0.6], [String(comoLista(inf.det).length), 0.4, 'right']], 7);
  colunas([['Desconto', 0.6], [moeda(tot.vDesc), 0.4, 'right']], 7);
  colunas([['Valor Total', 0.6], [moeda(tot.vNF), 0.4, 'right']], 8, true);

  // ---- Fatura / duplicatas ----
  const cobr = inf.cobr || {};
  const duplicatas = comoLista<any>(cobr.dup);
  if (cobr.fat || duplicatas.length) {
    separador();
    texto('FATURA / DUPLICATAS', { tamanho: 6.5, negrito: true });
    if (cobr.fat?.nFat) {
      colunas([['Fatura', 0.25], [String(cobr.fat.nFat), 0.3], ['Valor líquido', 0.25], [moeda(cobr.fat.vLiq), 0.2, 'right']]);
    }
    for (const d of duplicatas) {
      colunas([[String(d.nDup ?? ''), 0.3], [paraBR(d.dVenc, false), 0.35, 'center'], [moeda(d.vDup), 0.35, 'right']]);
    }
  }

  // ---- Tributos (Lei 12.741/2012) ----
  if (Number(tot.vTotTrib) > 0) {
    separador();
    const perc = Number(tot.vNF) > 0 ? (Number(tot.vTotTrib) / Number(tot.vNF)) * 100 : 0;
    texto(`Valor aproximado dos tributos: R$ ${moeda(tot.vTotTrib)} (${moeda(perc)}%)`, { tamanho: 6.5 });
  }

  // ---- Dados adicionais ----
  const complemento = [inf.infAdic?.infAdFisco, inf.infAdic?.infCpl].filter(Boolean).join(' | ');
  if (complemento) {
    separador();
    texto('DADOS ADICIONAIS', { tamanho: 6.5, negrito: true });
    texto(complemento, { tamanho: 6 });
  }

  return y;
}

// ---------------------------------------------------------------------------
// DANFE NFC-e (bobina 80mm): fonte monoespaçada em colunas, como o cupom da impressora térmica
// ---------------------------------------------------------------------------

/** tPag → nome na forma de pagamento */
const FORMAS_PAGAMENTO: Record<string, string> = {
  '01': 'Dinheiro', '02': 'Cheque', '03': 'Cartão de Crédito', '04': 'Cartão de Débito', '05': 'Cartão da Loja',
  '10': 'Vale Alimentação', '11': 'Vale Refeição', '12': 'Vale Presente', '13': 'Vale Combustível',
  '15': 'Boleto Bancário', '16': 'Depósito Bancário', '17': 'PIX', '18': 'Transferência Bancária', '19': 'Cashback',
  '20': 'PIX', '21': 'Crédito em Loja', '22': 'Pagamento Eletrônico', '90': 'Sem Pagamento', '99': 'Outros',
};

/** CNPJ (também o alfanumérico) e CPF com máscara; o resto como veio */
function documento(s: unknown): string {
  const t = String(s ?? '');
  if (t.length === 14) return t.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
  if (t.length === 11) return t.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return t;
}

function telefone(s: unknown): string {
  const d = String(s ?? '').replace(/\D/g, '');
  return d.length === 10 || d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, -4)}-${d.slice(-4)}` : d;
}

/** Courier: cada caractere tem 0,6 do tamanho; 6,3 pt estreitada a 80% (mesma altura) dá 68 colunas em 74 mm */
const TAMANHO_BOBINA = 6.3;
const ESCALA_BOBINA = 0.8;

async function danfceBobina(inf: any, chave: string, xml: string, opcoes: OpcoesDanfe): Promise<Buffer> {
  const largura = 80 * MM;
  const margem = 3 * MM;
  const qr = valorTag(xml, 'qrCode');
  // Sem QR-Code o cupom ainda sai, só perde a consulta pelo celular
  const imagem = qr ? await qrcode(qr).catch(() => null) : null;
  const blocos = conteudoBobina(inf, chave, xml, opcoes);

  // A bobina tem a altura do conteúdo: a 1ª passada só mede, a 2ª desenha na página do tamanho certo
  const rascunho = new PDFDocument({ size: [largura, 3000 * MM], margin: margem });
  const fim = desenharBobina(rascunho, blocos, imagem);
  rascunho.end();

  const pdf = new PDFDocument({
    size: [largura, fim + margem + 2],
    margin: margem,
    info: { Title: `NFC-e ${inf.ide?.nNF || ''}`, Author: inf.emit?.xNome || '' },
  });
  const pedacos: Buffer[] = [];
  pdf.on('data', (d) => pedacos.push(d));
  const pronto = new Promise<Buffer>((resolve) => pdf.on('end', () => resolve(Buffer.concat(pedacos))));
  desenharBobina(pdf, blocos, imagem);
  pdf.end();
  return pronto;
}

/**
 * Conteúdo do DANFE NFC-e, o mesmo no PDF e na impressora térmica (ESC/POS): cada um só desenha.
 * `linha` é uma linha só, com o texto da direita alinhado à direita; `qr` traz consumidor, número e protocolo.
 */
type BlocoBobina =
  | { t: 'texto'; s: string; negrito?: boolean; centro?: boolean; alerta?: boolean }
  | { t: 'linha'; esq: string; dir: string; negrito?: boolean }
  | { t: 'tracos' }
  | { t: 'qr'; qr: string; aoLado: [string, boolean?][] };

function conteudoBobina(inf: any, chave: string, xml: string, opcoes: OpcoesDanfe): BlocoBobina[] {
  const blocos: BlocoBobina[] = [];
  const texto = (s: string, o: { negrito?: boolean; centro?: boolean; alerta?: boolean } = {}) => blocos.push({ t: 'texto', s, ...o });
  const linha = (esq: string, dir = '', negrito = false) => blocos.push({ t: 'linha', esq, dir, negrito });
  const tracos = () => blocos.push({ t: 'tracos' });

  const emit = inf.emit || {};
  const ender = emit.enderEmit || {};
  const ide = inf.ide || {};
  const tot = inf.total?.ICMSTot || {};
  const itens = comoLista<any>(inf.det);
  const protocolo = valorTag(xml, 'nProt');

  // ---- Emitente ----
  texto(emit.xNome || '', { negrito: true, centro: true });
  texto(`CNPJ: ${documento(emit.CNPJ || emit.CPF)}  IE: ${emit.IE || ''}`, { centro: true });
  texto([`${ender.xLgr || ''}, ${ender.nro || ''}`, ender.xCpl, ender.xBairro].filter(Boolean).join(' - '), { centro: true });
  texto(`${ender.xMun || ''}/${ender.UF || ''}${ender.fone ? `  Fone: ${telefone(ender.fone)}` : ''}`, { centro: true });
  tracos();
  texto('DOCUMENTO AUXILIAR DA NOTA FISCAL DE CONSUMIDOR ELETRÔNICA', { negrito: true, centro: true });
  if (opcoes.homologacao) texto('EMITIDA EM AMBIENTE DE HOMOLOGAÇÃO - SEM VALOR FISCAL', { negrito: true, centro: true, alerta: true });
  if (String(ide.tpEmis) === '9') {
    texto('EMITIDA EM CONTINGÊNCIA', { negrito: true, centro: true });
    // Data e hora (com segundos) da entrada em contingência impressas (RICMS/SC Anexo 11, art. 104, § 3º, "b")
    const c = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})/.exec(String(ide.dhCont || ''));
    if (c) texto(`Entrada em contingência: ${c[3]}/${c[2]}/${c[1]} ${c[4]}`, { centro: true });
  }
  if (opcoes.via === 'estabelecimento') texto('VIA DO ESTABELECIMENTO', { negrito: true, centro: true });
  tracos();

  // ---- Itens: as colunas da direita têm largura fixa, código e descrição cortam no que sobra ----
  const direita = (qtd: string, un: string, unit: string, total: string) =>
    `${qtd.padStart(7)} ${un.slice(0, 4).padEnd(4)}${unit.padStart(9)}${total.padStart(10)}`;
  linha('CODIGO DESCRICAO', direita('QTDE', 'UN', 'UNIT', 'TOTAL'));
  for (const det of itens) {
    const p = det.prod || {};
    const unit = Number(p.vUnCom ?? 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    linha(`${p.cProd || ''} ${p.xProd || ''}`, direita(moeda(p.qCom, 3), String(p.uCom || ''), unit, moeda(p.vProd)));
  }
  tracos();

  // ---- Totais e pagamento ----
  linha('QTD. TOTAL DE ITENS', String(itens.length));
  linha('VALOR TOTAL R$', moeda(tot.vProd), true);
  const acrescimos = Number(tot.vOutro || 0) + Number(tot.vFrete || 0) + Number(tot.vSeg || 0);
  if (Number(tot.vDesc) > 0) linha('DESCONTO R$', moeda(tot.vDesc));
  if (acrescimos > 0) linha('ACRÉSCIMO R$', moeda(acrescimos));
  if (Math.abs(Number(tot.vNF || 0) - Number(tot.vProd || 0)) >= 0.005) linha('VALOR A PAGAR R$', moeda(tot.vNF), true);
  linha('FORMA DE PAGAMENTO', 'VALOR PAGO R$');
  for (const pg of comoLista<any>(inf.pag?.detPag)) {
    const tPag = String(pg.tPag || '').padStart(2, '0');
    linha((tPag === '99' && pg.xPag ? pg.xPag : FORMAS_PAGAMENTO[tPag] ?? tPag).toUpperCase(), moeda(pg.vPag));
  }
  if (Number(inf.pag?.vTroco) > 0) linha('TROCO R$', moeda(inf.pag.vTroco));
  tracos();

  // ---- Consulta ----
  texto('Consulte pela Chave de Acesso em', { centro: true });
  texto(valorTag(xml, 'urlChave'), { centro: true });
  texto(chaveFormatada(chave), { negrito: true, centro: true });
  tracos();

  // ---- Consumidor, número e protocolo, com o QR-Code ----
  const dest = inf.dest;
  const docDest = dest?.CPF ? `CPF: ${documento(dest.CPF)}` : dest?.CNPJ ? `CNPJ: ${documento(dest.CNPJ)}` : dest?.idEstrangeiro ? `ID: ${dest.idEstrangeiro}` : '';
  blocos.push({
    t: 'qr',
    qr: valorTag(xml, 'qrCode'),
    aoLado: [
      [docDest ? `CONSUMIDOR ${docDest}` : 'CONSUMIDOR NÃO IDENTIFICADO', true],
      ...(dest?.xNome ? [[String(dest.xNome)] as [string]] : []),
      [`Número: ${String(ide.nNF || '').padStart(6, '0')}  Série: ${String(ide.serie || '').padStart(3, '0')}`],
      [`Emissão: ${paraBR(ide.dhEmi)}`],
      ...(protocolo
        ? ([['Protocolo de autorização:'], [protocolo], [`Data de autorização: ${paraBR(valorTag(xml, 'dhRecbto'))}`]] as [string][])
        : ([[String(ide.tpEmis) === '9' ? 'Pendente de autorização' : 'NÃO AUTORIZADA', true]] as [string, boolean][])),
    ],
  });
  tracos();

  // ---- Tributos (Lei 12.741/2012 e reforma tributária) e mensagens do contribuinte ----
  if (Number(tot.vTotTrib) > 0) texto(`Trib. Aprox. R$: ${moeda(tot.vTotTrib)} (Lei Federal 12.741/2012)`);
  const monofasico = Number(tot.vICMSMono || 0) + Number(tot.vICMSMonoReten || 0);
  const retidoAntes = Number(tot.vICMSMonoRet || 0);
  if (monofasico || retidoAntes) {
    texto(`ICMS monofásico R$ ${moeda(monofasico)}${retidoAntes ? `  retido anteriormente R$ ${moeda(retidoAntes)}` : ''}`);
  }
  const ibscbs = inf.total?.IBSCBSTot;
  if (ibscbs) texto(`IBS R$ ${moeda(ibscbs.gIBS?.vIBS)}  CBS R$ ${moeda(ibscbs.gCBS?.vCBS)}`);
  const complemento = [inf.infAdic?.infAdFisco, inf.infAdic?.infCpl].filter(Boolean).join(' | ');
  if (complemento) texto(complemento);

  // ---- Rodapé do caixa (o PDV manda operador, caixa e versão) ----
  const r = opcoes.rodape;
  if (r) {
    tracos();
    const tres = (v: unknown) => String(v ?? '').padStart(3, '0');
    linha(`Operador: ${r.operador ?? ''}`, `Emp.: ${tres(r.empresa)} PDV: ${tres(r.caixa)}`);
    if (r.versao) linha('', r.versao);
  }
  return blocos;
}

/** Desenha o cupom no PDF e devolve onde ele termina */
function desenharBobina(pdf: PDFKit.PDFDocument, blocos: BlocoBobina[], imagem: Buffer | null): number {
  const esq = pdf.page.margins.left;
  const w = pdf.page.width - esq - pdf.page.margins.right;
  const colunas = Math.floor(w / (TAMANHO_BOBINA * 0.6 * ESCALA_BOBINA));
  let y = pdf.page.margins.top;

  const fonte = (negrito = false, cor = '#000') => pdf.font(negrito ? 'Courier-Bold' : 'Courier').fontSize(TAMANHO_BOBINA).fillColor(cor);
  /** Escreve com a letra estreita: a largura é a da área ocupada no papel */
  const escrever = (s: string, x: number, topo: number, largura: number, o: PDFKit.Mixins.TextOptions = {}) => {
    pdf.save().scale(ESCALA_BOBINA, 1, { origin: [x, topo] });
    pdf.text(s, x, topo, { ...o, width: largura / ESCALA_BOBINA });
    pdf.restore();
  };
  /** Uma linha só: texto à esquerda (cortado no que sobra) e texto à direita */
  const linha = (esquerda: string, direita = '', negrito = false) => {
    const resto = colunas - direita.length - (direita ? 1 : 0);
    fonte(negrito);
    escrever(esquerda.slice(0, resto).padEnd(resto + (direita ? 1 : 0)) + direita, esq, y, w, { lineBreak: false });
    y += pdf.currentLineHeight(true);
  };

  for (const b of blocos) {
    if (b.t === 'texto') {
      // Texto na largura toda, quebrando linha
      fonte(b.negrito, b.alerta ? '#d92d20' : '#000');
      escrever(b.s, esq, y, w, { align: b.centro ? 'center' : 'left' });
      y = pdf.y;
    } else if (b.t === 'linha') linha(b.esq, b.dir, b.negrito);
    else if (b.t === 'tracos') linha('-'.repeat(colunas));
    else {
      // QR-Code à esquerda; consumidor, número e protocolo à direita
      const lado = 28 * MM;
      const topo = y + 2;
      if (imagem) pdf.image(imagem, esq, topo, { width: lado });
      const xDir = esq + (imagem ? lado + 2 * MM : 0);
      let yDir = topo;
      for (const [s, negrito] of b.aoLado) {
        fonte(negrito);
        escrever(s, xDir, yDir, esq + w - xDir);
        yDir = pdf.y;
      }
      y = Math.max(imagem ? topo + lado : topo, yDir) + 2;
    }
  }
  return y;
}

// ---------------------------------------------------------------------------
// DANFE NFC-e em comandos ESC/POS (impressora térmica pelo agente do PDV)
// ---------------------------------------------------------------------------

/** Página de código 860 (português), ligada com ESC t 3; códigos conferidos no Encoding(860) do .NET */
const CP860: Record<string, number> = {
  Ç: 0x80, ü: 0x81, é: 0x82, â: 0x83, ã: 0x84, à: 0x85, Á: 0x86, ç: 0x87, ê: 0x88, Ê: 0x89, Í: 0x8b, Ô: 0x8c, Ã: 0x8e,
  Â: 0x8f, É: 0x90, À: 0x91, ô: 0x93, õ: 0x94, Ú: 0x96, Õ: 0x99, Ü: 0x9a, Ó: 0x9f, á: 0xa0, í: 0xa1, ó: 0xa2, ú: 0xa3,
  ñ: 0xa4, Ñ: 0xa5, ª: 0xa6, º: 0xa7, '°': 0xf8,
};

/** Texto → bytes da CP 860; fora dela, a letra sem o acento (ou "?") */
function cp860(s: string): number[] {
  return [...s.normalize('NFC')].map((c) => {
    const n = c.charCodeAt(0);
    if (n < 128) return n;
    if (CP860[c]) return CP860[c];
    const base = c.normalize('NFD').charCodeAt(0);
    return base < 128 ? base : 0x3f;
  });
}

/** QR-Code na bobina de 80 mm: módulo de 5 pontos; bytes que cabem em cada versão com correção M (1 a 20) */
const QR_MODULO = 5;
const QR_BYTES_M = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666];

/** Quebra nas palavras (palavra maior que a linha é cortada) */
function quebrar(s: string, colunas: number): string[] {
  const linhas: string[] = [];
  let atual = '';
  for (const palavra of s.split(/\s+/).filter(Boolean)) {
    for (let p = palavra; p; p = p.slice(colunas)) {
      const pedaco = p.slice(0, colunas);
      if (!atual) atual = pedaco;
      else if (atual.length + 1 + pedaco.length <= colunas) atual += ` ${pedaco}`;
      else {
        linhas.push(atual);
        atual = pedaco;
      }
    }
  }
  return atual ? [...linhas, atual] : linhas.length ? linhas : [''];
}

/**
 * DANFE NFC-e com as letras da própria impressora: fonte B (64 colunas na bobina de 80 mm, 42 na de 58) e fonte A
 * em negrito nos destaques que cabem numa linha dela (nome, valor total; os mais longos ficam na B em negrito), QR-Code pelo comando da impressora (GS ( k).
 * Sem o corte: o agente acrescenta. `largura` = pontos por linha (576 na de 80 mm, 384 na de 58).
 */
export function gerarDanfeEscpos(xml: string, opcoes: OpcoesDanfe = {}, largura = 576): Buffer {
  const doc = lerXml(xml);
  const inf = (doc?.nfeProc?.NFe || doc?.NFe)?.infNFe;
  if (!inf) throw new Error('O XML informado não contém uma NF-e.');
  if (String(inf.ide?.mod) !== '65') throw new Error('Só a NFC-e sai em ESC/POS: a NF-e é impressa em folha.');
  const chave = String(inf['@Id'] || '').replace(/\D/g, '');
  const estreita = largura < 576;
  const colunasB = estreita ? 42 : 64;
  const colunasA = estreita ? 32 : 48;

  const b: number[] = [0x1b, 0x40, 0x1b, 0x74, 3]; // ESC @ e a página de código do português
  const fonte = (grande: boolean, negrito: boolean) => b.push(0x1b, 0x4d, grande ? 0 : 1, 0x1b, 0x45, negrito ? 1 : 0);
  const alinhar = (centro: boolean) => b.push(0x1b, 0x61, centro ? 1 : 0);
  const escrever = (s: string) => b.push(...cp860(s), 0x0a);
  /** QR-Code pelo comando da impressora (GS ( k): modelo 2, correção M, módulo em pontos */
  const qrcode = (dados: number[], modulo: number) => {
    const n = dados.length + 3;
    b.push(0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0);
    b.push(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x43, modulo);
    b.push(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31);
    b.push(0x1d, 0x28, 0x6b, n % 256, n >> 8, 0x31, 0x50, 0x30, ...dados);
    b.push(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30);
  };
  /** Esquerda e direita na mesma linha; sem espaço para a esquerda (bobina de 58 mm), ela vai numa linha só dela */
  const linha = (esq: string, dir: string, colunas: number) => {
    const resto = colunas - dir.length - (dir ? 1 : 0);
    if (dir && esq.length > resto && resto < 16) {
      escrever(esq.slice(0, colunas));
      escrever(dir.padStart(colunas));
    } else escrever(esq.slice(0, resto).padEnd(resto + (dir ? 1 : 0)) + dir);
  };

  for (const bl of conteudoBobina(inf, chave, xml, opcoes)) {
    if (bl.t === 'texto') {
      // Destaque que não cabe numa linha da fonte A (título, homologação, chave) vai na B em negrito, sem quebrar
      const grande = !!bl.negrito && bl.s.length <= colunasA;
      const colunas = grande ? colunasA : colunasB;
      fonte(grande, !!bl.negrito);
      alinhar(!!bl.centro);
      for (const l of quebrar(bl.s, colunas)) escrever(l);
      alinhar(false);
    } else if (bl.t === 'linha') {
      fonte(!!bl.negrito, !!bl.negrito);
      linha(bl.esq, bl.dir, bl.negrito ? colunasA : colunasB);
    } else if (bl.t === 'tracos') {
      fonte(false, false);
      escrever('-'.repeat(colunasB));
    } else if (bl.qr && !estreita) {
      // Bobina de 80 mm: QR-Code à esquerda e o texto ao lado, no modo página (ESC L), duas áreas (ESC W) em pontos (GS P 203)
      const dados = cp860(bl.qr);
      const versao = QR_BYTES_M.findIndex((cap) => cap >= dados.length) + 1 || 40;
      const ladoQr = (17 + 4 * versao) * QR_MODULO;
      const xTexto = ladoQr + 16;
      const colunas = Math.floor((largura - xTexto) / 9); // fonte B: 9 pontos por letra
      // Rótulo e valor que não cabem juntos ("Data de autorização: ...") quebram depois do rótulo, não no meio da data
      const linhas = bl.aoLado.flatMap(([s, negrito]) =>
        (s.length > colunas && s.includes(': ') ? s.replace(': ', ':\n').split('\n') : [s]).flatMap((p) => quebrar(p, colunas)).map((l) => [l, !!negrito] as const),
      );
      const altura = Math.max(ladoQr, linhas.length * 30) + 8;
      const area = (x: number, w: number) => b.push(0x1b, 0x57, x % 256, x >> 8, 0, 0, w % 256, w >> 8, altura % 256, altura >> 8);
      b.push(0x1d, 0x50, 203, 203, 0x1b, 0x4c, 0x1b, 0x33, 30); // pontos, modo página, entrelinha de 30 pontos
      area(0, ladoQr);
      qrcode(dados, QR_MODULO);
      area(xTexto, largura - xTexto);
      for (const [l, negrito] of linhas) {
        fonte(false, negrito);
        escrever(l);
      }
      b.push(0x0c, 0x1b, 0x32, 0x1d, 0x50, 0, 0); // imprime a página e volta ao normal (entrelinha e unidades padrão)
    } else {
      // Bobina de 58 mm: consumidor, número e protocolo; o QR-Code embaixo, centralizado (não cabe texto ao lado)
      for (const [s, negrito] of bl.aoLado) {
        fonte(false, !!negrito);
        for (const l of quebrar(s, colunasB)) escrever(l);
      }
      if (bl.qr) {
        alinhar(true);
        qrcode(cp860(bl.qr), 4);
        b.push(0x0a);
        alinhar(false);
      }
    }
  }
  fonte(false, false);
  return Buffer.from(b);
}
