-- Desfaz a 20261203001800_f3_guarda_por_classe.sql (F3-GUARDA + F3-EXPURGO): volta as funções de anonimização do
-- financeiro e do DDA aos corpos da 20261203001797_f3_fix8_evento_contabil_e_guarda.sql e da
-- 20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql (CREATE OR REPLACE: mesma assinatura, dono e ACL), tira classe e
-- versão de privacy_retention_records e apaga a política por classe, a trava de processo, a trilha do expurgo e as funções
-- do prazo e do expurgo.
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação,
-- como dz23_migrator:
--   BEGIN; \i down/20261203001800_f3_guarda_por_classe.sql  COMMIT;
-- Com a 20261203001801 aplicada recusa (DZ23_F3_GUARDA_DOWN_DEPENDENT_MIGRATION): ordem inversa (F3-FIX9).
-- Fora de uma transação explícita recusa (DZ23_F3_GUARDA_DOWN_NOT_IN_TRANSACTION) antes de qualquer mudança (F3-FIX9).
-- Depois apague a linha 20261203001800_f3_guarda_por_classe.sql de schema_migrations.
-- RECUSA, sem mudar nada:
--   - DZ23_F3_GUARDA_DOWN_HAS_PURGE: o expurgo já eliminou algo (privacy_purge_events com linha). O que saiu não volta e a
--     trilha da eliminação não pode sumir;
--   - DZ23_F3_GUARDA_DOWN_HAS_ROWS: há rodada do expurgo registrada (privacy_purge_runs), trava de processo
--     (privacy_legal_holds), registro de guarda com classe (privacy_retention_records.policy_class) ou versão nova /
--     validada da política (privacy_retention_policies): o dado se perderia.
-- A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off): "vazio" não mente.
-- ATENÇÃO: sem a 001800, a anonimização volta a gravar "31/12 do 5º ano" com a base genérica e a rotina
-- lgpd-expurgo-guarda falha (função ausente); o código da F3-GUARDA precisa sair junto.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
-- A FK do evento para a rodada é adiável: confere já o que estiver pendente na transação (senão o ALTER TABLE recusa).
SET CONSTRAINTS ALL IMMEDIATE;
SELECT pg_catalog.set_config('search_path', '', true);

-- F3-FIX9 (item 15, auditoria Qwen do lote 11): só dentro de uma transação explícita. Fora de BEGIN (cada comando na sua
-- transação, ou o arquivo inteiro numa transação implícita de um comando só) o início da transação é o do comando.
DO $f3guarda_down_tx$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN; \i down/20261203001800_f3_guarda_por_classe.sql  COMMIT;';
  END IF;
END
$f3guarda_down_tx$;

-- F3-FIX9: ordem inversa. A 20261203001801 usa o que este down apaga (o CHECK do evento contábil chama
-- is_business_time_zone; as funções da guarda chamam privacy_business_date): desfaça a 001801 antes.
DO $f3guarda_down_tx_dep$
BEGIN
  IF pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL THEN
    PERFORM 1 FROM public.schema_migrations WHERE filename = '20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql';
    IF FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_DEPENDENT_MIGRATION:20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql'
        USING HINT = 'Desfaça antes a 20261203001801 (down/ e a linha em schema_migrations): os downs vão em ordem inversa.';
    END IF;
  END IF;
END
$f3guarda_down_tx_dep$;

DO $f3guarda_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.privacy_retention_policies') IS NULL
     OR pg_catalog.to_regclass('public.privacy_purge_events') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.privacy_purge_expired(text, text, text, integer)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001800_f3_guarda_por_classe.sql não está aplicada.';
  END IF;
END
$f3guarda_down_role$;

