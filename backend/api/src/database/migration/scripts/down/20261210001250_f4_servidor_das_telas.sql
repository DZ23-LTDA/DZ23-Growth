-- Desfaz a 20261210001250_f4_servidor_das_telas.sql (F4-SRV-TELAS). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001250_f4_servidor_das_telas.sql  COMMIT;
-- Depois apague a linha 20261210001250_f4_servidor_das_telas.sql de schema_migrations e volte o código (lista, recebidas e
-- emissão pela origem em backend/api/src/fiscal/).
--
-- O IBS/CBS lido do XML das recebidas é derivado do XML guardado (que fica), mas a leitura gravada (valores e instante) se perderia:
-- RECUSA (não muda nada) quando alguma recebida já tem a leitura gravada (DZ23_F4_SERVIDOR_TELAS_DOWN_HAS_ROWS). A conferência é à
-- prova de RLS (trava exclusiva + NO FORCE + row_security off: a tabela tem FORCE RLS, e "vazio" lido sob RLS mentiria); o FORCE volta
-- logo depois.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4st_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  LOCK TABLE public.fiscal_received_documents IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.fiscal_received_documents NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  PERFORM 1 FROM public.fiscal_received_documents AS r
   WHERE r.reform_read_at IS NOT NULL OR r.reform_ibs_cents IS NOT NULL OR r.reform_cbs_cents IS NOT NULL
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_DOWN_HAS_ROWS'
      USING HINT = 'Há recebida com o IBS/CBS lido do XML gravado: o down apagaria a leitura. Exporte antes ou mantenha a migração.';
  END IF;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.fiscal_received_documents FORCE ROW LEVEL SECURITY;
END
$f4st_down_role$;

DROP INDEX public.fiscal_received_documents_supplier_idx;
REVOKE UPDATE (reform_ibs_cents, reform_cbs_cents, reform_read_at) ON TABLE public.fiscal_received_documents FROM dz23_app;
DROP TRIGGER trg_fiscal_received_reform_guard ON public.fiscal_received_documents;
DROP FUNCTION dz23_private.f4_fiscal_received_reform_guard();
ALTER TABLE public.fiscal_received_documents DROP CONSTRAINT fiscal_received_documents_reform_check;
ALTER TABLE public.fiscal_received_documents
  DROP COLUMN reform_read_at,
  DROP COLUMN reform_cbs_cents,
  DROP COLUMN reform_ibs_cents;

DROP INDEX public.fiscal_documents_one_live_per_origin_group;
DROP INDEX public.fiscal_documents_v2_recipient_idx;

SET LOCAL search_path TO DEFAULT;
