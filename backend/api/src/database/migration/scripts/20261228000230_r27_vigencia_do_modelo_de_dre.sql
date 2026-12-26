-- R27 DIN-1, última rodada (R-DIN-05 também no modelo de DRE): mês fechado mantém o modelo de DRE que valia; e a pendência da linha do
-- extrato volta para a lista quando a conciliação dela é desfeita.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado e não muda nenhum valor gravado: sem mês fechado, o
-- modelo vale para todos os meses, como antes.
--
-- 1. fin_dre_closed_layouts: "depois do mês X até o mês Y, este modelo tinha estas linhas" e, com was_default, "o padrão da empresa era este".
--    Só os gatilhos de fin_dre_lines e fin_dre_layouts gravam aqui, quando o modelo muda com o financeiro fechado. Mês fora de todas as
--    faixas usa o modelo atual. A faixa do padrão fica mesmo se aquele modelo for apagado depois.
-- 2. fin_late_fact_guard: a pendência resolvida de uma linha do extrato pode voltar a aberta; as outras continuam sem volta.
-- Reversão manual: scripts/down/20261228000230_r27_vigencia_do_modelo_de_dre.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27din1d_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_dre_layouts') IS NULL OR pg_catalog.to_regclass('public.fin_dre_lines') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_late_fact_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_period_closed_through(text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_DEPENDENCY_MISSING';
  END IF;
END
$r27din1d_role$;

-- 1. Vigência do modelo --------------------------------------------------------------------------------------------------
-- layout_id não tem chave estrangeira de propósito: a faixa do padrão sobrevive ao modelo apagado.
CREATE TABLE public.fin_dre_closed_layouts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    layout_id uuid NOT NULL,
    was_default boolean NOT NULL,
    after_month text NOT NULL,
    through_month text NOT NULL,
    lines jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_dre_closed_layouts_pkey PRIMARY KEY (id),
    CONSTRAINT fin_dre_closed_layouts_scope_check CHECK (char_length(tenant_id) BETWEEN 1 AND 200 AND char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_dre_closed_layouts_month_check CHECK (after_month ~ '^[0-9]{4}-(0[0-9]|1[0-2])$' AND through_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' AND after_month < through_month),
    CONSTRAINT fin_dre_closed_layouts_lines_check CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) <= 100),
    CONSTRAINT fin_dre_closed_layouts_author_check CHECK (btrim(created_by) <> '' AND char_length(created_by) <= 200)
);
CREATE UNIQUE INDEX fin_dre_closed_layouts_default_key ON public.fin_dre_closed_layouts (tenant_id, company_id, through_month) WHERE was_default;
CREATE UNIQUE INDEX fin_dre_closed_layouts_layout_key ON public.fin_dre_closed_layouts (tenant_id, company_id, layout_id, through_month) WHERE NOT was_default;
COMMENT ON TABLE public.fin_dre_closed_layouts IS 'R27 DIN-1: linhas do modelo de DRE que valiam depois de after_month (0000-00 = desde o começo) até through_month; was_default = o padrão da empresa. Só os gatilhos dos modelos gravam.';

