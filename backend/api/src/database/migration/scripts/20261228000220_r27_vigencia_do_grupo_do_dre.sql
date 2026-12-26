-- R27 DIN-1, revisão (R-DIN-05): mês fechado mantém o grupo do DRE que a categoria tinha; e o registro de fechar e reabrir leva a pessoa da sessão.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado e não muda nenhum valor gravado: sem mês fechado, o
-- grupo da categoria vale para todos os meses, como antes.
--
-- 1. fin_category_closed_groups: "depois do mês X até o mês Y, esta categoria era do grupo Z". Só o gatilho de fin_categories grava aqui,
--    quando o grupo muda com o financeiro fechado. Mês fora de todas as faixas usa o grupo atual da categoria.
-- 2. fin_period_lock_events: o autor gravado é o da sessão da gravação (dz23.actor_id), no padrão das outras chaves de sessão.
-- 3. fin_period_pos_guard: no caixa da loja, o autor do lançamento de mês fechado também não muda (só a marca de estorno e as ligações).
-- Reversão manual: scripts/down/20261228000220_r27_vigencia_do_grupo_do_dre.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27din1c_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_categories') IS NULL OR pg_catalog.to_regclass('public.fin_period_lock_events') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_period_closed_through(text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_DEPENDENCY_MISSING';
  END IF;
END
$r27din1c_role$;

