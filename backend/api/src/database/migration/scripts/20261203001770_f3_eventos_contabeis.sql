-- F3-AE (ADR-0003): eventos contábeis da F3 — o log `accounting_events` é o OUTBOX dos fatos financeiros,
-- gravado na MESMA transação do fato (título, baixa, estorno, renegociação, transferência, saldo inicial,
-- pagamento sem título, lote pago, conciliação). Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Cria 2 tabelas, 4 funções SECURITY INVOKER (guardas, papel do valor e o preenchimento dos
-- fatos já gravados) e 7 gatilhos; não apaga nem altera dado existente.
--
--   - accounting_events: um evento por (empresa, domínio, id do fato) — `accounting_events_source_key` é a
--     chave de idempotência (repetir o fato bate no único). Só inserção para todos (até o dono): UPDATE,
--     DELETE e TRUNCATE recusados pelo gatilho dz23_private.fin_reject_mutation (da 000300). Estorno e
--     desfazer apontam o original (`reversal_of`, FK composta da MESMA empresa), um estorno por evento, e
--     estorno não se estorna. SEM classificação contábil (conta contábil, débito/crédito ficam na F8) e SEM
--     dado pessoal (só ids): a anonimização da LGPD não precisa reescrever evento.
--   - accounting_event_cursors: cursor (último `seq`) de cada consumidor (F4 fiscal, F8 contábil). Nasce
--     vazia na F3; o cursor só anda para a frente e nunca é apagado.
--   - Gatilho de conferência (BEFORE INSERT, sem privilégio extra: dz23_app não executa deterministic_uuid; o id
--     derivado da origem é conferido no TypeScript e a chave de idempotência é o único da origem): payload = colunas (id, empresa, tipo, versões, datas, origem,
--     direção, total, estorno, autor); total = Σ linhas; chaves do payload, das linhas e das ligações só as do
--     contrato (nada de nome, documento, e-mail ou texto livre); payload_sha256 = SHA-256 do texto canônico do
--     jsonb (o mesmo que o TypeScript calcula em accounting-event.ts); original do estorno não é estorno.
--   - dz23_private.f3_accounting_events_backfill(inquilino, empresa): os fatos JÁ gravados (inclusive os
--     copiados do legado pela C3) ganham o evento, com autor 'migration', linhas = as do razão (mesmos ids,
--     mesma soma: differenceCents = 0) e os mesmos ids de evento que o TypeScript daria. Idempotente (ON
--     CONFLICT DO NOTHING). Roda aqui para toda empresa com fato; a C5 (onda 9) chama de novo depois de
--     reexecutar a cópia do legado. EXECUTE só dz23_migrator.
--
-- Proteções:
--   1. RLS ligado e forçado nas 2 tabelas; políticas <tabela>_app_select|insert (e _app_update no cursor)
--      pela empresa da transação (dz23.tenant_id/dz23.company_id) e <tabela>_migrator.
--   2. FK COMPOSTA (tenant_id, company_id, reversal_of) → o evento original da MESMA empresa.
--   3. Privilégio mínimo: dz23_app com SELECT e INSERT nos eventos (sem UPDATE/DELETE); no cursor, UPDATE só
--      em last_seq e updated_at.
--   4. Funções SECURITY INVOKER, dono dz23_migrator, search_path = pg_catalog, nada para PUBLIC. Nenhuma
--      SECURITY DEFINER nova (não é preciso: o app grava pelo próprio RLS).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, INVOKER, search_path,
-- ACL), o dono (proowner) de TODA função SECURITY DEFINER da aplicação e a conciliação do preenchimento com o
-- razão (Σ linhas com base = Σ fin_ledger_entries; todo título, baixa, transferência e renegociação com um
-- evento).
--
-- lock_timeout curto: CREATE TABLE, CREATE INDEX e FK pedem trava rápida; com fila, falha rápido em vez de
-- parar a API. Reversão manual: scripts/down/20261203001770_f3_eventos_contabeis.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3ae_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_ledger_entries') IS NULL
     OR pg_catalog.to_regclass('public.fin_renegotiations') IS NULL
     OR pg_catalog.to_regclass('public.fin_bank_accounts') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_reject_mutation()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.deterministic_uuid(text, text[])') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_DEPENDENCY_MISSING:%', 'cadastros (000200), títulos e razão (000300)'
      USING HINT = 'As migrações até a 20261203001750 precisam estar aplicadas.';
  END IF;
