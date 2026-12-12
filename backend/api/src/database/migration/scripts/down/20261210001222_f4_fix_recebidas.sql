-- Desfaz a 20261210001222_f4_fix_recebidas.sql (F4-FIX-DS-B, B-11). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001222_f4_fix_recebidas.sql  COMMIT;
-- Depois apague a linha 20261210001222_f4_fix_recebidas.sql de schema_migrations e volte o código (fiscal/received).
-- Volta o corpo da 20261210000750 (competência em 'America/Sao_Paulo'); nenhum dado é apagado nem regravado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fixr_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_RECEBIDAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4fixr_down_role$;

CREATE OR REPLACE FUNCTION dz23_private.f4_fiscal_received_file_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
DECLARE
  v_received record;
BEGIN
  IF NEW.received_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT r.provider_id, r.environment, r.establishment_id, r.access_key, r.issued_at, r.first_seen_at
    INTO v_received
    FROM public.fiscal_received_documents AS r
   WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.id = NEW.received_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FISCAL_FILE_RECEIVED_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FISCAL_FILE_RECEIVED_NOT_FOUND',
      DETAIL = 'O XML recebido se liga a uma nota recebida desta empresa.';
  END IF;
  IF NEW.source IS DISTINCT FROM v_received.provider_id THEN
    RAISE EXCEPTION 'FISCAL_FILE_SOURCE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_FILE_SOURCE_MISMATCH',
      DETAIL = 'O XML recebido vem do emissor que entregou a nota recebida.';
  END IF;
  NEW.establishment_id := v_received.establishment_id;
  NEW.environment := v_received.environment;
  NEW.access_key := v_received.access_key;
  NEW.origin_kind := NULL;
  NEW.origin_id := NULL;
  NEW.pdf_kind := NULL;
  NEW.competence := pg_catalog.to_char(COALESCE(v_received.issued_at, v_received.first_seen_at) AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM');
  RETURN NEW;
END;
$stamp$;

SET LOCAL search_path TO DEFAULT;