-- Guarda a versão que valia até o último mês fechado. O que já valia nele continua valendo, também depois de reabrir meses.
CREATE FUNCTION dz23_private.fin_dre_closed_layout_keep(p_tenant text, p_company text, p_layout uuid, p_default boolean, p_lines jsonb, p_author text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_closed date := dz23_private.fin_period_closed_through(p_tenant, p_company);
  v_month text := COALESCE(pg_catalog.to_char(v_closed, 'YYYY-MM'), '0000-00');
  v_kept public.fin_dre_closed_layouts%ROWTYPE;
  v_after text;
BEGIN
  SELECT h.* INTO v_kept FROM public.fin_dre_closed_layouts AS h
   WHERE h.tenant_id = p_tenant AND h.company_id = p_company AND h.was_default = p_default AND (p_default OR h.layout_id = p_layout)
     AND h.after_month < v_month AND v_month <= h.through_month;
  DELETE FROM public.fin_dre_closed_layouts AS h
   WHERE h.tenant_id = p_tenant AND h.company_id = p_company AND h.was_default = p_default AND (p_default OR h.layout_id = p_layout) AND h.through_month >= v_month;
  IF v_closed IS NULL THEN
    RETURN;
  END IF;
  SELECT COALESCE(pg_catalog.max(h.through_month), '0000-00') INTO v_after FROM public.fin_dre_closed_layouts AS h
   WHERE h.tenant_id = p_tenant AND h.company_id = p_company AND h.was_default = p_default AND (p_default OR h.layout_id = p_layout);
  INSERT INTO public.fin_dre_closed_layouts (tenant_id, company_id, layout_id, was_default, after_month, through_month, lines, created_by)
  VALUES (p_tenant, p_company, COALESCE(v_kept.layout_id, p_layout), p_default, v_after, v_month, COALESCE(v_kept.lines, p_lines),
          COALESCE(NULLIF(pg_catalog.current_setting('dz23.actor_id', true), ''), p_author));
END
$$;

-- SECURITY DEFINER é indispensável nas duas: o aplicativo só lê a vigência; ela só muda junto com o modelo.
-- Troca das linhas: o serviço apaga todas e grava as novas. O que valia = as apagadas agora mais as que ficaram.
CREATE FUNCTION dz23_private.fin_dre_closed_lines_apply() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_layout record;
BEGIN
  -- Modelo apagado (as linhas caem junto) não está mais aqui: nada a guardar.
  FOR v_layout IN SELECT l.tenant_id, l.company_id, l.id, l.is_default, COALESCE(l.updated_by, l.created_by) AS author FROM public.fin_dre_layouts AS l
                   WHERE EXISTS (SELECT 1 FROM old_lines AS o WHERE o.layout_id = l.id AND o.tenant_id = l.tenant_id AND o.company_id = l.company_id) ORDER BY l.id LOOP
    PERFORM dz23_private.fin_dre_closed_layout_keep(v_layout.tenant_id, v_layout.company_id, v_layout.id, kind.was_default, before.lines, v_layout.author)
       FROM (SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('key', x.key, 'label', x.label, 'kind', x.kind, 'dreGroups', x.dre_groups,
                      'categoryIds', x.category_ids, 'formula', x.formula, 'showPercent', x.show_percent) ORDER BY x."position"), '[]'::jsonb) AS lines
               FROM (SELECT * FROM old_lines AS o WHERE o.layout_id = v_layout.id
                     UNION ALL SELECT * FROM public.fin_dre_lines AS d WHERE d.layout_id = v_layout.id) AS x) AS before,
            (VALUES (false), (true)) AS kind(was_default)
      WHERE v_layout.is_default OR NOT kind.was_default;
  END LOOP;
  RETURN NULL;
END
$$;

-- Troca do padrão (o antigo é desmarcado primeiro), modelo apagado e modelo ainda sem linhas (preenchê-lo só insere: a gravação passa antes por aqui).
CREATE FUNCTION dz23_private.fin_dre_closed_default_apply() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_lines jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM public.fin_dre_closed_layouts AS h WHERE h.tenant_id = OLD.tenant_id AND h.company_id = OLD.company_id AND h.layout_id = OLD.id AND NOT h.was_default;
    RETURN NULL;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'FINANCE_DRE_LAYOUT_SCOPE_MISMATCH' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('key', d.key, 'label', d.label, 'kind', d.kind, 'dreGroups', d.dre_groups,
           'categoryIds', d.category_ids, 'formula', d.formula, 'showPercent', d.show_percent) ORDER BY d."position"), '[]'::jsonb) INTO v_lines
    FROM public.fin_dre_lines AS d WHERE d.tenant_id = OLD.tenant_id AND d.company_id = OLD.company_id AND d.layout_id = OLD.id;
  IF OLD.is_default AND (NOT NEW.is_default OR v_lines = '[]'::jsonb) THEN
    PERFORM dz23_private.fin_dre_closed_layout_keep(OLD.tenant_id, OLD.company_id, OLD.id, true, v_lines, COALESCE(NEW.updated_by, OLD.created_by));
  END IF;
  IF v_lines = '[]'::jsonb THEN
    PERFORM dz23_private.fin_dre_closed_layout_keep(OLD.tenant_id, OLD.company_id, OLD.id, false, v_lines, COALESCE(NEW.updated_by, OLD.created_by));
  END IF;
  RETURN NULL;
END
$$;

DO $r27din1d_functions$
DECLARE
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['fin_dre_closed_layout_keep(text, text, uuid, boolean, jsonb, text)', 'fin_dre_closed_lines_apply()', 'fin_dre_closed_default_apply()'] LOOP
    EXECUTE 'ALTER FUNCTION dz23_private.' || v_function || ' OWNER TO dz23_migrator';
    EXECUTE 'REVOKE ALL ON FUNCTION dz23_private.' || v_function || ' FROM PUBLIC';
  END LOOP;
END
$r27din1d_functions$;