LOCK TABLE public.privacy_purge_events IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.privacy_purge_runs IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.privacy_legal_holds IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.privacy_retention_records IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.privacy_retention_policies IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.privacy_purge_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_purge_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_legal_holds NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_retention_records NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_retention_policies NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f3guarda_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privacy_purge_events) THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_HAS_PURGE'
      USING HINT = 'O expurgo já eliminou registros ou arquivos: o que saiu não volta e a trilha da eliminação fica. O down não roda.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_purge_runs) THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_HAS_ROWS:privacy_purge_runs'
      USING HINT = 'Há rodada do expurgo registrada (mesmo simulada); exporte/arquive antes de desfazer.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_legal_holds) THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_HAS_ROWS:privacy_legal_holds'
      USING HINT = 'Há trava de processo registrada; ela se perderia.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_retention_records AS r WHERE r.policy_class IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_HAS_ROWS:privacy_retention_records.policy_class'
      USING HINT = 'Há registro de guarda gravado com a classe da matriz; a classe e a versão se perderiam.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_retention_policies AS p WHERE p.version > 1 OR p.validated_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_DOWN_HAS_ROWS:privacy_retention_policies'
      USING HINT = 'Há versão nova ou validada da política de guarda; ela se perderia.';
  END IF;
END
$f3guarda_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.privacy_retention_records FORCE ROW LEVEL SECURITY;

-- Anonimizações de volta aos corpos da 001797 (financeiro) e da 001750 (DDA).
CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd';
  v_label text;
  v_request uuid;
  v_records integer := 0;
  v_names text[];
  v_bank_names text[];
  v_documents text[];
  v_normalized text[];
  v_has_finance boolean;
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

  -- Pessoa com financeiro (título, Pix Automático ou lançamento do razão ligado a ela): o que exige a guarda.
  -- (Consulta de dados da empresa da transação, sob a RLS dela, dentro da função: não é trava de migração.)
  v_has_finance := EXISTS (SELECT 1 FROM public.fin_documents d WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id)
    OR EXISTS (SELECT 1 FROM public.fin_pix_mandates m WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id)
    OR EXISTS (SELECT 1 FROM public.fin_ledger_entries e WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.party_id = p_party_id);

  -- F3-FIX8: nome e documento antigos de TODOS os registros de guarda deste pedido (antes: LIMIT 1, o 1º registro).
  -- Nomes: os dos registros do cadastro/títulos/Pix (o do cadastro); só sem nenhum, os das linhas do extrato.
  -- Documentos: todos, sem máscara (o CHECK do registro já guarda só letras e dígitos).
  SELECT pg_catalog.count(*)::integer,
         pg_catalog.array_agg(DISTINCT rr.retained_name ORDER BY rr.retained_name)
           FILTER (WHERE rr.source <> 'fin_bank_transaction' AND NULLIF(dz23_private.search_normalize(rr.retained_name), '') IS NOT NULL),
         pg_catalog.array_agg(DISTINCT rr.retained_name ORDER BY rr.retained_name)
           FILTER (WHERE rr.source = 'fin_bank_transaction' AND NULLIF(dz23_private.search_normalize(rr.retained_name), '') IS NOT NULL),
         pg_catalog.array_agg(DISTINCT pg_catalog.regexp_replace(pg_catalog.upper(rr.retained_document_value), '[^0-9A-Z]', '', 'g')
             ORDER BY pg_catalog.regexp_replace(pg_catalog.upper(rr.retained_document_value), '[^0-9A-Z]', '', 'g'))
           FILTER (WHERE NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(rr.retained_document_value, '')), '[^0-9A-Z]', '', 'g'), '') IS NOT NULL)
    INTO v_records, v_names, v_bank_names, v_documents
    FROM public.privacy_retention_records rr
   WHERE rr.tenant_id = p_tenant_id AND rr.company_id = p_company_id AND rr.request_id = v_request AND rr.party_id = p_party_id;
  v_names := COALESCE(v_names, v_bank_names);
  -- Falha fechada SÓ para quem tem financeiro: sem registro (a função não trocaria texto nenhum e devolveria contagens
  -- de "sucesso") ou com registros sem nome nem documento. Sem financeiro nenhum não há texto a trocar: segue.
  IF v_has_finance AND v_records = 0 THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_MISSING' USING ERRCODE = '42501',
      DETAIL = 'A pessoa tem financeiro e o registro de guarda deste pedido não foi gravado; nada foi anonimizado no financeiro.';
  ELSIF v_has_finance AND v_names IS NULL AND v_documents IS NULL THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_EMPTY' USING ERRCODE = '42501',
      DETAIL = 'Os registros de guarda deste pedido não têm nome nem documento; nada foi anonimizado no financeiro.';
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT dz23_private.search_normalize(n.name)) INTO v_normalized
    FROM pg_catalog.unnest(COALESCE(v_names, ARRAY[]::text[])) AS n(name);
  -- Palavras dos nomes com 3+ letras, sem os conectores (os mesmos do texto livre da F2), a mais longa primeiro.
  SELECT pg_catalog.string_agg(w.escaped, '|' ORDER BY pg_catalog.char_length(w.word) DESC, w.word)
    INTO v_words
    FROM (SELECT DISTINCT x.word, pg_catalog.regexp_replace(x.word, '([^a-z0-9])', '\\\1', 'g') AS escaped
            FROM pg_catalog.unnest(COALESCE(v_normalized, ARRAY[]::text[])) AS n(normalized),
                 pg_catalog.regexp_split_to_table(n.normalized, ' ') AS x(word)
           WHERE pg_catalog.char_length(x.word) >= 3 AND x.word <> ALL (ARRAY['das', 'dos', 'van', 'von', 'del'])) AS w;
  v_pattern := CASE WHEN v_words IS NULL THEN NULL ELSE '(^|[^a-z0-9])(' || v_words || ')($|[^a-z0-9])' END;

  -- A exceção das guardas: chave local da transação, ligada só em volta das gravações.
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true);

  -- Títulos: ficam (guarda); descrição e observação que citam a pessoa viram o rótulo.
  SELECT pg_catalog.count(*) INTO c_document_texts
    FROM public.fin_documents d
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id
     AND ((d.description IS DISTINCT FROM v_label AND dz23_private.f3_privacy_text_identifies_any(d.description, v_pattern, v_documents))
       OR (d.notes IS DISTINCT FROM v_label AND dz23_private.f3_privacy_text_identifies_any(d.notes, v_pattern, v_documents)));
  UPDATE public.fin_documents d
     SET description = CASE WHEN dz23_private.f3_privacy_text_identifies_any(d.description, v_pattern, v_documents) THEN v_label ELSE d.description END,
         notes = CASE WHEN dz23_private.f3_privacy_text_identifies_any(d.notes, v_pattern, v_documents) THEN v_label ELSE d.notes END,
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
     AND dz23_private.f3_privacy_text_identifies_any(e.description, v_pattern, v_documents);
  GET DIAGNOSTICS c_ledger = ROW_COUNT;

  -- Cobranças das parcelas da pessoa: o pagador vira a marca; a guarda é a do título.
  UPDATE public.fin_charges c
     SET payer = pg_catalog.jsonb_build_object('anonymized', true, 'protocol', p_protocol, 'name', v_label,
                   'document', NULL, 'email', NULL, 'phone', NULL, 'address', NULL),
         description = CASE WHEN dz23_private.f3_privacy_text_identifies_any(c.description, v_pattern, v_documents) THEN v_label ELSE c.description END,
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
           WHEN dz23_private.f3_privacy_text_identifies_any(t.description, v_pattern, v_documents)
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

  -- Regras aprendidas da conciliação da pessoa (ou com um dos nomes dela): desligadas e sem o nome.
  UPDATE public.fin_reconciliation_rules r
     SET match_text = 'titular anonimizado', active = false, updated_by = c_actor
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id
     AND (r.party_id = p_party_id OR (v_normalized IS NOT NULL AND r.match_text = ANY (v_normalized)))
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
  -- guarda destinatário nem texto) e a régua não envia para pessoa anonimizada. Só quando a tabela existe.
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

CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_dda(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text, p_document text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd';
  c_legal_basis CONSTANT text := 'LGPD art. 16, I — guarda para cumprimento de obrigação legal ou regulatória (fiscal e contábil, 5 anos)';
  v_label text;
  v_request uuid;
  v_document text;
  v_count integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL OR p_protocol IS NULL
     OR p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A anonimização do DDA só vale para a empresa da transação e um protocolo LGPD-AAAA-NNNNNN.';
  END IF;
  v_label := 'Titular anonimizado ' || p_protocol;

  -- Pessoa desta empresa já anonimizada por ESTE protocolo (o nome é o rótulo dele).
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL AND p.name = v_label;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada por este protocolo, nesta empresa, tem o DDA anonimizado.';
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
      DETAIL = 'O DDA só é anonimizado dentro do pedido de anonimização ou eliminação em aberto.';
  END IF;

  -- Documento antigo da pessoa (o serviço passa o do cadastro, lido antes de limpar): só letras e dígitos, 8+.
  v_document := NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(p_document, '')), '[^0-9A-Z]', '', 'g'), '');
  IF v_document IS NOT NULL AND pg_catalog.char_length(v_document) < 8 THEN
    v_document := NULL;
  END IF;

  -- Guarda: nome e documento que saem da tela, por boleto (31/12 do 5º ano depois do vencimento ou da decisão).
  INSERT INTO public.privacy_retention_records (tenant_id, company_id, request_id, party_id, source, source_id, retained_name,
      retained_document_kind, retained_document_value, retention_until, legal_basis, created_by, updated_by)
  SELECT b.tenant_id, b.company_id, v_request, p_party_id, 'fin_dda_boleto', b.id::text, b.beneficiary_name,
         CASE WHEN b.beneficiary_document ~ '^[0-9]{11}$' THEN 'cpf' WHEN b.beneficiary_document ~ '^[0-9A-Z]{12}[0-9]{2}$' THEN 'cnpj' END,
         CASE WHEN b.beneficiary_document ~ '^[0-9]{11}$' OR b.beneficiary_document ~ '^[0-9A-Z]{12}[0-9]{2}$' THEN b.beneficiary_document END,
         pg_catalog.make_date(EXTRACT(year FROM GREATEST(b.due_date, (b.decided_at)::date))::integer + 5, 12, 31),
         c_legal_basis, c_actor, c_actor
    FROM public.fin_dda_boletos b
   WHERE b.tenant_id = p_tenant_id AND b.company_id = p_company_id
     AND (b.party_id = p_party_id OR (v_document IS NOT NULL AND b.beneficiary_document = v_document))
     AND b.beneficiary_name IS DISTINCT FROM v_label
  ON CONFLICT (tenant_id, company_id, source, source_id) DO NOTHING;

  -- A exceção das guardas: chave local da transação, ligada só em volta da gravação.
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true);
  UPDATE public.fin_dda_boletos b
     SET beneficiary_name = v_label,
         beneficiary_document = '',
         retention_until = GREATEST(b.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = b.tenant_id AND rr.company_id = b.company_id AND rr.source = 'fin_dda_boleto' AND rr.source_id = b.id::text),
           pg_catalog.make_date(EXTRACT(year FROM GREATEST(b.due_date, (b.decided_at)::date))::integer + 5, 12, 31))),
         updated_by = c_actor
   WHERE b.tenant_id = p_tenant_id AND b.company_id = p_company_id
     AND (b.party_id = p_party_id OR (v_document IS NOT NULL AND b.beneficiary_document = v_document))
     AND b.beneficiary_name IS DISTINCT FROM v_label;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', '', true);
  RETURN v_count;