END
$f3ae_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.accounting_events (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id text,
    event_type text NOT NULL,
    type_version integer NOT NULL,
    schema_version integer DEFAULT 1 NOT NULL,
    occurred_on date NOT NULL,
    competence text,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    timezone text DEFAULT 'America/Sao_Paulo'::text NOT NULL,
    source_domain text NOT NULL,
    source_entity text NOT NULL,
    source_entity_id text NOT NULL,
    source_event_id text NOT NULL,
    direction text,
    currency text DEFAULT 'BRL'::text NOT NULL,
    total_cents bigint NOT NULL,
    payload jsonb NOT NULL,
    payload_sha256 text NOT NULL,
    reversal_of uuid,
    correlation_id text,
    causation_id text,
    actor_id text NOT NULL,
    actor_kind text NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT accounting_events_pkey PRIMARY KEY (id),
    CONSTRAINT accounting_events_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT accounting_events_source_key UNIQUE (tenant_id, company_id, source_domain, source_event_id),
    CONSTRAINT accounting_events_seq_key UNIQUE (seq),
    CONSTRAINT accounting_events_reversal_fkey FOREIGN KEY (tenant_id, company_id, reversal_of) REFERENCES public.accounting_events(tenant_id, company_id, id),
    CONSTRAINT accounting_events_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT accounting_events_establishment_check CHECK (establishment_id IS NULL),
    CONSTRAINT accounting_events_type_check CHECK (event_type ~ '^[a-z]+(\.[a-z_]+)+$'::text AND pg_catalog.char_length(event_type) <= 80),
    CONSTRAINT accounting_events_version_check CHECK (type_version >= 1 AND schema_version = 1),
    CONSTRAINT accounting_events_competence_check CHECK ((competence IS NULL) OR (competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text)),
    CONSTRAINT accounting_events_timezone_check CHECK (timezone = 'America/Sao_Paulo'::text),
    CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text])),
    CONSTRAINT accounting_events_source_check CHECK (source_entity ~ '^[a-z][a-z0-9_]{1,62}$'::text AND source_entity_id ~ '^[A-Za-z0-9_.:-]{1,200}$'::text
      AND source_event_id ~ '^[A-Za-z0-9_.:-]{1,200}$'::text),
    CONSTRAINT accounting_events_direction_check CHECK ((direction IS NULL) OR (direction = ANY (ARRAY['receber'::text, 'pagar'::text]))),
    CONSTRAINT accounting_events_currency_check CHECK (currency = 'BRL'::text),
    CONSTRAINT accounting_events_total_check CHECK (total_cents BETWEEN '-9007199254740991'::bigint AND '9007199254740991'::bigint),
    CONSTRAINT accounting_events_payload_check CHECK (pg_catalog.jsonb_typeof(payload) = 'object'::text),
    CONSTRAINT accounting_events_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT accounting_events_reversal_check CHECK ((reversal_of IS NULL) OR (reversal_of <> id)),
    CONSTRAINT accounting_events_correlation_check CHECK (pg_catalog.char_length(COALESCE(correlation_id, '')) <= 200 AND pg_catalog.char_length(COALESCE(causation_id, '')) <= 200),
    CONSTRAINT accounting_events_actor_check CHECK (pg_catalog.btrim(actor_id) <> '' AND pg_catalog.char_length(actor_id) <= 200
      AND actor_kind = ANY (ARRAY['user'::text, 'system'::text, 'provider'::text, 'job'::text, 'migration'::text])),
    CONSTRAINT accounting_events_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

-- Cursor de cada consumidor (F4 fiscal, F8 contábil). Na F3 nasce vazia.
CREATE TABLE public.accounting_event_cursors (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    consumer text NOT NULL,
    last_seq bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT accounting_event_cursors_pkey PRIMARY KEY (tenant_id, company_id, consumer),
    CONSTRAINT accounting_event_cursors_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT accounting_event_cursors_consumer_check CHECK (consumer ~ '^[a-z][a-z0-9_-]{2,39}$'::text),
    CONSTRAINT accounting_event_cursors_seq_check CHECK (last_seq >= 0)
);

-- Leitura incremental pelo cursor, por data do fato, por competência e pela origem (cadeia de custódia).
CREATE INDEX accounting_events_scope_seq_idx ON public.accounting_events USING btree (tenant_id, company_id, seq);
CREATE INDEX accounting_events_scope_occurred_idx ON public.accounting_events USING btree (tenant_id, company_id, occurred_on);
CREATE INDEX accounting_events_scope_competence_idx ON public.accounting_events USING btree (tenant_id, company_id, competence, seq);
CREATE INDEX accounting_events_scope_entity_idx ON public.accounting_events USING btree (tenant_id, company_id, source_entity, source_entity_id);
-- Um estorno (ou desfazer) por evento.
CREATE UNIQUE INDEX accounting_events_one_reversal_key ON public.accounting_events USING btree (tenant_id, company_id, reversal_of) WHERE (reversal_of IS NOT NULL);

-- 2. Guardas -----------------------------------------------------------------------------------------

-- Conferência do evento: o payload é a verdade e as colunas o espelham; nada fora do contrato.
CREATE FUNCTION dz23_private.accounting_event_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $check$
DECLARE
  v_payload jsonb := NEW.payload;
  v_total numeric;
  v_bad text;
  v_original_reversal uuid;
  v_found boolean;
