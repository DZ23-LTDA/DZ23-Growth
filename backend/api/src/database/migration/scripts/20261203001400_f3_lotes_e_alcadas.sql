-- F3-E8: pagamento em lote com aprovação por alçada. Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Só cria (4 tabelas, 6 funções, gatilhos e índices); não altera tabela existente nem
-- apaga dado.
--
--   - fin_approval_policies: faixas de alçada da empresa ([min_cents, max_cents] → 1 a 3 aprovações).
--     As faixas ATIVAS não se sobrepõem (gatilho com trava por empresa). Sem faixa cadastrada vale o
--     padrão do plano (até R$ 5.000,00 → 1; acima → 2), no app e no banco.
--   - fin_payment_batches: o lote (número sequencial por empresa, conta de saída, data do pagamento,
--     total, hash dos itens e REVISÃO). Toda mudança de item, valor, alvo ou data sobe a revisão e muda
--     o hash: as aprovações antigas deixam de valer (são só inserção; "apagar" = não contar mais).
--   - fin_payment_batch_items: um pagamento (boleto ou chave Pix) de uma parcela a pagar. O id do item é
--     a chave de idempotência no parceiro (paymentId = externalReference no Asaas). O id do parceiro
--     (provider_payment_id) é gravado uma vez, assim que o parceiro responde, antes de qualquer nova
--     tentativa. A parcela fica em UM item ativo só (índice único parcial); item que falhou ou foi
--     cancelado sai do ativo (a parcela pode entrar em outro lote).
--   - fin_payment_approvals: decisões (aprovado/recusado) por revisão — SÓ INSERÇÃO.
--   - dz23_private.find_batch_payment_owner(provider, id): a rota do webhook não tem sessão; esta função
--     (SECURITY DEFINER, dono dz23_migrator) devolve SÓ a empresa do item com aquele id do parceiro.
--
-- Proteções (o app confere tudo antes; o banco confere de novo e vale até para o dono):
--   1. RLS ligado e forçado; políticas <tabela>_app_select|insert(|update) pela empresa da transação e
--      <tabela>_migrator. Sem DELETE para ninguém do app.
--   2. FK COMPOSTAS (tenant_id, company_id, ...) para conta, lote, parcela e baixa.
--   3. Quem montou o lote (created_by) ou mexeu nos itens da revisão atual (items_updated_by) não aprova;
--      aprovação só vale para a revisão e o hash atuais, com o lote aguardando aprovação.
--   4. O lote só fica 'aprovado' (e só passa a 'enviado') com as aprovações da alçada da revisão atual,
--      e a exigência gravada nunca é menor que a da faixa do total.
--   5. Item só vai a 'enviando' (o parceiro) com o lote 'enviado'; transições de item conferidas; id do
--      parceiro e baixa gravados uma vez.
--   6. Privilégio mínimo: UPDATE só nas colunas de andamento.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e
-- dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; as FKs para fin_bank_accounts,
-- fin_installments e fin_settlements pedem SHARE ROW EXCLUSIVE nelas — com fila, falha rápido.
-- Reversão manual: scripts/down/20261203001400_f3_lotes_e_alcadas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e8_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_settlements') IS NULL OR pg_catalog.to_regclass('public.fin_bank_accounts') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_DEPENDENCY_MISSING:%', 'contas (fin_bank_accounts) e baixas (fin_settlements)'
      USING HINT = 'As migrações até a 20261203000300 precisam estar aplicadas.';
  END IF;
END
$f3e8_role$;

-- 1. Tabelas ------------------------------------------------------------------------------------------

CREATE TABLE public.fin_approval_policies (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    min_cents bigint NOT NULL,
    max_cents bigint,
    required_approvals integer NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_approval_policies_pkey PRIMARY KEY (id),
    CONSTRAINT fin_approval_policies_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_approval_policies_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_approval_policies_range_check CHECK (min_cents BETWEEN 0 AND 9007199254740991 AND ((max_cents IS NULL) OR (max_cents BETWEEN min_cents AND 9007199254740991))),
    CONSTRAINT fin_approval_policies_required_check CHECK (required_approvals BETWEEN 1 AND 3),
    CONSTRAINT fin_approval_policies_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR (pg_catalog.btrim(updated_by) <> '' AND pg_catalog.char_length(updated_by) <= 200)))
);

