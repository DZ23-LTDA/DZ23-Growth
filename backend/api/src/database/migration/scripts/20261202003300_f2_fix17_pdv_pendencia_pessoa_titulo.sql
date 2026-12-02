-- F2-FIX17: correções do parecer J3 (Codex) e da revisão final (itens 6b/6c da FIX16). Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Não cria tabela, não apaga dado e não cria
-- função que roda com o papel do dono.
--
-- 1. Pendência do PDV para Vendas (public.pos_sale_sales_sync, criada na 20261202003000):
--    a) a FK era só sale_id -> pos_sales(id): uma linha da empresa A podia apontar para a venda da B.
--       Agora é composta, (tenant_id, company_id, sale_id) -> pos_sales(tenant_id, company_id, id), como o
--       resto da F2; para isso pos_sales ganha a unicidade (tenant_id, company_id, id) (o id já é chave:
--       nenhum dado muda). A FK vale para todo papel, inclusive o migrador (o RI não passa pelo RLS).
--    b) o RLS da pendência olhava só tenant/empresa: quem só tem a unidade U1 lia e criava pendência de
--       venda da U2. As três políticas do app passam a usar a MESMA regra de pos_sales_scope (unidade
--       nula ou dentro de dz23.business_unit_ids) e exigem a venda visível para quem pede (EXISTS em
--       pos_sales, que aplica o pos_sales_scope de quem grava). Na criação, a unidade da pendência tem de
--       ser a da venda (IS NOT DISTINCT FROM). As linhas que já existem não mudam; o app só lê as que a
--       venda deixa ver. A política do migrador fica como estava.
--
-- 2. Pessoa em uso (revisão final M-1; FIX16 itens 6b/6c): dz23_private.party_delete_guard (FIX15, gatilho
--    BEFORE UPDATE OF deleted_at em parties) contava venda, contrato e oportunidade vivos. Pessoa só com
--    título do Financeiro (workspace_records resource 'finance', a receber ou a pagar, com a pessoa em
--    data.partyId, não excluído) também está em uso: PARTY_IN_USE (23503). Recriada com a mesma
--    assinatura, SECURITY INVOKER (o RLS de quem grava vale), search_path fixo, dono dz23_migrator e sem
--    EXECUTE para PUBLIC; o gatilho e a cláusula WHEN (só viva → excluída, pessoa que não é de
--    demonstração) ficam iguais.
--
-- O bloco final confere tudo (falha fechada), inclusive o dono da função recriada (regra da FIX16).
-- lock_timeout curto: ALTER TABLE e CREATE POLICY pegam trava forte em pos_sales e na pendência; com
-- fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261202003300_f2_fix17_pdv_pendencia_pessoa_titulo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix17_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.pos_sales', 'public.pos_sale_sales_sync', 'public.parties',
    'public.workspace_records', 'public.sales_documents', 'public.sales_contracts', 'public.crm_opportunities'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_FIX17_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202003200 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.party_delete_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_DEPENDENCY_MISSING:%', 'dz23_private.party_delete_guard()'
      USING HINT = 'A migração 20261202003100 precisa estar aplicada.';
  END IF;
END
$f2_fix17_role$;

-- ------------------------------------------------------------------------------------------------
-- 1a. Pendência do PDV: FK composta com a venda da mesma empresa.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.pos_sales
  ADD CONSTRAINT pos_sales_tenant_company_id_key UNIQUE (tenant_id, company_id, id);

ALTER TABLE public.pos_sale_sales_sync
  DROP CONSTRAINT pos_sale_sales_sync_sale_fkey;
ALTER TABLE public.pos_sale_sales_sync
  ADD CONSTRAINT pos_sale_sales_sync_sale_fkey FOREIGN KEY (tenant_id, company_id, sale_id)
    REFERENCES public.pos_sales(tenant_id, company_id, id);

