-- Reversão de 20261213001100_f5_evento_contabil_estoque.sql (F5-H1). Roda como dz23_migrator, numa transação explícita.
-- RECUSA antes de mudar qualquer coisa se já houver evento do domínio `inventory` gravado: o log `accounting_events` é
-- só-inserção e a F8 lê esses eventos; voltar exigiria apagar fato contábil. Sem eles, volta exatamente ao que a F4-H3 deixou:
-- o CHECK de domínio sem `inventory`, o corpo do gatilho da 20261210001300 (texto igual) e o índice "um estorno por evento" da
-- 20261203001770 (para todo domínio), construído antes de largar o da F5 e com o mesmo nome.
--
-- Padrão F5 (FIX-F5-O3, M2): a marca da transação, a guarda e TODAS as mudanças estão no MESMO bloco DO. Se a guarda recusa, nada
-- mais roda — em transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel
-- ANTES da transação (quem não é migrador recebe a mensagem do papel).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5h1_down$
DECLARE
  v_events bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213001100_f5_evento_contabil_estoque.sql  depois  COMMIT;';
  END IF;

  -- O migrador lê todo o log (política accounting_events_migrator USING true).
  SELECT pg_catalog.count(*) INTO v_events FROM public.accounting_events WHERE source_domain = 'inventory';
  IF v_events > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DOWN_HAS_EVENTS:%', v_events
      USING HINT = 'Há evento contábil do estoque gravado (log só-inserção): a reversão não apaga fato contábil.';
  END IF;

  ALTER TABLE public.accounting_events DROP CONSTRAINT accounting_events_domain_check;
  ALTER TABLE public.accounting_events ADD CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text, 'fiscal'::text]));

  -- Corpo do gatilho da 20261210001300 (texto igual).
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
  v_found boolean;
  v_fiscal boolean := NEW.source_domain = 'fiscal';
  v_withholding boolean := NEW.event_type = ANY (ARRAY['finance.withholding.recorded', 'finance.withholding.reversed']);
  c_roles CONSTANT text[] := ARRAY['principal', 'multa', 'juros', 'desconto', 'acrescimo_renegociacao', 'abatimento_renegociacao', 'tarifa',
    'transferencia_saida', 'transferencia_entrada', 'saldo_inicial', 'recebido_sem_titulo', 'estorno_provedor',
    'valor_documento', 'tributo_destacado', 'tributo_retido', 'tributo_informativo', 'retencao'];
  c_fiscal_roles CONSTANT text[] := ARRAY['valor_documento', 'tributo_destacado', 'tributo_retido', 'tributo_informativo'];
  c_tax_roles CONSTANT text[] := ARRAY['tributo_destacado', 'tributo_retido', 'tributo_informativo', 'retencao'];
  c_tax_kinds CONSTANT text[] := ARRAY['icms', 'icms_st', 'icms_difal', 'fcp', 'ipi', 'pis', 'cofins', 'iss', 'irrf', 'csll', 'inss', 'pis_retido',
    'cofins_retido', 'cbs', 'ibs_uf', 'ibs_mun', 'is'];
  c_withholding_kinds CONSTANT text[] := ARRAY['iss', 'irrf', 'pis_retido', 'cofins_retido', 'csll', 'inss'];
  c_environments CONSTANT text[] := ARRAY['simulacao', 'homologacao', 'producao'];
  c_reversal_types CONSTANT text[] := ARRAY['finance.settlement.reversed', 'finance.transfer.reversed', 'banking.reconciliation.undone',
    'fiscal.document.cancelled', 'finance.withholding.reversed'];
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
       'reconciliationId', 'bankTransactionIds', 'unappliedPaymentId', 'partyId', 'origin', 'method', 'reason', 'ruleId', 'previousDueDate', 'newDueDate',
       'fiscalDocumentId', 'accessKey', 'fiscalEnvironment', 'fiscalModel', 'fiscalPurpose', 'calculationId', 'returnedDocumentId', 'receivedDocumentId',
       'taxKind']) LIMIT 1;
  END IF;
  IF v_bad IS NULL THEN
    SELECT k INTO v_bad FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line, pg_catalog.jsonb_object_keys(line) AS k
     WHERE k <> ALL (ARRAY['role', 'amountCents', 'basis', 'categoryId', 'costCenterId', 'bankAccountId', 'ledgerEntryId', 'taxKind']) LIMIT 1;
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
  -- F4-H3: evento fiscal ⇔ domínio fiscal; estabelecimento, ambiente e UMA nota no fiscal; nota, ambiente e tributo na retenção.
  IF v_fiscal <> (NEW.event_type = ANY (ARRAY['fiscal.document.authorized', 'fiscal.document.cancelled', 'fiscal.document.returned', 'fiscal.received.registered']))
     OR (v_fiscal AND (NEW.establishment_id IS NULL
       OR NOT (COALESCE(v_payload -> 'refs' ->> 'fiscalEnvironment', '') = ANY (c_environments))
       OR ((v_payload -> 'refs' ? 'fiscalDocumentId') = (v_payload -> 'refs' ? 'receivedDocumentId'))))
     OR (v_withholding AND (NOT (v_payload -> 'refs' ? 'fiscalDocumentId')
       OR NOT (COALESCE(v_payload -> 'refs' ->> 'fiscalEnvironment', '') = ANY (c_environments))
       OR NOT (COALESCE(v_payload -> 'refs' ->> 'taxKind', '') = ANY (c_withholding_kinds)))) THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_FISCAL',
      DETAIL = 'Evento fiscal: domínio fiscal, estabelecimento, ambiente e a nota; retenção: a nota, o ambiente e o tributo retido.';
  END IF;
  -- F4-H3: papéis fiscais só no fiscal e fora do razão; retencao só na retenção, por competência e sem conta; tributo na linha
  -- só (e sempre) nos papéis de tributo, do catálogo do motor; na retenção, o mesmo tributo do evento.
  PERFORM 1 FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line
   WHERE ((line ->> 'role') = ANY (c_fiscal_roles)) <> v_fiscal
      OR ((line ->> 'role') = ANY (c_fiscal_roles) AND line ->> 'basis' IS NOT NULL)
      OR ((line ->> 'role') = 'retencao') <> v_withholding
      OR ((line ->> 'role') = 'retencao' AND (line ->> 'basis' IS DISTINCT FROM 'competencia' OR line ->> 'bankAccountId' IS NOT NULL
        OR line ->> 'taxKind' IS DISTINCT FROM v_payload -> 'refs' ->> 'taxKind'))
      OR ((line ->> 'role') = ANY (c_tax_roles) AND NOT (COALESCE(line ->> 'taxKind', '') = ANY (c_tax_kinds)))
      OR (NOT ((line ->> 'role') = ANY (c_tax_roles)) AND line ? 'taxKind');
  IF FOUND THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_FISCAL',
      DETAIL = 'Linha do evento: papel fiscal fora do fiscal (ou no razão), retenção fora da competência, ou tributo da linha fora do catálogo.';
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
  IF (NEW.event_type = ANY (c_reversal_types)) <> (NEW.reversal_of IS NOT NULL) THEN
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
    IF v_found AND NOT (v_original_type = ANY (CASE NEW.event_type
      WHEN 'finance.settlement.reversed' THEN ARRAY['finance.settlement.created']
      WHEN 'finance.transfer.reversed' THEN ARRAY['finance.transfer.created']
      WHEN 'banking.reconciliation.undone' THEN ARRAY['banking.reconciliation.confirmed']
      WHEN 'fiscal.document.cancelled' THEN ARRAY['fiscal.document.authorized', 'fiscal.document.returned']
      WHEN 'finance.withholding.reversed' THEN ARRAY['finance.withholding.recorded']
      ELSE ARRAY[]::text[] END)) THEN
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

  CREATE UNIQUE INDEX accounting_events_one_reversal_key_f4 ON public.accounting_events USING btree (tenant_id, company_id, reversal_of) WHERE (reversal_of IS NOT NULL);
  DROP INDEX public.accounting_events_one_reversal_key;
  ALTER INDEX public.accounting_events_one_reversal_key_f4 RENAME TO accounting_events_one_reversal_key;
END
$f5h1_down$;

SET LOCAL search_path TO DEFAULT;