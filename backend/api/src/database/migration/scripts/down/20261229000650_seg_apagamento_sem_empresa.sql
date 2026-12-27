-- Reversão manual da 20261229000650 (não roda no motor). A função volta a ser a da 20261229000630. O que já foi anotado fica.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_sem_empresa_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_SEM_EMPRESA_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_sem_empresa_down$;

CREATE OR REPLACE FUNCTION dz23_private.note_privacy_erasure() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $note$
DECLARE
  v_row jsonb := pg_catalog.to_jsonb(NEW);
  v_tenant text := v_row ->> 'tenant_id';
  -- A linha da Sofia sem empresa é apagada por decisão, na empresa da transação.
  v_company text := COALESCE(v_row ->> 'company_id', pg_catalog.current_setting('dz23.company_id', true));
  v_id text := v_row ->> 'id';
BEGIN
  INSERT INTO dz23_private.privacy_erasures (kind, tenant_id, company_id, subject_id, digest, erased_at)
  VALUES (TG_ARGV[0], v_tenant, v_company, v_id::uuid,
          pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(TG_ARGV[0] || ':' || v_tenant || ':' || v_company || ':' || v_id, 'UTF8')), 'hex'),
          COALESCE((v_row ->> 'anonymized_at')::timestamptz, (v_row ->> 'deleted_at')::timestamptz, pg_catalog.now()))
  ON CONFLICT (kind, subject_id) DO NOTHING;
  RETURN NULL;
END;
$note$;
ALTER FUNCTION dz23_private.note_privacy_erasure() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.note_privacy_erasure() FROM PUBLIC;
COMMENT ON TABLE dz23_private.privacy_erasures IS NULL;

SET LOCAL search_path TO DEFAULT;
