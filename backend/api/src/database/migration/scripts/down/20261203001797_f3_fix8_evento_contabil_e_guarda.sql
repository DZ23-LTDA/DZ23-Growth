-- Desfaz a 20261203001797_f3_fix8_evento_contabil_e_guarda.sql (F3-FIX8): volta o corpo de
-- dz23_private.accounting_event_check() ao da 20261203001770_f3_eventos_contabeis.sql e o de
-- dz23_private.f3_anonymize_party_finance(...) ao da 20261203001795_f3_fix7a_lgpd_guarda_ausente.sql (mesmas
-- assinaturas, donos e ACL) e apaga dz23_private.f3_privacy_text_identifies_any(text, text, text[]).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação,
-- como dz23_migrator:
--   BEGIN; \i down/20261203001797_f3_fix8_evento_contabil_e_guarda.sql  COMMIT;
-- Depois apague a linha 20261203001797_f3_fix8_evento_contabil_e_guarda.sql de schema_migrations.
-- ATENÇÃO: sem a 001797, o gatilho volta a aceitar chave fora do contrato em source/audit/correlation/ruleVersion,
-- linha sem papel e valor não inteiro, e a anonimização volta a usar só o 1º registro de guarda.
-- Não apaga dado (eventos e guarda gravados ficam; o gatilho só confere o que entra).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix8_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX8_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f3_anonymize_party_finance(text, text, uuid, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.accounting_event_check()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f3_privacy_text_identifies(text, text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX8_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001770 e a 20261203001795 precisam estar aplicadas.';
  END IF;
END
$f3fix8_down_role$;

-- Corpo da 20261203001770 (texto igual).
CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check() RETURNS trigger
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

-- Corpo da 20261203001795 (texto igual).
CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd';
  v_label text;
  v_request uuid;
  v_name text;
  v_document text;
  v_normalized text;
  v_words text;
  v_pattern text;
  v_open_receivables integer := 0;
  v_open_payables integer := 0;
  v_active_charges integer := 0;
  v_active_mandates integer := 0;
  v_pending_unapplied integer := 0;
  c_documents integer := 0;
  c_document_texts integer := 0;
  c_ledger integer := 0;
  c_charges integer := 0;
  c_transactions integer := 0;
  c_mandates integer := 0;
  c_rules integer := 0;
  c_import_rows integer := 0;
  c_dunning_preferences integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL OR p_protocol IS NULL
     OR p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A anonimização do financeiro só vale para a empresa da transação e um protocolo LGPD-AAAA-NNNNNN.';
  END IF;
  v_label := 'Titular anonimizado ' || p_protocol;

  -- Pessoa desta empresa já anonimizada por ESTE protocolo (o nome é o rótulo dele).
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL AND p.name = v_label;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada por este protocolo, nesta empresa, tem o financeiro anonimizado.';
  END IF;
  -- O pedido de anonimização/eliminação deste protocolo, em aberto (a transação do serviço fecha depois).
  SELECT r.id INTO v_request
    FROM public.privacy_subject_requests r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.protocol = p_protocol
     AND (r.party_id IS NULL OR r.party_id = p_party_id)
     AND r.type = ANY (ARRAY['anonimizacao', 'eliminacao'])
     AND r.status = ANY (ARRAY['aberto', 'em_andamento'])
     AND r.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN' USING ERRCODE = '42501',
      DETAIL = 'O financeiro só é anonimizado dentro do pedido de anonimização ou eliminação em aberto.';
  END IF;

  -- Defesa em profundidade: com pendência no financeiro, nada muda (o serviço já devolve 409 antes).
  SELECT pg_catalog.count(*) FILTER (WHERE d.direction = 'receber'), pg_catalog.count(*) FILTER (WHERE d.direction = 'pagar')
    INTO v_open_receivables, v_open_payables
    FROM public.fin_installments i
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND d.party_id = p_party_id
     AND i.status = ANY (ARRAY['aberta', 'parcial']);
  SELECT pg_catalog.count(*) INTO v_active_charges
    FROM public.fin_charges c
    JOIN public.fin_installments i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND d.party_id = p_party_id
     AND c.status = ANY (ARRAY['criando', 'ativa']);
  SELECT pg_catalog.count(*) INTO v_active_mandates
    FROM public.fin_pix_mandates m
   WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id
     AND m.status = ANY (ARRAY['criando', 'aguardando_autorizacao', 'ativa']);
  SELECT pg_catalog.count(*) INTO v_pending_unapplied
    FROM public.fin_unapplied_payments u
    JOIN public.fin_installments i ON i.tenant_id = u.tenant_id AND i.company_id = u.company_id AND i.id = u.installment_id
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE u.tenant_id = p_tenant_id AND u.company_id = p_company_id AND d.party_id = p_party_id
     AND u.status = 'pendente';
  IF v_open_receivables + v_open_payables + v_active_charges + v_active_mandates + v_pending_unapplied > 0 THEN
    RAISE EXCEPTION 'PARTY_HAS_OPEN_FINANCE' USING ERRCODE = '55000',
      DETAIL = pg_catalog.format('a receber %s, a pagar %s, cobranças %s, Pix Automático %s, pagamentos sem título %s',
        v_open_receivables, v_open_payables, v_active_charges, v_active_mandates, v_pending_unapplied);
  END IF;

  -- Nome e documento antigos: do registro de guarda deste pedido (o do cadastro tem prioridade sobre o do banco).
  SELECT rr.retained_name, rr.retained_document_value INTO v_name, v_document
    FROM public.privacy_retention_records rr
   WHERE rr.tenant_id = p_tenant_id AND rr.company_id = p_company_id AND rr.request_id = v_request AND rr.party_id = p_party_id
   ORDER BY (rr.source = 'fin_bank_transaction'), rr.created_at, rr.id
   LIMIT 1;
  -- F3-FIX7a: sem o registro de guarda deste pedido, o nome e o documento antigos ficariam nulos e nenhum texto seria
  -- trocado (a função devolveria contagens de "sucesso" com o dado pessoal intacto). Falha fechada: com financeiro
  -- da pessoa (título, Pix Automático ou lançamento do razão ligado a ela) e sem registro, recusa; com registro, ele
  -- precisa trazer o nome ou o documento. Sem financeiro nenhum, não há texto a trocar (segue, como antes).
  -- (Consulta de dados da empresa da transação, sob a RLS dela, dentro da função: não é trava de migração.)
  IF NOT FOUND THEN
    IF (EXISTS (SELECT 1 FROM public.fin_documents d WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id)
        OR EXISTS (SELECT 1 FROM public.fin_pix_mandates m WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id)
        OR EXISTS (SELECT 1 FROM public.fin_ledger_entries e WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.party_id = p_party_id)) THEN
      RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_MISSING' USING ERRCODE = '42501',
        DETAIL = 'A pessoa tem financeiro e o registro de guarda deste pedido não foi gravado; nada foi anonimizado no financeiro.';
    END IF;
  ELSIF NULLIF(dz23_private.search_normalize(v_name), '') IS NULL
        AND NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(v_document, '')), '[^0-9A-Z]', '', 'g'), '') IS NULL THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_EMPTY' USING ERRCODE = '42501',
      DETAIL = 'O registro de guarda deste pedido não tem nome nem documento; nada foi anonimizado no financeiro.';
  END IF;
  -- F3-FIX7a: o documento guardado é comparado sem máscara (o texto também é limpo assim em f3_privacy_text_identifies).
  v_document := NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(v_document, '')), '[^0-9A-Z]', '', 'g'), '');
  v_normalized := NULLIF(dz23_private.search_normalize(v_name), '');
  -- Palavras do nome com 3+ letras, sem os conectores (os mesmos do texto livre da F2), a mais longa primeiro.
  SELECT pg_catalog.string_agg(pg_catalog.regexp_replace(w.word, '([^a-z0-9])', '\\\1', 'g'), '|' ORDER BY pg_catalog.char_length(w.word) DESC, w.word)
    INTO v_words
    FROM pg_catalog.regexp_split_to_table(COALESCE(v_normalized, ''), ' ') AS w(word)
   WHERE pg_catalog.char_length(w.word) >= 3 AND w.word <> ALL (ARRAY['das', 'dos', 'van', 'von', 'del']);
  v_pattern := CASE WHEN v_words IS NULL THEN NULL ELSE '(^|[^a-z0-9])(' || v_words || ')($|[^a-z0-9])' END;

  -- A exceção das guardas: chave local da transação, ligada só em volta das gravações.
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true);

  -- Títulos: ficam (guarda); descrição e observação que citam a pessoa viram o rótulo.
  SELECT pg_catalog.count(*) INTO c_document_texts
    FROM public.fin_documents d
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id
     AND ((d.description IS DISTINCT FROM v_label AND dz23_private.f3_privacy_text_identifies(d.description, v_pattern, v_document))
       OR (d.notes IS DISTINCT FROM v_label AND dz23_private.f3_privacy_text_identifies(d.notes, v_pattern, v_document)));
  UPDATE public.fin_documents d
     SET description = CASE WHEN dz23_private.f3_privacy_text_identifies(d.description, v_pattern, v_document) THEN v_label ELSE d.description END,
         notes = CASE WHEN dz23_private.f3_privacy_text_identifies(d.notes, v_pattern, v_document) THEN v_label ELSE d.notes END,
         retention_until = GREATEST(d.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = d.tenant_id AND rr.company_id = d.company_id AND rr.request_id = v_request
               AND rr.source = 'fin_document' AND rr.source_id = d.id::text),
           pg_catalog.make_date(EXTRACT(year FROM GREATEST(d.competence_date,
             (SELECT pg_catalog.max(i.due_date) FROM public.fin_installments i WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id),
             (SELECT pg_catalog.max(s.paid_on) FROM public.fin_settlements s JOIN public.fin_installments i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
               WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id)))::integer + 5, 12, 31))),
         updated_by = c_actor
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id;
  GET DIAGNOSTICS c_documents = ROW_COUNT;

  -- Razão: valores e datas intactos (o DRE e os saldos fecham igual); só a descrição que cita a pessoa.
  UPDATE public.fin_ledger_entries e
     SET description = v_label
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id
     AND (e.party_id = p_party_id OR EXISTS (
       SELECT 1 FROM public.fin_documents d
        WHERE d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id AND d.party_id = p_party_id))
     AND e.description IS DISTINCT FROM v_label
     AND dz23_private.f3_privacy_text_identifies(e.description, v_pattern, v_document);
  GET DIAGNOSTICS c_ledger = ROW_COUNT;

  -- Cobranças das parcelas da pessoa: o pagador vira a marca; a guarda é a do título.
  UPDATE public.fin_charges c
     SET payer = pg_catalog.jsonb_build_object('anonymized', true, 'protocol', p_protocol, 'name', v_label,
                   'document', NULL, 'email', NULL, 'phone', NULL, 'address', NULL),
         description = CASE WHEN dz23_private.f3_privacy_text_identifies(c.description, v_pattern, v_document) THEN v_label ELSE c.description END,
         retention_until = GREATEST(c.retention_until, d.retention_until),
         updated_by = c_actor
    FROM public.fin_installments i
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id
     AND i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
     AND d.party_id = p_party_id;
  GET DIAGNOSTICS c_charges = ROW_COUNT;

  -- Extrato: as linhas da pessoa são as do registro de guarda deste pedido (o serviço achou pelo documento,
  -- pela conciliação ou pelo nome). O nome da contraparte vira o rótulo; o documento sai; valor e data ficam.
  UPDATE public.fin_bank_transactions t
     SET counterparty_name = CASE WHEN t.counterparty_name IS NULL THEN NULL ELSE v_label END,
         counterparty_document = NULL,
         description = CASE
           WHEN dz23_private.f3_privacy_text_identifies(t.description, v_pattern, v_document)
             OR dz23_private.f3_privacy_text_identifies(t.description, NULL, rr.retained_document_value)
             OR (NULLIF(dz23_private.search_normalize(t.counterparty_name), '') IS NOT NULL
                 AND pg_catalog.strpos(dz23_private.search_normalize(t.description), dz23_private.search_normalize(t.counterparty_name)) > 0)
           THEN v_label ELSE t.description END,
         retention_until = GREATEST(t.retention_until, rr.retention_until),
         updated_by = c_actor
    FROM public.privacy_retention_records rr
   WHERE rr.tenant_id = p_tenant_id AND rr.company_id = p_company_id AND rr.request_id = v_request AND rr.party_id = p_party_id
     AND rr.source = 'fin_bank_transaction'
     AND t.tenant_id = p_tenant_id AND t.company_id = p_company_id AND t.id::text = rr.source_id;
  GET DIAGNOSTICS c_transactions = ROW_COUNT;

  -- Pix Automático: fica (guarda pelo registro deste pedido ou pelo fato mais recente).
  UPDATE public.fin_pix_mandates m
     SET retention_until = GREATEST(m.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = m.tenant_id AND rr.company_id = m.company_id AND rr.request_id = v_request
               AND rr.source = 'fin_pix_mandate' AND rr.source_id = m.id::text),
           pg_catalog.make_date(EXTRACT(year FROM GREATEST(m.start_date, m.end_date, (m.authorized_at)::date, (m.cancelled_at)::date))::integer + 5, 12, 31))),
         updated_by = c_actor
   WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id;
  GET DIAGNOSTICS c_mandates = ROW_COUNT;

  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', '', true);

  -- Regras aprendidas da conciliação da pessoa (ou com o nome dela): desligadas e sem o nome.
  UPDATE public.fin_reconciliation_rules r
     SET match_text = 'titular anonimizado', active = false, updated_by = c_actor
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id
     AND (r.party_id = p_party_id OR (v_normalized IS NOT NULL AND r.match_text = v_normalized))
     AND (r.match_text <> 'titular anonimizado' OR r.active);
  GET DIAGNOSTICS c_rules = ROW_COUNT;

  -- Linhas da planilha do financeiro (C7) da pessoa: esvaziadas, como a F2 faz com as outras planilhas.
  UPDATE public.data_import_rows r
     SET raw = '[]'::jsonb, normalized = NULL, errors = '[]'::jsonb, updated_at = pg_catalog.now()
    FROM public.data_import_batches b
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id
     AND b.tenant_id = p_tenant_id AND b.company_id = p_company_id AND b.id = r.batch_id
     AND b.target = 'finance-titles'
     AND (r.raw <> '[]'::jsonb OR r.normalized IS NOT NULL OR r.errors <> '[]'::jsonb)
     AND ((r.normalized ->> 'partyId') = p_party_id::text
       OR EXISTS (SELECT 1 FROM public.fin_documents d
                   WHERE d.tenant_id = r.tenant_id AND d.company_id = r.company_id AND d.id = r.record_id AND d.party_id = p_party_id));
  GET DIAGNOSTICS c_import_rows = ROW_COUNT;

  -- Régua (E7, mesma onda): as preferências da pessoa (canais, motivo e o hash do token do link "não quero
  -- mais receber") são apagadas. As mensagens ficam (só canal, situação, horários e o hash do corpo: a E7 não
  -- guarda destinatário nem texto) e a régua não envia para pessoa anonimizada. Só quando a tabela existe
  -- (a ordem do commit põe a 001600 antes desta).
  IF pg_catalog.to_regclass('public.fin_party_dunning_prefs') IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.fin_party_dunning_prefs WHERE tenant_id = $1 AND company_id = $2 AND party_id = $3'
      USING p_tenant_id, p_company_id, p_party_id;
    GET DIAGNOSTICS c_dunning_preferences = ROW_COUNT;
  END IF;

  RETURN pg_catalog.jsonb_build_object('documents', c_documents, 'documentTexts', c_document_texts, 'ledgerEntries', c_ledger,
    'charges', c_charges, 'bankTransactions', c_transactions, 'pixMandates', c_mandates, 'reconciliationRules', c_rules,
    'importRows', c_import_rows, 'dunningPreferences', c_dunning_preferences);
