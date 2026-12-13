-- F4-FIX-DS-B (B-11, ADR-0004 §2.1): competência da nota RECEBIDA no fuso do ESTABELECIMENTO destinatário.
-- O gatilho dz23_private.f4_fiscal_received_file_stamp (20261210000750) carimbava a competência do arquivo fiscal do
-- recebido em 'America/Sao_Paulo' fixo, enquanto o caminho do objeto e o prazo de manifestação já usam o fuso do
-- estabelecimento: um estabelecimento em outro fuso (ex.: Rio Branco, UTC-5) podia ter a linha numa competência e o
-- objeto em outra, e a exportação do mês trazia a nota no mês errado.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só substitui o corpo da função (mesmo nome,
-- mesmo dono, mesma ACL, mesmo search_path); não altera tabela nem dado existente (as linhas já gravadas ficam como estão).
-- Reversão manual: scripts/down/20261210001222_f4_fix_recebidas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fixr_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_RECEBIDAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_received_file_stamp()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_RECEBIDAS_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_received_file_stamp (20261210000750)';
  END IF;
END
$f4fixr_role$;

-- SECURITY INVOKER (como antes): lê o recebido e o estabelecimento pela RLS de quem grava.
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
  SELECT r.provider_id, r.environment, r.establishment_id, r.access_key, r.issued_at, r.first_seen_at, e.time_zone
    INTO v_received
    FROM public.fiscal_received_documents AS r
    JOIN public.company_establishments AS e ON e.tenant_id = r.tenant_key AND e.company_id = r.company_key AND e.id = r.establishment_id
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
  NEW.competence := pg_catalog.to_char(COALESCE(v_received.issued_at, v_received.first_seen_at) AT TIME ZONE v_received.time_zone, 'YYYY-MM');
  RETURN NEW;
END;
$stamp$;

-- Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------
DO $f4fixr_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_function pg_catalog.regprocedure := 'dz23_private.f4_fiscal_received_file_stamp()'::pg_catalog.regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND pg_catalog.strpos(p.prosrc, 'v_received.time_zone') > 0 AND pg_catalog.strpos(p.prosrc, 'America/Sao_Paulo') = 0)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                 WHERE p.oid = v_function
                   AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_RECEBIDAS_FUNCTION_UNSAFE:%', v_function;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.fiscal_document_files'::pg_catalog.regclass AND t.tgname = 'trg_fiscal_document_files_received_stamp'
                    AND t.tgfoid = v_function AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_RECEBIDAS_TRIGGER_MISSING';
  END IF;
END
$f4fixr_check$;

SET LOCAL search_path TO DEFAULT;
