-- F3-B2: títulos e razão — documento (título a receber/pagar), rateio por categoria e centro de custo,
-- parcelas, baixas e estornos, razão em duas bases (competência e caixa), transferências entre contas,
-- renegociações e anexos. Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria
-- (9 tabelas, 8 funções, gatilhos e índices) e um gatilho novo em fin_categories; não altera dado.
--
-- Proteções:
--   1. RLS ligado e forçado nas 9 tabelas; políticas <tabela>_app_select|insert (+ update ou delete só
--      onde o app precisa) pela empresa da transação (dz23.tenant_id/dz23.company_id; sem escopo, nada) e
--      <tabela>_migrator.
--   2. FK COMPOSTAS (tenant_id, company_id, <ref>_id) para cadastros da B1 (categoria, centro, conta),
--      pessoas (F2) e entre as tabelas: nada aponta para outra empresa, mesmo acertando o id.
--   3. SÓ INSERÇÃO em fin_settlements, fin_ledger_entries, fin_transfers, fin_renegotiations e
--      fin_renegotiation_items: o app só tem SELECT, INSERT e o gatilho fin_reject_mutation recusa UPDATE,
--      DELETE e TRUNCATE de TODOS, inclusive o dono (DZ23_FIN_APPEND_ONLY). Correção é estorno com
--      reversal_of (único: estorno não se repete), motivo e autor.
--   4. Rateio e parcelas conferidos por gatilho de restrição ADIADO (no COMMIT): rateio soma o total e
--      usa categoria do tipo da direção (receber → receita, pagar → despesa); parcelas somam o total,
--      numeradas de 1 até installments_count. O serviço grava em partes; o COMMIT decide.
--   5. Pago e situação da parcela só pela baixa: o app não tem UPDATE em paid_cents; a função
--      fin_settlement_apply (SECURITY DEFINER, dono dz23_migrator, disparada só pelo INSERT da baixa)
--      recalcula pago = Σ principal das baixas − Σ dos estornos e a situação (aberta/parcial/paga),
--      recusa baixa em parcela fechada (INSTALLMENT_NOT_OPEN), acima do aberto (SETTLEMENT_EXCEEDS_OPEN),
--      estorno que não espelha a baixa (SETTLEMENT_REVERSAL_MISMATCH) e data antes da abertura da conta.
--      O app só leva a parcela de aberta/parcial para cancelada (sem baixa) ou renegociada; CHECK amarra
--      situação e pago até para o dono.
--   6. Razão: caixa exige conta; lançamento de caixa antes da abertura da conta → DZ23_FIN_BEFORE_OPENING;
--      estorno de linha espelha a original. Transferência: contas diferentes, estorno espelhado.
--   7. Dinheiro em bigint centavos dentro do inteiro seguro do JavaScript; multa e juros 0–1000 bp.
--   8. Únicos: origem travada (venda, contrato, pdv, comissão) com a mesma referência uma vez só; baixa da
--      mesma cobrança/lote/PDV/migração uma vez só; chave de idempotência única por empresa em título,
--      baixa, transferência e renegociação; parcela em uma renegociação só.
--   9. fin_categories ganha trg_fin_categories_in_use: categoria já usada em rateio ou no razão não troca
--      entre receita e despesa (FINANCE_CATEGORY_IN_USE).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos (e os adiados), funções (dono,
-- search_path, ACL) e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha rápido
-- em vez de parar a API. Reversão manual: scripts/down/20261203000300_f3_titulos_e_razao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3b2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_bank_accounts') IS NULL
     OR pg_catalog.to_regclass('public.fin_categories') IS NULL
     OR pg_catalog.to_regclass('public.fin_cost_centers') IS NULL
     OR pg_catalog.to_regclass('public.parties') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_DEPENDENCY_MISSING:%', 'cadastros do financeiro (B1), pessoas e busca'
      USING HINT = 'As migrações até a 20261203000200 precisam estar aplicadas.';
  END IF;
END
$f3b2_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_renegotiations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    direction text NOT NULL,
    party_id uuid,
    adjustment_cents bigint DEFAULT 0 NOT NULL,
    reason text NOT NULL,
    idempotency_key text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_renegotiations_pkey PRIMARY KEY (id),
    CONSTRAINT fin_renegotiations_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_renegotiations_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_renegotiations_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_renegotiations_direction_check CHECK (direction = ANY (ARRAY['receber'::text, 'pagar'::text])),
    CONSTRAINT fin_renegotiations_adjustment_check CHECK (adjustment_cents BETWEEN (-9007199254740991) AND 9007199254740991),
    CONSTRAINT fin_renegotiations_reason_check CHECK (pg_catalog.btrim(reason) <> '' AND pg_catalog.char_length(reason) <= 500),
    CONSTRAINT fin_renegotiations_idempotency_check CHECK ((idempotency_key IS NULL) OR (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200)),
    CONSTRAINT fin_renegotiations_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fin_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    direction text NOT NULL,
    party_id uuid,
    description text NOT NULL,
    document_number text,
    competence_date date NOT NULL,
    origin text DEFAULT 'manual'::text NOT NULL,
    origin_ref text,
    total_cents bigint NOT NULL,
    installments_count integer NOT NULL,
    fine_bp integer DEFAULT 200 NOT NULL,
    interest_monthly_bp integer DEFAULT 100 NOT NULL,
    status text DEFAULT 'ativo'::text NOT NULL,
    renegotiation_id uuid,
    owner_id text NOT NULL,
    notes text,
    idempotency_key text,
    legacy_source text,
    search_text text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_documents_pkey PRIMARY KEY (id),
    CONSTRAINT fin_documents_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_documents_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_documents_renegotiation_fkey FOREIGN KEY (tenant_id, company_id, renegotiation_id) REFERENCES public.fin_renegotiations(tenant_id, company_id, id),
    CONSTRAINT fin_documents_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_documents_direction_check CHECK (direction = ANY (ARRAY['receber'::text, 'pagar'::text])),
    CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (ARRAY['manual'::text, 'venda'::text, 'contrato'::text, 'pdv'::text, 'comissao'::text, 'conciliacao'::text, 'dda'::text, 'importacao'::text, 'migracao'::text, 'renegociacao'::text, 'recorrencia'::text, 'agente'::text])),
    CONSTRAINT fin_documents_origin_ref_check CHECK ((origin_ref IS NULL) OR (pg_catalog.btrim(origin_ref) <> '' AND pg_catalog.char_length(origin_ref) <= 200)),
    CONSTRAINT fin_documents_total_check CHECK (total_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_documents_installments_count_check CHECK (installments_count BETWEEN 1 AND 360),
    CONSTRAINT fin_documents_fine_check CHECK (fine_bp BETWEEN 0 AND 1000),
    CONSTRAINT fin_documents_interest_check CHECK (interest_monthly_bp BETWEEN 0 AND 1000),
    CONSTRAINT fin_documents_status_check CHECK (status = ANY (ARRAY['ativo'::text, 'cancelado'::text, 'renegociado'::text])),
    CONSTRAINT fin_documents_renegotiation_check CHECK ((renegotiation_id IS NULL) OR (origin = 'renegociacao'::text)),
    CONSTRAINT fin_documents_description_check CHECK (pg_catalog.btrim(description) <> '' AND pg_catalog.char_length(description) <= 300),
    CONSTRAINT fin_documents_number_check CHECK ((document_number IS NULL) OR (pg_catalog.btrim(document_number) <> '' AND pg_catalog.char_length(document_number) <= 60)),
    CONSTRAINT fin_documents_owner_check CHECK (pg_catalog.btrim(owner_id) <> '' AND pg_catalog.char_length(owner_id) <= 200),
    CONSTRAINT fin_documents_idempotency_check CHECK ((idempotency_key IS NULL) OR (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200)),
    CONSTRAINT fin_documents_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fin_documents_text_length_check CHECK (pg_catalog.char_length(COALESCE(notes, '')) <= 4000 AND pg_catalog.char_length(COALESCE(legacy_source, '')) <= 200)
);

