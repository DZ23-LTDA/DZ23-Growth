-- F5-B3 (REQ-F5-023, REQ-F5-024; ADR-0007 §2.7): alertas de vencimento de lote — fonte do sino, no padrão da F4
-- (fiscal_certificate_expiry_alerts, fiscal_received_manifestation_alerts: tabela de alertas do domínio + rota de leitura).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (1 tabela, gatilhos, índice e políticas);
-- não altera tabela existente nem apaga dado. Número reservado pelo coordenador para a B3 (20261213000520).
--
--   public.inventory_lot_expiry_alerts (só inserção): um alerta por (lote, faixa). Faixa = a antecedência da empresa
--   (inventory_settings.expiry_alert_days, 1–365), 7 dias e 0 (vence hoje ou venceu). O id é determinístico no TS
--   (deterministicUuid('dz23:inventory-expiry-alert:v1', [inquilino, empresa, lote, faixa])) e UNIQUE (lote, faixa) cobre a
--   concorrência: rodar a rotina de novo (ou em duas instâncias) não duplica. Guarda a validade e o saldo do lote no momento.
--   O lote não se apaga (FK composta para inventory_lots, que guarda o produto junto).
--
-- Reaproveita o gatilho de só-inserção do razão (dz23_private.inventory_reject_mutation, F5-B1, SECURITY INVOKER): nem o dono
-- da tabela faz UPDATE, DELETE ou TRUNCATE. RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id; REVOKE ALL
-- e GRANT SELECT, INSERT ao dz23_app. Bloco final: falha fechada se faltar ou sobrar algo.
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261213000520_f5_alertas_validade.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5b3_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.inventory_lots', 'public.inventory_settings'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'A migração 20261213000200 (razão de estoque v2, F5-B1) precisa estar aplicada.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.inventory_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_DEPENDENCY_MISSING:%', 'dz23_private.inventory_reject_mutation() (20261213000200)';
  END IF;
END
$f5b3_role$;

-- 1. Tabela ---------------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_lot_expiry_alerts (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    lot_id uuid NOT NULL,
    product_id uuid NOT NULL,
    threshold_days integer NOT NULL,
    expires_on date NOT NULL,
    on_hand numeric(15,3) NOT NULL,
    business_date date NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT inventory_lot_expiry_alerts_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_lot_expiry_alerts_once_key UNIQUE (tenant_id, company_id, lot_id, threshold_days),
    CONSTRAINT inventory_lot_expiry_alerts_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id)
      REFERENCES public.inventory_lots (tenant_id, company_id, id, product_id) ON DELETE RESTRICT,
    CONSTRAINT inventory_lot_expiry_alerts_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT inventory_lot_expiry_alerts_threshold_check CHECK (threshold_days BETWEEN 0 AND 365),
    CONSTRAINT inventory_lot_expiry_alerts_on_hand_check CHECK (on_hand > (0)::numeric),
    CONSTRAINT inventory_lot_expiry_alerts_actor_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.inventory_lot_expiry_alerts IS
  'F5-B3: alerta "lote vence em breve" (faixas: antecedência da empresa, 7 e 0 dias), uma vez por lote e faixa. Fonte do sino (GET /api/inventory/v2/lots/expiry-alerts). Só inserção. ADR-0007 §2.7.';
COMMENT ON COLUMN public.inventory_lot_expiry_alerts.on_hand IS 'F5-B3: Σ em mãos do lote (todos os depósitos) no momento do alerta (numeric(15,3), milésimos no TS).';

-- Sino: o alerta mais urgente de cada lote (lote, faixa, mais recente).
CREATE INDEX idx_inventory_lot_expiry_alerts_lot ON public.inventory_lot_expiry_alerts USING btree (tenant_id, company_id, lot_id, threshold_days, created_at DESC, id);

-- 2. Só inserção ----------------------------------------------------------------------------------------------------
CREATE TRIGGER trg_inventory_lot_expiry_alerts_append_only BEFORE UPDATE OR DELETE ON public.inventory_lot_expiry_alerts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_reject_mutation();
CREATE TRIGGER trg_inventory_lot_expiry_alerts_no_truncate BEFORE TRUNCATE ON public.inventory_lot_expiry_alerts
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.inventory_reject_mutation();

-- 3. RLS e privilégios ----------------------------------------------------------------------------------------------
ALTER TABLE public.inventory_lot_expiry_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_lot_expiry_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_lot_expiry_alerts_app_select ON public.inventory_lot_expiry_alerts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_lot_expiry_alerts_app_insert ON public.inventory_lot_expiry_alerts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_lot_expiry_alerts_migrator ON public.inventory_lot_expiry_alerts TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.inventory_lot_expiry_alerts FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_lot_expiry_alerts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inventory_lot_expiry_alerts TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------
DO $f5b3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table pg_catalog.regclass := 'public.inventory_lot_expiry_alerts'::pg_catalog.regclass;
  v_policies text[] := ARRAY['inventory_lot_expiry_alerts_app_select', 'inventory_lot_expiry_alerts_app_insert', 'inventory_lot_expiry_alerts_migrator'];
  v_triggers text[] := ARRAY['trg_inventory_lot_expiry_alerts_append_only', 'trg_inventory_lot_expiry_alerts_no_truncate'];
  v_role text;
  v_privilege text;
  v_trigger text;
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_RLS_MISSING';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table AND NOT (p.polname = ANY (v_policies)))
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table AND p.polname = ANY (v_policies)) <> pg_catalog.array_length(v_policies, 1) THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_POLICY';
  END IF;
  -- Um privilégio por chamada (FIX-O9 item 21: lista separada por vírgula = "qualquer um").
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'UPDATE'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) OR (v_privilege = 'UPDATE' AND pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege)) THEN
        RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_PRIVILEGE:%:%', v_role, v_privilege;
      END IF;
    END LOOP;
    IF v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT')) THEN
      RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_PRIVILEGE:%:leitura', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_PRIVILEGE:dz23_app:acesso-minimo';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.aclexplode((SELECT c.relacl FROM pg_catalog.pg_class AS c WHERE c.oid = v_table)) AS acl WHERE acl.grantee = 0) THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_PRIVILEGE:PUBLIC';
  END IF;
  FOREACH v_trigger IN ARRAY v_triggers LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = v_table AND t.tgname = v_trigger AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_TRIGGER_MISSING:%', v_trigger;
    END IF;
  END LOOP;
  -- O gatilho reaproveitado continua seguro: dono dz23_migrator, SECURITY INVOKER, search_path fixo, nada para PUBLIC.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.inventory_reject_mutation()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.proconfig) AS setting WHERE setting LIKE 'search_path=%')
       AND (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_FUNCTION_UNSAFE:inventory_reject_mutation';
  END IF;
  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5b3_check$;

SET LOCAL search_path TO DEFAULT;