CREATE TABLE public.fin_payment_batches (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    number integer NOT NULL,
    bank_account_id uuid NOT NULL,
    scheduled_for date NOT NULL,
    status text DEFAULT 'rascunho'::text NOT NULL,
    description text,
    total_cents bigint NOT NULL,
    items_count integer NOT NULL,
    items_hash text NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    required_approvals integer NOT NULL,
    provider text,
    items_updated_by text NOT NULL,
    attention_reason text,
    idempotency_key text NOT NULL,
    submitted_at timestamp with time zone,
    submitted_by text,
    approved_at timestamp with time zone,
    sent_at timestamp with time zone,
    sent_by text,
    finished_at timestamp with time zone,
    cancelled_at timestamp with time zone,
    cancelled_by text,
    cancel_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_payment_batches_pkey PRIMARY KEY (id),
    CONSTRAINT fin_payment_batches_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_payment_batches_number_key UNIQUE (tenant_id, company_id, number),
    CONSTRAINT fin_payment_batches_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key),
    CONSTRAINT fin_payment_batches_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_payment_batches_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_payment_batches_status_check CHECK (status = ANY (ARRAY['rascunho'::text, 'aguardando_aprovacao'::text, 'aprovado'::text, 'enviado'::text, 'concluido'::text, 'parcial'::text, 'recusado'::text, 'cancelado'::text, 'interrompido'::text])),
    CONSTRAINT fin_payment_batches_number_check CHECK (number >= 1),
    CONSTRAINT fin_payment_batches_total_check CHECK (total_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_payment_batches_items_count_check CHECK (items_count BETWEEN 1 AND 500),
    CONSTRAINT fin_payment_batches_hash_check CHECK (items_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fin_payment_batches_revision_check CHECK (revision >= 1),
    CONSTRAINT fin_payment_batches_required_check CHECK (required_approvals BETWEEN 1 AND 3),
    CONSTRAINT fin_payment_batches_provider_check CHECK ((provider IS NULL) OR (provider ~ '^parceiro_[a-z0-9_]{1,40}$'::text)),
    CONSTRAINT fin_payment_batches_idempotency_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200),
    CONSTRAINT fin_payment_batches_cancelled_check CHECK ((status <> 'cancelado'::text) OR (cancel_reason IS NOT NULL AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL)),
    CONSTRAINT fin_payment_batches_sent_check CHECK ((status <> ALL (ARRAY['enviado'::text, 'concluido'::text, 'parcial'::text, 'interrompido'::text])) OR (sent_at IS NOT NULL AND sent_by IS NOT NULL AND provider IS NOT NULL)),
    CONSTRAINT fin_payment_batches_attention_check CHECK ((status <> 'interrompido'::text) OR (attention_reason IS NOT NULL)),
    CONSTRAINT fin_payment_batches_text_length_check CHECK (
      pg_catalog.char_length(COALESCE(description, '')) <= 250
      AND pg_catalog.char_length(COALESCE(attention_reason, '')) <= 500
      AND pg_catalog.char_length(COALESCE(cancel_reason, '')) <= 500
      AND pg_catalog.char_length(COALESCE(submitted_by, '')) <= 200
      AND pg_catalog.char_length(COALESCE(sent_by, '')) <= 200
      AND pg_catalog.char_length(COALESCE(cancelled_by, '')) <= 200),
    CONSTRAINT fin_payment_batches_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.btrim(items_updated_by) <> '' AND pg_catalog.char_length(items_updated_by) <= 200
      AND ((updated_by IS NULL) OR (pg_catalog.btrim(updated_by) <> '' AND pg_catalog.char_length(updated_by) <= 200)))
);