-- 1. Vigência do grupo ---------------------------------------------------------------------------------------------------
CREATE TABLE public.fin_category_closed_groups (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    category_id uuid NOT NULL,
    after_month text NOT NULL,
    through_month text NOT NULL,
    dre_group text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_category_closed_groups_pkey PRIMARY KEY (tenant_id, company_id, category_id, through_month),
    CONSTRAINT fin_category_closed_groups_category_fkey FOREIGN KEY (tenant_id, company_id, category_id) REFERENCES public.fin_categories(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT fin_category_closed_groups_month_check CHECK (after_month ~ '^[0-9]{4}-(0[0-9]|1[0-2])$' AND through_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' AND after_month < through_month),
    CONSTRAINT fin_category_closed_groups_group_check CHECK (btrim(dre_group) <> '' AND char_length(dre_group) <= 60),
    CONSTRAINT fin_category_closed_groups_author_check CHECK (btrim(created_by) <> '' AND char_length(created_by) <= 200)
);
COMMENT ON TABLE public.fin_category_closed_groups IS 'R27 DIN-1: grupo do DRE que valia para a categoria depois de after_month (0000-00 = desde o começo) até through_month. Só o gatilho de fin_categories grava.';

-- SECURITY DEFINER é indispensável: o aplicativo só lê a vigência; ela só muda junto com a troca do grupo.
CREATE FUNCTION dz23_private.fin_category_closed_groups_apply() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_closed date;
  v_month text;
  v_kept text;
  v_after text;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'FINANCE_CATEGORY_SCOPE_MISMATCH' USING ERRCODE = '42501';
  END IF;
  v_closed := dz23_private.fin_period_closed_through(OLD.tenant_id, OLD.company_id);
  v_month := COALESCE(pg_catalog.to_char(v_closed, 'YYYY-MM'), '0000-00');
  -- O que já valia no último mês fechado continua valendo até ele, também depois de reabrir meses.
  SELECT h.dre_group INTO v_kept FROM public.fin_category_closed_groups AS h
   WHERE h.tenant_id = OLD.tenant_id AND h.company_id = OLD.company_id AND h.category_id = OLD.id AND h.after_month < v_month AND v_month <= h.through_month;
  DELETE FROM public.fin_category_closed_groups AS h
   WHERE h.tenant_id = OLD.tenant_id AND h.company_id = OLD.company_id AND h.category_id = OLD.id AND h.through_month >= v_month;
  IF v_closed IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(pg_catalog.max(h.through_month), '0000-00') INTO v_after FROM public.fin_category_closed_groups AS h
   WHERE h.tenant_id = OLD.tenant_id AND h.company_id = OLD.company_id AND h.category_id = OLD.id;
  INSERT INTO public.fin_category_closed_groups (tenant_id, company_id, category_id, after_month, through_month, dre_group, created_by)
  VALUES (OLD.tenant_id, OLD.company_id, OLD.id, v_after, v_month, COALESCE(v_kept, OLD.dre_group), COALESCE(NEW.updated_by, OLD.created_by));
  RETURN NULL;
END
$$;
ALTER FUNCTION dz23_private.fin_category_closed_groups_apply() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_category_closed_groups_apply() FROM PUBLIC;

CREATE TRIGGER trg_fin_categories_closed_groups AFTER UPDATE ON public.fin_categories
    FOR EACH ROW WHEN (OLD.dre_group IS DISTINCT FROM NEW.dre_group) EXECUTE FUNCTION dz23_private.fin_category_closed_groups_apply();

ALTER TABLE public.fin_category_closed_groups OWNER TO dz23_migrator;
ALTER TABLE public.fin_category_closed_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_category_closed_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_category_closed_groups_app_select ON public.fin_category_closed_groups FOR SELECT TO dz23_app
    USING (tenant_id = current_setting('dz23.tenant_id'::text, true) AND company_id = current_setting('dz23.company_id'::text, true));
CREATE POLICY fin_category_closed_groups_migrator ON public.fin_category_closed_groups TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.fin_category_closed_groups FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_category_closed_groups FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.fin_category_closed_groups TO dz23_app;

-- 2. Autor do fechar e reabrir ---------------------------------------------------------------------------------------------
ALTER POLICY fin_period_lock_events_app_insert ON public.fin_period_lock_events
    WITH CHECK (tenant_id = current_setting('dz23.tenant_id'::text, true) AND company_id = current_setting('dz23.company_id'::text, true)
      AND created_by = NULLIF(current_setting('dz23.actor_id'::text, true), ''));

-- 3. Autor no razão do caixa da loja: a definição vigente (20261228000200), só sem 'created_by' na lista do que pode mudar -------------------
CREATE OR REPLACE FUNCTION dz23_private.fin_period_pos_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_free constant text[] := ARRAY['status', 'fin_installment_id', 'workspace_record_id'];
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

-- 4. Conferência ---------------------------------------------------------------------------------------------------------
DO $r27din1c_check$
DECLARE
  v_table constant pg_catalog.regclass := 'public.fin_category_closed_groups'::pg_catalog.regclass;
  v_role text;
  v_privilege text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = v_table) <> 2 THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_CHECK:%', 'RLS';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) IS DISTINCT FROM (v_role = 'dz23_app' AND v_privilege = 'SELECT') THEN
        RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_CHECK:%', pg_catalog.format('privilégio %s de %s', v_privilege, v_role);
      END IF;
    END LOOP;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.fin_categories'::pg_catalog.regclass AND t.tgname = 'trg_fin_categories_closed_groups'
                    AND t.tgenabled = 'O' AND t.tgfoid = 'dz23_private.fin_category_closed_groups_apply()'::pg_catalog.regprocedure)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = 'dz23_private.fin_category_closed_groups_apply()'::pg_catalog.regprocedure AND p.prosecdef
                    AND p.proowner = 'dz23_migrator'::pg_catalog.regrole AND 'search_path=pg_catalog' = ANY (p.proconfig)
                    AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0)) THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_CHECK:%', 'gatilho da vigência';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fin_period_lock_events'::pg_catalog.regclass AND p.polname = 'fin_period_lock_events_app_insert'
                    AND pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%dz23.actor_id%') THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_CHECK:%', 'autor do fechamento';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = 'dz23_private.fin_period_pos_guard()'::pg_catalog.regprocedure AND NOT p.prosecdef
                    AND p.proowner = 'dz23_migrator'::pg_catalog.regrole AND 'search_path=pg_catalog' = ANY (p.proconfig) AND p.prosrc NOT LIKE '%created_by%'
                    AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0)) THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_GRUPO_CHECK:%', 'guarda do caixa da loja';
  END IF;
END
$r27din1c_check$;

SET LOCAL search_path TO DEFAULT;