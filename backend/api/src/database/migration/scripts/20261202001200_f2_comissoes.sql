-- F2-C6: comissão automática da venda. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- 1. commission_entries: uma comissão por linha da venda confirmada (kind 'comissao', valor >= 0)
--    calculada pela regra da C1 (backend/api/src/commissions/commission-engine.ts); se a venda for
--    cancelada depois de paga, um estorno negativo do que foi pago (kind 'estorno', aponta a
--    comissão estornada em reversed_entry_id). paid = quanto já entrou em pagamentos não
--    cancelados (0 <= paid <= amount na comissão; amount <= paid <= 0 no estorno). Base da linha
--    sem frete; base_mode faturamento/recebimento (o liberado sai na leitura, não é gravado).
--    sale_number e sale_issue_date são cópia da venda (lista e período sem juntar tabela).
-- 2. commission_payouts: pagamento ao vendedor de um período, com o título a pagar criado no
--    recurso finance (workspace_records, payable_record_id), único por idempotency_key.
-- 3. commission_payout_lines: quanto de cada entrada entrou no pagamento (permite pagar em
--    parcelas a comissão por recebimento e desfazer exato ao cancelar o pagamento). Só-inserção.
--
-- sale_item_id e item_id NÃO têm FK: sales_document_items não tem único (tenant_id, company_id, id)
-- (C2) e a linha da venda confirmada é travada pelo gatilho da C2; rule_id idem (commission_rules
-- sem único composto, C1) — a comissão guarda o id da regra usada, que pode ser apagada depois.
-- Venda, vendedor, estorno, pagamento e entrada apontam por FK composta (tenant_id, company_id, id):
-- nunca para outra empresa.
--
-- Proteções:
--   1. RLS ligado e forçado nas 3 tabelas, políticas <tabela>_app_* pela empresa da transação
--      (sem escopo, nada) e <tabela>_migrator.
--   2. Privilégio mínimo: dz23_app lê e insere; UPDATE só de status/paid (entradas) e status
--      (pagamentos); linhas do pagamento só-inserção; nada apaga (sem DELETE nem TRUNCATE).
--      Os demais papéis de execução não alcançam as tabelas.
--   3. Únicos: (sale_item_id, kind) — duas comissões (ou dois estornos) da mesma linha nunca;
--      idempotency_key do pagamento; (payout_id, entry_id).
--
-- lock_timeout curto: CREATE TABLE/INDEX/POLICY pegam trava rápida; com fila de bloqueio, falha
-- rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202001200_f2_comissoes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_comissoes_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_COMISSOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$f2_comissoes_role$;

