-- F7-FIX-K4E: religar uma ficha de ação vale só para a versão que alguém conferiu. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
--   dz23_private.function_card_reopen            passa a pedir também a marca da ficha (a mesma do registro do servidor e da coluna card_fingerprint). Falta a marca, quem religou ou o
--                                                motivo: diz qual, e nada muda. Só o dz23_migrator chama. Devolve quantos casos fechou; zero = nada aberto com essa marca.
--   dz23_private.function_card_other_version_off outra versão desta ficha está desligada para a empresa da transação? Serve para o servidor registrar que a versão nova entrou em uso no
--                                                lugar de uma que mentiu. Só responde sim ou não.
--
-- Reversão manual: scripts/down/20270101001240_f7_religar_por_versao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7fixk4e_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_RELIGAR_POR_VERSAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.function_card_reopen(text, text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_RELIGAR_POR_VERSAO_DEPENDENCY_MISSING:%', 'function_card_reopen';
  END IF;
END
$f7fixk4e_role$;

DROP FUNCTION dz23_private.function_card_reopen(text, text, text);

CREATE FUNCTION dz23_private.function_card_reopen(p_function_key text, p_card_fingerprint text, p_resolved_by text, p_resolution text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $reopen$
DECLARE
  v_count integer;
BEGIN
  IF pg_catalog.btrim(COALESCE(p_function_key, '')) = '' THEN
    RAISE EXCEPTION 'FUNCTION_CARD_REOPEN_KEY_MISSING' USING ERRCODE = '23514', DETAIL = 'Diga qual função religar.';
  END IF;
  IF COALESCE(p_card_fingerprint, '') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'FUNCTION_CARD_REOPEN_VERSION_MISSING' USING ERRCODE = '23514', DETAIL = 'Diga a marca da versão que foi conferida: 64 letras e números, a mesma da coluna card_fingerprint.';
  END IF;
  IF pg_catalog.length(pg_catalog.btrim(COALESCE(p_resolved_by, ''))) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'FUNCTION_CARD_REOPEN_WHO_MISSING' USING ERRCODE = '23514', DETAIL = 'Diga quem religou, com até 200 letras.';
  END IF;
  IF pg_catalog.length(pg_catalog.btrim(COALESCE(p_resolution, ''))) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'FUNCTION_CARD_REOPEN_WHY_MISSING' USING ERRCODE = '23514', DETAIL = 'Diga por que religou, com até 1000 letras.';
  END IF;
  UPDATE public.function_card_incidents SET resolved_at = pg_catalog.clock_timestamp(), resolved_by = p_resolved_by, resolution = p_resolution
   WHERE function_key = p_function_key AND card_fingerprint = p_card_fingerprint AND resolved_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$reopen$;
ALTER FUNCTION dz23_private.function_card_reopen(text, text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.function_card_reopen(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.function_card_reopen(text, text, text, text) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

CREATE FUNCTION dz23_private.function_card_other_version_off(p_function_key text, p_card_fingerprint text) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $other$
DECLARE
  v_tenant text := NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '');
  v_company text := NULLIF(pg_catalog.current_setting('dz23.company_id', true), '');
BEGIN
  IF v_tenant IS NULL OR v_company IS NULL THEN
    RAISE EXCEPTION 'FUNCTION_CARD_STATE_SCOPE_MISSING' USING ERRCODE = '42501', DETAIL = 'A pergunta só vale para a empresa da transação.';
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.function_card_incidents AS incident
    WHERE incident.function_key = p_function_key AND incident.card_fingerprint <> p_card_fingerprint AND incident.resolved_at IS NULL
    GROUP BY incident.card_fingerprint
    HAVING pg_catalog.count(DISTINCT incident.tenant_id) >= 2 OR pg_catalog.bool_or(incident.tenant_id = v_tenant AND incident.company_id = v_company));
END;
$other$;
ALTER FUNCTION dz23_private.function_card_other_version_off(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.function_card_other_version_off(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.function_card_other_version_off(text, text) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.function_card_other_version_off(text, text) TO dz23_app;

-- Conferência final: qualquer desvio desfaz a migração inteira.
DO $f7fixk4e_check$
DECLARE
  v_owner oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app');
BEGIN
  IF pg_catalog.to_regprocedure('dz23_private.function_card_reopen(text, text, text)') IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F7_RELIGAR_POR_VERSAO_OLD_FUNCTION_REMAINS';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
       WHERE p.oid IN ('dz23_private.function_card_other_version_off(text, text)'::pg_catalog.regprocedure, 'dz23_private.function_card_reopen(text, text, text, text)'::pg_catalog.regprocedure)
         AND p.proowner = v_owner AND p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee NOT IN (v_owner, v_app))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F7_RELIGAR_POR_VERSAO_FUNCTION_UNSAFE';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.function_card_other_version_off(text, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.function_card_reopen(text, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_RELIGAR_POR_VERSAO_PRIVILEGE:%', 'execute';
  END IF;
END
$f7fixk4e_check$;

SET LOCAL search_path TO DEFAULT;