CREATE TABLE public.fin_payment_batch_items (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    batch_id uuid NOT NULL,
    line integer NOT NULL,
    installment_id uuid NOT NULL,
    amount_cents bigint NOT NULL,
    method text NOT NULL,
    target text NOT NULL,
    status text DEFAULT 'pendente'::text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    provider text,
    provider_payment_id text,
    failure_reason text,
    attempted_at timestamp with time zone,
    settlement_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_payment_batch_items_pkey PRIMARY KEY (id),
    CONSTRAINT fin_payment_batch_items_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_payment_batch_items_line_key UNIQUE (tenant_id, company_id, batch_id, line),
    CONSTRAINT fin_payment_batch_items_provider_payment_key UNIQUE (provider, provider_payment_id),
    CONSTRAINT fin_payment_batch_items_batch_fkey FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES public.fin_payment_batches(tenant_id, company_id, id),
    CONSTRAINT fin_payment_batch_items_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_payment_batch_items_settlement_fkey FOREIGN KEY (tenant_id, company_id, settlement_id) REFERENCES public.fin_settlements(tenant_id, company_id, id),
    CONSTRAINT fin_payment_batch_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_payment_batch_items_line_check CHECK (line BETWEEN 1 AND 100000),
    CONSTRAINT fin_payment_batch_items_amount_check CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_payment_batch_items_method_check CHECK (method = ANY (ARRAY['boleto'::text, 'pix_chave'::text])),
    CONSTRAINT fin_payment_batch_items_target_check CHECK (pg_catalog.btrim(target) <> '' AND pg_catalog.char_length(target) <= 200),
    CONSTRAINT fin_payment_batch_items_status_check CHECK (status = ANY (ARRAY['pendente'::text, 'enviando'::text, 'agendado'::text, 'pago'::text, 'falhou'::text, 'cancelado'::text, 'verificar'::text])),
    CONSTRAINT fin_payment_batch_items_active_check CHECK ((status = ANY (ARRAY['falhou'::text, 'cancelado'::text])) = (NOT active)),
    CONSTRAINT fin_payment_batch_items_provider_check CHECK ((provider IS NULL) OR (provider ~ '^parceiro_[a-z0-9_]{1,40}$'::text)),
    CONSTRAINT fin_payment_batch_items_provider_payment_check CHECK ((provider_payment_id IS NULL) OR (provider IS NOT NULL AND pg_catalog.btrim(provider_payment_id) <> '' AND pg_catalog.char_length(provider_payment_id) <= 255)),
    CONSTRAINT fin_payment_batch_items_sent_check CHECK ((status <> ALL (ARRAY['enviando'::text, 'agendado'::text, 'verificar'::text])) OR (attempted_at IS NOT NULL AND provider IS NOT NULL)),
    CONSTRAINT fin_payment_batch_items_scheduled_check CHECK ((status <> 'agendado'::text) OR (provider_payment_id IS NOT NULL)),
    CONSTRAINT fin_payment_batch_items_reason_check CHECK ((status <> ALL (ARRAY['falhou'::text, 'verificar'::text])) OR (failure_reason IS NOT NULL)),
    CONSTRAINT fin_payment_batch_items_text_length_check CHECK (pg_catalog.char_length(COALESCE(failure_reason, '')) <= 500),
    CONSTRAINT fin_payment_batch_items_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR (pg_catalog.btrim(updated_by) <> '' AND pg_catalog.char_length(updated_by) <= 200)))
);

