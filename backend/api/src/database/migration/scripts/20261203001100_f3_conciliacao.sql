-- F3-D4: conciliação bancária — regras aprendidas, conciliações (só inserção), itens (baixa,
-- transferência ou título ligados à linha do extrato) e desfazimentos com motivo. Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Só cria (4 tabelas, 3 funções de guarda,
-- gatilhos e índices); não altera dado existente.
--
-- Proteções:
--   1. RLS ligado e forçado nas 4 tabelas; políticas <tabela>_app_* pela empresa da transação
--      (dz23.tenant_id/dz23.company_id; sem escopo, nada) e <tabela>_migrator. Sem DELETE para o app.
--   2. FK COMPOSTAS (tenant_id, company_id, <ref>_id): linha do extrato, baixa, transferência, título,
--      regra, conta, pessoa, categoria e centro são todos da MESMA empresa.
--   3. Trilha só inserção (fin_reconciliations, fin_reconciliation_items, fin_reconciliation_undos):
--      UPDATE/DELETE/TRUNCATE recusados até para o dono (dz23_private.fin_reject_mutation, da 000300).
--      "Ativa" = sem linha em fin_reconciliation_undos; desfazer é inserir o desfazimento com motivo.
--   4. Uma conciliação ATIVA por linha do extrato e a mesma baixa em UMA conciliação ativa (risco nº 1
--      do plano: baixa em dobro do mesmo dinheiro) — conferidas no INSERT com trava por linha e por baixa
--      (pg_advisory_xact_lock), porque "ativa" depende de outra tabela e não cabe num índice único.
--   5. Irmã da linha (duplicate_of da D3: a mesma transação vinda do arquivo e do Open Finance): se uma
--      está conciliada com dinheiro, a outra só pode ser IGNORADA — nunca baixa as duas.
--   6. A baixa ligada é da MESMA conta da linha, é baixa (não estorno) e não foi estornada.
--   7. Regras: texto já normalizado (minúsculas, sem acento, palavras separadas por um espaço), faixa
--      de valor em ordem, uma regra ATIVA por (conta, direção, texto); o app muda só as colunas listadas.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL)
-- e dono (proowner) de TODA função de dono (prosecdef) dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha rápido
-- em vez de parar a API. Reversão manual: scripts/down/20261203001100_f3_conciliacao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d4_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_bank_transactions') IS NULL
     OR pg_catalog.to_regclass('public.fin_settlements') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_reject_mutation()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = 'public.fin_bank_transactions'::pg_catalog.regclass AND a.attname = 'duplicate_of' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_DEPENDENCY_MISSING:%', 'títulos e razão (000300), extratos (000400) e duplicate_of (000500)'
      USING HINT = 'As migrações até a 20261203000500 precisam estar aplicadas.';
  END IF;
