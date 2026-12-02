-- Desfaz a 20261202002800_f2_lgpd_contratos_guarda.sql (F2-FIX11). NÃO é aplicado pelo motor (o motor
-- só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202002800_f2_lgpd_contratos_guarda.sql  COMMIT;
-- Depois apague a linha 20261202002800_f2_lgpd_contratos_guarda.sql de schema_migrations.
--
-- ATENÇÃO: com guarda de contrato já gravada (fonte sales_contract), a reversão é RECUSADA — apagar a
-- guarda legal não é opção. Sem o CHECK novo, a anonimização de quem tem contrato com cobrança falha
-- (o repositório grava a fonte sales_contract): reverta junto o código da FIX11.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_lgpd_contratos_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_CONTRATOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_retention_records WHERE source = 'sales_contract') THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_CONTRATOS_DOWN_HAS_ROWS'
      USING HINT = 'Há guarda legal de contrato gravada; ela não pode ser apagada para reverter.';
  END IF;
END
$f2_lgpd_contratos_down$;

ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_source_check,
  ADD CONSTRAINT privacy_retention_records_source_check CHECK (source IN ('sales_document', 'receivable'));

SET LOCAL search_path TO DEFAULT;
