-- R27-B6 (P4): o imposto que a empresa cobra do cliente e repassa não é receita. Grupo novo do DRE, fora do resultado, e as categorias de
-- sistema dele: CBS e IBS cobrados e recolhidos; IPI e ICMS-ST cobrados e recolhidos.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não muda nenhum dado: as categorias nascem no primeiro uso.
-- A função parte da definição vigente (20261210001370). Reversão manual: scripts/down/20261228000300_r27_tributos_cobrados.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27p4_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_TRIBUTOS_COBRADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_dre_lines') IS NULL OR pg_catalog.to_regprocedure('dz23_private.f4_finance_system_category(text, text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_R27_TRIBUTOS_COBRADOS_DEPENDENCY_MISSING';
  END IF;
END
$r27p4_role$;

-- 1. Grupo ------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.fin_categories DROP CONSTRAINT fin_categories_dre_group_check,
    ADD CONSTRAINT fin_categories_dre_group_check CHECK (dre_group = ANY (ARRAY['receita_bruta'::text, 'deducoes'::text, 'custos'::text, 'despesas_operacionais'::text, 'receitas_financeiras'::text, 'despesas_financeiras'::text, 'outras_receitas'::text, 'outras_despesas'::text, 'impostos_sobre_lucro'::text, 'investimentos'::text, 'retiradas'::text, 'tributos_cobrados'::text]));
ALTER TABLE public.fin_dre_lines DROP CONSTRAINT fin_dre_lines_shape_check,
    ADD CONSTRAINT fin_dre_lines_shape_check CHECK (
      (kind = 'grupos' AND dre_groups IS NOT NULL AND category_ids IS NULL AND formula IS NULL
        AND pg_catalog.cardinality(dre_groups) BETWEEN 1 AND 12 AND pg_catalog.array_position(dre_groups, NULL) IS NULL
        AND dre_groups <@ ARRAY['receita_bruta'::text, 'deducoes'::text, 'custos'::text, 'despesas_operacionais'::text, 'receitas_financeiras'::text, 'despesas_financeiras'::text, 'outras_receitas'::text, 'outras_despesas'::text, 'impostos_sobre_lucro'::text, 'investimentos'::text, 'retiradas'::text, 'tributos_cobrados'::text])
      OR (kind = 'categorias' AND category_ids IS NOT NULL AND dre_groups IS NULL AND formula IS NULL
        AND pg_catalog.cardinality(category_ids) BETWEEN 1 AND 200 AND pg_catalog.array_position(category_ids, NULL) IS NULL)
      OR (kind = 'formula' AND formula IS NOT NULL AND dre_groups IS NULL AND category_ids IS NULL
        AND pg_catalog.jsonb_typeof(formula) = 'object' AND (formula ->> 'op') = 'soma' AND pg_catalog.jsonb_typeof(formula -> 'terms') = 'array'
        AND pg_catalog.jsonb_array_length(formula -> 'terms') BETWEEN 1 AND 50)
      OR (kind = 'titulo' AND dre_groups IS NULL AND category_ids IS NULL AND formula IS NULL));

-- 2. Categorias de sistema ----------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.f4_finance_system_category(p_tenant_id text, p_company_id text, p_key text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $category$
DECLARE
  v_id uuid;
  v_name text;
BEGIN
  -- Só a empresa da TRANSAÇÃO (as mesmas variáveis do RLS de quem chama) e só se ela existir no inquilino.
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_tenant_id = '' OR p_company_id = ''
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true)
     OR NOT EXISTS (SELECT 1 FROM public.companies AS company WHERE company.id::text = p_company_id AND company.tenant_id = p_tenant_id) THEN
    RAISE EXCEPTION 'FINANCE_SYSTEM_CATEGORY_SCOPE_MISMATCH' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_SYSTEM_CATEGORY_SCOPE_MISMATCH',
      DETAIL = 'A categoria de sistema só nasce para a empresa da transação.';
  END IF;
  v_name := CASE p_key WHEN 'impostos_retidos' THEN 'Impostos retidos na fonte' WHEN 'devolucoes_notas' THEN 'Devoluções de notas fiscais'
    WHEN 'cbs_ibs_cobrados' THEN 'CBS e IBS cobrados do cliente' WHEN 'cbs_ibs_recolhidos' THEN 'CBS e IBS recolhidos'
    WHEN 'ipi_st_cobrados' THEN 'IPI e ICMS-ST cobrados do cliente' WHEN 'ipi_st_recolhidos' THEN 'IPI e ICMS-ST recolhidos' END;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'FINANCE_SYSTEM_CATEGORY_UNKNOWN' USING ERRCODE = '22023', HINT = 'DZ23_FINANCE_SYSTEM_CATEGORY_UNKNOWN',
      DETAIL = 'Chave de categoria de sistema fora do contrato fiscal.';
  END IF;
  SELECT category.id INTO v_id FROM public.fin_categories AS category
   WHERE category.tenant_id = p_tenant_id AND category.company_id = p_company_id AND category.system_key = p_key;
  IF FOUND THEN
    RETURN v_id;
  END IF;
  PERFORM 1 FROM public.fin_categories AS category
   WHERE category.tenant_id = p_tenant_id AND category.company_id = p_company_id AND category.parent_id IS NULL
     AND pg_catalog.lower(pg_catalog.btrim(category.name)) = pg_catalog.lower(v_name);
  IF FOUND THEN
    v_name := v_name || ' (sistema)';
  END IF;
  INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, system_key, "position", created_by)
  VALUES (dz23_private.deterministic_uuid('dz23:f4:finance-system-category:v1', ARRAY[p_tenant_id, p_company_id, p_key]), p_tenant_id, p_company_id, v_name,
          CASE WHEN p_key IN ('cbs_ibs_cobrados', 'ipi_st_cobrados') THEN 'receita' ELSE 'despesa' END,
          CASE WHEN p_key IN ('impostos_retidos', 'devolucoes_notas') THEN 'deducoes' ELSE 'tributos_cobrados' END, p_key, 900, 'sistema:contrato-fiscal')
  ON CONFLICT DO NOTHING;
  SELECT category.id INTO v_id FROM public.fin_categories AS category
   WHERE category.tenant_id = p_tenant_id AND category.company_id = p_company_id AND category.system_key = p_key;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCE_SYSTEM_CATEGORY_MISSING' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_SYSTEM_CATEGORY_MISSING',
      DETAIL = 'Não foi possível criar a categoria de sistema do contrato fiscal.';
  END IF;
  RETURN v_id;
END;
$category$;

-- 3. Conferência ---------------------------------------------------------------------------------------------------------------
DO $r27p4_check$
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint WHERE conname IN ('fin_categories_dre_group_check', 'fin_dre_lines_shape_check') AND convalidated
        AND conrelid IN ('public.fin_categories'::pg_catalog.regclass, 'public.fin_dre_lines'::pg_catalog.regclass)
        AND pg_catalog.pg_get_constraintdef(oid) LIKE '%tributos_cobrados%') <> 2 THEN
    RAISE EXCEPTION 'DZ23_R27_TRIBUTOS_COBRADOS_CHECK:%', 'grupo';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = 'dz23_private.f4_finance_system_category(text, text, text)'::pg_catalog.regprocedure AND p.prosecdef
                    AND p.proowner = 'dz23_migrator'::pg_catalog.regrole AND 'search_path=pg_catalog' = ANY (p.proconfig)
                    AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0)) THEN
    RAISE EXCEPTION 'DZ23_R27_TRIBUTOS_COBRADOS_CHECK:%', 'função das categorias';
  END IF;
END
$r27p4_check$;

SET LOCAL search_path TO DEFAULT;
