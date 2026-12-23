-- F7-B3 (R-F7-24; ADR-0011): limpeza de códigos e tokens do servidor OAuth. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Só cria: uma função e dois índices nas tabelas da 20270101000300. Não muda linha nenhuma.
--
-- dz23_private.oauth_purge_expired(inquilino, empresa, lote):
--   código vencido há mais de 1 dia; token vencido ou revogado há mais de 90 dias. Aplicativo, autorização e trilha ficam.
--   SECURITY DEFINER do dz23_migrator porque o dz23_app não tem DELETE em oauth_* (e continua sem). Só vale para a empresa da
--   transação, e os prazos são fixos aqui: quem chama não os encurta.
-- Bloco final (falha fechada): dono, search_path e quem executa.
--
-- Reversão manual: scripts/down/20270101000450_f7_oauth_limpeza.sql.

SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7b3_role$
DECLARE
  v_table text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_LIMPEZA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['oauth_codes', 'oauth_tokens'] LOOP
    IF pg_catalog.to_regclass('public.' || v_table) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_LIMPEZA_DEPENDENCY_MISSING:%', v_table;
    END IF;
  END LOOP;
END
$f7b3_role$;

CREATE INDEX idx_oauth_codes_expiry ON public.oauth_codes USING btree (tenant_id, company_id, expires_at);
CREATE INDEX idx_oauth_tokens_expiry ON public.oauth_tokens USING btree (tenant_id, company_id, expires_at);

CREATE FUNCTION dz23_private.oauth_purge_expired(p_tenant_id text, p_company_id text, p_limit integer) RETURNS TABLE(codes integer, tokens integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_now timestamp with time zone := pg_catalog.clock_timestamp();
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'OAUTH_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501', DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'OAUTH_PURGE_LIMIT_INVALID' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.oauth_codes AS code WHERE code.id IN (
    SELECT old.id FROM public.oauth_codes AS old
     WHERE old.tenant_id = p_tenant_id AND old.company_id = p_company_id AND old.expires_at < v_now - '1 day'::interval
     ORDER BY old.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS codes = ROW_COUNT;

  -- Nenhum token dura mais de 30 dias: revogado há 90 dias venceu há pelo menos 60. A primeira condição deixa o índice servir às duas.
  DELETE FROM public.oauth_tokens AS token WHERE token.id IN (
    SELECT old.id FROM public.oauth_tokens AS old
     WHERE old.tenant_id = p_tenant_id AND old.company_id = p_company_id AND old.expires_at < v_now - '60 days'::interval
       AND (old.expires_at < v_now - '90 days'::interval OR old.revoked_at < v_now - '90 days'::interval)
     ORDER BY old.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS tokens = ROW_COUNT;
  RETURN NEXT;
END;
$purge$;
ALTER FUNCTION dz23_private.oauth_purge_expired(text, text, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.oauth_purge_expired(text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.oauth_purge_expired(text, text, integer) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.oauth_purge_expired(text, text, integer) TO dz23_app;

DO $f7b3_check$
DECLARE
  v_function oid := 'dz23_private.oauth_purge_expired(text, text, integer)'::pg_catalog.regprocedure;
  v_owner oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app');
  v_table text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function AND p.proowner = v_owner AND p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee NOT IN (v_owner, v_app))) THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_LIMPEZA_FUNCTION_UNSAFE:%', 'oauth_purge_expired';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_LIMPEZA_PRIVILEGE:%', 'dz23_app';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['oauth_clients', 'oauth_grants', 'oauth_codes', 'oauth_tokens', 'oauth_audit_events'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_LIMPEZA_PRIVILEGE:%:DELETE', v_table;
    END IF;
  END LOOP;
END
$f7b3_check$;

SET LOCAL search_path TO DEFAULT;
