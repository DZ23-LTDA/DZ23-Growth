-- Reversão de 20261228000220_r27_vigencia_do_grupo_do_dre.sql (R27 DIN-1).
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver vigência gravada (sem ela, o
-- DRE de um mês fechado mudaria).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27din1c_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000220_r27_vigencia_do_grupo_do_dre.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.fin_categories, public.fin_category_closed_groups IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.fin_category_closed_groups;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há categoria que mudou de grupo com mês fechado; a reversão mudaria o DRE desses meses.';
  END IF;
  DROP TRIGGER trg_fin_categories_closed_groups ON public.fin_categories;
  DROP FUNCTION dz23_private.fin_category_closed_groups_apply();
  DROP TABLE public.fin_category_closed_groups;
  ALTER POLICY fin_period_lock_events_app_insert ON public.fin_period_lock_events
      WITH CHECK (tenant_id = current_setting('dz23.tenant_id'::text, true) AND company_id = current_setting('dz23.company_id'::text, true));
END
$r27din1c_down$;
-- A definição de 20261228000200, palavra por palavra.
CREATE OR REPLACE FUNCTION dz23_private.fin_period_pos_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_free constant text[] := ARRAY['status', 'fin_installment_id', 'workspace_record_id', 'created_by'];
  v_closed date;
  v_zone text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (pg_catalog.to_jsonb(NEW) - v_free) = (pg_catalog.to_jsonb(OLD) - v_free) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    v_closed := dz23_private.fin_period_closed_through(OLD.tenant_id, OLD.company_id);
    IF v_closed IS NOT NULL THEN
      SELECT c.timezone INTO v_zone FROM public.companies AS c WHERE c.tenant_id = OLD.tenant_id AND c.id::text = OLD.company_id;
      PERFORM dz23_private.fin_period_refuse((OLD.created_at AT TIME ZONE COALESCE(v_zone, 'America/Sao_Paulo'))::date, v_closed);
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  v_closed := dz23_private.fin_period_closed_through(NEW.tenant_id, NEW.company_id);
  IF v_closed IS NOT NULL THEN
    SELECT c.timezone INTO v_zone FROM public.companies AS c WHERE c.tenant_id = NEW.tenant_id AND c.id::text = NEW.company_id;
    PERFORM dz23_private.fin_period_refuse((NEW.created_at AT TIME ZONE COALESCE(v_zone, 'America/Sao_Paulo'))::date, v_closed);
  END IF;
  RETURN NEW;
END
$$;
SET LOCAL search_path TO DEFAULT;