-- 1. Comissões e estornos por linha da venda.
CREATE TABLE public.commission_entries (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    sale_id uuid NOT NULL,
    sale_number integer NOT NULL,
    sale_issue_date date NOT NULL,
    sale_item_id uuid NOT NULL,
    item_id uuid NOT NULL,
    salesperson_id uuid NOT NULL,
    rule_id uuid,
    kind text NOT NULL,
    base_mode text NOT NULL,
    base numeric(14,2) NOT NULL,
    percent_bp integer NOT NULL,
    amount numeric(14,2) NOT NULL,
    paid numeric(14,2) DEFAULT 0 NOT NULL,
    status text DEFAULT 'prevista'::text NOT NULL,
    owner_id text NOT NULL,
    reversed_entry_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT commission_entries_pkey PRIMARY KEY (id),
    CONSTRAINT commission_entries_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT commission_entries_sale_item_kind_key UNIQUE (tenant_id, company_id, sale_item_id, kind),
    CONSTRAINT commission_entries_sale_fkey FOREIGN KEY (tenant_id, company_id, sale_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT commission_entries_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id),
    CONSTRAINT commission_entries_reversed_fkey FOREIGN KEY (tenant_id, company_id, reversed_entry_id) REFERENCES public.commission_entries(tenant_id, company_id, id),
    CONSTRAINT commission_entries_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT commission_entries_kind_check CHECK (kind IN ('comissao', 'estorno')),
    CONSTRAINT commission_entries_status_check CHECK (status IN ('prevista', 'paga', 'estornada')),
    CONSTRAINT commission_entries_base_mode_check CHECK (base_mode IN ('faturamento', 'recebimento')),
    CONSTRAINT commission_entries_percent_check CHECK (((percent_bp >= 0) AND (percent_bp <= 10000))),
    CONSTRAINT commission_entries_sign_check CHECK ((((kind = 'comissao'::text) AND (amount >= (0)::numeric) AND (base >= (0)::numeric) AND (paid >= (0)::numeric) AND (paid <= amount) AND (reversed_entry_id IS NULL)) OR ((kind = 'estorno'::text) AND (amount < (0)::numeric) AND (paid <= (0)::numeric) AND (paid >= amount) AND (reversed_entry_id IS NOT NULL) AND (status <> 'estornada'::text)))),
    CONSTRAINT commission_entries_sale_number_check CHECK ((sale_number >= 1)),
    CONSTRAINT commission_entries_owner_check CHECK (((pg_catalog.char_length(owner_id) >= 1) AND (pg_catalog.char_length(owner_id) <= 200))),
    CONSTRAINT commission_entries_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_commission_entries_sale ON public.commission_entries USING btree (tenant_id, company_id, sale_id);
CREATE INDEX idx_commission_entries_salesperson ON public.commission_entries USING btree (tenant_id, company_id, salesperson_id, sale_issue_date);
CREATE INDEX idx_commission_entries_owner ON public.commission_entries USING btree (tenant_id, company_id, owner_id, sale_issue_date);

-- 2. Pagamentos de comissão.
CREATE TABLE public.commission_payouts (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    salesperson_id uuid NOT NULL,
    period_from date NOT NULL,
    period_to date NOT NULL,
    due_date date NOT NULL,
    total numeric(14,2) NOT NULL,
    payable_record_id uuid NOT NULL,
    status text DEFAULT 'aberto'::text NOT NULL,
    idempotency_key text NOT NULL,
    owner_id text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT commission_payouts_pkey PRIMARY KEY (id),
    CONSTRAINT commission_payouts_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT commission_payouts_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT commission_payouts_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id),
    CONSTRAINT commission_payouts_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT commission_payouts_status_check CHECK (status IN ('aberto', 'pago', 'cancelado')),
    CONSTRAINT commission_payouts_amounts_check CHECK (((total > (0)::numeric) AND (period_to >= period_from))),
    CONSTRAINT commission_payouts_key_check CHECK (((pg_catalog.char_length(idempotency_key) >= 8) AND (pg_catalog.char_length(idempotency_key) <= 200))),
    CONSTRAINT commission_payouts_owner_check CHECK (((pg_catalog.char_length(owner_id) >= 1) AND (pg_catalog.char_length(owner_id) <= 200))),
    CONSTRAINT commission_payouts_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_commission_payouts_salesperson ON public.commission_payouts USING btree (tenant_id, company_id, salesperson_id, created_at);

-- 3. Quanto de cada entrada entrou em cada pagamento (só-inserção).
CREATE TABLE public.commission_payout_lines (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    payout_id uuid NOT NULL,
    entry_id uuid NOT NULL,
    amount numeric(14,2) NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    CONSTRAINT commission_payout_lines_pkey PRIMARY KEY (id),
    CONSTRAINT commission_payout_lines_entry_key UNIQUE (tenant_id, company_id, payout_id, entry_id),
    CONSTRAINT commission_payout_lines_payout_fkey FOREIGN KEY (tenant_id, company_id, payout_id) REFERENCES public.commission_payouts(tenant_id, company_id, id),
    CONSTRAINT commission_payout_lines_entry_fkey FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES public.commission_entries(tenant_id, company_id, id),
    CONSTRAINT commission_payout_lines_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT commission_payout_lines_amount_check CHECK ((amount <> (0)::numeric)),
    CONSTRAINT commission_payout_lines_actor_check CHECK (((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)))
);

CREATE INDEX idx_commission_payout_lines_entry ON public.commission_payout_lines USING btree (tenant_id, company_id, entry_id);

-- RLS por empresa nas 3 tabelas.
ALTER TABLE public.commission_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commission_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY commission_entries_app_select ON public.commission_entries FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_entries_app_insert ON public.commission_entries FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_entries_app_update ON public.commission_entries FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_entries_migrator ON public.commission_entries TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.commission_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commission_payouts FORCE ROW LEVEL SECURITY;
CREATE POLICY commission_payouts_app_select ON public.commission_payouts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_payouts_app_insert ON public.commission_payouts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_payouts_app_update ON public.commission_payouts FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_payouts_migrator ON public.commission_payouts TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.commission_payout_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commission_payout_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY commission_payout_lines_app_select ON public.commission_payout_lines FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_payout_lines_app_insert ON public.commission_payout_lines FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_payout_lines_migrator ON public.commission_payout_lines TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao
-- app) antes do GRANT; UPDATE por coluna, só do que muda depois de gravado.
REVOKE ALL ON TABLE public.commission_entries FROM PUBLIC;
REVOKE ALL ON TABLE public.commission_entries FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.commission_entries TO dz23_app;
GRANT UPDATE (status, paid, updated_at, updated_by) ON TABLE public.commission_entries TO dz23_app;