CREATE TABLE public.fin_payment_approvals (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    batch_id uuid NOT NULL,
    revision integer NOT NULL,
    approver_id text NOT NULL,
    decision text NOT NULL,
    reason text,
    items_hash text NOT NULL,
    decided_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fin_payment_approvals_pkey PRIMARY KEY (tenant_id, company_id, batch_id, revision, approver_id),
    CONSTRAINT fin_payment_approvals_batch_fkey FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES public.fin_payment_batches(tenant_id, company_id, id),
    CONSTRAINT fin_payment_approvals_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_payment_approvals_decision_check CHECK (decision = ANY (ARRAY['aprovado'::text, 'recusado'::text])),
    CONSTRAINT fin_payment_approvals_reason_check CHECK (((decision <> 'recusado'::text) OR (reason IS NOT NULL AND pg_catalog.btrim(reason) <> ''))
      AND pg_catalog.char_length(COALESCE(reason, '')) <= 500),
    CONSTRAINT fin_payment_approvals_hash_check CHECK (items_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fin_payment_approvals_revision_check CHECK (revision >= 1),
    CONSTRAINT fin_payment_approvals_author_check CHECK (pg_catalog.btrim(approver_id) <> '' AND pg_catalog.char_length(approver_id) <= 200)
);

-- A parcela só em UM item ativo (lote vivo; item que falhou ou foi cancelado sai do ativo).
CREATE UNIQUE INDEX fin_payment_batch_items_one_active_per_installment ON public.fin_payment_batch_items USING btree (tenant_id, company_id, installment_id) WHERE active;
CREATE INDEX fin_payment_batch_items_batch_idx ON public.fin_payment_batch_items USING btree (tenant_id, company_id, batch_id, line);
CREATE INDEX fin_payment_batches_scope_created_idx ON public.fin_payment_batches USING btree (tenant_id, company_id, created_at DESC);
CREATE INDEX fin_payment_batches_scope_status_idx ON public.fin_payment_batches USING btree (tenant_id, company_id, status, created_at DESC);
CREATE INDEX fin_approval_policies_scope_idx ON public.fin_approval_policies USING btree (tenant_id, company_id, active, min_cents);
CREATE INDEX fin_payment_approvals_batch_idx ON public.fin_payment_approvals USING btree (tenant_id, company_id, batch_id, revision);

-- 2. Guardas ------------------------------------------------------------------------------------------

-- Alçadas: faixas ativas da empresa não se sobrepõem; faixa não muda (desativa e cria outra).
-- SECURITY INVOKER: como dz23_app, só vê a empresa dele.
CREATE FUNCTION dz23_private.fin_approval_policy_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.min_cents IS DISTINCT FROM OLD.min_cents OR NEW.max_cents IS DISTINCT FROM OLD.max_cents
       OR NEW.required_approvals IS DISTINCT FROM OLD.required_approvals OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by OR (NEW.active AND NOT OLD.active) THEN
      RAISE EXCEPTION 'PAYMENT_APPROVAL_POLICY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PAYMENT_APPROVAL_POLICY_IMMUTABLE',
        DETAIL = 'A faixa de alçada não muda: desative e cadastre outra.';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  NEW.updated_at := NEW.created_at;
  IF NEW.active THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fin_approval_policies|' || NEW.tenant_id || '|' || NEW.company_id, 0));
    -- Consulta de tempo de execução (não é trava de migração): PERFORM/IF FOUND, como a 000700 e a 000900.
    PERFORM 1 FROM public.fin_approval_policies AS p
     WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.active AND p.id <> NEW.id
       AND p.min_cents <= COALESCE(NEW.max_cents, 9007199254740991)
       AND NEW.min_cents <= COALESCE(p.max_cents, 9007199254740991);
    IF FOUND THEN
      RAISE EXCEPTION 'PAYMENT_APPROVAL_POLICY_OVERLAP' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_APPROVAL_POLICY_OVERLAP',
        DETAIL = 'Faixas de alçada ativas não se sobrepõem.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_approval_policy_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_approval_policy_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_approval_policies_guard BEFORE INSERT OR UPDATE ON public.fin_approval_policies FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_approval_policy_guard();

-- Lote: número sequencial por empresa, retrato imutável, transições e a alçada conferidas pelo banco.
CREATE FUNCTION dz23_private.fin_payment_batch_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_required integer;
  v_approvals integer;
  v_items_changed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'rascunho' OR NEW.revision IS DISTINCT FROM 1 OR NEW.submitted_at IS NOT NULL OR NEW.approved_at IS NOT NULL
       OR NEW.sent_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NEW.provider IS NOT NULL
       OR NEW.attention_reason IS NOT NULL OR NEW.items_updated_by IS DISTINCT FROM NEW.created_by THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_STATUS_INVALID',
        DETAIL = 'O lote nasce rascunho, na revisão 1, montado por quem o criou.';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fin_payment_batches|' || NEW.tenant_id || '|' || NEW.company_id, 0));
    NEW.number := COALESCE((SELECT pg_catalog.max(b.number) FROM public.fin_payment_batches AS b
                             WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id), 0) + 1;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.number IS DISTINCT FROM OLD.number OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.provider IS NOT NULL AND NEW.provider IS DISTINCT FROM OLD.provider)
     OR (OLD.sent_at IS NOT NULL AND NEW.sent_at IS DISTINCT FROM OLD.sent_at) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PAYMENT_BATCH_IMMUTABLE',
      DETAIL = 'Conta, número, chave, autoria, parceiro e envio do lote não mudam.';
  END IF;

  v_items_changed := NEW.items_hash IS DISTINCT FROM OLD.items_hash OR NEW.total_cents IS DISTINCT FROM OLD.total_cents
    OR NEW.items_count IS DISTINCT FROM OLD.items_count OR NEW.scheduled_for IS DISTINCT FROM OLD.scheduled_for
    OR NEW.items_updated_by IS DISTINCT FROM OLD.items_updated_by;
  IF v_items_changed THEN
    -- Mudança de item: só antes do envio, sempre em nova revisão (as aprovações antigas deixam de valer).
    IF NOT (OLD.status = ANY (ARRAY['rascunho', 'aguardando_aprovacao', 'aprovado']))
       OR NOT (NEW.status = ANY (ARRAY['rascunho', 'aguardando_aprovacao']))
       OR NEW.revision IS DISTINCT FROM OLD.revision + 1 THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_ITEMS_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEMS_LOCKED',
        DETAIL = 'Itens só mudam antes do envio, numa revisão nova (as aprovações anteriores deixam de valer).';
    END IF;
  ELSIF NEW.revision IS DISTINCT FROM OLD.revision THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PAYMENT_BATCH_IMMUTABLE',
      DETAIL = 'A revisão só sobe com mudança de item.';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'rascunho' AND NEW.status = ANY (ARRAY['aguardando_aprovacao', 'cancelado']))
    OR (OLD.status = 'aguardando_aprovacao' AND NEW.status = ANY (ARRAY['aprovado', 'recusado', 'cancelado']))
    OR (OLD.status = 'aprovado' AND NEW.status = ANY (ARRAY['aguardando_aprovacao', 'enviado', 'cancelado']))
    OR (OLD.status = 'enviado' AND NEW.status = ANY (ARRAY['concluido', 'parcial', 'interrompido']))
    OR (OLD.status = 'interrompido' AND NEW.status = ANY (ARRAY['enviado', 'concluido', 'parcial']))
  ) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_STATUS_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_STATUS_TRANSITION',
      DETAIL = pg_catalog.format('O lote não passa de %s para %s.', OLD.status, NEW.status);
  END IF;

  -- A exigência gravada nunca é menor que a da faixa do total (sem faixa: até R$ 5.000,00 → 1; acima → 2;
  -- buraco entre faixas → a maior exigência, nunca menos de 2).
  IF NEW.status = 'aguardando_aprovacao' AND (NEW.status IS DISTINCT FROM OLD.status OR v_items_changed OR NEW.required_approvals IS DISTINCT FROM OLD.required_approvals) THEN
    PERFORM 1 FROM public.fin_approval_policies AS p WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.active;
    IF FOUND THEN
      SELECT p.required_approvals INTO v_required
        FROM public.fin_approval_policies AS p
       WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.active
         AND NEW.total_cents >= p.min_cents AND (p.max_cents IS NULL OR NEW.total_cents <= p.max_cents)
       LIMIT 1;
      IF v_required IS NULL THEN
        SELECT GREATEST(2, pg_catalog.max(p.required_approvals)) INTO v_required
          FROM public.fin_approval_policies AS p
         WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.active;
      END IF;
    ELSE
      v_required := CASE WHEN NEW.total_cents <= 500000 THEN 1 ELSE 2 END;
    END IF;
    IF NEW.required_approvals < v_required THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_REQUIRED_APPROVALS' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_REQUIRED_APPROVALS',
        DETAIL = pg_catalog.format('A alçada deste total exige %s aprovações.', v_required);
    END IF;
  END IF;

  -- Aprovado e enviado só com as aprovações da revisão e do hash atuais, de quem não montou o lote.
  IF (NEW.status = 'aprovado' AND OLD.status IS DISTINCT FROM 'aprovado') OR (NEW.status = 'enviado' AND OLD.status = 'aprovado') THEN
    PERFORM 1 FROM public.fin_payment_approvals AS a
     WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.batch_id = NEW.id
       AND a.revision = NEW.revision AND a.decision = 'recusado';
    IF FOUND THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_APPROVALS_MISSING' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_APPROVALS_MISSING',
        DETAIL = 'O lote foi recusado nesta revisão.';
    END IF;
    SELECT pg_catalog.count(*) INTO v_approvals
      FROM public.fin_payment_approvals AS a
     WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.batch_id = NEW.id
       AND a.revision = NEW.revision AND a.items_hash = NEW.items_hash AND a.decision = 'aprovado'
       AND a.approver_id <> NEW.created_by AND a.approver_id <> NEW.items_updated_by;
    IF v_approvals < NEW.required_approvals THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_APPROVALS_MISSING' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_APPROVALS_MISSING',
        DETAIL = pg_catalog.format('Faltam aprovações: %s de %s.', v_approvals, NEW.required_approvals);
    END IF;
  END IF;
  IF NEW.status = 'recusado' AND OLD.status IS DISTINCT FROM 'recusado'
     AND NOT EXISTS (SELECT 1 FROM public.fin_payment_approvals AS a
                      WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.batch_id = NEW.id
                        AND a.revision = NEW.revision AND a.decision = 'recusado') THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_STATUS_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_STATUS_TRANSITION',
      DETAIL = 'Lote recusado só com a decisão de recusa registrada.';
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_payment_batch_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_payment_batch_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_payment_batches_guard BEFORE INSERT OR UPDATE ON public.fin_payment_batches FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_payment_batch_guard();

