-- F5-H1 (REQ-F5-102, REQ-F5-116; ADR-0007 §2.13; ADR-0003): o log `accounting_events` passa a aceitar os fatos do RAZÃO DE
-- ESTOQUE (domínio `inventory`): entrada por compra, CMV (venda e PDV), ajuste (entrada, saída, ajuste, contagem), produção,
-- consumo da OS, estorno total e devolução de compra. Um evento por operação e tipo, uma linha por movimento (papel
-- `valor_estoque`, valor com sinal), sem conta contábil (F8). Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não cria tabela, coluna nem função nova; não muda privilégio (nenhum GRANT) nem dado.
--
--   1. accounting_events_domain_check: `source_domain` aceita também `inventory` (NOT VALID e validado em seguida). O
--      estabelecimento continua só no evento fiscal (CHECK da F4-H3 sem mudança).
--   2. dz23_private.accounting_event_check() (gatilho BEFORE INSERT, da 001770/001797/001300) — igual à 001300, mais:
--      - tipos do estoque (`c_inventory_types`) ⇔ domínio `inventory`;
--      - papel `valor_estoque` só no domínio `inventory` e, nele, todo valor é `valor_estoque`, fora do razão financeiro e sem conta
--        (basis, ledgerEntryId, bankAccountId, categoryId e costCenterId nulos), com productId, locationId e movementId (uuid) e
--        lotId (uuid) só quando há; cada linha aponta um movimento de `refs.movementIds`;
--      - ligações novas: `movementIds` (lista de uuid, obrigatória no estoque), `returnOf` (uuid do evento original da devolução)
--        e `costDifferenceCents` (inteiro, só e sempre na devolução de compra — FORA das linhas, não entra no total); nenhuma
--        delas fora do estoque — HINT DZ23_ACCOUNTING_EVENT_INVENTORY;
--      - estorno novo: `inventory.movement.reversed` desfaz entrada, CMV, ajuste, produção ou consumo da OS (HINT
--        DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE).
--      Continua SECURITY INVOKER, dono dz23_migrator, search_path = pg_catalog, sem EXECUTE para PUBLIC nem para o app.
--   3. accounting_events_one_reversal_key (único, da 001770): "um estorno por evento" passa a valer para todo domínio MENOS o
--      `inventory`. A operação do estoque se estorna em partes (cada movimento uma vez, em momentos diferentes: a OS devolve uma
--      peça hoje e outra amanhã; o estorno manual é por movimento) e todas as partes apontam o mesmo evento original; um estorno
--      por MOVIMENTO já é garantido pelo razão (inventory_stock_movements_reverses_key). O índice novo é construído antes de largar o
--      antigo e fica com o MESMO nome (as mensagens de erro da F3 continuam citando accounting_events_one_reversal_key).
--      Índice sem CONCURRENTLY, na transação do motor: o índice é parcial (só as linhas de estorno), a tabela é só-inserção e, até a
--      entrada em produção, pequena; a trava SHARE dura a leitura da tabela (lock_timeout curto: com fila, falha rápido e o
--      runbook manda rodar de novo fora do pico).
-- Bloco final (falha fechada): o CHECK validado com `inventory`, o gatilho ligado, a função segura, o índice novo, RLS ENABLE +
-- FORCE na tabela e o dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: ALTER TABLE e CREATE INDEX pedem trava rápida; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261213001100_f5_evento_contabil_estoque.sql (recusa com evento do estoque gravado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5h1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = pg_catalog.to_regprocedure('dz23_private.accounting_event_check()')
     AND pg_catalog.strpos(p.prosrc, 'DZ23_ACCOUNTING_EVENT_FISCAL') > 0;
  IF NOT FOUND
     OR pg_catalog.to_regclass('public.accounting_events') IS NULL
     OR pg_catalog.to_regclass('public.accounting_events_one_reversal_key') IS NULL
     OR pg_catalog.to_regclass('public.inventory_stock_movements') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                     WHERE c.conrelid = 'public.accounting_events'::pg_catalog.regclass AND c.conname = 'accounting_events_domain_check') THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261203001770 (eventos contábeis), a 20261210001300 (evento fiscal) e a 20261213000200 (razão de estoque v2).';
  END IF;
END
$f5h1_role$;

-- 1. CHECK de domínio --------------------------------------------------------------------------------------

ALTER TABLE public.accounting_events DROP CONSTRAINT accounting_events_domain_check;
ALTER TABLE public.accounting_events ADD CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text, 'fiscal'::text, 'inventory'::text])) NOT VALID;
ALTER TABLE public.accounting_events VALIDATE CONSTRAINT accounting_events_domain_check;

