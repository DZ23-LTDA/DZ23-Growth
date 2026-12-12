-- F4-F3 (REQ-F4-014): nota recebida → conta a pagar sugerida. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não cria tabela nem função; não muda dado.
--
-- 1. public.fin_documents_received_payable_key (índice único parcial, novo): UMA conta a pagar por nota recebida — o título de
--    origem 'nota_recebida' (criada pela 20261210001370) tem a nota em origin_ref (uuid, fin_documents_fiscal_ref_check); duas
--    gravações simultâneas da mesma nota esbarram aqui, nunca duplicam. A ligação da nota com a conta já existe desde a F1
--    (fiscal_received_documents.payable_document_id, FK para fin_documents; o gatilho da F1 recusa trocar).
-- 2. Falha fechada: o índice é único, válido e parcial na origem nova.
-- Reversão manual: scripts/down/20261210001371_f4_recebida_a_pagar.sql (recusa se houver conta lançada a partir de nota recebida).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4f3_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_RECEBIDA_A_PAGAR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_settlement_links') IS NULL OR pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_RECEBIDA_A_PAGAR_DEPENDENCY_MISSING'
      USING HINT = 'A 20261210001370_f4_liquidacao_e_retencoes.sql (origem nota_recebida) precisa estar aplicada.';
  END IF;
END
$f4f3_role$;

CREATE UNIQUE INDEX fin_documents_received_payable_key ON public.fin_documents USING btree (tenant_id, company_id, origin_ref) WHERE (origin = 'nota_recebida'::text);

DO $f4f3_check$
DECLARE
  v_index text;
BEGIN
  SELECT pg_catalog.pg_get_indexdef(i.indexrelid) INTO v_index
    FROM pg_catalog.pg_index AS i
   WHERE i.indexrelid = pg_catalog.to_regclass('public.fin_documents_received_payable_key') AND i.indisunique AND i.indisvalid;
  IF v_index IS NULL OR pg_catalog.strpos(v_index, '(tenant_id, company_id, origin_ref) WHERE (origin = ''nota_recebida''::text)') = 0 THEN
    RAISE EXCEPTION 'DZ23_F4_RECEBIDA_A_PAGAR_UP_CHECK:%', COALESCE(v_index, 'ausente');
  END IF;
END
$f4f3_check$;

SET LOCAL search_path TO DEFAULT;
