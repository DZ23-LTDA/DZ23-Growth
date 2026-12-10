-- F3-B8: lançamentos recorrentes (despesa e receita fixa). Cria fin_recurrences (a regra: direção, pessoa,
-- descrição, modelo do título, frequência, início, fim, próxima data e situação) e fin_recurrence_runs (uma
-- linha por ocorrência gerada, ligada ao título que ela criou). Quem gera é a rotina `recorrencias` do worker
-- do financeiro (backend/api/src/finance/recurrences/recurrences.job.ts), pelo papel dz23_app na empresa da
-- rodada: grava a ocorrência e cria o título pelo FinanceLedgerService (origem 'recorrencia') na MESMA
-- transação. Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 2 tabelas, 1
-- função de gatilho, gatilhos e índices; não altera tabela existente nem apaga dado.
--
-- A lista de empresas do worker (dz23_private.finance_worker_companies, SECURITY DEFINER, só para
-- dz23_scheduler) já existe desde a 20261203000500 (decisão do coordenador na onda 3): esta migração só
-- confere que ela está lá; NÃO a recria.
--
-- Proteções:
--   1. RLS ligado e forçado nas 2 tabelas; políticas <tabela>_app_select|insert (e _app_update na regra)
--      pela empresa da transação (dz23.tenant_id/dz23.company_id; sem escopo, nada) e <tabela>_migrator.
--      Nenhuma das duas tem DELETE: a regra é encerrada (fica no histórico) e a ocorrência é só inserção.
--   2. FK COMPOSTAS: (tenant_id, company_id, party_id) → parties; (tenant_id, company_id, recurrence_id) →
--      fin_recurrences; (tenant_id, company_id, document_id) → fin_documents ADIADA (INITIALLY DEFERRED):
--      a ocorrência é gravada ANTES do título (ela "reserva" a ocorrência) e o título vem logo depois, na
--      mesma transação; se o título falhar, a transação é desfeita e a ocorrência some junto. As
--      categorias, centros e a conta citados no modelo (jsonb, sem FK possível) são conferidos pelo gatilho
--      na empresa da própria linha (categoria do tipo da direção: receita a receber, despesa a pagar).
--   3. Privilégio mínimo: dz23_app com SELECT e INSERT nas duas e UPDATE só nas colunas que a API e o
--      worker mudam (nunca id, empresa, direção, frequência, início, dono, chave nem criação); sem
--      DELETE/TRUNCATE/REFERENCES/TRIGGER; dz23_scheduler e os demais papéis de execução não alcançam
--      (o worker usa a conexão do app, no escopo da empresa da rodada).
--   4. Regras no banco (valem até para o dono): frequência mensal|semanal|quinzenal|anual; dia do mês só (e
--      sempre) no mensal e no anual; fim sem_fim | ate_data (data ≥ início) | n_vezes (1 a 1000, e o que
--      já passou nunca maior que o total); encerrada ⇔ sem próxima data; gerar de 0 a 60 dias antes;
--      contadores só sobem; encerrada é final (só o migrador mexe, para manutenção e LGPD); ocorrência com
--      a competência igual ao mês do vencimento; ocorrência e título únicos; updated_at pelo banco.
--   5. Ocorrências só inserção: gatilho dz23_private.fin_reject_mutation (o mesmo do razão, 000300) recusa
--      UPDATE/DELETE/TRUNCATE para todos, inclusive o dono.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, função (dono, search_path, ACL), a lista
-- de empresas do worker e o dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha rápido em
-- vez de parar a API. Reversão manual: scripts/down/20261203001050_f3_recorrencias.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3b8_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_documents') IS NULL
     OR pg_catalog.to_regclass('public.fin_categories') IS NULL
     OR pg_catalog.to_regclass('public.parties') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_reject_mutation()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.finance_worker_companies()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_DEPENDENCY_MISSING:%', 'razão (000300) e lista de empresas do worker (000500)'
      USING HINT = 'As migrações até a 20261203000900 precisam estar aplicadas.';
  END IF;
