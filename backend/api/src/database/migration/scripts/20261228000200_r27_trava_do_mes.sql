-- R27 DIN-1 (REQ-F8-140, parte financeira; B7 do adendo; R-DIN-04): trava do mês no financeiro.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado e não muda nenhum valor gravado: sem mês
-- fechado, tudo continua como antes.
--
-- 1. fin_period_locks: "fechado até" de cada empresa (último dia de um mês já terminado no fuso dela). Só muda pelo registro do passo 2.
-- 2. fin_period_lock_events, SÓ INSERÇÃO: fechar e reabrir, com autor, motivo (obrigatório para reabrir) e de/para. O gatilho confere o
--    pedido e muda a trava na mesma gravação.
-- 3. fin_late_facts: o fato que chegou depois do fechamento (Pix, extrato, nota) fica como pendência, com valor e responsável.
-- 4. Gatilhos: com data até "fechado até", o banco recusa movimento no razão, baixa, transferência, título, rateio, saldo de abertura e
--    o razão do caixa da loja. Situação do título, vencimento, responsável, texto e a redação da LGPD continuam livres.
--
-- Fechar espera quem está gravando: quem grava pega uma trava de transação COMPARTILHADA da empresa e só então lê "fechado até"; fechar
-- e reabrir pegam a EXCLUSIVA (até 5 s). Depende de READ COMMITTED, o nível de todas as gravações do sistema.
-- Reversão manual: scripts/down/20261228000200_r27_trava_do_mes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27din1_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['public.companies', 'public.fin_ledger_entries', 'public.fin_settlements', 'public.fin_transfers', 'public.fin_documents',
                                'public.fin_allocations', 'public.fin_installments', 'public.fin_bank_accounts', 'public.pos_finance_ledger_entries'] LOOP
    IF pg_catalog.to_regclass(v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.fin_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_DEPENDENCY_MISSING:%', 'dz23_private.fin_reject_mutation()';
  END IF;
END
$r27din1_role$;

-- 1. Fechado até ---------------------------------------------------------------------------------------------------------
CREATE TABLE public.fin_period_locks (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    closed_through date,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT fin_period_locks_pkey PRIMARY KEY (tenant_id, company_id),
    CONSTRAINT fin_period_locks_scope_check CHECK (char_length(tenant_id) BETWEEN 1 AND 200 AND char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_period_locks_month_end_check CHECK (closed_through IS NULL OR EXTRACT(day FROM (closed_through + 1)) = 1)
);

-- 2. Histórico de fechar e reabrir ----------------------------------------------------------------------------------------
CREATE TABLE public.fin_period_lock_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    action text NOT NULL,
    from_through date,
    to_through date,
    reason text,
    preview_hash text NOT NULL,
    idempotency_key text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    seq bigint GENERATED ALWAYS AS IDENTITY,
    CONSTRAINT fin_period_lock_events_pkey PRIMARY KEY (id),
    CONSTRAINT fin_period_lock_events_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT fin_period_lock_events_scope_check CHECK (char_length(tenant_id) BETWEEN 1 AND 200 AND char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_period_lock_events_action_check CHECK (action = ANY (ARRAY['fechar'::text, 'reabrir'::text])),
    CONSTRAINT fin_period_lock_events_reason_check CHECK ((action = 'fechar' OR reason IS NOT NULL) AND (reason IS NULL OR (btrim(reason) <> '' AND char_length(reason) <= 500))),
    CONSTRAINT fin_period_lock_events_text_check CHECK (preview_hash ~ '^[0-9a-f]{64}$' AND char_length(idempotency_key) BETWEEN 8 AND 200
      AND btrim(created_by) <> '' AND char_length(created_by) <= 200)
);
CREATE INDEX fin_period_lock_events_scope_idx ON public.fin_period_lock_events (tenant_id, company_id, seq DESC);

-- 3. Fato que chegou depois do fechamento ---------------------------------------------------------------------------------
CREATE TABLE public.fin_late_facts (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    source text NOT NULL,
    subject_kind text NOT NULL,
    subject_id uuid NOT NULL,
    document_id uuid,
    fact_date date NOT NULL,
    posted_on date,
    direction text,
    amount_cents bigint NOT NULL,
    owner_id text NOT NULL,
    status text DEFAULT 'aberta'::text NOT NULL,
    resolved_by text,
    resolved_at timestamp with time zone,
    resolution_note text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fin_late_facts_pkey PRIMARY KEY (id),
    CONSTRAINT fin_late_facts_subject_key UNIQUE (tenant_id, company_id, kind, subject_kind, subject_id),
    CONSTRAINT fin_late_facts_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT fin_late_facts_scope_check CHECK (char_length(tenant_id) BETWEEN 1 AND 200 AND char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_late_facts_kind_check CHECK (kind = ANY (ARRAY['fato_atrasado'::text])),
    CONSTRAINT fin_late_facts_subject_kind_check CHECK (subject_kind = ANY (ARRAY['titulo'::text, 'baixa'::text, 'transferencia'::text, 'linha_extrato'::text])),
    CONSTRAINT fin_late_facts_direction_check CHECK (direction IS NULL OR direction = ANY (ARRAY['receber'::text, 'pagar'::text])),
    CONSTRAINT fin_late_facts_amount_check CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_late_facts_status_check CHECK (status = ANY (ARRAY['aberta'::text, 'resolvida'::text])),
    CONSTRAINT fin_late_facts_resolved_check CHECK ((status = 'aberta') = (resolved_by IS NULL) AND (status = 'aberta') = (resolved_at IS NULL)
      AND (status = 'aberta') = (resolution_note IS NULL)),
    CONSTRAINT fin_late_facts_text_check CHECK (btrim(source) <> '' AND char_length(source) <= 40 AND btrim(owner_id) <> '' AND char_length(owner_id) <= 200
      AND btrim(created_by) <> '' AND char_length(created_by) <= 200 AND char_length(COALESCE(resolved_by, '')) <= 200
      AND (resolution_note IS NULL OR (btrim(resolution_note) <> '' AND char_length(resolution_note) <= 500)))
);
CREATE INDEX fin_late_facts_scope_status_idx ON public.fin_late_facts (tenant_id, company_id, status, created_at DESC, id);
CREATE INDEX fin_late_facts_document_idx ON public.fin_late_facts (tenant_id, company_id, document_id) WHERE document_id IS NOT NULL;

COMMENT ON TABLE public.fin_period_locks IS 'R27 DIN-1: até que dia o financeiro da empresa está fechado; nulo = nada fechado. Só muda por fin_period_lock_events.';
COMMENT ON TABLE public.fin_period_lock_events IS 'R27 DIN-1: histórico de fechar e reabrir o mês. Só inserção.';
COMMENT ON TABLE public.fin_late_facts IS 'R27 DIN-1: fato com data em mês fechado, à espera de conferência; posted_on nulo = ainda não lançado.';

-- 4. Funções ------------------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.fin_period_lock_key(p_tenant_id text, p_company_id text) RETURNS bigint
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$ SELECT pg_catalog.hashtextextended('dz23:fin-period:v1:' || p_tenant_id || ':' || p_company_id, 0) $$;

-- Quem grava: trava compartilhada até o fim da transação e, só depois dela, a leitura (foto nova do banco).
CREATE FUNCTION dz23_private.fin_period_closed_through(p_tenant_id text, p_company_id text) RETURNS date
    LANGUAGE plpgsql VOLATILE
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_closed date;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(dz23_private.fin_period_lock_key(p_tenant_id, p_company_id));
  SELECT l.closed_through INTO v_closed FROM public.fin_period_locks AS l WHERE l.tenant_id = p_tenant_id AND l.company_id = p_company_id;
  RETURN v_closed;
END
$$;

-- Fechar e reabrir: espera quem está gravando terminar (até 5 s).
CREATE FUNCTION dz23_private.fin_period_lock_exclusive(p_tenant_id text, p_company_id text) RETURNS void
    LANGUAGE plpgsql VOLATILE
    SET search_path TO 'pg_catalog'
    SET lock_timeout TO '5s'
    AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(dz23_private.fin_period_lock_key(p_tenant_id, p_company_id));
END
$$;

CREATE FUNCTION dz23_private.fin_period_refuse(p_date date, p_closed date) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF p_closed IS NOT NULL AND p_date <= p_closed THEN
    RAISE EXCEPTION 'FINANCE_PERIOD_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_PERIOD_CLOSED',
      DETAIL = pg_catalog.format('O financeiro está fechado até %s. Use uma data depois desse dia ou reabra o mês em Configurações do financeiro.',
                                 pg_catalog.to_char(p_closed, 'DD/MM/YYYY'));
  END IF;
END
$$;

-- Razão, baixa e transferência (a coluna da data vem no argumento do gatilho). Alterar e apagar já são recusados nessas tabelas.
CREATE FUNCTION dz23_private.fin_period_movement_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  PERFORM dz23_private.fin_period_refuse((pg_catalog.to_jsonb(NEW) ->> TG_ARGV[0])::date, dz23_private.fin_period_closed_through(NEW.tenant_id, NEW.company_id));
  RETURN NEW;
END
$$;

CREATE FUNCTION dz23_private.fin_period_document_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_closed date;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.competence_date IS NOT DISTINCT FROM OLD.competence_date AND NEW.total_cents IS NOT DISTINCT FROM OLD.total_cents THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    v_closed := dz23_private.fin_period_closed_through(OLD.tenant_id, OLD.company_id);
    PERFORM dz23_private.fin_period_refuse(OLD.competence_date, v_closed);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_closed := dz23_private.fin_period_closed_through(NEW.tenant_id, NEW.company_id);
    PERFORM dz23_private.fin_period_refuse(NEW.competence_date, v_closed);
    RETURN NEW;
  END IF;
  RETURN OLD;
END
$$;

-- Rateio (qualquer gravação) e parcela (apagar): valem pela competência do título.
CREATE FUNCTION dz23_private.fin_period_document_part_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_competence date;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT d.competence_date INTO v_competence FROM public.fin_documents AS d
     WHERE d.tenant_id = OLD.tenant_id AND d.company_id = OLD.company_id AND d.id = OLD.document_id;
    PERFORM dz23_private.fin_period_refuse(v_competence, dz23_private.fin_period_closed_through(OLD.tenant_id, OLD.company_id));
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  SELECT d.competence_date INTO v_competence FROM public.fin_documents AS d
   WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.document_id;
  PERFORM dz23_private.fin_period_refuse(v_competence, dz23_private.fin_period_closed_through(NEW.tenant_id, NEW.company_id));
  RETURN NEW;
END
$$;

-- Saldo de abertura: só pesa quando há saldo; conta zerada pode ser criada e ajustada.
CREATE FUNCTION dz23_private.fin_period_bank_account_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.opening_date IS NOT DISTINCT FROM OLD.opening_date AND NEW.opening_balance_cents IS NOT DISTINCT FROM OLD.opening_balance_cents THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    IF OLD.opening_balance_cents <> 0 THEN
      PERFORM dz23_private.fin_period_refuse(OLD.opening_date, dz23_private.fin_period_closed_through(OLD.tenant_id, OLD.company_id));
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.opening_balance_cents <> 0 THEN
    PERFORM dz23_private.fin_period_refuse(NEW.opening_date, dz23_private.fin_period_closed_through(NEW.tenant_id, NEW.company_id));
  END IF;
  RETURN NEW;
END
$$;

-- Razão do caixa da loja: a data é o dia da gravação no fuso da empresa. Marcar como estornado ou ligar ao título continua livre.
CREATE FUNCTION dz23_private.fin_period_pos_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_free constant text[] := ARRAY['status', 'fin_installment_id', 'workspace_record_id', 'created_by'];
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

-- Fechar e reabrir. SECURITY DEFINER é indispensável: o aplicativo não grava em fin_period_locks; a trava só muda com registro no histórico.
CREATE FUNCTION dz23_private.fin_period_lock_event_apply() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_closed date;
  v_zone text;
BEGIN
  PERFORM dz23_private.fin_period_lock_exclusive(NEW.tenant_id, NEW.company_id);
  SELECT c.timezone INTO v_zone FROM public.companies AS c WHERE c.tenant_id = NEW.tenant_id AND c.id::text = NEW.company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCE_PERIOD_SCOPE_MISMATCH' USING ERRCODE = '42501';
  END IF;
  SELECT l.closed_through INTO v_closed FROM public.fin_period_locks AS l WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id;
  IF NEW.from_through IS DISTINCT FROM v_closed THEN
    RAISE EXCEPTION 'FINANCE_PERIOD_CHANGED' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_PERIOD_CHANGED';
  END IF;
  IF NEW.to_through IS NOT NULL AND EXTRACT(day FROM (NEW.to_through + 1)) <> 1 THEN
    RAISE EXCEPTION 'FINANCE_PERIOD_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_PERIOD_INVALID';
  END IF;
  IF NEW.action = 'fechar' THEN
    IF NEW.to_through IS NULL OR (v_closed IS NOT NULL AND NEW.to_through <= v_closed)
       OR NEW.to_through >= pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE v_zone)::date THEN
      RAISE EXCEPTION 'FINANCE_PERIOD_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_PERIOD_INVALID';
    END IF;
  ELSIF v_closed IS NULL OR (NEW.to_through IS NOT NULL AND NEW.to_through >= v_closed) THEN
    RAISE EXCEPTION 'FINANCE_PERIOD_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_PERIOD_INVALID';
  END IF;
  NEW.created_at := pg_catalog.now();
  INSERT INTO public.fin_period_locks AS l (tenant_id, company_id, closed_through, updated_at, updated_by)
  VALUES (NEW.tenant_id, NEW.company_id, NEW.to_through, pg_catalog.now(), NEW.created_by)
  ON CONFLICT (tenant_id, company_id) DO UPDATE SET closed_through = EXCLUDED.closed_through, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by;
  RETURN NEW;
END
$$;

-- Pendência: só passa de aberta para resolvida, uma vez, com quem e por quê; o fato não muda e não se apaga.
CREATE FUNCTION dz23_private.fin_late_fact_guard() RETURNS trigger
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

DO $r27din1_functions$
DECLARE
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['fin_period_lock_key(text, text)', 'fin_period_closed_through(text, text)', 'fin_period_lock_exclusive(text, text)',
    'fin_period_refuse(date, date)', 'fin_period_movement_guard()', 'fin_period_document_guard()', 'fin_period_document_part_guard()',
    'fin_period_bank_account_guard()', 'fin_period_pos_guard()', 'fin_period_lock_event_apply()', 'fin_late_fact_guard()'] LOOP
    EXECUTE 'ALTER FUNCTION dz23_private.' || v_function || ' OWNER TO dz23_migrator';
    EXECUTE 'REVOKE ALL ON FUNCTION dz23_private.' || v_function || ' FROM PUBLIC';
  END LOOP;
  -- Os gatilhos rodam como quem grava: o aplicativo precisa executar estas quatro.
  FOREACH v_function IN ARRAY ARRAY['fin_period_lock_key(text, text)', 'fin_period_closed_through(text, text)', 'fin_period_lock_exclusive(text, text)',
    'fin_period_refuse(date, date)'] LOOP
    EXECUTE 'GRANT EXECUTE ON FUNCTION dz23_private.' || v_function || ' TO dz23_app';
  END LOOP;
END
$r27din1_functions$;

-- 5. Gatilhos -----------------------------------------------------------------------------------------------------------
CREATE TRIGGER trg_fin_ledger_entries_period BEFORE INSERT ON public.fin_ledger_entries
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_movement_guard('entry_date');
CREATE TRIGGER trg_fin_settlements_period BEFORE INSERT ON public.fin_settlements
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_movement_guard('paid_on');
CREATE TRIGGER trg_fin_transfers_period BEFORE INSERT ON public.fin_transfers
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_movement_guard('transfer_date');
CREATE TRIGGER trg_fin_documents_period BEFORE INSERT OR UPDATE OR DELETE ON public.fin_documents
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_document_guard();
CREATE TRIGGER trg_fin_allocations_period BEFORE INSERT OR UPDATE OR DELETE ON public.fin_allocations
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_document_part_guard();
CREATE TRIGGER trg_fin_installments_period BEFORE DELETE ON public.fin_installments
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_document_part_guard();
CREATE TRIGGER trg_fin_bank_accounts_period BEFORE INSERT OR UPDATE OR DELETE ON public.fin_bank_accounts
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_bank_account_guard();
CREATE TRIGGER trg_pos_finance_ledger_entries_period BEFORE INSERT OR UPDATE OR DELETE ON public.pos_finance_ledger_entries
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_pos_guard();
CREATE TRIGGER trg_fin_period_lock_events_apply BEFORE INSERT ON public.fin_period_lock_events
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_period_lock_event_apply();
CREATE TRIGGER trg_fin_period_lock_events_append_only BEFORE DELETE OR UPDATE ON public.fin_period_lock_events
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_late_facts_guard BEFORE DELETE OR UPDATE ON public.fin_late_facts
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_late_fact_guard();

-- 6. Isolamento e privilégios --------------------------------------------------------------------------------------------
DO $r27din1_rls$
DECLARE
  v_table text;
  v_scope constant text := 'tenant_id = current_setting(''dz23.tenant_id''::text, true) AND company_id = current_setting(''dz23.company_id''::text, true)';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_period_locks', 'fin_period_lock_events', 'fin_late_facts'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I OWNER TO dz23_migrator', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_scope);
    IF v_table <> 'fin_period_locks' THEN
      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_scope);
    END IF;
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
  EXECUTE pg_catalog.format('CREATE POLICY fin_late_facts_app_update ON public.fin_late_facts FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_scope, v_scope);
END
$r27din1_rls$;
GRANT INSERT ON TABLE public.fin_period_lock_events TO dz23_app;
GRANT INSERT ON TABLE public.fin_late_facts TO dz23_app;
GRANT UPDATE (status, resolved_by, resolved_at, resolution_note) ON TABLE public.fin_late_facts TO dz23_app;

-- 7. Conferência --------------------------------------------------------------------------------------------------------
DO $r27din1_check$
DECLARE
  v_name text;
  v_role text;
  v_privilege text;
  v_table pg_catalog.regclass;
  v_pair text[];
  v_expected boolean;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['fin_period_locks', 'fin_period_lock_events', 'fin_late_facts'] LOOP
    v_table := ('public.' || v_name)::pg_catalog.regclass;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_CHECK:%', 'RLS de ' || v_name;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = v_table)
       <> (CASE v_name WHEN 'fin_period_locks' THEN 2 WHEN 'fin_period_lock_events' THEN 3 ELSE 4 END) THEN
      RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_CHECK:%', 'políticas de ' || v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        v_expected := v_role = 'dz23_app' AND (v_privilege = 'SELECT' OR (v_privilege = 'INSERT' AND v_name <> 'fin_period_locks'));
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) IS DISTINCT FROM v_expected THEN
          RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_CHECK:%', pg_catalog.format('privilégio %s de %s em %s', v_privilege, v_role, v_name);
        END IF;
      END LOOP;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c, pg_catalog.aclexplode(c.relacl) AS acl WHERE c.oid = v_table AND acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_CHECK:%', 'PUBLIC em ' || v_name;
    END IF;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_late_facts', 'amount_cents', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_late_facts', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_CHECK:%', 'colunas de fin_late_facts';
  END IF;

  FOREACH v_pair SLICE 1 IN ARRAY ARRAY[
    ['fin_ledger_entries', 'trg_fin_ledger_entries_period', 'fin_period_movement_guard'],
    ['fin_settlements', 'trg_fin_settlements_period', 'fin_period_movement_guard'],
    ['fin_transfers', 'trg_fin_transfers_period', 'fin_period_movement_guard'],
    ['fin_documents', 'trg_fin_documents_period', 'fin_period_document_guard'],
    ['fin_allocations', 'trg_fin_allocations_period', 'fin_period_document_part_guard'],
    ['fin_installments', 'trg_fin_installments_period', 'fin_period_document_part_guard'],
    ['fin_bank_accounts', 'trg_fin_bank_accounts_period', 'fin_period_bank_account_guard'],
    ['pos_finance_ledger_entries', 'trg_pos_finance_ledger_entries_period', 'fin_period_pos_guard'],
    ['fin_period_lock_events', 'trg_fin_period_lock_events_apply', 'fin_period_lock_event_apply'],
    ['fin_period_lock_events', 'trg_fin_period_lock_events_append_only', 'fin_reject_mutation'],
    ['fin_late_facts', 'trg_fin_late_facts_guard', 'fin_late_fact_guard']] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = ('public.' || v_pair[1])::pg_catalog.regclass AND t.tgname = v_pair[2] AND NOT t.tgisinternal AND t.tgenabled = 'O'
                      AND t.tgfoid = ('dz23_private.' || v_pair[3] || '()')::pg_catalog.regprocedure) THEN
      RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_CHECK:%', 'gatilho ' || v_pair[2];
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
       WHERE p.pronamespace = 'dz23_private'::pg_catalog.regnamespace AND (p.proname LIKE 'fin\_period\_%' OR p.proname = 'fin_late_fact_guard')
         AND p.proowner = 'dz23_migrator'::pg_catalog.regrole AND p.prosecdef = (p.proname = 'fin_period_lock_event_apply')
         AND 'search_path=pg_catalog' = ANY (p.proconfig)
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0)) <> 11 THEN
    RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_CHECK:%', 'funções';
  END IF;
END
$r27din1_check$;

SET LOCAL search_path TO DEFAULT;