-- Item: nasce pendente em lote antes do envio, de parcela a pagar em aberto; só vai ao parceiro com o
-- lote enviado; transições conferidas; id do parceiro e baixa gravados uma vez.
CREATE FUNCTION dz23_private.fin_payment_batch_item_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_batch_status text;
  v_direction text;
  v_installment_status text;
BEGIN
  SELECT b.status INTO v_batch_status FROM public.fin_payment_batches AS b
   WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id AND b.id = NEW.batch_id;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pendente' OR NOT NEW.active OR NEW.provider IS NOT NULL OR NEW.provider_payment_id IS NOT NULL
       OR NEW.attempted_at IS NOT NULL OR NEW.settlement_id IS NOT NULL OR NEW.failure_reason IS NOT NULL THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_ITEM_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEM_TRANSITION',
        DETAIL = 'O item nasce pendente e ativo, sem dados do parceiro.';
    END IF;
    IF v_batch_status IS NULL OR NOT (v_batch_status = ANY (ARRAY['rascunho', 'aguardando_aprovacao', 'aprovado'])) THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_ITEMS_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEMS_LOCKED',
        DETAIL = 'Itens só entram no lote antes do envio.';
    END IF;
    SELECT d.direction, i.status INTO v_direction, v_installment_status
      FROM public.fin_installments AS i
      JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.installment_id;
    IF v_direction IS DISTINCT FROM 'pagar' OR NOT (v_installment_status = ANY (ARRAY['aberta', 'parcial'])) THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE',
        DETAIL = 'Só parcela a pagar em aberto entra no lote.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.batch_id IS DISTINCT FROM OLD.batch_id OR NEW.line IS DISTINCT FROM OLD.line OR NEW.installment_id IS DISTINCT FROM OLD.installment_id
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents OR NEW.method IS DISTINCT FROM OLD.method OR NEW.target IS DISTINCT FROM OLD.target
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (NEW.active AND NOT OLD.active)
     OR (OLD.provider IS NOT NULL AND NEW.provider IS DISTINCT FROM OLD.provider)
     OR (OLD.provider_payment_id IS NOT NULL AND NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id)
     OR (OLD.settlement_id IS NOT NULL AND NEW.settlement_id IS DISTINCT FROM OLD.settlement_id) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_ITEM_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PAYMENT_BATCH_ITEM_IMMUTABLE',
      DETAIL = 'O item não muda: parcela, valor, forma e alvo ficam; o id do parceiro e a baixa são gravados uma vez.';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status OR NEW.attempted_at IS DISTINCT FROM OLD.attempted_at THEN
    IF NOT (
         (OLD.status = 'pendente' AND NEW.status = ANY (ARRAY['enviando', 'cancelado', 'falhou']))
      OR (OLD.status = 'enviando' AND NEW.status = ANY (ARRAY['enviando', 'agendado', 'pago', 'falhou', 'verificar']))
      OR (OLD.status = 'agendado' AND NEW.status = ANY (ARRAY['pago', 'falhou', 'verificar']))
      OR (OLD.status = 'verificar' AND NEW.status = ANY (ARRAY['pago', 'falhou']))
    ) THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_ITEM_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEM_TRANSITION',
        DETAIL = pg_catalog.format('O item não passa de %s para %s.', OLD.status, NEW.status);
    END IF;
    -- Ao parceiro (enviando) só com o lote enviado — que só chega lá com as aprovações da alçada.
    IF NEW.status = 'enviando' AND NOT (v_batch_status = 'enviado') THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_NOT_SENT' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_NOT_SENT',
        DETAIL = 'O item só vai ao parceiro com o lote aprovado e enviado.';
    END IF;
  END IF;
  IF NEW.status = 'cancelado' AND OLD.status IS DISTINCT FROM 'cancelado'
     AND NOT (v_batch_status = ANY (ARRAY['rascunho', 'aguardando_aprovacao', 'aprovado', 'recusado', 'cancelado'])) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_ITEMS_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEMS_LOCKED',
      DETAIL = 'Depois do envio o item não é cancelado aqui.';
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_payment_batch_item_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_payment_batch_item_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_payment_batch_items_guard BEFORE INSERT OR UPDATE ON public.fin_payment_batch_items FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_payment_batch_item_guard();