REVOKE ALL ON TABLE public.commission_payouts FROM PUBLIC;
REVOKE ALL ON TABLE public.commission_payouts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.commission_payouts TO dz23_app;
GRANT UPDATE (status, updated_at, updated_by) ON TABLE public.commission_payouts TO dz23_app;

REVOKE ALL ON TABLE public.commission_payout_lines FROM PUBLIC;
REVOKE ALL ON TABLE public.commission_payout_lines FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.commission_payout_lines TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas e privilégio efetivo (tabela e coluna). Se algo
-- sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_comissoes_check$
DECLARE
  table_name text;
  expected_policies text[];
  runtime_role text;
  fixed_column text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['commission_entries', 'commission_payouts', 'commission_payout_lines'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass('public.' || table_name) AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_COMISSOES_RLS_MISSING:%', table_name;
    END IF;

    expected_policies := ARRAY[table_name || '_app_select', table_name || '_app_insert', table_name || '_migrator'];
    IF table_name <> 'commission_payout_lines' THEN
      expected_policies := expected_policies || (table_name || '_app_update');
    END IF;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_COMISSOES_POLICY_MISSING:%', table_name;
    END IF;

    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'TRUNCATE,REFERENCES,TRIGGER,DELETE,UPDATE')
         OR pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'REFERENCES')
         OR (table_name = 'commission_payout_lines' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F2_COMISSOES_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
      FOREACH fixed_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'created_at', 'created_by'] LOOP
        IF pg_catalog.has_column_privilege(runtime_role, 'public.' || table_name, fixed_column, 'UPDATE') THEN
          RAISE EXCEPTION 'DZ23_F2_COMISSOES_PRIVILEGE:%:%.%', runtime_role, table_name, fixed_column;
        END IF;
      END LOOP;
      IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'SELECT,INSERT,UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F2_COMISSOES_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'INSERT')
       OR (table_name <> 'commission_payout_lines' AND NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || table_name, 'status', 'UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F2_COMISSOES_APP_ACCESS_MISSING:%', table_name;
    END IF;
  END LOOP;

  IF pg_catalog.has_column_privilege('dz23_app', 'public.commission_entries', 'amount', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.commission_payouts', 'total', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_COMISSOES_PRIVILEGE:%:%', 'dz23_app', 'valor';
  END IF;
END
$f2_comissoes_check$;

SET LOCAL search_path TO DEFAULT;
