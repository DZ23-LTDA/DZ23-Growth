-- F3-TARIFA (ADR-0001 L-10; REQ-F3-048): a tarifa do provedor de cobrança vira fato próprio. Quando o provedor informa o
-- valor líquido da liquidação, o aviso de pagamento grava, na mesma transação da baixa (que segue pelo BRUTO), um título a
-- pagar na categoria de sistema "tarifas", baixado na conta da baixa — origem nova 'cobranca', referência
-- '<provedor>:<id do pagamento>' — e o evento payment.provider_fee.recorded.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Muda SÓ public.fin_documents:
--   - fin_documents_origin_check: a lista de origens ganha 'cobranca' no fim (= FINANCE_ORIGINS do TypeScript,
--     backend/shared/src/finance.ts; f3-tarifa-migration.test.ts compara);
--   - fin_documents_provider_fee_ref_check (nova): título de origem 'cobranca' sempre tem a referência;
--   - fin_documents_provider_fee_key (índice único parcial, novo): uma tarifa por (empresa, provedor + id do pagamento) —
--     o aviso repetido, a reconsulta e duas conexões ao mesmo tempo esbarram aqui, nunca duplicam.
-- Não cria tabela, função, gatilho nem privilégio (RLS, gatilhos só-inserção e grants de fin_documents seguem os da
-- 20261203000300_f3_titulos_e_razao.sql); não muda dado (nenhuma linha existente tem a origem nova).
-- Reversão manual: scripts/down/20261203001802_f3_tarifa_do_provedor.sql (recusa se houver título de origem 'cobranca').

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3tarifa_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_TARIFA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_documents') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_TARIFA_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203000300_f3_titulos_e_razao.sql precisa estar aplicada.';
  END IF;
END
$f3tarifa_role$;

ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_origin_check;
ALTER TABLE public.fin_documents
  ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (ARRAY['manual'::text, 'venda'::text, 'contrato'::text, 'pdv'::text, 'comissao'::text, 'conciliacao'::text, 'dda'::text, 'importacao'::text, 'migracao'::text, 'renegociacao'::text, 'recorrencia'::text, 'agente'::text, 'cobranca'::text]));
ALTER TABLE public.fin_documents
  ADD CONSTRAINT fin_documents_provider_fee_ref_check CHECK ((origin <> 'cobranca'::text) OR (origin_ref IS NOT NULL));

CREATE UNIQUE INDEX fin_documents_provider_fee_key ON public.fin_documents USING btree (tenant_id, company_id, origin_ref) WHERE (origin = 'cobranca'::text);

-- Falha fechada: as duas restrições existem, validadas, com a origem nova; o índice é único e parcial na origem nova.
DO $f3tarifa_check$
DECLARE
  v_origin text;
  v_ref text;
  v_index text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_origin
    FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.fin_documents'::pg_catalog.regclass AND c.conname = 'fin_documents_origin_check' AND c.contype = 'c' AND c.convalidated;
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_ref
    FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.fin_documents'::pg_catalog.regclass AND c.conname = 'fin_documents_provider_fee_ref_check' AND c.contype = 'c' AND c.convalidated;
  SELECT pg_catalog.pg_get_indexdef(i.indexrelid) INTO v_index
    FROM pg_catalog.pg_index AS i
   WHERE i.indexrelid = pg_catalog.to_regclass('public.fin_documents_provider_fee_key') AND i.indisunique AND i.indisvalid;
  IF v_origin IS NULL OR pg_catalog.strpos(v_origin, '''cobranca''::text') = 0 OR pg_catalog.strpos(v_origin, '''agente''::text') = 0
     OR v_ref IS NULL OR pg_catalog.strpos(v_ref, 'origin_ref IS NOT NULL') = 0
     OR v_index IS NULL OR pg_catalog.strpos(v_index, '(tenant_id, company_id, origin_ref) WHERE (origin = ''cobranca''::text)') = 0 THEN
    RAISE EXCEPTION 'DZ23_F3_TARIFA_UP_CHECK:%|%|%', COALESCE(v_origin, 'ausente'), COALESCE(v_ref, 'ausente'), COALESCE(v_index, 'ausente');
  END IF;
END
$f3tarifa_check$;

SET LOCAL search_path TO DEFAULT;
