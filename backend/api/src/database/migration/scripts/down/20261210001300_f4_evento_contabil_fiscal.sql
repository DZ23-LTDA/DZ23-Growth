-- Reversão manual da 20261210001300_f4_evento_contabil_fiscal.sql (F4-H3). Roda como dz23_migrator.
-- Recusa (sem apagar nada) se já houver evento fiscal, evento de retenção ou evento com estabelecimento: o log é
-- só-inserção e a F8 lê esses eventos; voltar exigiria apagar fato contábil. Sem eles, volta exatamente ao que a
-- 001770/001797 deixaram: os dois CHECKs da 001770 e o corpo do gatilho da 001797 (texto igual).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4h3_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_DOWN_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  PERFORM 1 FROM public.accounting_events AS e
   WHERE e.source_domain = 'fiscal' OR e.establishment_id IS NOT NULL
      OR e.event_type = ANY (ARRAY['finance.withholding.recorded', 'finance.withholding.reversed'])
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_DOWN_HAS_EVENTS'
      USING HINT = 'Há evento contábil fiscal ou de retenção gravado (log só-inserção): a reversão não apaga fato contábil.';
  END IF;
END
$f4h3_down$;

ALTER TABLE public.accounting_events DROP CONSTRAINT accounting_events_domain_check;
ALTER TABLE public.accounting_events ADD CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text]));
ALTER TABLE public.accounting_events DROP CONSTRAINT accounting_events_establishment_check;
ALTER TABLE public.accounting_events ADD CONSTRAINT accounting_events_establishment_check CHECK (establishment_id IS NULL);