END
$f3d4_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_reconciliation_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    bank_account_id uuid,
    match_text text NOT NULL,
    direction text NOT NULL,
    amount_min_cents bigint,
    amount_max_cents bigint,
    party_id uuid,
    category_id uuid NOT NULL,
    cost_center_id uuid,
    action text DEFAULT 'sugerir'::text NOT NULL,
    hits integer DEFAULT 0 NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_from_reconciliation_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_reconciliation_rules_pkey PRIMARY KEY (id),
    CONSTRAINT fin_reconciliation_rules_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_rules_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_rules_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_rules_category_fkey FOREIGN KEY (tenant_id, company_id, category_id) REFERENCES public.fin_categories(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_rules_cost_center_fkey FOREIGN KEY (tenant_id, company_id, cost_center_id) REFERENCES public.fin_cost_centers(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_rules_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_reconciliation_rules_text_check CHECK (pg_catalog.char_length(match_text) BETWEEN 3 AND 200 AND match_text ~ '^[a-z0-9]+( [a-z0-9]+)*$'::text),
    CONSTRAINT fin_reconciliation_rules_direction_check CHECK (direction = ANY (ARRAY['receber'::text, 'pagar'::text])),
    CONSTRAINT fin_reconciliation_rules_action_check CHECK (action = ANY (ARRAY['sugerir'::text, 'conciliar_automatico'::text])),
    CONSTRAINT fin_reconciliation_rules_amount_check CHECK (
      (amount_min_cents IS NULL OR amount_min_cents BETWEEN 1 AND 9007199254740991)
      AND (amount_max_cents IS NULL OR amount_max_cents BETWEEN 1 AND 9007199254740991)
      AND (amount_min_cents IS NULL OR amount_max_cents IS NULL OR amount_min_cents <= amount_max_cents)),
    CONSTRAINT fin_reconciliation_rules_hits_check CHECK (hits >= 0),
    CONSTRAINT fin_reconciliation_rules_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE TABLE public.fin_reconciliations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    bank_transaction_id uuid NOT NULL,
    group_id uuid NOT NULL,
    kind text NOT NULL,
    auto boolean DEFAULT false NOT NULL,
    rule_id uuid,
    confidence integer DEFAULT 100 NOT NULL,
    note text,
    idempotency_key text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_reconciliations_pkey PRIMARY KEY (id),
    CONSTRAINT fin_reconciliations_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_reconciliations_bank_transaction_fkey FOREIGN KEY (tenant_id, company_id, bank_transaction_id) REFERENCES public.fin_bank_transactions(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliations_rule_fkey FOREIGN KEY (tenant_id, company_id, rule_id) REFERENCES public.fin_reconciliation_rules(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliations_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_reconciliations_kind_check CHECK (kind = ANY (ARRAY['baixa_nova'::text, 'baixa_existente'::text, 'titulo_novo'::text, 'transferencia'::text, 'ignorada'::text])),
    CONSTRAINT fin_reconciliations_confidence_check CHECK (confidence BETWEEN 0 AND 100),
    CONSTRAINT fin_reconciliations_note_check CHECK (((kind <> 'ignorada'::text) OR (note IS NOT NULL AND pg_catalog.btrim(note) <> '')) AND pg_catalog.char_length(COALESCE(note, '')) <= 500),
    CONSTRAINT fin_reconciliations_auto_check CHECK ((NOT auto) OR (rule_id IS NOT NULL)),
    CONSTRAINT fin_reconciliations_idempotency_check CHECK ((idempotency_key IS NULL) OR (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200)),
    CONSTRAINT fin_reconciliations_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

-- A regra lembra de qual conciliação nasceu (FK depois das duas tabelas: uma aponta para a outra).
ALTER TABLE public.fin_reconciliation_rules ADD CONSTRAINT fin_reconciliation_rules_created_from_fkey
  FOREIGN KEY (tenant_id, company_id, created_from_reconciliation_id) REFERENCES public.fin_reconciliations(tenant_id, company_id, id);

CREATE TABLE public.fin_reconciliation_items (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    reconciliation_id uuid NOT NULL,
    line integer NOT NULL,
    settlement_id uuid,
    transfer_id uuid,
    document_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fin_reconciliation_items_pkey PRIMARY KEY (reconciliation_id, line),
    CONSTRAINT fin_reconciliation_items_reconciliation_fkey FOREIGN KEY (tenant_id, company_id, reconciliation_id) REFERENCES public.fin_reconciliations(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_items_settlement_fkey FOREIGN KEY (tenant_id, company_id, settlement_id) REFERENCES public.fin_settlements(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_items_transfer_fkey FOREIGN KEY (tenant_id, company_id, transfer_id) REFERENCES public.fin_transfers(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_items_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_reconciliation_items_line_check CHECK (line BETWEEN 1 AND 360),
    CONSTRAINT fin_reconciliation_items_target_check CHECK ((settlement_id IS NOT NULL) OR (transfer_id IS NOT NULL) OR (document_id IS NOT NULL))
);

CREATE TABLE public.fin_reconciliation_undos (
    reconciliation_id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    reason text NOT NULL,
    undone_at timestamp with time zone DEFAULT now() NOT NULL,
    undone_by text NOT NULL,
    CONSTRAINT fin_reconciliation_undos_pkey PRIMARY KEY (reconciliation_id),
    CONSTRAINT fin_reconciliation_undos_reconciliation_fkey FOREIGN KEY (tenant_id, company_id, reconciliation_id) REFERENCES public.fin_reconciliations(tenant_id, company_id, id),
    CONSTRAINT fin_reconciliation_undos_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_reconciliation_undos_reason_check CHECK (pg_catalog.char_length(pg_catalog.btrim(reason)) BETWEEN 5 AND 500),
    CONSTRAINT fin_reconciliation_undos_author_check CHECK (pg_catalog.btrim(undone_by) <> '' AND pg_catalog.char_length(undone_by) <= 200)
);

CREATE UNIQUE INDEX fin_reconciliations_idempotency_key ON public.fin_reconciliations USING btree (tenant_id, company_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE INDEX fin_reconciliations_transaction_idx ON public.fin_reconciliations USING btree (tenant_id, company_id, bank_transaction_id, created_at);
CREATE INDEX fin_reconciliations_group_idx ON public.fin_reconciliations USING btree (tenant_id, company_id, group_id);
CREATE INDEX fin_reconciliation_items_settlement_idx ON public.fin_reconciliation_items USING btree (tenant_id, company_id, settlement_id) WHERE (settlement_id IS NOT NULL);
CREATE INDEX fin_reconciliation_items_reconciliation_idx ON public.fin_reconciliation_items USING btree (tenant_id, company_id, reconciliation_id);
CREATE INDEX fin_reconciliation_undos_scope_idx ON public.fin_reconciliation_undos USING btree (tenant_id, company_id, reconciliation_id);
CREATE UNIQUE INDEX fin_reconciliation_rules_active_text_key ON public.fin_reconciliation_rules USING btree (tenant_id, company_id, bank_account_id, direction, match_text)
  NULLS NOT DISTINCT WHERE active;
CREATE INDEX fin_reconciliation_rules_scope_idx ON public.fin_reconciliation_rules USING btree (tenant_id, company_id, active, direction);

-- 2. Guardas -----------------------------------------------------------------------------------------

-- Conciliação nova: a linha é da empresa; trava a linha e a irmã (em ordem de id, sem impasse); recusa
-- segunda conciliação ATIVA da mesma linha e, fora "ignorada", a irmã já conciliada com dinheiro.
-- SECURITY INVOKER: como dz23_app, só enxerga a própria empresa (RLS).
CREATE FUNCTION dz23_private.fin_reconciliation_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_twin uuid;
  v_found boolean;
  v_lock_key text := 'dz23:fin_reconciliation:' || NEW.tenant_id || ':' || NEW.company_id || ':';
BEGIN
  SELECT t.duplicate_of, true INTO v_twin, v_found
    FROM public.fin_bank_transactions AS t
   WHERE t.tenant_id = NEW.tenant_id AND t.company_id = NEW.company_id AND t.id = NEW.bank_transaction_id;
  IF v_found IS NULL THEN
    RAISE EXCEPTION 'RECONCILIATION_TRANSACTION_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_RECONCILIATION_TRANSACTION_NOT_FOUND';
  END IF;
  IF v_twin IS NULL THEN
    SELECT t.id INTO v_twin
      FROM public.fin_bank_transactions AS t
     WHERE t.tenant_id = NEW.tenant_id AND t.company_id = NEW.company_id AND t.duplicate_of = NEW.bank_transaction_id
     LIMIT 1;
  END IF;
  IF v_twin IS NOT NULL AND v_twin < NEW.bank_transaction_id THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key || v_twin::text));
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key || NEW.bank_transaction_id::text));
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key || NEW.bank_transaction_id::text));
    IF v_twin IS NOT NULL THEN
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key || v_twin::text));
    END IF;
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.fin_reconciliations AS r
        WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.bank_transaction_id = NEW.bank_transaction_id
          AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u
                           WHERE u.tenant_id = r.tenant_id AND u.company_id = r.company_id AND u.reconciliation_id = r.id)) THEN
    RAISE EXCEPTION 'RECONCILIATION_ALREADY_RECONCILED' USING ERRCODE = '23505', HINT = 'DZ23_RECONCILIATION_ALREADY_RECONCILED',
      DETAIL = 'A linha do extrato já tem uma conciliação ativa; desfaça antes de conciliar de novo.';
  END IF;
  IF NEW.kind <> 'ignorada' AND v_twin IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.fin_reconciliations AS r
        WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.bank_transaction_id = v_twin AND r.kind <> 'ignorada'
          AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u
                           WHERE u.tenant_id = r.tenant_id AND u.company_id = r.company_id AND u.reconciliation_id = r.id)) THEN
    RAISE EXCEPTION 'RECONCILIATION_DUPLICATE_RECONCILED' USING ERRCODE = '23505', HINT = 'DZ23_RECONCILIATION_DUPLICATE_RECONCILED',
      DETAIL = 'A mesma transação (arquivo × Open Finance, duplicate_of) já foi conciliada pela linha irmã: esta só pode ser ignorada.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_reconciliation_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_reconciliation_guard() FROM PUBLIC;