END
$f3b8_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_recurrences (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    direction text NOT NULL,
    party_id uuid,
    description text NOT NULL,
    template jsonb NOT NULL,
    frequency text NOT NULL,
    day_of_month integer,
    start_date date NOT NULL,
    end_mode text NOT NULL,
    end_date date,
    end_count integer,
    generated_count integer DEFAULT 0 NOT NULL,
    skipped_count integer DEFAULT 0 NOT NULL,
    next_date date,
    generate_days_before integer DEFAULT 5 NOT NULL,
    status text DEFAULT 'ativa'::text NOT NULL,
    owner_id text NOT NULL,
    idempotency_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_recurrences_pkey PRIMARY KEY (id),
    CONSTRAINT fin_recurrences_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_recurrences_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT fin_recurrences_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_recurrences_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_recurrences_direction_check CHECK (direction = ANY (ARRAY['receber'::text, 'pagar'::text])),
    CONSTRAINT fin_recurrences_frequency_check CHECK (frequency = ANY (ARRAY['mensal'::text, 'semanal'::text, 'quinzenal'::text, 'anual'::text])),
    CONSTRAINT fin_recurrences_end_mode_check CHECK (end_mode = ANY (ARRAY['sem_fim'::text, 'ate_data'::text, 'n_vezes'::text])),
    CONSTRAINT fin_recurrences_status_check CHECK (status = ANY (ARRAY['ativa'::text, 'pausada'::text, 'encerrada'::text])),
    CONSTRAINT fin_recurrences_day_check CHECK (
      (frequency = ANY (ARRAY['mensal'::text, 'anual'::text]) AND day_of_month IS NOT NULL AND day_of_month BETWEEN 1 AND 31)
      OR (frequency = ANY (ARRAY['semanal'::text, 'quinzenal'::text]) AND day_of_month IS NULL)),
    CONSTRAINT fin_recurrences_end_check CHECK (
      (end_mode = 'sem_fim' AND end_date IS NULL AND end_count IS NULL)
      OR (end_mode = 'ate_data' AND end_date IS NOT NULL AND end_date >= start_date AND end_count IS NULL)
      OR (end_mode = 'n_vezes' AND end_date IS NULL AND end_count IS NOT NULL AND end_count BETWEEN 1 AND 1000
          AND generated_count + skipped_count <= end_count)),
    CONSTRAINT fin_recurrences_next_check CHECK ((status = 'encerrada'::text) = (next_date IS NULL)),
    CONSTRAINT fin_recurrences_counts_check CHECK (generated_count >= 0 AND skipped_count >= 0 AND generated_count + skipped_count <= 100000
      AND generate_days_before BETWEEN 0 AND 60),
    CONSTRAINT fin_recurrences_template_check CHECK (pg_catalog.jsonb_typeof(template) = 'object'
      AND pg_catalog.jsonb_typeof(template -> 'allocations') = 'array'
      AND pg_catalog.jsonb_array_length(template -> 'allocations') BETWEEN 1 AND 50
      AND pg_catalog.octet_length(template::text) <= 32768),
    CONSTRAINT fin_recurrences_description_check CHECK (pg_catalog.btrim(description) <> '' AND pg_catalog.char_length(description) <= 300),
    CONSTRAINT fin_recurrences_owner_check CHECK (pg_catalog.btrim(owner_id) <> '' AND pg_catalog.char_length(owner_id) <= 200),
    CONSTRAINT fin_recurrences_idempotency_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200),
    CONSTRAINT fin_recurrences_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE TABLE public.fin_recurrence_runs (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    recurrence_id uuid NOT NULL,
    occurrence integer NOT NULL,
    competence text NOT NULL,
    due_date date NOT NULL,
    document_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_recurrence_runs_pkey PRIMARY KEY (recurrence_id, occurrence),
    CONSTRAINT fin_recurrence_runs_recurrence_fkey FOREIGN KEY (tenant_id, company_id, recurrence_id) REFERENCES public.fin_recurrences(tenant_id, company_id, id),
    CONSTRAINT fin_recurrence_runs_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id) DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT fin_recurrence_runs_document_key UNIQUE (tenant_id, company_id, document_id),
    CONSTRAINT fin_recurrence_runs_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_recurrence_runs_occurrence_check CHECK (occurrence BETWEEN 1 AND 100000),
    CONSTRAINT fin_recurrence_runs_competence_check CHECK (competence = pg_catalog.to_char(due_date, 'YYYY-MM'::text)),
    CONSTRAINT fin_recurrence_runs_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE INDEX fin_recurrences_scope_due_idx ON public.fin_recurrences USING btree (tenant_id, company_id, next_date) WHERE (status = 'ativa'::text);
CREATE INDEX fin_recurrences_scope_created_idx ON public.fin_recurrences USING btree (tenant_id, company_id, created_at, id);
CREATE INDEX fin_recurrence_runs_scope_recurrence_idx ON public.fin_recurrence_runs USING btree (tenant_id, company_id, recurrence_id, occurrence);

-- 2. Gatilhos -----------------------------------------------------------------------------------------