-- ------------------------------------------------------------------------------------------------
-- 1b. Pendência do PDV: RLS por unidade, igual a pos_sales_scope, e só com a venda visível.
-- ------------------------------------------------------------------------------------------------
DROP POLICY pos_sale_sales_sync_app_select ON public.pos_sale_sales_sync;
DROP POLICY pos_sale_sales_sync_app_insert ON public.pos_sale_sales_sync;
DROP POLICY pos_sale_sales_sync_app_update ON public.pos_sale_sales_sync;

CREATE POLICY pos_sale_sales_sync_app_select ON public.pos_sale_sales_sync FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true))
    AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))
    AND EXISTS (SELECT 1 FROM public.pos_sales s
                 WHERE s.tenant_id = pos_sale_sales_sync.tenant_id AND s.company_id = pos_sale_sales_sync.company_id
                   AND s.id = pos_sale_sales_sync.sale_id));

CREATE POLICY pos_sale_sales_sync_app_insert ON public.pos_sale_sales_sync FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true))
    AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))
    AND EXISTS (SELECT 1 FROM public.pos_sales s
                 WHERE s.tenant_id = pos_sale_sales_sync.tenant_id AND s.company_id = pos_sale_sales_sync.company_id
                   AND s.id = pos_sale_sales_sync.sale_id
                   AND s.business_unit_id IS NOT DISTINCT FROM pos_sale_sales_sync.business_unit_id));

CREATE POLICY pos_sale_sales_sync_app_update ON public.pos_sale_sales_sync FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true))
    AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))
    AND EXISTS (SELECT 1 FROM public.pos_sales s
                 WHERE s.tenant_id = pos_sale_sales_sync.tenant_id AND s.company_id = pos_sale_sales_sync.company_id
                   AND s.id = pos_sale_sales_sync.sale_id))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true))
    AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))
    AND EXISTS (SELECT 1 FROM public.pos_sales s
                 WHERE s.tenant_id = pos_sale_sales_sync.tenant_id AND s.company_id = pos_sale_sales_sync.company_id
                   AND s.id = pos_sale_sales_sync.sale_id));

-- ------------------------------------------------------------------------------------------------
-- 2. Pessoa com título vivo do Financeiro também está em uso.
-- ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.party_delete_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $party_delete$
BEGIN
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- O UPDATE já trava a linha sem conflitar com a trava da FK; aqui ela sobe para FOR UPDATE e espera
  -- quem está gravando uma venda para esta pessoa. A conferência abaixo roda com fotografia nova.
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.id
     FOR UPDATE;
  -- (Conferência em tempo de execução, com o RLS de quem grava — não é trava de migração.)
  PERFORM 1 FROM public.sales_documents d
    WHERE d.tenant_id = OLD.tenant_id AND d.company_id = OLD.company_id AND d.party_id = OLD.id AND d.deleted_at IS NULL
  UNION ALL
  SELECT 1 FROM public.sales_contracts c
    WHERE c.tenant_id = OLD.tenant_id AND c.company_id = OLD.company_id AND c.party_id = OLD.id AND c.deleted_at IS NULL
  UNION ALL
  SELECT 1 FROM public.crm_opportunities o
    WHERE o.tenant_id = OLD.tenant_id AND o.company_id = OLD.company_id AND o.party_id = OLD.id AND o.deleted_at IS NULL
  UNION ALL
  -- F2-FIX17: título do Financeiro (a receber ou a pagar) vivo com a pessoa.
  SELECT 1 FROM public.workspace_records w
    WHERE w.tenant_id = OLD.tenant_id AND w.company_id = OLD.company_id AND w.resource = 'finance'
      AND w.deleted_at IS NULL AND w.data ->> 'partyId' = OLD.id::text
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_IN_USE',
      DETAIL = 'A pessoa tem venda, contrato, oportunidade ou título no Financeiro: inative em vez de excluir.';
  END IF;
  RETURN NEW;
END;
$party_delete$;
REVOKE ALL ON FUNCTION dz23_private.party_delete_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.party_delete_guard() OWNER TO dz23_migrator;