END;
$anonymize$;
ALTER FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) TO dz23_app;

-- A auxiliar só a 001797 usa (o corpo de volta não a chama).
DROP FUNCTION dz23_private.f3_privacy_text_identifies_any(text, text, text[]);

-- Conferência final: falha (e desfaz tudo) se as funções não voltaram como devem.
DO $f3fix8_down_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_anonymize pg_catalog.regprocedure := 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)'::pg_catalog.regprocedure;
  v_check pg_catalog.regprocedure := 'dz23_private.accounting_event_check()'::pg_catalog.regprocedure;
BEGIN
  IF v_migrator IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX8_DOWN_ROLE_MISSING';
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = v_anonymize AND p.proowner = v_migrator AND p.prosecdef
     AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
     AND pg_catalog.strpos(p.prosrc, 'PRIVACY_RETENTION_RECORD_MISSING') > 0 AND pg_catalog.strpos(p.prosrc, 'f3_privacy_text_identifies_any') = 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_FIX8_DOWN_FUNCTION_UNSAFE:%', v_anonymize;
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = v_check AND p.proowner = v_migrator AND NOT p.prosecdef
     AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
     AND pg_catalog.strpos(p.prosrc, 'DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE') = 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_FIX8_DOWN_FUNCTION_UNSAFE:%', v_check;
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = v_anonymize AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0));
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_FIX8_DOWN_FUNCTION_PUBLIC:%', v_anonymize;
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', v_anonymize, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX8_DOWN_APP_ACCESS';
  END IF;
END
$f3fix8_down_check$;

SET LOCAL search_path TO DEFAULT;