BEGIN
  IF v_payload ->> 'id' IS DISTINCT FROM NEW.id::text
     OR v_payload ->> 'tenantId' IS DISTINCT FROM NEW.tenant_id
     OR v_payload ->> 'companyId' IS DISTINCT FROM NEW.company_id
     OR v_payload ->> 'type' IS DISTINCT FROM NEW.event_type
     OR (v_payload ->> 'typeVersion')::integer IS DISTINCT FROM NEW.type_version
     OR (v_payload ->> 'schemaVersion')::integer IS DISTINCT FROM NEW.schema_version
     OR (v_payload ->> 'occurredOn')::date IS DISTINCT FROM NEW.occurred_on
     OR v_payload ->> 'occurredOn' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     OR v_payload ->> 'competence' IS DISTINCT FROM NEW.competence
     OR v_payload ->> 'timezone' IS DISTINCT FROM NEW.timezone
     OR v_payload ->> 'establishmentId' IS DISTINCT FROM NEW.establishment_id
     OR v_payload -> 'source' ->> 'domain' IS DISTINCT FROM NEW.source_domain
     OR v_payload -> 'source' ->> 'entity' IS DISTINCT FROM NEW.source_entity
     OR v_payload -> 'source' ->> 'entityId' IS DISTINCT FROM NEW.source_entity_id
     OR v_payload -> 'source' ->> 'eventId' IS DISTINCT FROM NEW.source_event_id
     OR v_payload ->> 'direction' IS DISTINCT FROM NEW.direction
     OR v_payload ->> 'currency' IS DISTINCT FROM NEW.currency
     OR (v_payload ->> 'totalCents')::bigint IS DISTINCT FROM NEW.total_cents
     OR v_payload ->> 'reversalOf' IS DISTINCT FROM NEW.reversal_of::text
     OR v_payload -> 'correlation' ->> 'correlationId' IS DISTINCT FROM NEW.correlation_id
     OR v_payload -> 'correlation' ->> 'causationId' IS DISTINCT FROM NEW.causation_id
     OR v_payload -> 'audit' ->> 'actorId' IS DISTINCT FROM NEW.actor_id
     OR v_payload -> 'audit' ->> 'actorKind' IS DISTINCT FROM NEW.actor_kind THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = 'As colunas do evento contábil não batem com o payload.';
  END IF;
  -- Só as chaves do contrato (sem nome, documento, e-mail, telefone ou descrição livre).
  SELECT k INTO v_bad FROM pg_catalog.jsonb_object_keys(v_payload) AS k
   WHERE k <> ALL (ARRAY['schemaVersion', 'id', 'type', 'typeVersion', 'tenantId', 'companyId', 'establishmentId', 'occurredOn', 'competence', 'timezone',
     'source', 'direction', 'currency', 'totalCents', 'lines', 'refs', 'reversalOf', 'ruleVersion', 'correlation', 'audit']) LIMIT 1;
  IF v_bad IS NULL AND pg_catalog.jsonb_typeof(v_payload -> 'refs') = 'object' THEN
    SELECT k INTO v_bad FROM pg_catalog.jsonb_object_keys(v_payload -> 'refs') AS k
     WHERE k <> ALL (ARRAY['documentId', 'installmentIds', 'settlementId', 'settlementIds', 'transferId', 'renegotiationId', 'chargeId', 'batchId', 'batchItemId',
       'reconciliationId', 'bankTransactionIds', 'unappliedPaymentId', 'partyId', 'origin', 'method', 'reason', 'ruleId', 'previousDueDate', 'newDueDate']) LIMIT 1;
  END IF;
  IF v_bad IS NULL AND pg_catalog.jsonb_typeof(v_payload -> 'lines') = 'array' THEN
    SELECT k INTO v_bad FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line, pg_catalog.jsonb_object_keys(line) AS k
     WHERE k <> ALL (ARRAY['role', 'amountCents', 'basis', 'categoryId', 'costCenterId', 'bankAccountId', 'ledgerEntryId']) LIMIT 1;
  END IF;
  IF v_bad IS NOT NULL OR pg_catalog.jsonb_typeof(v_payload -> 'lines') IS DISTINCT FROM 'array' OR pg_catalog.jsonb_typeof(v_payload -> 'refs') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = pg_catalog.format('Campo fora do contrato do evento contábil: %s.', COALESCE(v_bad, 'lines/refs'));
  END IF;
  SELECT COALESCE(pg_catalog.sum((line ->> 'amountCents')::numeric), 0) INTO v_total FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line;
  IF v_total <> NEW.total_cents THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = 'Total do evento diferente da soma das linhas.';
  END IF;
  IF NEW.payload_sha256 IS DISTINCT FROM pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_payload::text, 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = 'payload_sha256 não é o SHA-256 do texto canônico do payload.';
  END IF;
  IF (NEW.event_type = ANY (ARRAY['finance.settlement.reversed', 'finance.transfer.reversed', 'banking.reconciliation.undone'])) <> (NEW.reversal_of IS NOT NULL) THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = 'Só estorno e desfazer apontam outro evento, e sempre apontam.';
  END IF;
  IF NEW.reversal_of IS NOT NULL THEN
    SELECT e.reversal_of, true INTO v_original_reversal, v_found
      FROM public.accounting_events AS e
     WHERE e.tenant_id = NEW.tenant_id AND e.company_id = NEW.company_id AND e.id = NEW.reversal_of;
    IF v_found AND v_original_reversal IS NOT NULL THEN
      RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_OF_REVERSAL',
        DETAIL = 'Estorno não se estorna.';
    END IF;
  END IF;
  NEW.recorded_at := pg_catalog.now();
  RETURN NEW;