-- Item novo com baixa: trava a baixa; ela é baixa (não estorno), não foi estornada, é da MESMA conta da
-- linha e não está em outra conciliação ativa.
CREATE FUNCTION dz23_private.fin_reconciliation_item_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.settlement_id IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('dz23:fin_reconciliation_settlement:' || NEW.tenant_id || ':' || NEW.company_id || ':' || NEW.settlement_id::text));
  IF NOT EXISTS (
       SELECT 1
         FROM public.fin_settlements AS s
         JOIN public.fin_reconciliations AS r ON r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.id = NEW.reconciliation_id
         JOIN public.fin_bank_transactions AS t ON t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.bank_transaction_id
        WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id AND s.id = NEW.settlement_id
          AND s.kind = 'baixa' AND s.bank_account_id = t.bank_account_id
          AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS rev
                           WHERE rev.tenant_id = s.tenant_id AND rev.company_id = s.company_id AND rev.reversal_of = s.id))
     OR EXISTS (
       SELECT 1
         FROM public.fin_reconciliation_items AS i
         JOIN public.fin_reconciliations AS other ON other.tenant_id = i.tenant_id AND other.company_id = i.company_id AND other.id = i.reconciliation_id
        WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.settlement_id = NEW.settlement_id
          AND i.reconciliation_id <> NEW.reconciliation_id
          AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u
                           WHERE u.tenant_id = other.tenant_id AND u.company_id = other.company_id AND u.reconciliation_id = other.id)) THEN
    RAISE EXCEPTION 'RECONCILIATION_SETTLEMENT_UNAVAILABLE' USING ERRCODE = '23505', HINT = 'DZ23_RECONCILIATION_SETTLEMENT_UNAVAILABLE',
      DETAIL = 'A baixa não existe nesta conta, foi estornada ou já está ligada a outra linha do extrato.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_reconciliation_item_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_reconciliation_item_guard() FROM PUBLIC;