-- 2. Conferência do evento contábil ------------------------------------------------------------------------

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
  v_inventory boolean := NEW.source_domain = 'inventory';
  v_withholding boolean := NEW.event_type = ANY (ARRAY['finance.withholding.recorded', 'finance.withholding.reversed']);
  c_roles CONSTANT text[] := ARRAY['principal', 'multa', 'juros', 'desconto', 'acrescimo_renegociacao', 'abatimento_renegociacao', 'tarifa',
    'transferencia_saida', 'transferencia_entrada', 'saldo_inicial', 'recebido_sem_titulo', 'estorno_provedor',
    'valor_documento', 'tributo_destacado', 'tributo_retido', 'tributo_informativo', 'retencao', 'valor_estoque'];
  c_fiscal_roles CONSTANT text[] := ARRAY['valor_documento', 'tributo_destacado', 'tributo_retido', 'tributo_informativo'];
  c_tax_roles CONSTANT text[] := ARRAY['tributo_destacado', 'tributo_retido', 'tributo_informativo', 'retencao'];
  c_tax_kinds CONSTANT text[] := ARRAY['icms', 'icms_st', 'icms_difal', 'fcp', 'ipi', 'pis', 'cofins', 'iss', 'irrf', 'csll', 'inss', 'pis_retido',
    'cofins_retido', 'cbs', 'ibs_uf', 'ibs_mun', 'is'];
  c_withholding_kinds CONSTANT text[] := ARRAY['iss', 'irrf', 'pis_retido', 'cofins_retido', 'csll', 'inss'];
  c_environments CONSTANT text[] := ARRAY['simulacao', 'homologacao', 'producao'];
  c_reversal_types CONSTANT text[] := ARRAY['finance.settlement.reversed', 'finance.transfer.reversed', 'banking.reconciliation.undone',
    'fiscal.document.cancelled', 'finance.withholding.reversed', 'inventory.movement.reversed'];
  c_inventory_types CONSTANT text[] := ARRAY['inventory.receipt.posted', 'inventory.cogs.posted', 'inventory.adjustment.posted', 'inventory.production.posted',
    'inventory.service_order.consumed', 'inventory.movement.reversed', 'inventory.purchase_return.posted'];
  c_uuid CONSTANT text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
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
       'taxKind', 'movementIds', 'returnOf', 'costDifferenceCents']) LIMIT 1;
  END IF;
  IF v_bad IS NULL THEN
    SELECT k INTO v_bad FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line, pg_catalog.jsonb_object_keys(line) AS k
     WHERE k <> ALL (ARRAY['role', 'amountCents', 'basis', 'categoryId', 'costCenterId', 'bankAccountId', 'ledgerEntryId', 'taxKind', 'productId', 'locationId', 'lotId', 'movementId']) LIMIT 1;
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
  -- F5-H1: evento do estoque ⇔ domínio inventory; lista de movimentos (uuid, sem repetição) obrigatória no estoque; devolução
  -- (`returnOf`, uuid) e diferença de custo (`costDifferenceCents`, inteiro, só e sempre na devolução de compra) só no estoque.
  IF v_inventory <> (NEW.event_type = ANY (c_inventory_types))
     OR (v_inventory AND (pg_catalog.jsonb_typeof(v_payload -> 'refs' -> 'movementIds') IS DISTINCT FROM 'array'
       OR pg_catalog.jsonb_array_length(v_payload -> 'refs' -> 'movementIds') NOT BETWEEN 1 AND 2000
       OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_payload -> 'refs' -> 'movementIds') AS movement
                   WHERE pg_catalog.jsonb_typeof(movement) IS DISTINCT FROM 'string' OR (movement #>> '{}') !~ c_uuid)
       OR (SELECT pg_catalog.count(DISTINCT movement) FROM pg_catalog.jsonb_array_elements(v_payload -> 'refs' -> 'movementIds') AS movement)
          <> pg_catalog.jsonb_array_length(v_payload -> 'refs' -> 'movementIds')))
     OR (NOT v_inventory AND (v_payload -> 'refs' ?| ARRAY['movementIds', 'returnOf', 'costDifferenceCents']))
     OR ((NEW.event_type = 'inventory.purchase_return.posted') <> (v_payload -> 'refs' ? 'costDifferenceCents'))
     OR (v_payload -> 'refs' ? 'costDifferenceCents' AND (pg_catalog.jsonb_typeof(v_payload -> 'refs' -> 'costDifferenceCents') IS DISTINCT FROM 'number'
       OR (v_payload -> 'refs' ->> 'costDifferenceCents')::numeric <> pg_catalog.trunc((v_payload -> 'refs' ->> 'costDifferenceCents')::numeric)
       OR pg_catalog.abs((v_payload -> 'refs' ->> 'costDifferenceCents')::numeric) > 9007199254740991))
     OR (v_payload -> 'refs' ? 'returnOf' AND (pg_catalog.jsonb_typeof(v_payload -> 'refs' -> 'returnOf') IS DISTINCT FROM 'string'
       OR (v_payload -> 'refs' ->> 'returnOf') !~ c_uuid OR NEW.event_type = ANY (c_reversal_types))) THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVENTORY',
      DETAIL = 'Evento do estoque: domínio inventory e a lista de movimentos; devolução e diferença de custo só no estoque (a diferença só na devolução de compra).';
  END IF;
  -- F5-H1: valor_estoque só no estoque e, nele, só valor_estoque — fora do razão financeiro e sem conta, com produto, depósito e o
  -- movimento (da lista), lote só quando há; os campos do estoque nunca fora dele.
  PERFORM 1 FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line
   WHERE ((line ->> 'role') = 'valor_estoque') <> v_inventory
      OR (v_inventory AND (line ->> 'basis' IS NOT NULL OR line ->> 'ledgerEntryId' IS NOT NULL OR line ->> 'bankAccountId' IS NOT NULL
        OR line ->> 'categoryId' IS NOT NULL OR line ->> 'costCenterId' IS NOT NULL
        OR pg_catalog.jsonb_typeof(line -> 'productId') IS DISTINCT FROM 'string' OR (line ->> 'productId') !~ c_uuid
        OR pg_catalog.jsonb_typeof(line -> 'locationId') IS DISTINCT FROM 'string' OR (line ->> 'locationId') !~ c_uuid
        OR pg_catalog.jsonb_typeof(line -> 'movementId') IS DISTINCT FROM 'string' OR (line ->> 'movementId') !~ c_uuid
        OR (line ? 'lotId' AND (pg_catalog.jsonb_typeof(line -> 'lotId') IS DISTINCT FROM 'string' OR (line ->> 'lotId') !~ c_uuid))
        OR NOT ((v_payload -> 'refs' -> 'movementIds') ? (line ->> 'movementId'))))
      OR (NOT v_inventory AND (line ?| ARRAY['productId', 'locationId', 'lotId', 'movementId']));
  IF FOUND OR (v_inventory AND (SELECT pg_catalog.count(DISTINCT line ->> 'movementId') FROM pg_catalog.jsonb_array_elements(v_payload -> 'lines') AS line)
                               <> pg_catalog.jsonb_array_length(v_payload -> 'lines')) THEN
    RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVENTORY',
      DETAIL = 'Linha do estoque: valor_estoque fora do razão e sem conta, com produto, depósito e um movimento da lista (uma linha por movimento).';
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
      WHEN 'inventory.movement.reversed' THEN ARRAY['inventory.receipt.posted', 'inventory.cogs.posted', 'inventory.adjustment.posted', 'inventory.production.posted',
        'inventory.service_order.consumed']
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

