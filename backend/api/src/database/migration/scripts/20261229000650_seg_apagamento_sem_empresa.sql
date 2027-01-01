-- SEG-13: o registro dos apagamentos (20261229000630) também aceita a linha da Sofia sem empresa apagada fora de uma empresa, como numa rotina de
-- administração: ela é anotada na primeira empresa do cliente. Migração para a frente; roda na transação do motor, como dz23_migrator. Nenhum dado
-- existente muda.
--
-- Reversão manual: scripts/down/20261229000650_seg_apagamento_sem_empresa.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_sem_empresa_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_SEM_EMPRESA_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_sem_empresa_role$;

CREATE OR REPLACE FUNCTION dz23_private.note_privacy_erasure() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $note$
DECLARE
  v_row jsonb := pg_catalog.to_jsonb(NEW);
  v_tenant text := v_row ->> 'tenant_id';
  -- A linha da Sofia sem empresa fica na empresa da transação; fora de uma, na primeira empresa do cliente: é sempre a mesma, e o comando de
  -- refazer encontra a linha por ela.
  v_company text := COALESCE(v_row ->> 'company_id', NULLIF(pg_catalog.current_setting('dz23.company_id', true), ''),
    (SELECT c.id::text FROM public.companies AS c WHERE c.tenant_id = v_row ->> 'tenant_id' ORDER BY c.created_at, c.id LIMIT 1));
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
COMMENT ON TABLE dz23_private.privacy_erasures IS 'SEG-13: o que foi apagado, para refazer depois de restaurar uma cópia de segurança. Dado pseudonimizado (só identificadores): acesso e prazo em docs/security/politica-de-retencao.md.';

-- Conferência final: nenhum papel de execução chama a função.
DO $seg_sem_empresa_check$
DECLARE
  runtime_role text;
BEGIN
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.note_privacy_erasure()', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_SEG_SEM_EMPRESA_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$seg_sem_empresa_check$;

SET LOCAL search_path TO DEFAULT;