END;
$check$;
ALTER FUNCTION dz23_private.accounting_event_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.accounting_event_check() FROM PUBLIC;
CREATE TRIGGER trg_accounting_events_check BEFORE INSERT ON public.accounting_events FOR EACH ROW EXECUTE FUNCTION dz23_private.accounting_event_check();
CREATE TRIGGER trg_accounting_events_append_only BEFORE UPDATE OR DELETE ON public.accounting_events FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_accounting_events_no_truncate BEFORE TRUNCATE ON public.accounting_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();

-- Cursor: só anda para a frente, nunca muda de dono nem é apagado.
CREATE FUNCTION dz23_private.accounting_event_cursor_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_CURSOR_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_ACCOUNTING_EVENT_CURSOR_IMMUTABLE',
      DETAIL = 'Cursor de consumidor de eventos contábeis não é apagado.';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.consumer IS DISTINCT FROM OLD.consumer
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.last_seq < OLD.last_seq THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_CURSOR_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_ACCOUNTING_EVENT_CURSOR_BACKWARD',
      DETAIL = 'O cursor só anda para a frente.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.accounting_event_cursor_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.accounting_event_cursor_guard() FROM PUBLIC;
CREATE TRIGGER trg_accounting_event_cursors_guard BEFORE UPDATE OR DELETE ON public.accounting_event_cursors FOR EACH ROW EXECUTE FUNCTION dz23_private.accounting_event_cursor_guard();
CREATE TRIGGER trg_accounting_event_cursors_no_truncate BEFORE TRUNCATE ON public.accounting_event_cursors FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.accounting_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accounting_events FORCE ROW LEVEL SECURITY;
CREATE POLICY accounting_events_app_select ON public.accounting_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY accounting_events_app_insert ON public.accounting_events FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY accounting_events_migrator ON public.accounting_events TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.accounting_event_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accounting_event_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY accounting_event_cursors_app_select ON public.accounting_event_cursors FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY accounting_event_cursors_app_insert ON public.accounting_event_cursors FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY accounting_event_cursors_app_update ON public.accounting_event_cursors FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY accounting_event_cursors_migrator ON public.accounting_event_cursors TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente antes do GRANT.
REVOKE ALL ON TABLE public.accounting_events FROM PUBLIC;
REVOKE ALL ON TABLE public.accounting_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.accounting_event_cursors FROM PUBLIC;
REVOKE ALL ON TABLE public.accounting_event_cursors FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.accounting_events TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.accounting_event_cursors TO dz23_app;
GRANT UPDATE (last_seq, updated_at) ON TABLE public.accounting_event_cursors TO dz23_app;

-- 4. Preenchimento dos fatos já gravados -----------------------------------------------------------------