CREATE TRIGGER trg_fin_dre_lines_closed_layouts AFTER DELETE ON public.fin_dre_lines
    REFERENCING OLD TABLE AS old_lines FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_dre_closed_lines_apply();
CREATE TRIGGER trg_fin_dre_layouts_closed_default AFTER UPDATE ON public.fin_dre_layouts
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dre_closed_default_apply();
CREATE TRIGGER trg_fin_dre_layouts_closed_delete AFTER DELETE ON public.fin_dre_layouts
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dre_closed_default_apply();

ALTER TABLE public.fin_dre_closed_layouts OWNER TO dz23_migrator;
ALTER TABLE public.fin_dre_closed_layouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dre_closed_layouts FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_dre_closed_layouts_app_select ON public.fin_dre_closed_layouts FOR SELECT TO dz23_app
    USING (tenant_id = current_setting('dz23.tenant_id'::text, true) AND company_id = current_setting('dz23.company_id'::text, true));
CREATE POLICY fin_dre_closed_layouts_migrator ON public.fin_dre_closed_layouts TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.fin_dre_closed_layouts FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_dre_closed_layouts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.fin_dre_closed_layouts TO dz23_app;

-- 2. Pendência da linha do extrato: a definição vigente (20261228000200), só com a volta para 'aberta' desse caso -----------
CREATE OR REPLACE FUNCTION dz23_private.fin_late_fact_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_free constant text[] := ARRAY['status', 'resolved_by', 'resolved_at', 'resolution_note'];
BEGIN
  IF TG_OP = 'DELETE' OR NOT ((OLD.status = 'aberta' AND NEW.status = 'resolvida')
       OR (OLD.status = 'resolvida' AND NEW.status = 'aberta' AND OLD.subject_kind = 'linha_extrato'))
     OR (pg_catalog.to_jsonb(NEW) - v_free) <> (pg_catalog.to_jsonb(OLD) - v_free) THEN
    RAISE EXCEPTION 'FINANCE_APPEND_ONLY' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_APPEND_ONLY';
  END IF;
  RETURN NEW;
END
$$;

-- 3. Conferência ---------------------------------------------------------------------------------------------------------
DO $r27din1d_check$
DECLARE
  v_table constant pg_catalog.regclass := 'public.fin_dre_closed_layouts'::pg_catalog.regclass;
  v_role text;
  v_privilege text;
  v_function text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = v_table) <> 2 THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_CHECK:%', 'RLS';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) IS DISTINCT FROM (v_role = 'dz23_app' AND v_privilege = 'SELECT') THEN
        RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_CHECK:%', pg_catalog.format('privilégio %s de %s', v_privilege, v_role);
      END IF;
    END LOOP;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE t.tgenabled = 'O' AND (t.tgrelid, t.tgname, t.tgfoid) IN (
        ('public.fin_dre_lines'::pg_catalog.regclass, 'trg_fin_dre_lines_closed_layouts', 'dz23_private.fin_dre_closed_lines_apply()'::pg_catalog.regprocedure),
        ('public.fin_dre_layouts'::pg_catalog.regclass, 'trg_fin_dre_layouts_closed_default', 'dz23_private.fin_dre_closed_default_apply()'::pg_catalog.regprocedure),
        ('public.fin_dre_layouts'::pg_catalog.regclass, 'trg_fin_dre_layouts_closed_delete', 'dz23_private.fin_dre_closed_default_apply()'::pg_catalog.regprocedure),
        ('public.fin_late_facts'::pg_catalog.regclass, 'trg_fin_late_facts_guard', 'dz23_private.fin_late_fact_guard()'::pg_catalog.regprocedure))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_CHECK:%', 'gatilhos';
  END IF;
  FOREACH v_function IN ARRAY ARRAY['fin_dre_closed_layout_keep(text, text, uuid, boolean, jsonb, text)', 'fin_dre_closed_lines_apply()', 'fin_dre_closed_default_apply()', 'fin_late_fact_guard()'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = ('dz23_private.' || v_function)::pg_catalog.regprocedure
                      AND p.prosecdef = (v_function IN ('fin_dre_closed_lines_apply()', 'fin_dre_closed_default_apply()'))
                      AND p.proowner = 'dz23_migrator'::pg_catalog.regrole AND 'search_path=pg_catalog' = ANY (p.proconfig)
                      AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0)) THEN
      RAISE EXCEPTION 'DZ23_R27_VIGENCIA_DO_MODELO_CHECK:%', v_function;
    END IF;
  END LOOP;
END
$r27din1d_check$;

SET LOCAL search_path TO DEFAULT;
