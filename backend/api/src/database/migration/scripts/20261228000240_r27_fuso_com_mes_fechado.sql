-- R27 DIN-1 (R-DIN-08): com mês fechado no financeiro, o fuso da empresa não troca. O dia de vários registros é calculado na leitura, com o
-- fuso da empresa; trocar o fuso mudaria os números de um mês já fechado. Quem precisa trocar reabre os meses, troca e fecha de novo.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado e não muda nenhum valor gravado.
--
-- companies: o gatilho confere "fechado até" antes de mudar timezone, pela mesma trava de fechar e reabrir (20261228000200): a troca espera o
-- fechamento em andamento, e o fechamento espera a troca. Gravar o mesmo fuso não é troca.
-- Reversão manual: scripts/down/20261228000240_r27_fuso_com_mes_fechado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27din1e_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_FUSO_FECHADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = pg_catalog.to_regclass('public.companies') AND attname = 'timezone' AND NOT attisdropped)
     OR pg_catalog.to_regprocedure('dz23_private.fin_period_closed_through(text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_R27_FUSO_FECHADO_DEPENDENCY_MISSING';
  END IF;
END
$r27din1e_role$;

-- SECURITY DEFINER é indispensável: quem grava sem a empresa na sessão não enxerga a trava dela, e a troca passaria sem conferir.
CREATE FUNCTION dz23_private.companies_timezone_period_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_closed date := dz23_private.fin_period_closed_through(OLD.tenant_id, OLD.id::text);
BEGIN
  IF v_closed IS NOT NULL THEN
    RAISE EXCEPTION 'FINANCE_PERIOD_TIMEZONE_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_PERIOD_TIMEZONE_LOCKED',
      DETAIL = pg_catalog.format('O financeiro está fechado até %s, por isso o fuso horário da empresa não pode mudar. Para trocar, reabra todos os meses em Configurações do financeiro, Fechar o mês. Depois da troca, feche de novo.',
                                 pg_catalog.to_char(v_closed, 'DD/MM/YYYY'));
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION dz23_private.companies_timezone_period_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.companies_timezone_period_guard() FROM PUBLIC;

-- Sem lista de colunas: vale também se outro gatilho mudar o fuso no meio da gravação.
CREATE TRIGGER trg_companies_timezone_period BEFORE UPDATE ON public.companies
    FOR EACH ROW WHEN (NEW.timezone IS DISTINCT FROM OLD.timezone) EXECUTE FUNCTION dz23_private.companies_timezone_period_guard();

DO $r27din1e_check$
DECLARE
  v_function constant oid := 'dz23_private.companies_timezone_period_guard()'::pg_catalog.regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.companies'::pg_catalog.regclass AND tgname = 'trg_companies_timezone_period' AND tgenabled = 'O' AND tgfoid = v_function) THEN
    RAISE EXCEPTION 'DZ23_R27_FUSO_FECHADO_CHECK:%', 'gatilho';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function AND p.prosecdef AND p.proowner = 'dz23_migrator'::pg_catalog.regrole AND p.proconfig = ARRAY['search_path=pg_catalog']
                    AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))
     OR pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_R27_FUSO_FECHADO_CHECK:%', 'função';
  END IF;
END
$r27din1e_check$;

SET LOCAL search_path TO DEFAULT;