-- ------------------------------------------------------------------------------------------------
-- Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f2_fix17_check$
DECLARE
  v_migrator oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator');
  v_sync oid := 'public.pos_sale_sales_sync'::pg_catalog.regclass;
  v_sales oid := 'public.pos_sales'::pg_catalog.regclass;
  expected_policies text[] := ARRAY['pos_sale_sales_sync_app_select', 'pos_sale_sales_sync_app_insert', 'pos_sale_sales_sync_app_update', 'pos_sale_sales_sync_migrator'];
  v_policy record;
BEGIN
  -- FK composta (e só ela) da pendência para a venda.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = v_sync AND c.conname = 'pos_sale_sales_sync_sale_fkey' AND c.contype = 'f' AND c.confrelid = v_sales AND c.convalidated
       AND (SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ordinality) FROM pg_catalog.unnest(c.conkey) WITH ORDINALITY k(attnum, ordinality)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) = ARRAY['tenant_id', 'company_id', 'sale_id']
  ) OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint c WHERE c.conrelid = v_sync AND c.contype = 'f' AND c.confrelid = v_sales) <> 1 THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_FK' USING DETAIL = 'pos_sale_sales_sync_sale_fkey';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid = v_sales AND c.conname = 'pos_sales_tenant_company_id_key' AND c.contype = 'u') THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_FK' USING DETAIL = 'pos_sales_tenant_company_id_key';
  END IF;
  -- RLS ligado e forçado; exatamente as quatro políticas; as do app olham a unidade e a venda visível.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = v_sync AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_POLICY' USING DETAIL = 'RLS desligado em pos_sale_sales_sync';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = v_sync AND p.polname = ANY (expected_policies)) <> pg_catalog.cardinality(expected_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = v_sync AND NOT (p.polname = ANY (expected_policies))) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_POLICY' USING DETAIL = 'pos_sale_sales_sync';
  END IF;
  FOR v_policy IN
    SELECT p.polname, COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ' ' || COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '') AS expr
      FROM pg_catalog.pg_policy p
     WHERE p.polrelid = v_sync AND p.polname <> 'pos_sale_sales_sync_migrator'
  LOOP
    IF pg_catalog.strpos(v_policy.expr, 'dz23.business_unit_ids') = 0 OR pg_catalog.strpos(v_policy.expr, 'pos_sales') = 0
       OR NOT (pg_catalog.array_position((SELECT p.polroles FROM pg_catalog.pg_policy p WHERE p.polrelid = v_sync AND p.polname = v_policy.polname),
                                         (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_app')) IS NOT NULL) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX17_POLICY' USING DETAIL = v_policy.polname;
    END IF;
  END LOOP;
  -- O app continua sem DELETE e sem mudar venda/empresa/ação da pendência.
  IF pg_catalog.has_table_privilege('dz23_app', 'public.pos_sale_sales_sync', 'DELETE,TRUNCATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.pos_sale_sales_sync', 'sale_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.pos_sale_sales_sync', 'business_unit_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.pos_sale_sales_sync', 'company_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_PRIVILEGE' USING DETAIL = 'pos_sale_sales_sync';
  END IF;
  -- Guarda da pessoa: SECURITY INVOKER, dono migrador, search_path fixo, sem PUBLIC, gatilho ligado.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.party_delete_guard()'::pg_catalog.regprocedure AND NOT p.prosecdef AND p.proowner = v_migrator
       AND p.proconfig @> ARRAY['search_path=pg_catalog'] AND pg_catalog.strpos(p.prosrc, 'workspace_records') > 0
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.party_delete_guard()'::pg_catalog.regprocedure
       AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_FUNCTION:%', 'dz23_private.party_delete_guard()';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.parties'::pg_catalog.regclass AND t.tgname = 'trg_parties_delete_guard'
       AND t.tgfoid = 'dz23_private.party_delete_guard()'::pg_catalog.regprocedure AND t.tgenabled = 'O' AND NOT t.tgisinternal
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_TRIGGER_MISSING:%', 'trg_parties_delete_guard';
  END IF;
END
$f2_fix17_check$;

SET LOCAL search_path TO DEFAULT;
