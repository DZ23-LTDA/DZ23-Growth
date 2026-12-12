-- Desfaz a 20261210001380_f4_trilha_remocao_certificado.sql (F4-PEND-SRV, item 2). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001380_f4_trilha_remocao_certificado.sql  COMMIT;
-- Depois apague a linha 20261210001380_f4_trilha_remocao_certificado.sql de schema_migrations e volte o código (remoção).
--
-- RECUSA (DZ23_F4_TRILHA_REMOCAO_DOWN_HAS_ROWS) enquanto houver evento fiscal de remoção gravado: fiscal_audit_events é
-- só-inserção e a CHECK antiga não aceitaria a linha.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_trilha_remocao_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_TRILHA_REMOCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_trilha_remocao_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4_trilha_remocao_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_audit_events WHERE operation = 'certificate_remove') THEN
    RAISE EXCEPTION 'DZ23_F4_TRILHA_REMOCAO_DOWN_HAS_ROWS'
      USING HINT = 'Há evento fiscal de remoção de certificado gravado. Não desfaça esta migração.';
  END IF;
END
$f4_trilha_remocao_down_data$;

ALTER TABLE public.fiscal_audit_events
  DROP CONSTRAINT fiscal_audit_events_operation_check;

ALTER TABLE public.fiscal_audit_events
  ADD CONSTRAINT fiscal_audit_events_operation_check CHECK ((operation = ANY (ARRAY['issue'::text, 'consult'::text, 'cancel'::text, 'certificate_upload'::text, 'import_received'::text, 'download_artifact'::text])));

SET LOCAL search_path TO DEFAULT;