-- Aprovação: só para a revisão e o hash atuais, com o lote aguardando; quem montou não aprova.
CREATE FUNCTION dz23_private.fin_payment_approval_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_batch record;
BEGIN
  SELECT b.status, b.revision, b.items_hash, b.created_by, b.items_updated_by INTO v_batch
    FROM public.fin_payment_batches AS b
   WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id AND b.id = NEW.batch_id;
  IF NOT FOUND OR v_batch.status IS DISTINCT FROM 'aguardando_aprovacao'
     OR NEW.revision IS DISTINCT FROM v_batch.revision OR NEW.items_hash IS DISTINCT FROM v_batch.items_hash THEN
    RAISE EXCEPTION 'PAYMENT_APPROVAL_STALE' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_APPROVAL_STALE',
      DETAIL = 'A aprovação vale só para o lote aguardando aprovação, na revisão e com os itens atuais.';
  END IF;
  IF NEW.approver_id = v_batch.created_by OR NEW.approver_id = v_batch.items_updated_by THEN
    RAISE EXCEPTION 'PAYMENT_APPROVER_IS_CREATOR' USING ERRCODE = '42501', HINT = 'DZ23_PAYMENT_APPROVER_IS_CREATOR',
      DETAIL = 'Quem montou ou alterou o lote não aprova.';
  END IF;
  NEW.decided_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_payment_approval_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_payment_approval_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_payment_approvals_guard BEFORE INSERT ON public.fin_payment_approvals FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_payment_approval_guard();