-- Corpo do gatilho da 20261203001797 (texto igual).
CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $check$
DECLARE
  v_payload jsonb := NEW.payload;
  v_total numeric;
  v_bad text;
  v_original_reversal uuid;
  v_original_type text;
  v_expected_type text;
  v_found boolean;
  c_roles CONSTANT text[] := ARRAY['principal', 'multa', 'juros', 'desconto', 'acrescimo_renegociacao', 'abatimento_renegociacao', 'tarifa',
    'transferencia_saida', 'transferencia_entrada', 'saldo_inicial', 'recebido_sem_titulo', 'estorno_provedor'];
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
  -- Os objetos do envelope e cada linha precisam ser objetos (a varredura de chaves abaixo só lê objeto).
  IF pg_catalog.jsonb_typeof(v_payload -> 'lines') IS DISTINCT FROM 'array' OR pg_catalog.jsonb_typeof(v_payload -> 'refs') IS DISTINCT FROM 'object'
     OR pg_catalog.jsonb_typeof(v_payload -> 'source') IS DISTINCT FROM 'object' OR pg_catalog.jsonb_typeof(v_payload -> 'audit') IS DISTINCT FROM 'object'
     OR pg_catalog.jsonb_typeof(v_payload -> 'correlation') IS DISTINCT FROM 'object' OR pg_catalog.jsonb_typeof(v_payload -> 'ruleVersion') IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line WHERE pg_catalog.jsonb_typeof(line) IS DISTINCT FROM 'object') THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = 'Envelope do evento contábil fora do formato (lines, refs, source, audit, correlation, ruleVersion).';
  END IF;
  -- Só as chaves do contrato (sem nome, documento, e-mail, telefone ou descrição livre), em TODOS os objetos.
  SELECT k INTO v_bad FROM pg_catalog.jsonb_object_keys(v_payload) AS k
   WHERE k <> ALL (ARRAY['schemaVersion', 'id', 'type', 'typeVersion', 'tenantId', 'companyId', 'establishmentId', 'occurredOn', 'competence', 'timezone',
     'source', 'direction', 'currency', 'totalCents', 'lines', 'refs', 'reversalOf', 'ruleVersion', 'correlation', 'audit']) LIMIT 1;
  IF v_bad IS NULL THEN
    SELECT k INTO v_bad FROM pg_catalog.jsonb_object_keys(v_payload -> 'refs') AS k
     WHERE k <> ALL (ARRAY['documentId', 'installmentIds', 'settlementId', 'settlementIds', 'transferId', 'renegotiationId', 'chargeId', 'batchId', 'batchItemId',
       'reconciliationId', 'bankTransactionIds', 'unappliedPaymentId', 'partyId', 'origin', 'method', 'reason', 'ruleId', 'previousDueDate', 'newDueDate']) LIMIT 1;
  END IF;
  IF v_bad IS NULL THEN
    SELECT k INTO v_bad FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line, pg_catalog.jsonb_object_keys(line) AS k
     WHERE k <> ALL (ARRAY['role', 'amountCents', 'basis', 'categoryId', 'costCenterId', 'bankAccountId', 'ledgerEntryId']) LIMIT 1;
  END IF;
  IF v_bad IS NULL THEN
    SELECT 'source.' || k INTO v_bad FROM pg_catalog.jsonb_object_keys(v_payload -> 'source') AS k
     WHERE k <> ALL (ARRAY['domain', 'entity', 'entityId', 'eventId']) LIMIT 1;
  END IF;
  IF v_bad IS NULL THEN
    SELECT 'audit.' || k INTO v_bad FROM pg_catalog.jsonb_object_keys(v_payload -> 'audit') AS k
     WHERE k <> ALL (ARRAY['actorId', 'actorKind', 'auditAction']) LIMIT 1;
  END IF;
  IF v_bad IS NULL THEN
    SELECT 'correlation.' || k INTO v_bad FROM pg_catalog.jsonb_object_keys(v_payload -> 'correlation') AS k
     WHERE k <> ALL (ARRAY['correlationId', 'causationId', 'idempotencyKey']) LIMIT 1;
  END IF;
  IF v_bad IS NULL THEN
    SELECT 'ruleVersion.' || k INTO v_bad FROM pg_catalog.jsonb_object_keys(v_payload -> 'ruleVersion') AS k
     WHERE k <> ALL (ARRAY['money', 'postings']) LIMIT 1;
  END IF;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = pg_catalog.format('Campo fora do contrato do evento contábil: %s.', v_bad);
  END IF;
  -- Cada linha: papel do catálogo (nunca nulo) e centavos inteiros, diferentes de zero, no inteiro seguro.
  PERFORM 1 FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line
   WHERE pg_catalog.jsonb_typeof(line -> 'role') IS DISTINCT FROM 'string'
      OR NOT ((line ->> 'role') = ANY (c_roles));
  IF FOUND THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = 'Linha do evento contábil sem papel ou com papel fora do catálogo.';
  END IF;
  PERFORM 1 FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line
   WHERE pg_catalog.jsonb_typeof(line -> 'amountCents') IS DISTINCT FROM 'number'
      OR (line ->> 'amountCents')::numeric <> pg_catalog.trunc((line ->> 'amountCents')::numeric)
      OR (line ->> 'amountCents')::numeric = 0
      OR pg_catalog.abs((line ->> 'amountCents')::numeric) > 9007199254740991;
  IF FOUND THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',
      DETAIL = 'Valor da linha do evento contábil: centavos inteiros diferentes de zero.';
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
    SELECT e.reversal_of, e.event_type, true INTO v_original_reversal, v_original_type, v_found
      FROM public.accounting_events AS e
     WHERE e.tenant_id = NEW.tenant_id AND e.company_id = NEW.company_id AND e.id = NEW.reversal_of;
    IF v_found AND v_original_reversal IS NOT NULL THEN
      RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_OF_REVERSAL',
        DETAIL = 'Estorno não se estorna.';
    END IF;
    -- O original precisa ser do tipo que este estorno desfaz (a FK garante que existe na mesma empresa).
    v_expected_type := CASE NEW.event_type
      WHEN 'finance.settlement.reversed' THEN 'finance.settlement.created'
      WHEN 'finance.transfer.reversed' THEN 'finance.transfer.created'
      WHEN 'banking.reconciliation.undone' THEN 'banking.reconciliation.confirmed' END;
    IF v_found AND v_original_type IS DISTINCT FROM v_expected_type THEN
      RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE',
        DETAIL = pg_catalog.format('Estorno %s não desfaz evento do tipo %s (outro tipo).', NEW.event_type, v_original_type);
    END IF;
  END IF;
  NEW.recorded_at := pg_catalog.now();
  RETURN NEW;
END;
$check$;
ALTER FUNCTION dz23_private.accounting_event_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.accounting_event_check() FROM PUBLIC;

SET LOCAL search_path TO DEFAULT;