-- Papel do valor pela origem da linha do razão (o mesmo de roleOfLedgerEntry, accounting-event.builder.ts).
CREATE FUNCTION dz23_private.accounting_entry_role(p_source_kind text, p_amount_cents bigint, p_direction text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $role$
DECLARE
  v_reversed boolean := p_source_kind LIKE 'estorno\_%';
  v_kind text := CASE WHEN p_source_kind LIKE 'estorno\_%' THEN pg_catalog.substr(p_source_kind, 9) ELSE p_source_kind END;
BEGIN
  IF v_kind = 'transferencia' THEN
    RETURN CASE WHEN (p_amount_cents < 0) <> v_reversed THEN 'transferencia_saida' ELSE 'transferencia_entrada' END;
  END IF;
  IF v_kind = 'renegociacao' THEN
    RETURN CASE WHEN ((p_amount_cents * CASE WHEN p_direction = 'pagar' THEN -1 ELSE 1 END) > 0) <> v_reversed THEN 'acrescimo_renegociacao' ELSE 'abatimento_renegociacao' END;
  END IF;
  RETURN CASE v_kind
    WHEN 'documento' THEN 'principal' WHEN 'cancelamento' THEN 'principal' WHEN 'baixa_principal' THEN 'principal'
    WHEN 'baixa_multa' THEN 'multa' WHEN 'baixa_juros' THEN 'juros' WHEN 'baixa_desconto' THEN 'desconto'
    ELSE NULL END;
END;
$role$;
ALTER FUNCTION dz23_private.accounting_entry_role(text, bigint, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.accounting_entry_role(text, bigint, text) FROM PUBLIC;

-- Os fatos da empresa sem evento ganham o evento (autor 'migration'), na ordem: títulos, cancelamentos,
-- renegociações, baixas, estornos, transferências, estornos de transferência e saldos iniciais. As linhas
-- são as do razão (cada linha de fin_ledger_entries em exatamente um evento). Idempotente.
CREATE FUNCTION dz23_private.f3_accounting_events_backfill(p_tenant_id text, p_company_id text) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $backfill$
DECLARE
  c_info constant text := 'dz23:acc-event:v1';
  c_zone constant text := 'America/Sao_Paulo';
  v_inserted integer := 0;
  v_count integer;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_BACKFILL_SCOPE';
  END IF;

  CREATE TEMPORARY TABLE IF NOT EXISTS pg_temp.f3ae_draft (
    ord bigint, domain text, entity text, entity_id text, event_id text, event_type text, occurred_on date, competence text, direction text,
    lines jsonb, refs jsonb, reversal_source text, actor_id text
  ) ON COMMIT DROP;
  TRUNCATE pg_temp.f3ae_draft;

  -- Linhas do razão como linhas do evento.
  CREATE TEMPORARY TABLE IF NOT EXISTS pg_temp.f3ae_entries ON COMMIT DROP AS
    SELECT e.* FROM public.fin_ledger_entries AS e WHERE false;
  TRUNCATE pg_temp.f3ae_entries;
  INSERT INTO pg_temp.f3ae_entries SELECT e.* FROM public.fin_ledger_entries AS e WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id;

  -- (a) títulos: competência do título (com os relançamentos de rateio/competência) — sem parcela e sem baixa.
  INSERT INTO pg_temp.f3ae_draft
  SELECT 1, 'finance', 'fin_documents', d.id::text, d.id::text, 'finance.document.created', (d.created_at AT TIME ZONE c_zone)::date,
         pg_catalog.to_char(d.competence_date, 'YYYY-MM'), d.direction,
         COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('role', dz23_private.accounting_entry_role(e.source_kind, e.amount_cents, d.direction),
                     'amountCents', e.amount_cents, 'basis', e.basis, 'categoryId', e.category_id::text, 'costCenterId', e.cost_center_id::text,
                     'bankAccountId', e.bank_account_id::text, 'ledgerEntryId', e.id::text) ORDER BY e.created_at, e.id)
                     FROM pg_temp.f3ae_entries AS e
                    WHERE e.document_id = d.id AND e.installment_id IS NULL AND e.settlement_id IS NULL AND e.source_kind IN ('documento', 'estorno_documento')), '[]'::jsonb),
         pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object('documentId', d.id::text,
           'installmentIds', COALESCE((SELECT pg_catalog.jsonb_agg(i.id::text ORDER BY i.number) FROM public.fin_installments AS i
                                        WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id), '[]'::jsonb),
           'renegotiationId', d.renegotiation_id::text, 'origin', d.origin)) || pg_catalog.jsonb_build_object('partyId', d.party_id::text),
         NULL, d.created_by
    FROM public.fin_documents AS d
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id;

  -- (b) parcelas canceladas sem baixa: a competência negativa da parcela.
  INSERT INTO pg_temp.f3ae_draft
  SELECT 2, 'finance', 'fin_installments', i.id::text, i.id::text || ':cancel', 'finance.installment.cancelled',
         (COALESCE(i.cancelled_at, i.updated_at, i.created_at) AT TIME ZONE c_zone)::date, pg_catalog.to_char(d.competence_date, 'YYYY-MM'), d.direction,
         COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('role', dz23_private.accounting_entry_role(e.source_kind, e.amount_cents, d.direction),
                     'amountCents', e.amount_cents, 'basis', e.basis, 'categoryId', e.category_id::text, 'costCenterId', e.cost_center_id::text,
                     'bankAccountId', e.bank_account_id::text, 'ledgerEntryId', e.id::text) ORDER BY e.created_at, e.id)
                     FROM pg_temp.f3ae_entries AS e
                    WHERE e.installment_id = i.id AND e.settlement_id IS NULL AND e.source_kind = 'cancelamento'), '[]'::jsonb),
         pg_catalog.jsonb_build_object('documentId', d.id::text, 'installmentIds', pg_catalog.jsonb_build_array(i.id::text), 'partyId', d.party_id::text, 'origin', d.origin),
         NULL, COALESCE(i.updated_by, i.created_by)
    FROM public.fin_installments AS i
    JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND i.status = 'cancelada';

  -- (c) renegociações: só a diferença (acréscimo/abatimento) que foi ao razão, no título novo.
  INSERT INTO pg_temp.f3ae_draft
  SELECT 3, 'finance', 'fin_renegotiations', r.id::text, r.id::text, 'finance.renegotiation.created', (r.created_at AT TIME ZONE c_zone)::date,
         pg_catalog.to_char(d.competence_date, 'YYYY-MM'), r.direction,
         COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('role', dz23_private.accounting_entry_role(e.source_kind, e.amount_cents, r.direction),
                     'amountCents', e.amount_cents, 'basis', e.basis, 'categoryId', e.category_id::text, 'costCenterId', e.cost_center_id::text,
                     'bankAccountId', e.bank_account_id::text, 'ledgerEntryId', e.id::text) ORDER BY e.created_at, e.id)
                     FROM pg_temp.f3ae_entries AS e
                    WHERE e.document_id = d.id AND e.settlement_id IS NULL AND e.source_kind IN ('renegociacao', 'estorno_renegociacao')), '[]'::jsonb),
         pg_catalog.jsonb_build_object('documentId', d.id::text, 'renegotiationId', r.id::text, 'partyId', r.party_id::text,
           'installmentIds', COALESCE((SELECT pg_catalog.jsonb_agg(ri.installment_id::text ORDER BY ri.installment_id::text) FROM public.fin_renegotiation_items AS ri
                                        WHERE ri.tenant_id = r.tenant_id AND ri.company_id = r.company_id AND ri.renegotiation_id = r.id), '[]'::jsonb)),
         NULL, r.created_by
    FROM public.fin_renegotiations AS r
    JOIN public.fin_documents AS d ON d.tenant_id = r.tenant_id AND d.company_id = r.company_id AND d.renegotiation_id = r.id
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id;

  -- (d) baixas e (e) estornos de baixa: as linhas ligadas à baixa (o estorno tem as próprias, espelhadas).
  INSERT INTO pg_temp.f3ae_draft
  SELECT CASE WHEN s.kind = 'baixa' THEN 4 ELSE 5 END, 'finance', 'fin_settlements', s.id::text, s.id::text,
         CASE WHEN s.kind = 'baixa' THEN 'finance.settlement.created' ELSE 'finance.settlement.reversed' END,
         CASE WHEN s.kind = 'baixa' THEN s.paid_on ELSE (s.created_at AT TIME ZONE c_zone)::date END, pg_catalog.to_char(s.paid_on, 'YYYY-MM'), d.direction,
         COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('role', dz23_private.accounting_entry_role(e.source_kind, e.amount_cents, d.direction),
                     'amountCents', e.amount_cents, 'basis', e.basis, 'categoryId', e.category_id::text, 'costCenterId', e.cost_center_id::text,
                     'bankAccountId', e.bank_account_id::text, 'ledgerEntryId', e.id::text) ORDER BY e.created_at, e.id)
                     FROM pg_temp.f3ae_entries AS e WHERE e.settlement_id = s.id), '[]'::jsonb),
         pg_catalog.jsonb_build_object('documentId', d.id::text, 'installmentIds', pg_catalog.jsonb_build_array(s.installment_id::text),
           'settlementId', COALESCE(s.reversal_of, s.id)::text, 'partyId', d.party_id::text, 'origin', s.source, 'method', s.method),
         s.reversal_of::text, s.created_by
    FROM public.fin_settlements AS s
    JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
    JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id;

  -- (f) transferências e (g) estornos: a saída e a entrada (o estorno espelha as linhas da original).
  INSERT INTO pg_temp.f3ae_draft
  SELECT CASE WHEN t.reversal_of IS NULL THEN 6 ELSE 7 END, 'finance', 'fin_transfers', t.id::text, t.id::text,
         CASE WHEN t.reversal_of IS NULL THEN 'finance.transfer.created' ELSE 'finance.transfer.reversed' END,
         CASE WHEN t.reversal_of IS NULL THEN t.transfer_date ELSE (t.created_at AT TIME ZONE c_zone)::date END, pg_catalog.to_char(t.transfer_date, 'YYYY-MM'), NULL,
         COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('role', dz23_private.accounting_entry_role(e.source_kind, e.amount_cents, NULL),
                     'amountCents', e.amount_cents, 'basis', e.basis, 'categoryId', e.category_id::text, 'costCenterId', e.cost_center_id::text,
                     'bankAccountId', e.bank_account_id::text, 'ledgerEntryId', e.id::text) ORDER BY e.created_at, e.id)
                     FROM pg_temp.f3ae_entries AS e
                    WHERE e.transfer_id = COALESCE(t.reversal_of, t.id) AND ((t.reversal_of IS NULL) = (e.reversal_of IS NULL))), '[]'::jsonb),
         pg_catalog.jsonb_build_object('transferId', COALESCE(t.reversal_of, t.id)::text), t.reversal_of::text, t.created_by
    FROM public.fin_transfers AS t
   WHERE t.tenant_id = p_tenant_id AND t.company_id = p_company_id;

  -- (h) saldo inicial da conta (campo da conta, fora do razão).
  INSERT INTO pg_temp.f3ae_draft
  SELECT 8, 'finance', 'fin_bank_accounts', a.id::text, a.id::text, 'finance.bank_account.opening_balance_set', a.opening_date,
         pg_catalog.to_char(a.opening_date, 'YYYY-MM'), NULL,
         pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('role', 'saldo_inicial', 'amountCents', a.opening_balance_cents, 'basis', NULL, 'categoryId', NULL,
           'costCenterId', NULL, 'bankAccountId', a.id::text, 'ledgerEntryId', NULL)),
         '{}'::jsonb, NULL, COALESCE(a.updated_by, a.created_by)
    FROM public.fin_bank_accounts AS a
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.opening_balance_cents <> 0;

  IF EXISTS (SELECT 1 FROM pg_temp.f3ae_draft AS f, pg_catalog.jsonb_array_elements(f.lines) AS line WHERE line ->> 'role' IS NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_BACKFILL_ROLE:%:%', p_tenant_id, p_company_id
      USING HINT = 'Há linha do razão com source_kind sem papel conhecido (accounting_entry_role).';
  END IF;

  INSERT INTO public.accounting_events (id, tenant_id, company_id, event_type, type_version, schema_version, occurred_on, competence, timezone, source_domain,
                                        source_entity, source_entity_id, source_event_id, direction, currency, total_cents, payload, payload_sha256, reversal_of,
                                        correlation_id, causation_id, actor_id, actor_kind, created_by)
  SELECT ev.id, p_tenant_id, p_company_id, ev.event_type, 1, 1, ev.occurred_on, ev.competence, c_zone, ev.domain, ev.entity, ev.entity_id, ev.event_id, ev.direction,
         'BRL', ev.total, ev.payload, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(ev.payload::text, 'UTF8')), 'hex'), ev.reversal_id, NULL, NULL,
         ev.actor_id, 'migration', 'sistema:migracao-f3-ae'
    FROM (
      SELECT f.*, x.id, x.reversal_id, x.total,
             pg_catalog.jsonb_build_object('schemaVersion', 1, 'id', x.id::text, 'type', f.event_type, 'typeVersion', 1, 'tenantId', p_tenant_id, 'companyId', p_company_id,
               'establishmentId', NULL, 'occurredOn', pg_catalog.to_char(f.occurred_on, 'YYYY-MM-DD'), 'competence', f.competence, 'timezone', c_zone,
               'source', pg_catalog.jsonb_build_object('domain', f.domain, 'entity', f.entity, 'entityId', f.entity_id, 'eventId', f.event_id), 'direction', f.direction,
               'currency', 'BRL', 'totalCents', x.total, 'lines', f.lines, 'refs', f.refs, 'reversalOf', x.reversal_id::text,
               'ruleVersion', pg_catalog.jsonb_build_object('money', 'half-away-v1', 'postings', 'fin-entry:v1'),
               'correlation', pg_catalog.jsonb_build_object('correlationId', NULL, 'causationId', NULL, 'idempotencyKey', NULL),
               'audit', pg_catalog.jsonb_build_object('actorId', f.actor_id, 'actorKind', 'migration', 'auditAction', 'accounting.event.backfill')) AS payload
        FROM pg_temp.f3ae_draft AS f
        CROSS JOIN LATERAL (
          SELECT dz23_private.deterministic_uuid(c_info, ARRAY[p_tenant_id, p_company_id, f.domain, f.event_id]) AS id,
                 CASE WHEN f.reversal_source IS NULL THEN NULL ELSE dz23_private.deterministic_uuid(c_info, ARRAY[p_tenant_id, p_company_id, f.domain, f.reversal_source]) END
                   AS reversal_id,
                 (SELECT COALESCE(pg_catalog.sum((line ->> 'amountCents')::bigint), 0) FROM pg_catalog.jsonb_array_elements(f.lines) AS line)::bigint AS total
        ) AS x
    ) AS ev
   ORDER BY ev.ord, ev.occurred_on, ev.event_id
  ON CONFLICT ON CONSTRAINT accounting_events_source_key DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_inserted := v_inserted + v_count;
  RETURN v_inserted;