-- Regra: id, empresa, origem e criação imutáveis; updated_at pelo banco.
CREATE FUNCTION dz23_private.fin_reconciliation_rule_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.direction IS DISTINCT FROM OLD.direction
       OR NEW.created_from_reconciliation_id IS DISTINCT FROM OLD.created_from_reconciliation_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'RECONCILIATION_RULE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_RECONCILIATION_RULE_IMMUTABLE',
        DETAIL = 'A direção, a origem e a criação da regra não mudam; crie outra regra.';
    END IF;
    NEW.updated_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_reconciliation_rule_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_reconciliation_rule_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_reconciliations_guard BEFORE INSERT ON public.fin_reconciliations FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reconciliation_guard();
CREATE TRIGGER trg_fin_reconciliation_items_guard BEFORE INSERT ON public.fin_reconciliation_items FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reconciliation_item_guard();
CREATE TRIGGER trg_fin_reconciliation_rules_guard BEFORE INSERT OR UPDATE ON public.fin_reconciliation_rules FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reconciliation_rule_guard();
CREATE TRIGGER trg_fin_reconciliations_append_only BEFORE UPDATE OR DELETE ON public.fin_reconciliations FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_reconciliations_no_truncate BEFORE TRUNCATE ON public.fin_reconciliations FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_reconciliation_items_append_only BEFORE UPDATE OR DELETE ON public.fin_reconciliation_items FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_reconciliation_items_no_truncate BEFORE TRUNCATE ON public.fin_reconciliation_items FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_reconciliation_undos_append_only BEFORE UPDATE OR DELETE ON public.fin_reconciliation_undos FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_fin_reconciliation_undos_no_truncate BEFORE TRUNCATE ON public.fin_reconciliation_undos FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_reconciliation_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_reconciliation_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_reconciliation_rules_app_select ON public.fin_reconciliation_rules FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliation_rules_app_insert ON public.fin_reconciliation_rules FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliation_rules_app_update ON public.fin_reconciliation_rules FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliation_rules_migrator ON public.fin_reconciliation_rules TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_reconciliations FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_reconciliations_app_select ON public.fin_reconciliations FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliations_app_insert ON public.fin_reconciliations FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliations_migrator ON public.fin_reconciliations TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_reconciliation_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_reconciliation_items FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_reconciliation_items_app_select ON public.fin_reconciliation_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliation_items_app_insert ON public.fin_reconciliation_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliation_items_migrator ON public.fin_reconciliation_items TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_reconciliation_undos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_reconciliation_undos FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_reconciliation_undos_app_select ON public.fin_reconciliation_undos FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliation_undos_app_insert ON public.fin_reconciliation_undos FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_reconciliation_undos_migrator ON public.fin_reconciliation_undos TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.fin_reconciliation_rules FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_reconciliation_rules FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_reconciliations FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_reconciliations FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_reconciliation_items FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_reconciliation_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_reconciliation_undos FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_reconciliation_undos FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_reconciliation_rules TO dz23_app;
GRANT UPDATE (match_text, bank_account_id, amount_min_cents, amount_max_cents, party_id, category_id, cost_center_id, action, hits, active, updated_at, updated_by) ON TABLE public.fin_reconciliation_rules TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_reconciliations TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_reconciliation_items TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_reconciliation_undos TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3d4_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
  v_function text;
  v_trigger record;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_reconciliation_rules', 'fin_reconciliations', 'fin_reconciliation_items', 'fin_reconciliation_undos'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE v_table
      WHEN 'fin_reconciliation_rules' THEN ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator']
      ELSE ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_APP_ACCESS_MISSING:%', v_table;
    END IF;
    -- Trilha: o app nunca muda nada. Regra: só as colunas listadas.
    IF v_table <> 'fin_reconciliation_rules' AND pg_catalog.has_any_column_privilege('dz23_app', 'public.' || v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_PRIVILEGE:dz23_app:%.update', v_table;
    END IF;
  END LOOP;
  SELECT a.attname INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.fin_reconciliation_rules'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
     AND a.attname NOT IN ('match_text', 'bank_account_id', 'amount_min_cents', 'amount_max_cents', 'party_id', 'category_id', 'cost_center_id', 'action', 'hits', 'active', 'updated_at', 'updated_by')
     AND pg_catalog.has_column_privilege('dz23_app', 'public.fin_reconciliation_rules', a.attname, 'UPDATE')
   LIMIT 1;
  IF v_column IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_PRIVILEGE:dz23_app:fin_reconciliation_rules.%', v_column;
  END IF;

  FOR v_trigger IN
    SELECT * FROM (VALUES
      ('public.fin_reconciliations'::pg_catalog.regclass, 'trg_fin_reconciliations_guard'),
      ('public.fin_reconciliations'::pg_catalog.regclass, 'trg_fin_reconciliations_append_only'),
      ('public.fin_reconciliations'::pg_catalog.regclass, 'trg_fin_reconciliations_no_truncate'),
      ('public.fin_reconciliation_items'::pg_catalog.regclass, 'trg_fin_reconciliation_items_guard'),
      ('public.fin_reconciliation_items'::pg_catalog.regclass, 'trg_fin_reconciliation_items_append_only'),
      ('public.fin_reconciliation_items'::pg_catalog.regclass, 'trg_fin_reconciliation_items_no_truncate'),
      ('public.fin_reconciliation_undos'::pg_catalog.regclass, 'trg_fin_reconciliation_undos_append_only'),
      ('public.fin_reconciliation_undos'::pg_catalog.regclass, 'trg_fin_reconciliation_undos_no_truncate'),
      ('public.fin_reconciliation_rules'::pg_catalog.regclass, 'trg_fin_reconciliation_rules_guard')) AS expected(relid, name)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = v_trigger.relid AND t.tgname = v_trigger.name) THEN
      RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_TRIGGER_MISSING:%', v_trigger.name;
    END IF;
  END LOOP;

  -- Funções de guarda: dono dz23_migrator, search_path fixo, INVOKER e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_reconciliation_guard()', 'dz23_private.fin_reconciliation_item_guard()', 'dz23_private.fin_reconciliation_rule_guard()'] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função de dono (prosecdef) dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3d4_check$;

SET LOCAL search_path TO DEFAULT;