-- 3. Um estorno por evento, menos no estoque ---------------------------------------------------------------

CREATE UNIQUE INDEX accounting_events_one_reversal_key_f5 ON public.accounting_events USING btree (tenant_id, company_id, reversal_of) WHERE ((reversal_of IS NOT NULL) AND (source_domain <> 'inventory'::text));
DROP INDEX public.accounting_events_one_reversal_key;
ALTER INDEX public.accounting_events_one_reversal_key_f5 RENAME TO accounting_events_one_reversal_key;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------
DO $f5h1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_check pg_catalog.regprocedure := 'dz23_private.accounting_event_check()'::pg_catalog.regprocedure;
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                  WHERE c.conrelid = 'public.accounting_events'::pg_catalog.regclass AND c.conname = 'accounting_events_domain_check' AND c.convalidated
                    AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(c.oid), '''inventory''') > 0
                    AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(c.oid), '''fiscal''') > 0) THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_CONSTRAINT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.accounting_events'::pg_catalog.regclass AND t.tgname = 'trg_accounting_events_check' AND NOT t.tgisinternal
                    AND t.tgenabled <> 'D' AND t.tgfoid = v_check) THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                  WHERE p.oid = v_check AND p.proowner = v_migrator AND NOT p.prosecdef
                    AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
                    AND pg_catalog.strpos(p.prosrc, 'DZ23_ACCOUNTING_EVENT_INVENTORY') > 0
                    AND pg_catalog.strpos(p.prosrc, 'DZ23_ACCOUNTING_EVENT_FISCAL') > 0)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                 WHERE p.oid = v_check
                   AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee IN (0, v_app)))) THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_FUNCTION_UNSAFE:%', v_check;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i
                  WHERE i.indexrelid = pg_catalog.to_regclass('public.accounting_events_one_reversal_key') AND i.indisunique AND i.indisvalid
                    AND i.indrelid = 'public.accounting_events'::pg_catalog.regclass
                    AND pg_catalog.strpos(pg_catalog.pg_get_expr(i.indpred, i.indrelid), '''inventory''') > 0)
     OR pg_catalog.to_regclass('public.accounting_events_one_reversal_key_f5') IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_INDEX';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS class_row
                  WHERE class_row.oid = 'public.accounting_events'::pg_catalog.regclass AND class_row.relrowsecurity AND class_row.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_RLS';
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
    RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5h1_check$;

SET LOCAL search_path TO DEFAULT;