CREATE TABLE public.fin_allocations (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    line integer NOT NULL,
    category_id uuid NOT NULL,
    cost_center_id uuid,
    amount_cents bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_allocations_pkey PRIMARY KEY (document_id, line),
    CONSTRAINT fin_allocations_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT fin_allocations_category_fkey FOREIGN KEY (tenant_id, company_id, category_id) REFERENCES public.fin_categories(tenant_id, company_id, id),
    CONSTRAINT fin_allocations_cost_center_fkey FOREIGN KEY (tenant_id, company_id, cost_center_id) REFERENCES public.fin_cost_centers(tenant_id, company_id, id),
    CONSTRAINT fin_allocations_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_allocations_line_check CHECK (line BETWEEN 1 AND 100),
    CONSTRAINT fin_allocations_amount_check CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_allocations_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fin_installments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    number integer NOT NULL,
    due_date date NOT NULL,
    amount_cents bigint NOT NULL,
    discount_cents bigint DEFAULT 0 NOT NULL,
    discount_until date,
    status text DEFAULT 'aberta'::text NOT NULL,
    paid_cents bigint DEFAULT 0 NOT NULL,
    expected_bank_account_id uuid,
    payment_method text,
    owner_id text NOT NULL,
    dunning_paused boolean DEFAULT false NOT NULL,
    cancelled_at timestamp with time zone,
    cancel_reason text,
    legacy_source text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_installments_pkey PRIMARY KEY (id),
    CONSTRAINT fin_installments_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_installments_document_number_key UNIQUE (document_id, number),
    CONSTRAINT fin_installments_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT fin_installments_expected_account_fkey FOREIGN KEY (tenant_id, company_id, expected_bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_installments_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_installments_number_check CHECK (number BETWEEN 1 AND 360),
    CONSTRAINT fin_installments_amount_check CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_installments_discount_check CHECK (discount_cents >= 0 AND discount_cents <= amount_cents),
    CONSTRAINT fin_installments_paid_check CHECK (paid_cents >= 0 AND paid_cents <= amount_cents),
    CONSTRAINT fin_installments_status_check CHECK (status = ANY (ARRAY['aberta'::text, 'parcial'::text, 'paga'::text, 'cancelada'::text, 'renegociada'::text])),
    CONSTRAINT fin_installments_status_paid_check CHECK (((status = 'aberta'::text AND paid_cents = 0) OR (status = 'parcial'::text AND paid_cents > 0 AND paid_cents < amount_cents) OR (status = 'paga'::text AND paid_cents = amount_cents) OR (status = 'cancelada'::text AND paid_cents = 0) OR (status = 'renegociada'::text AND paid_cents < amount_cents))),
    CONSTRAINT fin_installments_payment_method_check CHECK ((payment_method IS NULL) OR (payment_method = ANY (ARRAY['dinheiro'::text, 'pix'::text, 'pix_automatico'::text, 'boleto'::text, 'boleto_pix'::text, 'cartao_credito'::text, 'cartao_debito'::text, 'link_cartao'::text, 'transferencia'::text, 'ted'::text, 'debito_automatico'::text, 'cheque'::text, 'deposito'::text, 'carteira_digital'::text, 'credito_loja'::text, 'vale_alimentacao'::text, 'vale_refeicao'::text, 'vale_presente'::text, 'cashback'::text, 'permuta'::text, 'a_combinar'::text, 'outro'::text]))),
    CONSTRAINT fin_installments_cancel_check CHECK (((status = 'cancelada'::text) = (cancelled_at IS NOT NULL)) AND ((status <> 'cancelada'::text) OR (cancel_reason IS NOT NULL AND pg_catalog.btrim(cancel_reason) <> ''))),
    CONSTRAINT fin_installments_owner_check CHECK (pg_catalog.btrim(owner_id) <> '' AND pg_catalog.char_length(owner_id) <= 200),
    CONSTRAINT fin_installments_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fin_installments_text_length_check CHECK (pg_catalog.char_length(COALESCE(cancel_reason, '')) <= 500 AND pg_catalog.char_length(COALESCE(legacy_source, '')) <= 200)
);

CREATE TABLE public.fin_renegotiation_items (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    renegotiation_id uuid NOT NULL,
    installment_id uuid NOT NULL,
    open_cents bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_renegotiation_items_pkey PRIMARY KEY (renegotiation_id, installment_id),
    CONSTRAINT fin_renegotiation_items_installment_key UNIQUE (installment_id),
    CONSTRAINT fin_renegotiation_items_renegotiation_fkey FOREIGN KEY (tenant_id, company_id, renegotiation_id) REFERENCES public.fin_renegotiations(tenant_id, company_id, id),
    CONSTRAINT fin_renegotiation_items_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_renegotiation_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_renegotiation_items_open_check CHECK (open_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_renegotiation_items_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fin_settlements (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    installment_id uuid NOT NULL,
    kind text NOT NULL,
    reversal_of uuid,
    paid_on date NOT NULL,
    bank_account_id uuid NOT NULL,
    principal_cents bigint NOT NULL,
    fine_cents bigint DEFAULT 0 NOT NULL,
    interest_cents bigint DEFAULT 0 NOT NULL,
    discount_cents bigint DEFAULT 0 NOT NULL,
    total_cents bigint NOT NULL,
    method text NOT NULL,
    source text NOT NULL,
    source_ref text,
    idempotency_key text,
    reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_settlements_pkey PRIMARY KEY (id),
    CONSTRAINT fin_settlements_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_settlements_reversal_of_key UNIQUE (reversal_of),
    CONSTRAINT fin_settlements_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_settlements_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_settlements_reversal_fkey FOREIGN KEY (tenant_id, company_id, reversal_of) REFERENCES public.fin_settlements(tenant_id, company_id, id),
    CONSTRAINT fin_settlements_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_settlements_kind_check CHECK (kind = ANY (ARRAY['baixa'::text, 'estorno'::text])),
    CONSTRAINT fin_settlements_reversal_check CHECK (((kind = 'baixa'::text) = (reversal_of IS NULL)) AND ((kind = 'baixa'::text) OR (reason IS NOT NULL AND pg_catalog.btrim(reason) <> ''))),
    CONSTRAINT fin_settlements_amounts_check CHECK (principal_cents BETWEEN 1 AND 9007199254740991 AND fine_cents BETWEEN 0 AND 9007199254740991 AND interest_cents BETWEEN 0 AND 9007199254740991 AND discount_cents BETWEEN 0 AND 9007199254740991 AND total_cents BETWEEN 0 AND 9007199254740991),
    CONSTRAINT fin_settlements_total_check CHECK (total_cents = (((principal_cents + fine_cents) + interest_cents) - discount_cents)),
    CONSTRAINT fin_settlements_method_check CHECK (method = ANY (ARRAY['dinheiro'::text, 'pix'::text, 'pix_automatico'::text, 'boleto'::text, 'boleto_pix'::text, 'cartao_credito'::text, 'cartao_debito'::text, 'link_cartao'::text, 'transferencia'::text, 'ted'::text, 'debito_automatico'::text, 'cheque'::text, 'deposito'::text, 'carteira_digital'::text, 'credito_loja'::text, 'vale_alimentacao'::text, 'vale_refeicao'::text, 'vale_presente'::text, 'cashback'::text, 'permuta'::text, 'a_combinar'::text, 'outro'::text])),
    CONSTRAINT fin_settlements_source_check CHECK (source = ANY (ARRAY['manual'::text, 'conciliacao'::text, 'cobranca'::text, 'pdv'::text, 'lote'::text, 'migracao'::text, 'renegociacao'::text])),
    CONSTRAINT fin_settlements_source_ref_check CHECK ((source_ref IS NULL) OR (pg_catalog.btrim(source_ref) <> '' AND pg_catalog.char_length(source_ref) <= 200)),
    CONSTRAINT fin_settlements_idempotency_check CHECK ((idempotency_key IS NULL) OR (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200)),
    CONSTRAINT fin_settlements_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fin_settlements_text_length_check CHECK (pg_catalog.char_length(COALESCE(reason, '')) <= 500)
);

CREATE TABLE public.fin_transfers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    from_account_id uuid NOT NULL,
    to_account_id uuid NOT NULL,
    amount_cents bigint NOT NULL,
    transfer_date date NOT NULL,
    description text NOT NULL,
    reversal_of uuid,
    reason text,
    idempotency_key text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_transfers_pkey PRIMARY KEY (id),
    CONSTRAINT fin_transfers_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_transfers_reversal_of_key UNIQUE (reversal_of),
    CONSTRAINT fin_transfers_from_account_fkey FOREIGN KEY (tenant_id, company_id, from_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_transfers_to_account_fkey FOREIGN KEY (tenant_id, company_id, to_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_transfers_reversal_fkey FOREIGN KEY (tenant_id, company_id, reversal_of) REFERENCES public.fin_transfers(tenant_id, company_id, id),
    CONSTRAINT fin_transfers_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_transfers_accounts_check CHECK (from_account_id <> to_account_id),
    CONSTRAINT fin_transfers_amount_check CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_transfers_description_check CHECK (pg_catalog.btrim(description) <> '' AND pg_catalog.char_length(description) <= 300),
    CONSTRAINT fin_transfers_reversal_check CHECK ((reversal_of IS NULL) OR (reason IS NOT NULL AND pg_catalog.btrim(reason) <> '')),
    CONSTRAINT fin_transfers_idempotency_check CHECK ((idempotency_key IS NULL) OR (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200)),
    CONSTRAINT fin_transfers_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fin_transfers_text_length_check CHECK (pg_catalog.char_length(COALESCE(reason, '')) <= 500)
);

CREATE TABLE public.fin_ledger_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    basis text NOT NULL,
    entry_date date NOT NULL,
    competence text GENERATED ALWAYS AS (((pg_catalog.lpad((EXTRACT(year FROM entry_date))::text, 4, '0'::text) || '-'::text) || pg_catalog.lpad((EXTRACT(month FROM entry_date))::text, 2, '0'::text))) STORED,
    amount_cents bigint NOT NULL,
    category_id uuid,
    cost_center_id uuid,
    bank_account_id uuid,
    party_id uuid,
    document_id uuid,
    installment_id uuid,
    settlement_id uuid,
    transfer_id uuid,
    reversal_of uuid,
    source_kind text NOT NULL,
    description text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_ledger_entries_pkey PRIMARY KEY (id),
    CONSTRAINT fin_ledger_entries_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_reversal_of_key UNIQUE (reversal_of),
    CONSTRAINT fin_ledger_entries_category_fkey FOREIGN KEY (tenant_id, company_id, category_id) REFERENCES public.fin_categories(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_cost_center_fkey FOREIGN KEY (tenant_id, company_id, cost_center_id) REFERENCES public.fin_cost_centers(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_settlement_fkey FOREIGN KEY (tenant_id, company_id, settlement_id) REFERENCES public.fin_settlements(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_transfer_fkey FOREIGN KEY (tenant_id, company_id, transfer_id) REFERENCES public.fin_transfers(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_reversal_fkey FOREIGN KEY (tenant_id, company_id, reversal_of) REFERENCES public.fin_ledger_entries(tenant_id, company_id, id),
    CONSTRAINT fin_ledger_entries_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_ledger_entries_basis_check CHECK (basis = ANY (ARRAY['competencia'::text, 'caixa'::text])),
    CONSTRAINT fin_ledger_entries_amount_check CHECK (amount_cents <> 0 AND amount_cents BETWEEN (-9007199254740991) AND 9007199254740991),
    CONSTRAINT fin_ledger_entries_cash_account_check CHECK (((basis <> 'caixa'::text) OR (bank_account_id IS NOT NULL))),
    CONSTRAINT fin_ledger_entries_category_check CHECK (((transfer_id IS NOT NULL) OR (category_id IS NOT NULL))),
    CONSTRAINT fin_ledger_entries_source_kind_check CHECK (source_kind ~ '^[a-z][a-z0-9_]{0,39}$'::text),
    CONSTRAINT fin_ledger_entries_description_check CHECK (pg_catalog.btrim(description) <> '' AND pg_catalog.char_length(description) <= 300),
    CONSTRAINT fin_ledger_entries_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fin_document_attachments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    storage_key text NOT NULL,
    file_name text NOT NULL,
    mime text NOT NULL,
    size_bytes bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_document_attachments_pkey PRIMARY KEY (id),
    CONSTRAINT fin_document_attachments_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_document_attachments_storage_key_key UNIQUE (tenant_id, company_id, storage_key),
    CONSTRAINT fin_document_attachments_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT fin_document_attachments_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_document_attachments_mime_check CHECK (mime = ANY (ARRAY['application/pdf'::text, 'image/png'::text, 'image/jpeg'::text])),
    CONSTRAINT fin_document_attachments_size_check CHECK (size_bytes BETWEEN 1 AND 10485760),
    CONSTRAINT fin_document_attachments_storage_key_check CHECK (pg_catalog.btrim(storage_key) <> '' AND pg_catalog.char_length(storage_key) <= 500),
    CONSTRAINT fin_document_attachments_file_name_check CHECK (pg_catalog.btrim(file_name) <> '' AND pg_catalog.char_length(file_name) <= 255),
    CONSTRAINT fin_document_attachments_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE UNIQUE INDEX fin_documents_origin_key ON public.fin_documents USING btree (tenant_id, company_id, origin, origin_ref) WHERE ((origin_ref IS NOT NULL) AND (origin = ANY (ARRAY['venda'::text, 'contrato'::text, 'pdv'::text, 'comissao'::text])));
CREATE UNIQUE INDEX fin_documents_idempotency_key ON public.fin_documents USING btree (tenant_id, company_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX fin_documents_renegotiation_key ON public.fin_documents USING btree (tenant_id, company_id, renegotiation_id) WHERE (renegotiation_id IS NOT NULL);
CREATE INDEX fin_documents_competence_idx ON public.fin_documents USING btree (tenant_id, company_id, direction, competence_date);
CREATE INDEX fin_documents_party_idx ON public.fin_documents USING btree (tenant_id, company_id, party_id) WHERE (party_id IS NOT NULL);
CREATE INDEX fin_documents_owner_idx ON public.fin_documents USING btree (tenant_id, company_id, owner_id);
CREATE INDEX fin_allocations_document_idx ON public.fin_allocations USING btree (tenant_id, company_id, document_id);
CREATE INDEX fin_allocations_category_idx ON public.fin_allocations USING btree (tenant_id, company_id, category_id);
CREATE INDEX fin_allocations_cost_center_idx ON public.fin_allocations USING btree (tenant_id, company_id, cost_center_id) WHERE (cost_center_id IS NOT NULL);
CREATE INDEX fin_installments_document_idx ON public.fin_installments USING btree (tenant_id, company_id, document_id);
CREATE INDEX fin_installments_due_idx ON public.fin_installments USING btree (tenant_id, company_id, due_date);
CREATE INDEX fin_installments_status_due_idx ON public.fin_installments USING btree (tenant_id, company_id, status, due_date);
CREATE INDEX fin_installments_owner_idx ON public.fin_installments USING btree (tenant_id, company_id, owner_id);
CREATE INDEX fin_installments_expected_account_idx ON public.fin_installments USING btree (tenant_id, company_id, expected_bank_account_id) WHERE (expected_bank_account_id IS NOT NULL);
CREATE INDEX fin_renegotiation_items_renegotiation_idx ON public.fin_renegotiation_items USING btree (tenant_id, company_id, renegotiation_id);
CREATE INDEX fin_renegotiations_party_idx ON public.fin_renegotiations USING btree (tenant_id, company_id, party_id) WHERE (party_id IS NOT NULL);
CREATE UNIQUE INDEX fin_renegotiations_idempotency_key ON public.fin_renegotiations USING btree (tenant_id, company_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX fin_settlements_source_key ON public.fin_settlements USING btree (tenant_id, company_id, source, source_ref) WHERE ((kind = 'baixa'::text) AND (source_ref IS NOT NULL) AND (source = ANY (ARRAY['cobranca'::text, 'lote'::text, 'pdv'::text, 'migracao'::text])));
CREATE UNIQUE INDEX fin_settlements_idempotency_key ON public.fin_settlements USING btree (tenant_id, company_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE INDEX fin_settlements_installment_idx ON public.fin_settlements USING btree (tenant_id, company_id, installment_id);
CREATE INDEX fin_settlements_account_date_idx ON public.fin_settlements USING btree (tenant_id, company_id, bank_account_id, paid_on);
CREATE UNIQUE INDEX fin_transfers_idempotency_key ON public.fin_transfers USING btree (tenant_id, company_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE INDEX fin_transfers_from_idx ON public.fin_transfers USING btree (tenant_id, company_id, from_account_id, transfer_date);
CREATE INDEX fin_transfers_to_idx ON public.fin_transfers USING btree (tenant_id, company_id, to_account_id, transfer_date);
CREATE INDEX fin_ledger_entries_basis_date_idx ON public.fin_ledger_entries USING btree (tenant_id, company_id, basis, entry_date);
CREATE INDEX fin_ledger_entries_account_date_idx ON public.fin_ledger_entries USING btree (tenant_id, company_id, bank_account_id, entry_date) WHERE (bank_account_id IS NOT NULL);
CREATE INDEX fin_ledger_entries_category_competence_idx ON public.fin_ledger_entries USING btree (tenant_id, company_id, category_id, competence) WHERE (category_id IS NOT NULL);
CREATE INDEX fin_ledger_entries_document_idx ON public.fin_ledger_entries USING btree (tenant_id, company_id, document_id) WHERE (document_id IS NOT NULL);
CREATE INDEX fin_ledger_entries_installment_idx ON public.fin_ledger_entries USING btree (tenant_id, company_id, installment_id) WHERE (installment_id IS NOT NULL);
CREATE INDEX fin_ledger_entries_settlement_idx ON public.fin_ledger_entries USING btree (tenant_id, company_id, settlement_id) WHERE (settlement_id IS NOT NULL);
CREATE INDEX fin_ledger_entries_transfer_idx ON public.fin_ledger_entries USING btree (tenant_id, company_id, transfer_id) WHERE (transfer_id IS NOT NULL);
CREATE INDEX fin_document_attachments_document_idx ON public.fin_document_attachments USING btree (tenant_id, company_id, document_id);

-- 2. Guardas -----------------------------------------------------------------------------------------

-- Só inserção: recusa UPDATE, DELETE (por linha) e TRUNCATE (por comando) de todos, inclusive o dono.
CREATE FUNCTION dz23_private.fin_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'DZ23_FIN_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: baixas, razão, transferências e renegociações só recebem inserção; corrija com estorno.', TG_OP, TG_TABLE_NAME);
END;
$reject$;
ALTER FUNCTION dz23_private.fin_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_reject_mutation() FROM PUBLIC;

-- Documento: chaves, valor, parcelas, direção e origem imutáveis; situação só ativo → cancelado/renegociado;
-- busca e updated_at pelo banco. SECURITY INVOKER.
CREATE FUNCTION dz23_private.fin_document_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.direction IS DISTINCT FROM OLD.direction OR NEW.origin IS DISTINCT FROM OLD.origin OR NEW.origin_ref IS DISTINCT FROM OLD.origin_ref
       OR NEW.total_cents IS DISTINCT FROM OLD.total_cents OR NEW.installments_count IS DISTINCT FROM OLD.installments_count
       OR NEW.renegotiation_id IS DISTINCT FROM OLD.renegotiation_id OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.legacy_source IS DISTINCT FROM OLD.legacy_source
       OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'FINANCE_LEDGER_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_LEDGER_KEY_IMMUTABLE',
        DETAIL = 'Valor, parcelas, direção, origem e dados de criação de um título não mudam.';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'ativo' AND NEW.status IN ('cancelado', 'renegociado')) THEN
      RAISE EXCEPTION 'FINANCE_DOCUMENT_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_DOCUMENT_STATUS_INVALID',
        DETAIL = 'Título cancelado ou renegociado não muda de situação.';
    END IF;
    NEW.updated_at := pg_catalog.now();
  END IF;
  NEW.search_text := dz23_private.search_normalize(pg_catalog.concat_ws(' ', NEW.description, NEW.document_number));
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_document_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_document_guard() FROM PUBLIC;

-- Parcela: nasce aberta e sem pago (só o migrador grava outra situação); valor, número e documento não
-- mudam; pago e situação de baixa (aberta/parcial/paga) só pela fin_settlement_apply (dz23_migrator);
-- o app só leva aberta/parcial a cancelada (sem baixa) ou renegociada. SECURITY INVOKER.
CREATE FUNCTION dz23_private.fin_installment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF CURRENT_USER <> 'dz23_migrator' AND (NEW.status <> 'aberta' OR NEW.paid_cents <> 0) THEN
      RAISE EXCEPTION 'INSTALLMENT_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_STATUS_INVALID',
        DETAIL = 'A parcela nasce aberta e sem pago; o pago vem da baixa.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.number IS DISTINCT FROM OLD.number OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.legacy_source IS DISTINCT FROM OLD.legacy_source
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'FINANCE_LEDGER_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_LEDGER_KEY_IMMUTABLE',
      DETAIL = 'Valor, número, título e dados de criação de uma parcela não mudam.';
  END IF;
  IF CURRENT_USER <> 'dz23_migrator' THEN
    IF NEW.paid_cents IS DISTINCT FROM OLD.paid_cents THEN
      RAISE EXCEPTION 'INSTALLMENT_STATUS_INVALID' USING ERRCODE = '42501', HINT = 'DZ23_INSTALLMENT_STATUS_INVALID',
        DETAIL = 'O pago da parcela muda só pela baixa ou pelo estorno.';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT (OLD.status IN ('aberta', 'parcial') AND NEW.status IN ('cancelada', 'renegociada')) THEN
        RAISE EXCEPTION 'INSTALLMENT_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_STATUS_INVALID',
          DETAIL = 'A parcela só vai de aberta ou parcial para cancelada ou renegociada; paga e pago vêm da baixa.';
      END IF;
      IF NEW.status = 'cancelada' AND OLD.paid_cents > 0 THEN
        RAISE EXCEPTION 'INSTALLMENT_HAS_SETTLEMENTS' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_HAS_SETTLEMENTS',
          DETAIL = 'A parcela tem baixa: estorne a baixa antes de cancelar.';
      END IF;
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_installment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_installment_guard() FROM PUBLIC;

-- Baixa/estorno → pago e situação da parcela, na mesma transação. SECURITY DEFINER (dono dz23_migrator):
-- o app não tem UPDATE em paid_cents. Usa só a linha nova (empresa já conferida pelo RLS e pela FK
-- composta); não lê variável de sessão. Trava a parcela (FOR UPDATE) e recalcula do zero.
CREATE FUNCTION dz23_private.fin_settlement_apply() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $apply$
DECLARE
  v_status text;
  v_amount bigint;
  v_paid bigint;
  v_opening date;
  v_original public.fin_settlements%ROWTYPE;
BEGIN
  SELECT installment.status, installment.amount_cents INTO v_status, v_amount
    FROM public.fin_installments AS installment
   WHERE installment.tenant_id = NEW.tenant_id AND installment.company_id = NEW.company_id AND installment.id = NEW.installment_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCE_REF_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FINANCE_REF_NOT_FOUND', DETAIL = 'Parcela da baixa não existe nesta empresa.';
  END IF;

  IF NEW.kind = 'baixa' THEN
    IF v_status NOT IN ('aberta', 'parcial') THEN
      RAISE EXCEPTION 'INSTALLMENT_NOT_OPEN' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_NOT_OPEN',
        DETAIL = 'Só dá para baixar parcela aberta ou parcial.';
    END IF;
  ELSE
    SELECT original.* INTO v_original FROM public.fin_settlements AS original
     WHERE original.tenant_id = NEW.tenant_id AND original.company_id = NEW.company_id AND original.id = NEW.reversal_of;
    IF NOT FOUND OR v_original.kind <> 'baixa' OR v_original.installment_id <> NEW.installment_id
       OR v_original.bank_account_id <> NEW.bank_account_id OR v_original.method <> NEW.method
       OR v_original.principal_cents <> NEW.principal_cents OR v_original.fine_cents <> NEW.fine_cents
       OR v_original.interest_cents <> NEW.interest_cents OR v_original.discount_cents <> NEW.discount_cents
       OR v_original.total_cents <> NEW.total_cents THEN
      RAISE EXCEPTION 'SETTLEMENT_REVERSAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_REVERSAL_MISMATCH',
        DETAIL = 'O estorno repete a baixa original: mesma parcela, conta, forma e valores.';
    END IF;
    IF v_status NOT IN ('aberta', 'parcial', 'paga') THEN
      RAISE EXCEPTION 'INSTALLMENT_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_STATUS_INVALID',
        DETAIL = 'Parcela cancelada ou renegociada não recebe estorno.';
    END IF;
  END IF;

  SELECT account.opening_date INTO v_opening FROM public.fin_bank_accounts AS account
   WHERE account.tenant_id = NEW.tenant_id AND account.company_id = NEW.company_id AND account.id = NEW.bank_account_id;
  IF FOUND AND NEW.paid_on < v_opening THEN
    RAISE EXCEPTION 'DZ23_FIN_BEFORE_OPENING' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_BEFORE_OPENING',
      DETAIL = 'A data da baixa é anterior à abertura da conta.';
  END IF;

  SELECT COALESCE(pg_catalog.sum(CASE WHEN settlement.kind = 'baixa' THEN settlement.principal_cents ELSE -settlement.principal_cents END), 0)
    INTO v_paid
    FROM public.fin_settlements AS settlement
   WHERE settlement.tenant_id = NEW.tenant_id AND settlement.company_id = NEW.company_id AND settlement.installment_id = NEW.installment_id;
  IF v_paid > v_amount THEN
    RAISE EXCEPTION 'SETTLEMENT_EXCEEDS_OPEN' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_EXCEEDS_OPEN',
      DETAIL = 'O valor baixado passa do aberto da parcela.';
  END IF;
  IF v_paid < 0 THEN
    RAISE EXCEPTION 'SETTLEMENT_REVERSAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_REVERSAL_MISMATCH',
      DETAIL = 'O estorno passaria o pago para menos de zero.';
  END IF;

  UPDATE public.fin_installments AS installment
     SET paid_cents = v_paid,
         status = CASE
           WHEN installment.status NOT IN ('aberta', 'parcial', 'paga') THEN installment.status
           WHEN v_paid = 0 THEN 'aberta'
           WHEN v_paid = installment.amount_cents THEN 'paga'
           ELSE 'parcial'
         END,
         updated_by = NEW.created_by
   WHERE installment.tenant_id = NEW.tenant_id AND installment.company_id = NEW.company_id AND installment.id = NEW.installment_id;
  RETURN NULL;
END;
$apply$;
ALTER FUNCTION dz23_private.fin_settlement_apply() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_settlement_apply() FROM PUBLIC;

-- Razão: caixa antes da abertura da conta recusado; estorno espelha a linha original (mesma base, conta,
-- categoria, centro e transferência; valor de sinal trocado; não estorna estorno). SECURITY INVOKER:
-- as leituras passam pelo RLS (linha de outra empresa não aparece e a FK composta recusa depois).
CREATE FUNCTION dz23_private.fin_ledger_entry_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_opening date;
  v_original public.fin_ledger_entries%ROWTYPE;
BEGIN
  IF NEW.basis = 'caixa' AND NEW.bank_account_id IS NOT NULL THEN
    SELECT account.opening_date INTO v_opening FROM public.fin_bank_accounts AS account
     WHERE account.tenant_id = NEW.tenant_id AND account.company_id = NEW.company_id AND account.id = NEW.bank_account_id;
    IF FOUND AND NEW.entry_date < v_opening THEN
      RAISE EXCEPTION 'DZ23_FIN_BEFORE_OPENING' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_BEFORE_OPENING',
        DETAIL = 'Lançamento de caixa com data anterior à abertura da conta.';
    END IF;
  END IF;
  IF NEW.reversal_of IS NOT NULL THEN
    SELECT original.* INTO v_original FROM public.fin_ledger_entries AS original
     WHERE original.tenant_id = NEW.tenant_id AND original.company_id = NEW.company_id AND original.id = NEW.reversal_of;
    IF FOUND AND (v_original.reversal_of IS NOT NULL OR v_original.basis <> NEW.basis OR v_original.amount_cents <> -NEW.amount_cents
       OR v_original.bank_account_id IS DISTINCT FROM NEW.bank_account_id OR v_original.category_id IS DISTINCT FROM NEW.category_id
       OR v_original.cost_center_id IS DISTINCT FROM NEW.cost_center_id OR v_original.transfer_id IS DISTINCT FROM NEW.transfer_id) THEN
      RAISE EXCEPTION 'FINANCE_ENTRY_REVERSAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_ENTRY_REVERSAL_MISMATCH',
        DETAIL = 'O estorno espelha a linha: mesma base, conta, categoria, centro e transferência, valor de sinal trocado.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_ledger_entry_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_ledger_entry_guard() FROM PUBLIC;

-- Transferência: contas abertas na data; estorno espelha (contas trocadas, mesmo valor, não estorna estorno).
CREATE FUNCTION dz23_private.fin_transfer_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_original public.fin_transfers%ROWTYPE;
BEGIN
  IF EXISTS (
       SELECT 1 FROM public.fin_bank_accounts AS account
        WHERE account.tenant_id = NEW.tenant_id AND account.company_id = NEW.company_id
          AND account.id IN (NEW.from_account_id, NEW.to_account_id) AND NEW.transfer_date < account.opening_date) THEN
    RAISE EXCEPTION 'DZ23_FIN_BEFORE_OPENING' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_BEFORE_OPENING',
      DETAIL = 'A data da transferência é anterior à abertura de uma das contas.';
  END IF;
  IF NEW.reversal_of IS NOT NULL THEN
    SELECT original.* INTO v_original FROM public.fin_transfers AS original
     WHERE original.tenant_id = NEW.tenant_id AND original.company_id = NEW.company_id AND original.id = NEW.reversal_of;
    IF FOUND AND (v_original.reversal_of IS NOT NULL OR v_original.from_account_id <> NEW.to_account_id
       OR v_original.to_account_id <> NEW.from_account_id OR v_original.amount_cents <> NEW.amount_cents) THEN
      RAISE EXCEPTION 'FINANCE_TRANSFER_REVERSAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_TRANSFER_REVERSAL_MISMATCH',
        DETAIL = 'O estorno volta o mesmo valor entre as mesmas contas, no sentido contrário.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_transfer_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_transfer_guard() FROM PUBLIC;

-- Conferência adiada (COMMIT) do título: rateio soma o total e usa categoria do tipo da direção; parcelas
-- somam o total, numeradas de 1 a installments_count. Dispara por documento, rateio e parcela.
CREATE FUNCTION dz23_private.fin_document_balance_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $balance$
DECLARE
  v_tenant text;
  v_company text;
  v_document uuid;
  v_direction text;
  v_total bigint;
  v_count integer;
  v_sum bigint;
  v_rows integer;
  v_min integer;
  v_max integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_tenant := OLD.tenant_id;
    v_company := OLD.company_id;
    v_document := OLD.document_id;
  ELSIF TG_TABLE_NAME = 'fin_documents' THEN
    v_tenant := NEW.tenant_id;
    v_company := NEW.company_id;
    v_document := NEW.id;
  ELSE
    v_tenant := NEW.tenant_id;
    v_company := NEW.company_id;
    v_document := NEW.document_id;
  END IF;

  SELECT document.direction, document.total_cents, document.installments_count INTO v_direction, v_total, v_count
    FROM public.fin_documents AS document
   WHERE document.tenant_id = v_tenant AND document.company_id = v_company AND document.id = v_document;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(pg_catalog.sum(allocation.amount_cents), 0) INTO v_sum
    FROM public.fin_allocations AS allocation
   WHERE allocation.tenant_id = v_tenant AND allocation.company_id = v_company AND allocation.document_id = v_document;
  IF v_sum <> v_total THEN
    RAISE EXCEPTION 'FINANCE_ALLOCATION_SUM_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_ALLOCATION_SUM_MISMATCH',
      DETAIL = pg_catalog.format('O rateio soma %s centavos e o título vale %s.', v_sum, v_total);
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.fin_allocations AS allocation
         JOIN public.fin_categories AS category
           ON category.tenant_id = allocation.tenant_id AND category.company_id = allocation.company_id AND category.id = allocation.category_id
        WHERE allocation.tenant_id = v_tenant AND allocation.company_id = v_company AND allocation.document_id = v_document
          AND category.kind <> CASE v_direction WHEN 'receber' THEN 'receita' ELSE 'despesa' END) THEN
    RAISE EXCEPTION 'FINANCE_ALLOCATION_KIND_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_ALLOCATION_KIND_MISMATCH',
      DETAIL = 'Conta a receber usa categoria de receita; conta a pagar, de despesa.';
  END IF;

  SELECT COALESCE(pg_catalog.sum(installment.amount_cents), 0), pg_catalog.count(*), pg_catalog.min(installment.number), pg_catalog.max(installment.number)
    INTO v_sum, v_rows, v_min, v_max
    FROM public.fin_installments AS installment
   WHERE installment.tenant_id = v_tenant AND installment.company_id = v_company AND installment.document_id = v_document;
  IF v_sum <> v_total OR v_rows <> v_count OR v_min IS DISTINCT FROM 1 OR v_max IS DISTINCT FROM v_count THEN
    RAISE EXCEPTION 'FINANCE_INSTALLMENT_SUM_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_INSTALLMENT_SUM_MISMATCH',
      DETAIL = pg_catalog.format('As %s parcelas somam %s centavos; o título vale %s em %s parcelas.', v_rows, v_sum, v_total, v_count);
  END IF;
  RETURN NULL;
END;
$balance$;
ALTER FUNCTION dz23_private.fin_document_balance_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_document_balance_check() FROM PUBLIC;

-- Categoria já usada em rateio ou no razão não troca entre receita e despesa (o DRE e os sinais mudariam).
CREATE FUNCTION dz23_private.fin_category_in_use_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind AND (
       EXISTS (SELECT 1 FROM public.fin_allocations AS allocation
                WHERE allocation.tenant_id = OLD.tenant_id AND allocation.company_id = OLD.company_id AND allocation.category_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.fin_ledger_entries AS entry
                   WHERE entry.tenant_id = OLD.tenant_id AND entry.company_id = OLD.company_id AND entry.category_id = OLD.id)) THEN
    RAISE EXCEPTION 'FINANCE_CATEGORY_IN_USE' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_CATEGORY_IN_USE',
      DETAIL = 'A categoria tem lançamentos: não troca entre receita e despesa.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_category_in_use_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_category_in_use_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_documents_guard BEFORE INSERT OR UPDATE ON public.fin_documents FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_document_guard();
CREATE TRIGGER trg_fin_installments_guard BEFORE INSERT OR UPDATE ON public.fin_installments FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_installment_guard();
CREATE TRIGGER trg_fin_settlements_apply AFTER INSERT ON public.fin_settlements FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_settlement_apply();
CREATE TRIGGER trg_fin_ledger_entries_guard BEFORE INSERT ON public.fin_ledger_entries FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_ledger_entry_guard();
CREATE TRIGGER trg_fin_transfers_guard BEFORE INSERT ON public.fin_transfers FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_transfer_guard();
CREATE CONSTRAINT TRIGGER trg_fin_documents_balance AFTER INSERT OR UPDATE ON public.fin_documents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_document_balance_check();
CREATE CONSTRAINT TRIGGER trg_fin_allocations_balance AFTER INSERT OR UPDATE OR DELETE ON public.fin_allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_document_balance_check();
CREATE CONSTRAINT TRIGGER trg_fin_installments_balance AFTER INSERT OR UPDATE OR DELETE ON public.fin_installments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_document_balance_check();
CREATE TRIGGER trg_fin_categories_in_use BEFORE UPDATE OF kind ON public.fin_categories FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_category_in_use_guard();
CREATE TRIGGER trg_fin_settlements_append_only BEFORE UPDATE OR DELETE ON public.fin_settlements FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_settlements_no_truncate BEFORE TRUNCATE ON public.fin_settlements FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_ledger_entries_append_only BEFORE UPDATE OR DELETE ON public.fin_ledger_entries FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_ledger_entries_no_truncate BEFORE TRUNCATE ON public.fin_ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_transfers_append_only BEFORE UPDATE OR DELETE ON public.fin_transfers FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_transfers_no_truncate BEFORE TRUNCATE ON public.fin_transfers FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_renegotiations_append_only BEFORE UPDATE OR DELETE ON public.fin_renegotiations FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_renegotiations_no_truncate BEFORE TRUNCATE ON public.fin_renegotiations FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_renegotiation_items_append_only BEFORE UPDATE OR DELETE ON public.fin_renegotiation_items FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_renegotiation_items_no_truncate BEFORE TRUNCATE ON public.fin_renegotiation_items FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_renegotiations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_renegotiations FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_renegotiations_app_select ON public.fin_renegotiations FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_renegotiations_app_insert ON public.fin_renegotiations FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_renegotiations_migrator ON public.fin_renegotiations TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_documents_app_select ON public.fin_documents FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_documents_app_insert ON public.fin_documents FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_documents_app_update ON public.fin_documents FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_documents_migrator ON public.fin_documents TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_allocations_app_select ON public.fin_allocations FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_allocations_app_insert ON public.fin_allocations FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_allocations_app_delete ON public.fin_allocations FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_allocations_migrator ON public.fin_allocations TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_installments FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_installments_app_select ON public.fin_installments FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_installments_app_insert ON public.fin_installments FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_installments_app_update ON public.fin_installments FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_installments_migrator ON public.fin_installments TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_renegotiation_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_renegotiation_items FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_renegotiation_items_app_select ON public.fin_renegotiation_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_renegotiation_items_app_insert ON public.fin_renegotiation_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_renegotiation_items_migrator ON public.fin_renegotiation_items TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_settlements FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_settlements_app_select ON public.fin_settlements FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_settlements_app_insert ON public.fin_settlements FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_settlements_migrator ON public.fin_settlements TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_transfers_app_select ON public.fin_transfers FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_transfers_app_insert ON public.fin_transfers FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_transfers_migrator ON public.fin_transfers TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_ledger_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_ledger_entries_app_select ON public.fin_ledger_entries FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_ledger_entries_app_insert ON public.fin_ledger_entries FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_ledger_entries_migrator ON public.fin_ledger_entries TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_document_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_document_attachments FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_document_attachments_app_select ON public.fin_document_attachments FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_document_attachments_app_insert ON public.fin_document_attachments FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_document_attachments_app_delete ON public.fin_document_attachments FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_document_attachments_migrator ON public.fin_document_attachments TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao app)
-- antes do GRANT. Só inserção: SELECT, INSERT. Mutáveis: UPDATE só nas colunas editáveis.
REVOKE ALL ON TABLE public.fin_renegotiations FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_renegotiations FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_documents FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_documents FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_allocations FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_allocations FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_installments FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_installments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_renegotiation_items FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_renegotiation_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_settlements FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_settlements FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_transfers FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_transfers FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_ledger_entries FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_ledger_entries FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_document_attachments FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_document_attachments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_renegotiations TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_documents TO dz23_app;
GRANT UPDATE (party_id, description, document_number, competence_date, fine_bp, interest_monthly_bp, status, owner_id, notes, updated_by) ON TABLE public.fin_documents TO dz23_app;
GRANT SELECT, INSERT, DELETE ON TABLE public.fin_allocations TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_installments TO dz23_app;
GRANT UPDATE (due_date, discount_cents, discount_until, status, expected_bank_account_id, payment_method, owner_id, dunning_paused, cancelled_at, cancel_reason, updated_by) ON TABLE public.fin_installments TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_renegotiation_items TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_settlements TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_transfers TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_ledger_entries TO dz23_app;
GRANT SELECT, INSERT, DELETE ON TABLE public.fin_document_attachments TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3b2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_expected text[];
  v_role text;
  v_column text;
  v_function regprocedure;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_renegotiations', 'fin_documents', 'fin_allocations', 'fin_installments', 'fin_renegotiation_items',
                                 'fin_settlements', 'fin_transfers', 'fin_ledger_entries', 'fin_document_attachments'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_RLS_MISSING:%', v_table;
    END IF;
    v_expected := CASE
      WHEN v_table IN ('fin_documents', 'fin_installments') THEN ARRAY['_app_select', '_app_insert', '_app_update', '_migrator']
      WHEN v_table IN ('fin_allocations', 'fin_document_attachments') THEN ARRAY['_app_select', '_app_insert', '_app_delete', '_migrator']
      ELSE ARRAY['_app_select', '_app_insert', '_migrator'] END;
    IF (SELECT pg_catalog.array_agg(pg_catalog.substr(p.polname, pg_catalog.length(v_table) + 1) ORDER BY p.polname)
          FROM pg_catalog.pg_policy AS p WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass)
       IS DISTINCT FROM (SELECT pg_catalog.array_agg(suffix ORDER BY v_table || suffix) FROM pg_catalog.unnest(v_expected) AS suffix) THEN
      RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE'))
         OR (v_role <> 'dz23_app' AND pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE')) THEN
        RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    -- Só inserção: nem UPDATE nem DELETE para o app. Mutáveis: DELETE só no rateio e nos anexos.
    IF (v_table IN ('fin_settlements', 'fin_ledger_entries', 'fin_transfers', 'fin_renegotiations', 'fin_renegotiation_items', 'fin_allocations', 'fin_document_attachments')
          AND pg_catalog.has_any_column_privilege('dz23_app', 'public.' || v_table, 'UPDATE'))
       OR (v_table NOT IN ('fin_allocations', 'fin_document_attachments') AND pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'DELETE')) THEN
      RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_PRIVILEGE:dz23_app:%', v_table;
    END IF;
    -- O app nunca muda chave, valor, pago, direção, origem nem autoria de criação.
    FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'created_at', 'created_by', 'legacy_source', 'search_text', 'updated_at',
                                    'direction', 'origin', 'origin_ref', 'total_cents', 'installments_count', 'renegotiation_id', 'idempotency_key',
                                    'document_id', 'number', 'amount_cents', 'paid_cents'] LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = ('public.' || v_table)::pg_catalog.regclass AND a.attname = v_column AND NOT a.attisdropped)
         AND pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, v_column, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_PRIVILEGE:dz23_app:%.%', v_table, v_column;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_APP_ACCESS_MISSING:%', v_table;
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.fin_documents'::pg_catalog.regclass, 'trg_fin_documents_guard'),
           ('public.fin_installments'::pg_catalog.regclass, 'trg_fin_installments_guard'),
           ('public.fin_settlements'::pg_catalog.regclass, 'trg_fin_settlements_apply'),
           ('public.fin_ledger_entries'::pg_catalog.regclass, 'trg_fin_ledger_entries_guard'),
           ('public.fin_transfers'::pg_catalog.regclass, 'trg_fin_transfers_guard'),
           ('public.fin_categories'::pg_catalog.regclass, 'trg_fin_categories_in_use'),
           ('public.fin_settlements'::pg_catalog.regclass, 'trg_fin_settlements_append_only'),
           ('public.fin_settlements'::pg_catalog.regclass, 'trg_fin_settlements_no_truncate'),
           ('public.fin_ledger_entries'::pg_catalog.regclass, 'trg_fin_ledger_entries_append_only'),
           ('public.fin_ledger_entries'::pg_catalog.regclass, 'trg_fin_ledger_entries_no_truncate'),
           ('public.fin_transfers'::pg_catalog.regclass, 'trg_fin_transfers_append_only'),
           ('public.fin_transfers'::pg_catalog.regclass, 'trg_fin_transfers_no_truncate'),
           ('public.fin_renegotiations'::pg_catalog.regclass, 'trg_fin_renegotiations_append_only'),
           ('public.fin_renegotiations'::pg_catalog.regclass, 'trg_fin_renegotiations_no_truncate'),
           ('public.fin_renegotiation_items'::pg_catalog.regclass, 'trg_fin_renegotiation_items_append_only'),
           ('public.fin_renegotiation_items'::pg_catalog.regclass, 'trg_fin_renegotiation_items_no_truncate'))) <> 16 THEN
    RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_TRIGGER_MISSING';
  END IF;
  -- As três conferências de soma são adiadas para o COMMIT.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgdeferrable AND t.tginitdeferred
         AND (t.tgrelid, t.tgname) IN (
           ('public.fin_documents'::pg_catalog.regclass, 'trg_fin_documents_balance'),
           ('public.fin_allocations'::pg_catalog.regclass, 'trg_fin_allocations_balance'),
           ('public.fin_installments'::pg_catalog.regclass, 'trg_fin_installments_balance'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_DEFERRABLE_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, nada para PUBLIC nem para o app; sem ler a sessão.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.fin_reject_mutation()',
    'dz23_private.fin_document_guard()',
    'dz23_private.fin_installment_guard()',
    'dz23_private.fin_settlement_apply()',
    'dz23_private.fin_ledger_entry_guard()',
    'dz23_private.fin_transfer_guard()',
    'dz23_private.fin_document_balance_check()',
    'dz23_private.fin_category_in_use_guard()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
         AND pg_catalog.strpos(p.prosrc, 'current_setting') = 0
         AND p.prosecdef = (v_function = 'dz23_private.fin_settlement_apply()'::pg_catalog.regprocedure)) THEN
      RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3b2_check$;

SET LOCAL search_path TO DEFAULT;