END;
$anonymize$;
DROP FUNCTION dz23_private.privacy_purge_expired(text, text, text, integer);
DROP TRIGGER trg_privacy_retention_records_policy ON public.privacy_retention_records;
DROP FUNCTION dz23_private.privacy_retention_record_policy();
DROP INDEX public.idx_privacy_retention_records_until;
ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_policy_fkey;
ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_policy_pair_check;
ALTER TABLE public.privacy_retention_records DROP COLUMN policy_version;
ALTER TABLE public.privacy_retention_records DROP COLUMN policy_class;
DROP FUNCTION dz23_private.privacy_retention_record_until(text, text, uuid);
DROP FUNCTION dz23_private.privacy_retention_record_holds(text, text, uuid);
DROP FUNCTION dz23_private.privacy_bank_transaction_documents(text, text, uuid);
DROP FUNCTION dz23_private.privacy_document_retention(text, text, uuid);
DROP FUNCTION dz23_private.privacy_document_holds(text, text, uuid);
DROP FUNCTION dz23_private.privacy_document_fact_date(text, text, uuid);
DROP FUNCTION dz23_private.privacy_retention_until(text, date, date[], boolean);
DROP FUNCTION dz23_private.privacy_retention_source_class(text);
DROP TABLE public.privacy_purge_events;
DROP TABLE public.privacy_purge_runs;
DROP TABLE public.privacy_legal_holds;
DROP FUNCTION dz23_private.privacy_legal_hold_guard();
DROP TABLE public.privacy_retention_policies;

SET LOCAL search_path TO DEFAULT;
