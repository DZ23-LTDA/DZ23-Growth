-- F3-FIX11 (auditoria lote 15, Qwen/DeepSeek; pedido da tela de cobranças, F3-I4 §6.3):
--   1) company_settings.menu_pinned: o CHECK da 20261203001804 conferia a lista JUNTADA por vírgula; um item com vírgula
--      ('bancos,financeiro') passava como dois ids válidos. A nova restrição (mesmo nome) confere ITEM A ITEM: a lista
--      juntada por vírgula, quebrada de novo, tem de ter o MESMO número de itens (nenhum item contém vírgula) e cada pedaço
--      segue o formato ([a-z][a-z0-9_-]{0,39}). Continua: até 25, sem vazio nem nulo. Se alguma empresa tivesse item
--      fora do formato, a criação da restrição falha e a migração inteira é desfeita (nada fica pela metade).
--   2) fin_charges.viewed_at (timestamptz, nulo): a PRIMEIRA vez que a página pública da cobrança foi aberta por um
--      navegador (só a hora; nada da pessoa: sem IP, agente nem local). Gravada pela rota pública GET
--      /api/public/charges/:token, uma vez (`WHERE viewed_at IS NULL`). O banco garante: nasce nula; depois de gravada
--      não muda; não é anterior à criação. Marcar a abertura NÃO é mudança da cobrança: a guarda nova
--      (trg_fin_charges_viewed_at, depois da trg_fin_charges_guard) devolve updated_at/updated_by aos de antes quando só
--      viewed_at mudou. O app ganha UPDATE só na coluna nova; RLS e as outras guardas não mudam.
-- Migração para a frente; roda na transação do motor, como dz23_migrator.
-- Reversão manual: scripts/down/20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql (recusa se alguma cobrança já
-- foi vista).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix11_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX11_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'public.company_settings'::pg_catalog.regclass AND conname = 'company_settings_menu_pinned_check')
     OR pg_catalog.to_regprocedure('dz23_private.fin_charge_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX11_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001804_f3_fix10_import_unico_e_menu_fixado.sql precisa estar aplicada.';
  END IF;
END
$f3fix11_role$;

-- 1. menu_pinned item a item -------------------------------------------------------------------------------------------

ALTER TABLE public.company_settings DROP CONSTRAINT company_settings_menu_pinned_check;
ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_menu_pinned_check CHECK (
    pg_catalog.cardinality(menu_pinned) <= 25
    AND pg_catalog.array_position(menu_pinned, NULL::text) IS NULL
    AND NOT (''::text = ANY (menu_pinned))
    AND pg_catalog.array_to_string(menu_pinned, ','::text) ~ '^([a-z][a-z0-9_-]{0,39}(,|$))*$'::text
    AND pg_catalog.cardinality(pg_catalog.string_to_array(pg_catalog.array_to_string(menu_pinned, ','::text), ','::text)) = pg_catalog.cardinality(menu_pinned)
  );

-- 2. fin_charges.viewed_at -----------------------------------------------------------------------------------------------

ALTER TABLE public.fin_charges ADD COLUMN viewed_at timestamp with time zone;
ALTER TABLE public.fin_charges
  ADD CONSTRAINT fin_charges_viewed_at_check CHECK ((viewed_at IS NULL) OR (viewed_at >= created_at));

CREATE FUNCTION dz23_private.fin_charge_viewed_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $viewed$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.viewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'CHARGE_VIEWED_AT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_CHARGE_VIEWED_AT_INVALID',
        DETAIL = 'A cobrança nasce sem abertura da página pública.';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.viewed_at IS NOT NULL AND NEW.viewed_at IS DISTINCT FROM OLD.viewed_at THEN
    RAISE EXCEPTION 'CHARGE_VIEWED_AT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_CHARGE_VIEWED_AT_IMMUTABLE',
      DETAIL = 'A primeira abertura da página pública é gravada uma vez.';
  END IF;

  -- Só a primeira abertura (nada mais mudou): não é mudança da cobrança; a guarda principal já trocou updated_at.
  IF OLD.viewed_at IS NULL AND NEW.viewed_at IS NOT NULL
     AND (pg_catalog.to_jsonb(NEW) - 'viewed_at' - 'updated_at' - 'updated_by') = (pg_catalog.to_jsonb(OLD) - 'viewed_at' - 'updated_at' - 'updated_by') THEN
    NEW.updated_at := OLD.updated_at;
    NEW.updated_by := OLD.updated_by;
  END IF;
  RETURN NEW;
END;
$viewed$;
ALTER FUNCTION dz23_private.fin_charge_viewed_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_charge_viewed_guard() FROM PUBLIC;

-- O nome ordena DEPOIS de trg_fin_charges_guard (que põe updated_at = now()): os BEFORE do mesmo evento rodam por nome.
CREATE TRIGGER trg_fin_charges_viewed_at BEFORE INSERT OR UPDATE ON public.fin_charges FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_charge_viewed_guard();

GRANT UPDATE (viewed_at) ON TABLE public.fin_charges TO dz23_app;

-- 3. Conferência final --------------------------------------------------------------------------------------------------

DO $f3fix11_check$
DECLARE
  v_check text;
  v_column text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_check
    FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.company_settings'::pg_catalog.regclass AND c.conname = 'company_settings_menu_pinned_check' AND c.convalidated;
  SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.fin_charges'::pg_catalog.regclass AND a.attname = 'viewed_at' AND NOT a.attisdropped;
  IF v_check IS NULL OR pg_catalog.strpos(v_check, 'string_to_array') = 0
     OR v_column IS DISTINCT FROM 'timestamp with time zone'
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.fin_charges'::pg_catalog.regclass AND tgname = 'trg_fin_charges_viewed_at' AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                     WHERE p.oid = 'dz23_private.fin_charge_viewed_guard()'::pg_catalog.regprocedure
                       AND p.proowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator') AND NOT p.prosecdef)
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.fin_charge_viewed_guard()', 'EXECUTE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_charges', 'viewed_at', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_charges', 'created_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX11_UP_CHECK:%|%', COALESCE(v_check, 'ausente'), COALESCE(v_column, 'ausente');
  END IF;
END
$f3fix11_check$;

SET LOCAL search_path TO DEFAULT;
