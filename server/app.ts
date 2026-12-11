import 'dotenv/config';
import express, { Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { pool, checkDbHealth, CONFIG_FALTANDO, MENSAGEM_CONFIG_FALTANDO } from './db.js';
import { criarRotasNFe } from './rotas/nfe.js';
import { criarRotasEmitir, transmitirContingenciaDeTodas } from './rotas/emitir.js';
import { carregarCertificado, carregarEmitente, pafUfDo } from './nfe/contexto.js';
import { lerConfig } from './config.js';
import { abrirLembrete, cifrarLembrete, criarToken, exigirSessao } from './auth.js';
import { bancoDeQuemEntra } from './banco.js';


/** Aceita bcrypt e os formatos legados que ainda aparecem em bases antigas */
function senhaConfere(informada: string, gravada: string): boolean {
  if (!gravada?.trim()) return false;

  if (/^\$2[aby]\$/.test(gravada)) {
    try {
      if (bcrypt.compareSync(informada, gravada)) return true;
    } catch {
      // segue para os demais formatos
    }
  }

  if (informada === gravada) return true;

  for (const algoritmo of ['md5', 'sha256', 'sha1']) {
    const hash = crypto.createHash(algoritmo).update(informada).digest('hex');
    if (hash.toLowerCase() === gravada.toLowerCase()) return true;
  }

  return false;
}


/**
 * Monta o app Express com todas as rotas /api, sem listen e sem Vite:
 *   local    -> server.ts acrescenta o Vite e dá listen numa porta
 *   produção -> api/index.ts exporta este app como função serverless da Vercel
 */
export function createApp() {
  const app = express();
  // O .pfx e os XMLs em base64 passam do limite padrão de 100kb
  app.use(express.json({ limit: '25mb' }));

  // Sem as variáveis de conexão nenhuma rota tem como funcionar: melhor dizer o
  // que falta do que deixar o mysql2 tentar 127.0.0.1 e devolver ECONNREFUSED.
  // A saúde do banco escapa da regra, porque é justamente quem relata o problema.
  if (CONFIG_FALTANDO.length) {
    app.use('/api', (req: Request, res: Response, proximo) => {
      if (req.path === '/db/status') return proximo();
      res.status(503).json({ success: false, error: MENSAGEM_CONFIG_FALTANDO });
    });
  }

  // =========================================================================
  // Entrada pelo BM-Master (sys_modulos.url = <este app>/api/entrar):
  //   GET /api/entrar?user=base64(login:senha)&tema=<light|dark>&volta=<endereço do Master>&ir=/<tela>
  // Confere o usuário como o login (sem CNPJ: vale a empresa principal dele), cria a sessão e vai para
  // /#sso=<token>&tela=<tela> (a tela troca o token por uma sessão, como no link de outro módulo, e abre na tela
  // pedida: card de tela do organograma do Master). Em erro, volta ao Master com ?erro= (só para o MASTER_URL do .env,
  // separado por vírgula; sem ele, localhost).
  // =========================================================================
  class ErroEntrada extends Error {}
  const voltaDoMaster = (v: unknown): URL | null => {
    try {
      const url = new URL(String(v || ''));
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      const permitidas = (process.env.MASTER_URL || '').split(',').map((s) => s.trim()).filter(Boolean);
      const ok = permitidas.length ? permitidas.some((p) => new URL(p).origin === url.origin) : ['localhost', '127.0.0.1'].includes(url.hostname);
      return ok ? url : null;
    } catch {
      return null;
    }
  };
  app.get('/api/entrar', bancoDeQuemEntra(pool), async (req: Request, res: Response) => {
    const volta = voltaDoMaster(req.query.volta);
    try {
      const credencial = Buffer.from(String(req.query.user || ''), 'base64').toString('utf8');
      const i = credencial.indexOf(':');
      if (i < 1) throw new ErroEntrada('Acesso inválido: abra o módulo pelo Master.');
      const [[u]] = await pool.query<any[]>(
        'SELECT id, empresa_id, senha_hash FROM sys_usuarios WHERE LOWER(TRIM(login)) = ? AND ativo = 1 LIMIT 1',
        [credencial.slice(0, i).trim().toLowerCase()],
      );
      // Sem senha gravada não entra por aqui: o primeiro acesso (que define a senha) é pelo login do Master
      if (!u || !String(u.senha_hash || '').trim() || !senhaConfere(credencial.slice(i + 1), u.senha_hash)) {
        throw new ErroEntrada('Usuário ou senha inválidos.');
      }
      // O emitente é a nfe_empresas da empresa principal do usuário (mesmo id), como no login
      const [[emp]] = await pool.query<any[]>(
        'SELECT e.id FROM nfe_empresas e JOIN sys_empresas se ON se.id = e.id WHERE e.id = ? AND e.ativo = 1 AND se.ativo = 1 LIMIT 1',
        [u.empresa_id],
      );
      if (!emp) throw new ErroEntrada('A empresa principal do usuário não está cadastrada (ou está inativa) como emitente.');
      const empresaId = Number(emp.id);
      const tema = req.query.tema === 'light' || req.query.tema === 'dark' ? `?tema=${req.query.tema}` : '';
      const tela = /^\/([a-z0-9-]{1,40})$/.exec(String(req.query.ir ?? ''))?.[1];
      const hash = new URLSearchParams({ sso: criarToken(Number(u.id), empresaId), ...(tela && { tela }) });
      res.redirect(302, `/${tema}#${hash}`);
    } catch (err: any) {
      const mensagem = err instanceof ErroEntrada ? err.message : 'NF-e: erro ao entrar. Tente novamente.';
      if (!(err instanceof ErroEntrada)) console.error('Entrada pelo Master:', err);
      if (volta) {
        volta.searchParams.set('erro', err instanceof ErroEntrada ? `NF-e: ${mensagem}` : mensagem);
        return res.redirect(302, volta.toString());
      }
      res.status(err instanceof ErroEntrada ? 401 : 500).type('text/plain; charset=utf-8').send(mensagem);
    }
  });

  // =========================================================================
  // Autenticação: CNPJ do emitente + usuário + senha
  // =========================================================================
  app.post('/api/login', bancoDeQuemEntra(pool), async (req: Request, res: Response) => {
    try {
      const { cnpj, usuario, senha, lembrete, manter } = req.body || {};
      const login = String(usuario || '').trim().toLowerCase();
      const cnpjLimpo = String(cnpj || '').replace(/\D/g, '');

      if (cnpjLimpo.length !== 14 || !login) {
        return res.status(400).json({ success: false, error: 'Informe o CNPJ do emitente e o usuário.' });
      }

      const [[algum]] = await pool.query<any[]>('SELECT id FROM nfe_empresas WHERE cnpj = ? LIMIT 1', [cnpjLimpo]);
      if (!algum) {
        return res.status(401).json({ success: false, error: 'Nenhum emitente cadastrado com este CNPJ.' });
      }

      // Usuários do ERP (sys_usuarios) das empresas com este CNPJ; o emitente é o da empresa do usuário (mesmo id),
      // porque o CNPJ pode se repetir (empresa de testes e a verdadeira com o mesmo certificado)
      const [usuarios] = await pool.query<any[]>(
        `SELECT u.id, u.login AS nome, u.login AS email, u.nivel, u.senha_hash, u.empresa_id
           FROM sys_usuarios u
           JOIN sys_empresas se ON se.id = u.empresa_id
          WHERE se.cnpj = ? AND LOWER(TRIM(u.login)) = ? AND u.ativo = 1 AND se.ativo = 1
          LIMIT 1`,
        [cnpjLimpo, login],
      );
      if (!usuarios.length) {
        return res.status(401).json({ success: false, error: `Usuário "${login}" não localizado neste emitente.` });
      }

      const encontrado = usuarios[0];
      const [[empresa]] = await pool.query<any[]>('SELECT * FROM nfe_empresas WHERE id = ? LIMIT 1', [encontrado.empresa_id]);
      if (!empresa) {
        return res.status(401).json({ success: false, error: 'A empresa deste usuário não está cadastrada como emitente.' });
      }
      if (!empresa.ativo) {
        return res.status(401).json({ success: false, error: 'Este emitente está inativo.' });
      }
      // lembrete: a senha lembrada no navegador (cifrada por aqui), no lugar da digitada
      const aberta = lembrete ? abrirLembrete(`${cnpjLimpo}:${login}`, String(lembrete)) : null;
      if (lembrete && aberta === null) {
        return res.status(401).json({ success: false, error: 'A senha lembrada não vale mais: digite a senha.' });
      }
      const informada = lembrete ? String(aberta) : String(senha || '');
      const semSenhaCadastrada = !String(encontrado.senha_hash || '').trim();

      if (semSenhaCadastrada) {
        // Usuário criado direto no banco, sem senha: a primeira que ele digitar
        // passa a ser a dele. Em branco não vale, senão o acesso ficaria aberto.
        if (!informada) {
          return res.status(401).json({
            success: false,
            error: 'Este usuário ainda não tem senha. Digite a senha que passará a valer para ele.',
          });
        }
      } else if (!senhaConfere(informada, encontrado.senha_hash)) {
        return res.status(401).json({ success: false, error: 'Senha incorreta.' });
      }

      // Senha ausente ou em formato legado vira bcrypt neste acesso
      if (semSenhaCadastrada || !/^\$2[aby]\$/.test(encontrado.senha_hash)) {
        await pool.query('UPDATE sys_usuarios SET senha_hash = ? WHERE id = ?', [
          bcrypt.hashSync(informada, 10),
          encontrado.id,
        ]);
      }

      delete encontrado.senha_hash;
      encontrado.empresa_id = empresa.id;
      // O token é a credencial das próximas chamadas: é dele que sai a empresa
      const token = criarToken(Number(encontrado.id), Number(empresa.id), Date.now(), manter === true);
      res.json({ success: true, token, lembrete: cifrarLembrete(`${cnpjLimpo}:${login}`, informada), usuario: encontrado, empresa });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Transmissão autônoma das NFC-e em contingência (PAF-NFC-e, Requisito III, II). Chamada pelo agendador
  // (Vercel Cron manda "Authorization: Bearer <CRON_SECRET>"); sem CRON_SECRET no .env a rota fica fechada
  app.get('/api/cron/contingencia', async (req: Request, res: Response) => {
    const segredo = process.env.CRON_SECRET || '';
    if (segredo.length < 16 || req.headers.authorization !== `Bearer ${segredo}`) {
      return res.status(401).json({ success: false, error: 'Não autorizado.' });
    }
    try {
      res.json({ success: true, empresas: await transmitirContingenciaDeTodas() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // =========================================================================
  // Daqui para baixo tudo exige sessão: só o login acima é público
  // =========================================================================
  app.use('/api', exigirSessao);

  // Troca um token válido por uma sessão normal (12 h). Usado pelo link "NFe" do erp-vendas,
  // que traz um token de 5 min gerado com o mesmo SESSION_SECRET para o usuário logado lá.
  app.post('/api/sessao/renovar', async (req: Request, res: Response) => {
    try {
      const u = req.usuario!;
      const [empresas] = await pool.query<any[]>('SELECT * FROM nfe_empresas WHERE id = ? LIMIT 1', [u.empresaId]);
      res.json({
        success: true,
        token: criarToken(u.id, u.empresaId),
        usuario: { id: u.id, nome: u.nome, email: u.email, empresa_id: u.empresaId, nivel: u.nivel },
        empresa: empresas[0],
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // =========================================================================
  // Painel
  // =========================================================================
  app.get('/api/db/status', async (_req, res) => {
    res.json(await checkDbHealth());
  });

  app.get('/api/painel', async (req: Request, res: Response) => {
    try {
      const empresaId = req.usuario!.empresaId;

      const [[contagens]] = await pool.query<any[]>(
        `SELECT
           (SELECT COUNT(*) FROM nfe_documentos WHERE empresa_id = ?) AS documentos,
           (SELECT COUNT(*) FROM nfe_documentos WHERE empresa_id = ? AND situacao = 'autorizada') AS autorizadas,
           (SELECT COUNT(*) FROM nfe_documentos WHERE empresa_id = ? AND situacao = 'cancelada') AS canceladas,
           (SELECT COUNT(*) FROM nfe_documentos WHERE empresa_id = ? AND situacao = 'rejeitada') AS rejeitadas,
           (SELECT COALESCE(SUM(valor_total),0) FROM nfe_documentos WHERE empresa_id = ? AND situacao = 'autorizada') AS valor_autorizado,
           (SELECT COUNT(*) FROM nfe_eventos WHERE empresa_id = ?) AS eventos,
           (SELECT COUNT(*) FROM nfe_inutilizacoes WHERE empresa_id = ?) AS inutilizacoes,
           (SELECT COUNT(*) FROM nfe_distribuicao WHERE empresa_id = ?) AS distribuidos`,
        Array(8).fill(empresaId),
      );

      const [ultimos] = await pool.query<any[]>(
        `SELECT chave, numero, serie, situacao, valor_total, data_emissao, destinatario_nome, motivo
           FROM nfe_documentos WHERE empresa_id = ? ORDER BY id DESC LIMIT 8`,
        [empresaId],
      );

      const [erros] = await pool.query<any[]>(
        `SELECT operacao, codigo_status, motivo, criado_em
           FROM nfe_log WHERE empresa_id = ? AND sucesso = 0 ORDER BY id DESC LIMIT 5`,
        [empresaId],
      );

      const config = await lerConfig(empresaId);

      let certificado: any = null;
      try {
        const { info } = await carregarCertificado(empresaId);
        certificado = {
          razaoSocial: info.razaoSocial,
          cnpj: info.cnpj,
          validoAte: info.validoAte,
          diasParaVencer: info.diasParaVencer,
        };
      } catch (err: any) {
        certificado = { erro: err.message };
      }

      res.json({
        contagens,
        ultimos,
        erros,
        certificado,
        ambiente: config.webservice.ambiente,
        uf: config.webservice.uf,
        modelo: config.geral.modeloDF,
        // UF do PAF-NFC-e da filial (null = não usa): a tela esconde o aviso do Menu Fiscal quando não usa
        pafUf: await pafUfDo(await carregarEmitente(empresaId)),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.use('/api', criarRotasNFe());
  app.use('/api', criarRotasEmitir());

  return app;
}
