-- Reversão de 20261228000230_r27_vigencia_do_modelo_de_dre.sql (R27 DIN-1).
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver vigência gravada (sem ela, o
-- DRE de um mês fechado mudaria).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27din1d_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000230_r27_vigencia_do_modelo_de_dre.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.fin_dre_layouts, public.fin_dre_lines, public.fin_dre_closed_layouts IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.fin_dre_closed_layouts;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há modelo de DRE que mudou com mês fechado; a reversão mudaria o DRE desses meses.';
  END IF;
  DROP TRIGGER trg_fin_dre_lines_closed_layouts ON public.fin_dre_lines;
  DROP TRIGGER trg_fin_dre_layouts_closed_default ON public.fin_dre_layouts;
  DROP TRIGGER trg_fin_dre_layouts_closed_delete ON public.fin_dre_layouts;
  DROP FUNCTION dz23_private.fin_dre_closed_lines_apply();
  DROP FUNCTION dz23_private.fin_dre_closed_default_apply();
  DROP FUNCTION dz23_private.fin_dre_closed_layout_keep(text, text, uuid, boolean, jsonb, text);
  DROP TABLE public.fin_dre_closed_layouts;
END
$r27din1d_down$;
-- A definição de 20261228000200, palavra por palavra.
CREATE OR REPLACE FUNCTION dz23_private.fin_late_fact_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_free constant text[] := ARRAY['status', 'resolved_by', 'resolved_at', 'resolution_note'];
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'aberta' OR NEW.status <> 'resolvida'
     OR (pg_catalog.to_jsonb(NEW) - v_free) <> (pg_catalog.to_jsonb(OLD) - v_free) THEN
    RAISE EXCEPTION 'FINANCE_APPEND_ONLY' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_APPEND_ONLY';
  END IF;
  RETURN NEW;
END
$$;
SET LOCAL search_path TO DEFAULT;