-- Regra: chaves imutáveis, contadores só sobem, encerrada é final (só o migrador mexe) e o modelo do título
-- só cita categorias (do tipo da direção), centros e conta da MESMA empresa. SECURITY INVOKER: com RLS, o
-- app só enxerga os cadastros da empresa da transação.
CREATE FUNCTION dz23_private.fin_recurrence_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_kind text;
  v_wanted bigint;
  v_found bigint;
  v_account text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.direction IS DISTINCT FROM OLD.direction OR NEW.frequency IS DISTINCT FROM OLD.frequency
       OR NEW.start_date IS DISTINCT FROM OLD.start_date OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'FINANCE_RECURRENCE_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_RECURRENCE_KEY_IMMUTABLE',
        DETAIL = 'Id, empresa, direção, frequência, início, responsável, chave e criação de uma recorrência não mudam.';
    END IF;
    IF NEW.generated_count < OLD.generated_count OR NEW.skipped_count < OLD.skipped_count THEN
      RAISE EXCEPTION 'FINANCE_RECURRENCE_COUNT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_RECURRENCE_COUNT_INVALID',
        DETAIL = 'As ocorrências já geradas ou puladas não voltam atrás.';
    END IF;
    IF OLD.status = 'encerrada' AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'FINANCE_RECURRENCE_ENDED' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_RECURRENCE_ENDED',
        DETAIL = 'Recorrência encerrada não muda; crie outra.';
    END IF;
    NEW.updated_at := pg_catalog.now();
    IF NEW.template IS NOT DISTINCT FROM OLD.template THEN
      RETURN NEW;
    END IF;
  END IF;

  -- Rateio: cada linha com categoria (uuid) e valor em centavos inteiro maior que zero.
  SELECT pg_catalog.count(*),
         pg_catalog.count(*) FILTER (WHERE pg_catalog.jsonb_typeof(line.value) = 'object'
           AND pg_catalog.jsonb_typeof(line.value -> 'categoryId') = 'string'
           AND (line.value ->> 'categoryId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           AND pg_catalog.jsonb_typeof(line.value -> 'amountCents') = 'number'
           AND (line.value ->> 'amountCents') ~ '^[1-9][0-9]{0,15}$'
           AND (NOT (line.value ? 'costCenterId') OR pg_catalog.jsonb_typeof(line.value -> 'costCenterId') = 'null'
                OR (pg_catalog.jsonb_typeof(line.value -> 'costCenterId') = 'string'
                    AND (line.value ->> 'costCenterId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')))
    INTO v_wanted, v_found
    FROM pg_catalog.jsonb_array_elements(NEW.template -> 'allocations') AS line(value);
  IF v_found <> v_wanted THEN
    RAISE EXCEPTION 'FINANCE_RECURRENCE_TEMPLATE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_RECURRENCE_TEMPLATE_INVALID',
      DETAIL = 'Cada linha do rateio tem categoryId (uuid), costCenterId opcional (uuid) e amountCents inteiro maior que zero.';
  END IF;

  -- Categorias da mesma empresa e do tipo da direção.
  v_kind := CASE NEW.direction WHEN 'receber' THEN 'receita' ELSE 'despesa' END;
  SELECT pg_catalog.count(*) INTO v_found
    FROM pg_catalog.jsonb_array_elements(NEW.template -> 'allocations') AS line(value)
    JOIN public.fin_categories AS category
      ON category.tenant_id = NEW.tenant_id AND category.company_id = NEW.company_id
     AND category.id = (line.value ->> 'categoryId')::uuid AND category.kind = v_kind;
  IF v_found <> v_wanted THEN
    RAISE EXCEPTION 'FINANCE_RECURRENCE_REF_UNKNOWN' USING ERRCODE = '23503', HINT = 'DZ23_FINANCE_RECURRENCE_REF_UNKNOWN',
      DETAIL = 'Uma categoria do modelo não existe nesta empresa ou não é do tipo da recorrência (receita a receber, despesa a pagar).';
  END IF;

  -- Centros de custo citados: da mesma empresa.
  SELECT pg_catalog.count(*) FILTER (WHERE pg_catalog.jsonb_typeof(line.value -> 'costCenterId') = 'string'),
         pg_catalog.count(center.id)
    INTO v_wanted, v_found
    FROM pg_catalog.jsonb_array_elements(NEW.template -> 'allocations') AS line(value)
    LEFT JOIN public.fin_cost_centers AS center
      ON pg_catalog.jsonb_typeof(line.value -> 'costCenterId') = 'string'
     AND center.tenant_id = NEW.tenant_id AND center.company_id = NEW.company_id
     AND center.id = (line.value ->> 'costCenterId')::uuid;
  IF v_found <> v_wanted THEN
    RAISE EXCEPTION 'FINANCE_RECURRENCE_REF_UNKNOWN' USING ERRCODE = '23503', HINT = 'DZ23_FINANCE_RECURRENCE_REF_UNKNOWN',
      DETAIL = 'Um centro de custo do modelo não existe nesta empresa.';
  END IF;

  -- Conta esperada (opcional): da mesma empresa.
  IF pg_catalog.jsonb_typeof(NEW.template -> 'expectedBankAccountId') = 'string' THEN
    v_account := NEW.template ->> 'expectedBankAccountId';
    IF v_account !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'FINANCE_RECURRENCE_TEMPLATE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_RECURRENCE_TEMPLATE_INVALID',
        DETAIL = 'A conta esperada do modelo é um uuid.';
    END IF;
    PERFORM 1 FROM public.fin_bank_accounts AS account
     WHERE account.tenant_id = NEW.tenant_id AND account.company_id = NEW.company_id AND account.id = v_account::uuid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'FINANCE_RECURRENCE_REF_UNKNOWN' USING ERRCODE = '23503', HINT = 'DZ23_FINANCE_RECURRENCE_REF_UNKNOWN',
        DETAIL = 'A conta esperada do modelo não existe nesta empresa.';
    END IF;
  ELSIF NEW.template ? 'expectedBankAccountId' AND pg_catalog.jsonb_typeof(NEW.template -> 'expectedBankAccountId') <> 'null' THEN
    RAISE EXCEPTION 'FINANCE_RECURRENCE_TEMPLATE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_RECURRENCE_TEMPLATE_INVALID',
      DETAIL = 'A conta esperada do modelo é um uuid.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_recurrence_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_recurrence_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_recurrences_guard BEFORE INSERT OR UPDATE ON public.fin_recurrences FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_recurrence_guard();
CREATE TRIGGER trg_fin_recurrence_runs_append_only BEFORE UPDATE OR DELETE ON public.fin_recurrence_runs FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_recurrence_runs_no_truncate BEFORE TRUNCATE ON public.fin_recurrence_runs FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_recurrences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_recurrences FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_recurrences_app_select ON public.fin_recurrences FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_recurrences_app_insert ON public.fin_recurrences FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_recurrences_app_update ON public.fin_recurrences FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_recurrences_migrator ON public.fin_recurrences TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_recurrence_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_recurrence_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_recurrence_runs_app_select ON public.fin_recurrence_runs FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_recurrence_runs_app_insert ON public.fin_recurrence_runs FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_recurrence_runs_migrator ON public.fin_recurrence_runs TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE/TRUNCATE ao app)
-- antes do GRANT. Regra: UPDATE só nas colunas que a API e o worker mudam. Ocorrência: só SELECT e INSERT.
REVOKE ALL ON TABLE public.fin_recurrences FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_recurrences FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_recurrence_runs FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_recurrence_runs FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_recurrences TO dz23_app;
GRANT UPDATE (party_id, description, template, day_of_month, end_mode, end_date, end_count, generated_count, skipped_count, next_date, generate_days_before, status, updated_by) ON TABLE public.fin_recurrences TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_recurrence_runs TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3b8_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_recurrences', 'fin_recurrence_runs'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE v_table
      WHEN 'fin_recurrences' THEN ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator']
      ELSE ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'TRUNCATE,REFERENCES,TRIGGER,DELETE')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_PRIVILEGE:dz23_app:%:faltando', v_table;
    END IF;
  END LOOP;
  -- Ocorrência: nenhum UPDATE para o app. Regra: UPDATE nunca nas chaves.
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.fin_recurrence_runs', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_PRIVILEGE:dz23_app:fin_recurrence_runs:update';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'direction', 'frequency', 'start_date', 'owner_id', 'idempotency_key',
                                  'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_recurrences', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_PRIVILEGE:dz23_app:fin_recurrences.%', v_column;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_recurrences', 'next_date', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_recurrences', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_PRIVILEGE:dz23_app:fin_recurrences:faltando';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.fin_recurrences'::pg_catalog.regclass, 'trg_fin_recurrences_guard'),
           ('public.fin_recurrence_runs'::pg_catalog.regclass, 'trg_fin_recurrence_runs_append_only'),
           ('public.fin_recurrence_runs'::pg_catalog.regclass, 'trg_fin_recurrence_runs_no_truncate'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_TRIGGER_MISSING';
  END IF;

  -- Função de guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER e nada para PUBLIC.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.fin_recurrence_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_FUNCTION_UNSAFE:fin_recurrence_guard';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.fin_recurrence_guard()'::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_FUNCTION_PUBLIC:fin_recurrence_guard';
  END IF;

  -- Lista de empresas do worker (000500): SECURITY DEFINER do migrador, só dz23_scheduler executa.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.finance_worker_companies()'::pg_catalog.regprocedure AND p.prosecdef AND p.proowner = v_migrator)
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.finance_worker_companies()', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.finance_worker_companies()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_WORKER_COMPANIES';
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
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3b8_check$;

SET LOCAL search_path TO DEFAULT;