-- Aprovações: só inserção, para todos (inclusive o dono da tabela).
CREATE FUNCTION dz23_private.fin_payment_approvals_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  RAISE EXCEPTION 'PAYMENT_APPROVAL_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PAYMENT_APPROVAL_APPEND_ONLY',
    DETAIL = 'Decisão de aprovação não muda nem é apagada.';
END;
$guard$;
ALTER FUNCTION dz23_private.fin_payment_approvals_append_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_payment_approvals_append_only() FROM PUBLIC;
CREATE TRIGGER trg_fin_payment_approvals_append_only BEFORE UPDATE OR DELETE ON public.fin_payment_approvals FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_payment_approvals_append_only();
CREATE TRIGGER trg_fin_payment_approvals_no_truncate BEFORE TRUNCATE ON public.fin_payment_approvals FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_payment_approvals_append_only();

-- 3. Empresa do pagamento pelo id do parceiro (webhook da E5, sem sessão) ------------------------------

CREATE FUNCTION dz23_private.find_batch_payment_owner(p_provider text, p_provider_payment_id text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $owner$
BEGIN
  IF p_provider IS NULL OR p_provider_payment_id IS NULL OR NOT (p_provider ~ '^parceiro_[a-z0-9_]{1,40}$')
     OR pg_catalog.char_length(p_provider_payment_id) NOT BETWEEN 1 AND 255 THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT i.tenant_id, i.company_id
      FROM public.fin_payment_batch_items AS i
     WHERE i.provider = p_provider AND i.provider_payment_id = p_provider_payment_id
     LIMIT 1;
END;
$owner$;
ALTER FUNCTION dz23_private.find_batch_payment_owner(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.find_batch_payment_owner(text, text) FROM PUBLIC;

-- 4. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_approval_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_approval_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_approval_policies_app_select ON public.fin_approval_policies FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_approval_policies_app_insert ON public.fin_approval_policies FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_approval_policies_app_update ON public.fin_approval_policies FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_approval_policies_migrator ON public.fin_approval_policies TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_payment_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_payment_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_payment_batches_app_select ON public.fin_payment_batches FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_payment_batches_app_insert ON public.fin_payment_batches FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_payment_batches_app_update ON public.fin_payment_batches FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_payment_batches_migrator ON public.fin_payment_batches TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_payment_batch_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_payment_batch_items FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_payment_batch_items_app_select ON public.fin_payment_batch_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_payment_batch_items_app_insert ON public.fin_payment_batch_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_payment_batch_items_app_update ON public.fin_payment_batch_items FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_payment_batch_items_migrator ON public.fin_payment_batch_items TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_payment_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_payment_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_payment_approvals_app_select ON public.fin_payment_approvals FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_payment_approvals_app_insert ON public.fin_payment_approvals FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_payment_approvals_migrator ON public.fin_payment_approvals TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.fin_approval_policies FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_payment_batches FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_payment_batch_items FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_payment_approvals FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_approval_policies, public.fin_payment_batches, public.fin_payment_batch_items, public.fin_payment_approvals
  FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_approval_policies TO dz23_app;
GRANT UPDATE (active, updated_at, updated_by) ON TABLE public.fin_approval_policies TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_payment_batches TO dz23_app;
GRANT UPDATE (status, description, scheduled_for, total_cents, items_count, items_hash, revision, required_approvals, provider, items_updated_by,
              attention_reason, submitted_at, submitted_by, approved_at, sent_at, sent_by, finished_at, cancelled_at, cancelled_by, cancel_reason,
              updated_at, updated_by) ON TABLE public.fin_payment_batches TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_payment_batch_items TO dz23_app;
GRANT UPDATE (status, active, provider, provider_payment_id, failure_reason, attempted_at, settlement_id, updated_at, updated_by)
  ON TABLE public.fin_payment_batch_items TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_payment_approvals TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.find_batch_payment_owner(text, text) TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3e8_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
  v_function regprocedure;
  v_updatable text[];
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_approval_policies', 'fin_payment_batches', 'fin_payment_batch_items', 'fin_payment_approvals'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_LOTES_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE WHEN v_table = 'fin_payment_approvals'
      THEN ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator']
      ELSE ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_LOTES_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, pg_catalog.format('public.%I', v_table), 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, pg_catalog.format('public.%I', v_table), 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_LOTES_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', pg_catalog.format('public.%I', v_table), 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', pg_catalog.format('public.%I', v_table), 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_LOTES_APP_ACCESS_MISSING:%', v_table;
    END IF;
    v_updatable := CASE v_table
      WHEN 'fin_approval_policies' THEN ARRAY['active', 'updated_at', 'updated_by']
      WHEN 'fin_payment_batches' THEN ARRAY['status', 'description', 'scheduled_for', 'total_cents', 'items_count', 'items_hash', 'revision', 'required_approvals',
        'provider', 'items_updated_by', 'attention_reason', 'submitted_at', 'submitted_by', 'approved_at', 'sent_at', 'sent_by', 'finished_at', 'cancelled_at',
        'cancelled_by', 'cancel_reason', 'updated_at', 'updated_by']
      WHEN 'fin_payment_batch_items' THEN ARRAY['status', 'active', 'provider', 'provider_payment_id', 'failure_reason', 'attempted_at', 'settlement_id',
        'updated_at', 'updated_by']
      ELSE ARRAY[]::text[] END;
    SELECT a.attname INTO v_column
      FROM pg_catalog.pg_attribute AS a
     WHERE a.attrelid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT (a.attname = ANY (v_updatable))
       AND pg_catalog.has_column_privilege('dz23_app', pg_catalog.format('public.%I', v_table), a.attname, 'UPDATE')
     LIMIT 1;
    IF v_column IS NOT NULL THEN
      RAISE EXCEPTION 'DZ23_F3_LOTES_PRIVILEGE:dz23_app:%.%', v_table, v_column;
    END IF;
  END LOOP;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.fin_payment_approvals', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_PRIVILEGE:dz23_app:fin_payment_approvals';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND t.tgname = ANY (ARRAY['trg_fin_approval_policies_guard', 'trg_fin_payment_batches_guard', 'trg_fin_payment_batch_items_guard',
                                   'trg_fin_payment_approvals_guard', 'trg_fin_payment_approvals_append_only', 'trg_fin_payment_approvals_no_truncate'])
         AND t.tgrelid = ANY (ARRAY['public.fin_approval_policies'::pg_catalog.regclass, 'public.fin_payment_batches'::pg_catalog.regclass,
                                    'public.fin_payment_batch_items'::pg_catalog.regclass, 'public.fin_payment_approvals'::pg_catalog.regclass])) <> 6 THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_index AS i
                  WHERE i.indexrelid = 'public.fin_payment_batch_items_one_active_per_installment'::pg_catalog.regclass AND i.indisunique AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_ACTIVE_INDEX_MISSING';
  END IF;

  -- Guardas: dono dz23_migrator, search_path fixo, SECURITY INVOKER, nada para PUBLIC nem para o app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_approval_policy_guard()'::pg_catalog.regprocedure, 'dz23_private.fin_payment_batch_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.fin_payment_batch_item_guard()'::pg_catalog.regprocedure, 'dz23_private.fin_payment_approval_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.fin_payment_approvals_append_only()'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_LOTES_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl WHERE p.oid = v_function AND acl.grantee = v_app) THEN
      RAISE EXCEPTION 'DZ23_F3_LOTES_FUNCTION_APP:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = v_function AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_LOTES_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
  -- Dono do pagamento: SECURITY DEFINER, dono dz23_migrator, search_path fixo, EXECUTE só para o app.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.find_batch_payment_owner(text, text)'::pg_catalog.regprocedure AND p.proowner = v_migrator AND p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_FUNCTION_UNSAFE:dz23_private.find_batch_payment_owner(text, text)';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
              WHERE p.oid = 'dz23_private.find_batch_payment_owner(text, text)'::pg_catalog.regprocedure
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_FUNCTION_PUBLIC:dz23_private.find_batch_payment_owner(text, text)';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.find_batch_payment_owner(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_APP_ACCESS_MISSING:find_batch_payment_owner';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'dz23_private.find_batch_payment_owner(text, text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F3_LOTES_FUNCTION_ROLE:%', v_role;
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
    RAISE EXCEPTION 'DZ23_F3_LOTES_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3e8_check$;

SET LOCAL search_path TO DEFAULT;