END;
$backfill$;
ALTER FUNCTION dz23_private.f3_accounting_events_backfill(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_accounting_events_backfill(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.f3_accounting_events_backfill(text, text) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.f3_accounting_events_backfill(text, text) TO dz23_migrator;

DO $f3ae_backfill$
DECLARE
  v_scope record;
BEGIN
  FOR v_scope IN
    SELECT tenant_id, company_id FROM public.fin_documents
    UNION SELECT tenant_id, company_id FROM public.fin_transfers
    UNION SELECT tenant_id, company_id FROM public.fin_bank_accounts WHERE opening_balance_cents <> 0
    ORDER BY 1, 2
  LOOP
    PERFORM dz23_private.f3_accounting_events_backfill(v_scope.tenant_id, v_scope.company_id);
  END LOOP;
END
$f3ae_backfill$;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3ae_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
  v_function regprocedure;
  v_allowed text[];
BEGIN
  FOREACH v_table IN ARRAY ARRAY['accounting_events', 'accounting_event_cursors'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE v_table WHEN 'accounting_events' THEN ARRAY['accounting_events_app_select', 'accounting_events_app_insert', 'accounting_events_migrator']
      ELSE ARRAY['accounting_event_cursors_app_select', 'accounting_event_cursors_app_insert', 'accounting_event_cursors_app_update', 'accounting_event_cursors_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_PRIVILEGE:dz23_app:%.missing', v_table;
    END IF;
    v_allowed := CASE v_table WHEN 'accounting_events' THEN ARRAY[]::text[] ELSE ARRAY['last_seq', 'updated_at'] END;
    SELECT a.attname INTO v_column
      FROM pg_catalog.pg_attribute AS a
     WHERE a.attrelid = ('public.' || v_table)::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT (a.attname = ANY (v_allowed))
       AND pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, a.attname, 'UPDATE')
     LIMIT 1;
    IF v_column IS NOT NULL THEN
      RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_PRIVILEGE:dz23_app:%.%', v_table, v_column;
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND ((t.tgrelid = 'public.accounting_events'::pg_catalog.regclass
               AND t.tgname = ANY (ARRAY['trg_accounting_events_check', 'trg_accounting_events_append_only', 'trg_accounting_events_no_truncate']))
           OR (t.tgrelid = 'public.accounting_event_cursors'::pg_catalog.regclass
               AND t.tgname = ANY (ARRAY['trg_accounting_event_cursors_guard', 'trg_accounting_event_cursors_no_truncate'])))) <> 5 THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_TRIGGER_MISSING';
  END IF;

  -- Funções novas: dono dz23_migrator, search_path fixo, SECURITY INVOKER, nada para PUBLIC nem para o app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.accounting_event_check()'::pg_catalog.regprocedure,
                                    'dz23_private.accounting_event_cursor_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.accounting_entry_role(text, bigint, text)'::pg_catalog.regprocedure,
                                    'dz23_private.f3_accounting_events_backfill(text, text)'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = v_function
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee IN (0, v_app)))) THEN
      RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_FUNCTION_PUBLIC:%', v_function;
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
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;

  -- Preenchimento: todo fato com UM evento, e o razão reconcilia com as linhas (differenceCents = 0).
  SELECT pg_catalog.format('%s %s', x.entity, x.id) INTO v_name FROM (
    SELECT 'fin_documents' AS entity, d.tenant_id, d.company_id, d.id::text AS id FROM public.fin_documents AS d
    UNION ALL SELECT 'fin_settlements', s.tenant_id, s.company_id, s.id::text FROM public.fin_settlements AS s
    UNION ALL SELECT 'fin_transfers', t.tenant_id, t.company_id, t.id::text FROM public.fin_transfers AS t
    UNION ALL SELECT 'fin_renegotiations', r.tenant_id, r.company_id, r.id::text FROM public.fin_renegotiations AS r
  ) AS x
  WHERE (SELECT pg_catalog.count(*) FROM public.accounting_events AS e
          WHERE e.tenant_id = x.tenant_id AND e.company_id = x.company_id AND e.source_entity = x.entity AND e.source_event_id = x.id) <> 1
  LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_BACKFILL_MISSING:%', v_name;
  END IF;
  SELECT pg_catalog.format('%s/%s', COALESCE(l.tenant_id, v.tenant_id), COALESCE(l.company_id, v.company_id)) INTO v_name
    FROM (SELECT e.tenant_id, e.company_id, e.basis, e.category_id::text AS category_id, e.cost_center_id::text AS cost_center_id,
                 e.bank_account_id::text AS bank_account_id, pg_catalog.sum(e.amount_cents) AS cents
            FROM public.fin_ledger_entries AS e GROUP BY 1, 2, 3, 4, 5, 6) AS l
    FULL JOIN (SELECT ev.tenant_id, ev.company_id, line ->> 'basis' AS basis, line ->> 'categoryId' AS category_id, line ->> 'costCenterId' AS cost_center_id,
                      line ->> 'bankAccountId' AS bank_account_id, pg_catalog.sum((line ->> 'amountCents')::bigint) AS cents
                 FROM public.accounting_events AS ev, pg_catalog.jsonb_array_elements(ev.payload -> 'lines') AS line
                WHERE line ->> 'basis' IS NOT NULL GROUP BY 1, 2, 3, 4, 5, 6) AS v
      ON v.tenant_id = l.tenant_id AND v.company_id = l.company_id AND v.basis = l.basis AND v.category_id IS NOT DISTINCT FROM l.category_id
     AND v.cost_center_id IS NOT DISTINCT FROM l.cost_center_id AND v.bank_account_id IS NOT DISTINCT FROM l.bank_account_id
   WHERE COALESCE(l.cents, 0) <> COALESCE(v.cents, 0)
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_LEDGER_MISMATCH:%', v_name
      USING HINT = 'A soma das linhas dos eventos (com base) não bate com fin_ledger_entries por empresa, base, categoria, centro e conta.';
  END IF;
END
$f3ae_check$;

SET LOCAL search_path TO DEFAULT;
