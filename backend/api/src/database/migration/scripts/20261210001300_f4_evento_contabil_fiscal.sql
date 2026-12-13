-- F4-H3 (REQ-F4-052, REQ-F4-050; ADR-0003 adendo F4; ADR-0006 §2.2/§2.4): o log `accounting_events` passa a aceitar os
-- fatos FISCAIS (nota autorizada, cancelada, devolução autorizada, recebida registrada) e os eventos da retenção na fonte
-- que a H4 grava (`finance.withholding.recorded`/`.reversed`). Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não cria tabela, coluna nem função; não muda privilégio nem dado.
--
--   1. accounting_events_domain_check: `source_domain` aceita também `fiscal`.
--   2. accounting_events_establishment_check: o estabelecimento (ADR-0005) só no evento do domínio `fiscal`, em forma de
--      uuid (os da F3 continuam sem estabelecimento). Os dois CHECKs entram NOT VALID e são validados em seguida (a
--      validação não bloqueia a escrita da aplicação).
--   3. dz23_private.accounting_event_check() (gatilho BEFORE INSERT, da 001770/001797) — igual, mais:
--      - papéis novos: `valor_documento`, `tributo_destacado`, `tributo_retido`, `tributo_informativo` (só no evento
--        fiscal e sempre fora do razão: `basis` nula) e `retencao` (só na retenção, no razão por competência, sem conta);
--      - `taxKind` na linha: obrigatório nos papéis de tributo, do catálogo do motor (C1), proibido nos demais;
--      - ligações novas (só ids, códigos e a chave de acesso): fiscalDocumentId, accessKey, fiscalEnvironment, fiscalModel,
--        fiscalPurpose, calculationId, returnedDocumentId, receivedDocumentId, taxKind;
--      - evento fiscal ⇔ domínio fiscal; evento fiscal com estabelecimento, ambiente (simulacao/homologacao/producao) e
--        UMA nota (emitida ou recebida); retenção com a nota, o ambiente e o tributo retido — HINT DZ23_ACCOUNTING_EVENT_FISCAL;
--      - estornos novos: `fiscal.document.cancelled` desfaz `fiscal.document.authorized` ou `fiscal.document.returned`;
--        `finance.withholding.reversed` desfaz `finance.withholding.recorded` (HINT DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE).
--      Continua SECURITY INVOKER, dono dz23_migrator, search_path = pg_catalog, sem EXECUTE para PUBLIC nem para o app.
-- Bloco final (falha fechada): os dois CHECKs validados com o texto novo, o gatilho ligado, a função segura e o dono
-- (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: ALTER TABLE pede trava rápida; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261210001300_f4_evento_contabil_fiscal.sql (recusa com evento fiscal ou de retenção gravado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4h3_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = pg_catalog.to_regprocedure('dz23_private.accounting_event_check()')
     AND pg_catalog.strpos(p.prosrc, 'DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE') > 0;
  IF NOT FOUND
     OR pg_catalog.to_regclass('public.accounting_events') IS NULL
     OR pg_catalog.to_regclass('public.company_establishments') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                     WHERE c.conrelid = 'public.accounting_events'::pg_catalog.regclass AND c.conname = 'accounting_events_domain_check')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                     WHERE c.conrelid = 'public.accounting_events'::pg_catalog.regclass AND c.conname = 'accounting_events_establishment_check') THEN
    RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261203001770, a 20261203001797 (eventos contábeis) e a 20261210000200 (estabelecimentos).';
  END IF;
END
$f4h3_role$;

-- 1 e 2. CHECKs da tabela ----------------------------------------------------------------------------------

ALTER TABLE public.accounting_events DROP CONSTRAINT accounting_events_domain_check;
ALTER TABLE public.accounting_events ADD CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text, 'fiscal'::text])) NOT VALID;
ALTER TABLE public.accounting_events VALIDATE CONSTRAINT accounting_events_domain_check;
ALTER TABLE public.accounting_events DROP CONSTRAINT accounting_events_establishment_check;
ALTER TABLE public.accounting_events ADD CONSTRAINT accounting_events_establishment_check CHECK (establishment_id IS NULL OR (source_domain = 'fiscal'::text AND establishment_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)) NOT VALID;
ALTER TABLE public.accounting_events VALIDATE CONSTRAINT accounting_events_establishment_check;

-- 3. Conferência do evento contábil ------------------------------------------------------------------------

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

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------
DO $f4h3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_check pg_catalog.regprocedure := 'dz23_private.accounting_event_check()'::pg_catalog.regprocedure;
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                  WHERE c.conrelid = 'public.accounting_events'::pg_catalog.regclass AND c.conname = 'accounting_events_domain_check' AND c.convalidated
                    AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(c.oid), '''fiscal''') > 0)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                     WHERE c.conrelid = 'public.accounting_events'::pg_catalog.regclass AND c.conname = 'accounting_events_establishment_check' AND c.convalidated
                       AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(c.oid), '''fiscal''') > 0) THEN
    RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_CONSTRAINT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.accounting_events'::pg_catalog.regclass AND t.tgname = 'trg_accounting_events_check' AND NOT t.tgisinternal
                    AND t.tgenabled <> 'D' AND t.tgfoid = v_check) THEN
    RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                  WHERE p.oid = v_check AND p.proowner = v_migrator AND NOT p.prosecdef
                    AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
                    AND pg_catalog.strpos(p.prosrc, 'DZ23_ACCOUNTING_EVENT_FISCAL') > 0)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                 WHERE p.oid = v_check
                   AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee IN (0, v_app)))) THEN
    RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_FUNCTION_UNSAFE:%', v_check;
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
    RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4h3_check$;

SET LOCAL search_path TO DEFAULT;
