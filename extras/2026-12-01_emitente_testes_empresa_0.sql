-- =====================================================================
-- BMNFe — empresa 0 (testes, homologação) e empresa 1 (notas verdadeiras)
-- com o mesmo CNPJ 08511951000137 (o do certificado digital)
--
-- Cada uma vira um emitente próprio (nfe_empresas.id = sys_empresas.id), com
-- configuração (ambiente, CSC), séries e numeração separadas. O código do
-- erp-nfe 0.1.29, do erp-pdv e do erp-vendas acha o emitente pelo id da
-- empresa, não mais pelo CNPJ.
--
-- ORDEM: publicar o código novo ANTES de rodar este script. O código antigo
-- liga emitente pelo CNPJ e, com dois emitentes no mesmo CNPJ, pegaria
-- qualquer um dos dois.
--
-- O histórico de homologação (ambiente 2) que está na empresa 1 passa para a
-- 0: os números já usados na SEFAZ continuam com a empresa de testes, e a 1
-- começa limpa para a produção.
-- =====================================================================

-- 1) O CNPJ deixa de ser único (fica o índice simples, usado no login)
ALTER TABLE nfe_empresas DROP INDEX uq_nfe_empresas_cnpj, ADD INDEX ix_nfe_empresas_cnpj (cnpj);

-- 2) Emitente 0, copiado do 1
INSERT INTO nfe_empresas (id, cnpj, inscricao_estadual, razao_social, nome_fantasia, logradouro, numero, complemento,
  bairro, codigo_municipio, municipio, uf, cep, fone, crt, ativo)
SELECT 0, cnpj, inscricao_estadual, razao_social, nome_fantasia, logradouro, numero, complemento,
  bairro, codigo_municipio, municipio, uf, cep, fone, crt, ativo
  FROM nfe_empresas WHERE id = 1;

-- 3) Configuração (ambiente de homologação, CSC) e séries da 1 copiadas para a 0
INSERT INTO nfe_config (empresa_id, dados) SELECT 0, dados FROM nfe_config WHERE empresa_id = 1;
INSERT INTO nfe_series (empresa_id, modelo, serie, descricao, formato_impressao, ativo, criado_em, atualizado_em)
SELECT 0, modelo, serie, descricao, formato_impressao, ativo, NOW(), NOW() FROM nfe_series WHERE empresa_id = 1;

-- 4) Histórico de homologação para a empresa de testes
UPDATE nfe_documentos    SET empresa_id = 0 WHERE empresa_id = 1 AND ambiente = 2;
UPDATE nfe_eventos       SET empresa_id = 0 WHERE empresa_id = 1 AND ambiente = 2;
UPDATE nfe_inutilizacoes SET empresa_id = 0 WHERE empresa_id = 1 AND ambiente = 2;
UPDATE nfe_numeracao     SET empresa_id = 0 WHERE empresa_id = 1 AND ambiente = 2;

-- Depois: entrar no erp-nfe com um usuário da empresa 1 e, em Configurações,
-- trocar o ambiente para produção e gravar o CSC de produção.

-- =====================================================================
-- REVERSÃO (só antes de a empresa 1 ter notas em homologação de novo: senão
-- os números da mesma série se repetem e o passo 4 falha no índice único)
-- =====================================================================
-- UPDATE nfe_documentos    SET empresa_id = 1 WHERE empresa_id = 0 AND ambiente = 2;
-- UPDATE nfe_eventos       SET empresa_id = 1 WHERE empresa_id = 0 AND ambiente = 2;
-- UPDATE nfe_inutilizacoes SET empresa_id = 1 WHERE empresa_id = 0 AND ambiente = 2;
-- UPDATE nfe_numeracao     SET empresa_id = 1 WHERE empresa_id = 0 AND ambiente = 2;
-- DELETE FROM nfe_series  WHERE empresa_id = 0;
-- DELETE FROM nfe_config  WHERE empresa_id = 0;
-- DELETE FROM nfe_empresas WHERE id = 0;
-- ALTER TABLE nfe_empresas DROP INDEX ix_nfe_empresas_cnpj, ADD UNIQUE KEY uq_nfe_empresas_cnpj (cnpj);
