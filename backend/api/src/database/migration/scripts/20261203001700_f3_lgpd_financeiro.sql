-- F3-H1: a LGPD do titular (F2-H3) cobre o financeiro novo, com a guarda fiscal e contábil. Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Acrescenta 3 colunas, troca 1 regra de verificação,
-- cria 3 funções e 4 gatilhos e recria 4 gatilhos de guarda com uma condição; não cria tabela, não muda
-- privilégio de tabela e não altera nem apaga dado.
--
--   1. retention_until (date, nulo) em fin_documents, fin_charges e fin_pix_mandates (fin_bank_transactions já
--      tem, D1). Ninguém do app grava nela (sem GRANT de UPDATE); só a função da anonimização.
--   2. privacy_retention_records.source aceita 'fin_document', 'fin_bank_transaction' e 'fin_pix_mandate'
--      (a lista antiga continua; NOT VALID + VALIDATE).
--   3. dz23_private.f3_anonymize_party_finance(tenant, empresa, pessoa, protocolo) RETURNS jsonb
--      SECURITY DEFINER (dono dz23_migrator, search_path fixo), EXECUTE só para dz23_app (a rota de
--      anonimização já conferiu privacy_requests.approve e ver a pessoa). No padrão das funções da F2:
--        - só age na empresa da transação (as variáveis do RLS), em pessoa JÁ anonimizada com o nome do
--          protocolo ("Titular anonimizado LGPD-AAAA-NNNNNN") e com o pedido de anonimização/eliminação desse
--          protocolo em aberto (PERFORM/SELECT … IF NOT FOUND → recusa);
--        - defesa em profundidade: parcela aberta a receber ou a pagar, cobrança criando/ativa, Pix Automático
--          vivo ou pagamento sem título pendente → PARTY_HAS_OPEN_FINANCE (o serviço já devolve 409 antes);
--        - o nome e o documento antigos vêm do registro de guarda do próprio pedido (o serviço grava antes);
--        - MANTÉM (guarda legal) títulos, baixas, razão, cobranças, linhas de extrato e Pix Automático, com
--          retention_until = 31/12 do 5º ano depois do fato (o mesmo do registro de guarda);
--        - troca pelo rótulo "Titular anonimizado LGPD-…" o texto que identifica a pessoa (nome inteiro ou parte
--          com 3+ letras, documento ou e-mail) na descrição e observação do título, na descrição do razão e da
--          cobrança e na descrição da linha do extrato; o nome da contraparte do extrato vira o rótulo e o
--          documento dela sai (ficam na guarda). Valores e datas NUNCA mudam (o razão e o DRE fecham igual);
--        - o pagador da cobrança vira { anonymized: true, protocol, name: rótulo } (sem documento, e-mail,
--          telefone ou endereço);
--        - regra aprendida da conciliação da pessoa (ou com o nome dela) é desligada e perde o nome;
--        - linha de planilha do financeiro (alvo finance-titles, C7) ligada à pessoa (partyId) ou a título dela
--          é esvaziada, como a F2 faz com as outras planilhas;
--        - régua (E7): preferências da pessoa apagadas (as mensagens não guardam destinatário nem texto),
--          quando a tabela existe;
--        - devolve só contagens (sem dado pessoal).
--   Como a exceção fica fechada para todo o resto (padrão F2-FIX12): os gatilhos de guarda continuam os
--   MESMOS (fin_reject_mutation no razão; fin_charge_guard, fin_bank_transaction_guard e fin_pix_mandate_guard)
--   e ganham a condição de pular só quando o papel atual é o dono (dz23_migrator — dentro da função SECURITY
--   DEFINER) E a chave local da transação dz23.privacy_finance_redaction está 'on' (ligada só pela função, em
--   volta das gravações, e desligada logo depois). O gatilho novo dz23_private.f3_privacy_finance_redaction_guard
--   (SECURITY INVOKER), com a exceção ativa, recusa INSERT e DELETE e só deixa mudar as colunas da LGPD de cada
--   tabela (argumentos do gatilho), com o rótulo e a marca anonymized; fora dela não decide nada. O app segue
--   sem UPDATE nessas colunas (privilégio): ligar a chave por conta própria não adianta. A função
--   compartilhada fin_reject_mutation NÃO muda.
--
-- DROP/CREATE TRIGGER pega trava forte nas 4 tabelas por um instante: lock_timeout curto — com fila de
-- bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203001700_f3_lgpd_financeiro.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3h1_role$
DECLARE
  v_dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_dependency IN ARRAY ARRAY['public.fin_documents', 'public.fin_installments', 'public.fin_ledger_entries', 'public.fin_charges',
    'public.fin_bank_transactions', 'public.fin_pix_mandates', 'public.fin_unapplied_payments', 'public.fin_reconciliation_rules',
    'public.privacy_retention_records', 'public.privacy_subject_requests', 'public.parties', 'public.data_import_rows', 'public.data_import_batches'] LOOP
    IF pg_catalog.to_regclass(v_dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_DEPENDENCY_MISSING:%', v_dependency
        USING HINT = 'As migrações da F3 até a 20261203001400 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_reject_mutation()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_charge_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_bank_transaction_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_pix_mandate_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_DEPENDENCY_MISSING:%', 'funções de guarda do financeiro e da busca';
  END IF;
END
$f3h1_role$;

-- 1. Guarda legal nas tabelas do financeiro ------------------------------------------------------------

ALTER TABLE public.fin_documents ADD COLUMN retention_until date;
ALTER TABLE public.fin_charges ADD COLUMN retention_until date;
ALTER TABLE public.fin_pix_mandates ADD COLUMN retention_until date;

ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_source_check;
ALTER TABLE public.privacy_retention_records ADD CONSTRAINT privacy_retention_records_source_check CHECK (source IN ('sales_document', 'receivable', 'sales_contract', 'fin_document', 'fin_bank_transaction', 'fin_pix_mandate')) NOT VALID;
ALTER TABLE public.privacy_retention_records VALIDATE CONSTRAINT privacy_retention_records_source_check;

-- 2. Texto que identifica a pessoa ---------------------------------------------------------------------

-- Nome (padrão já normalizado: palavras inteiras), documento (só letras e dígitos, contido no texto) ou
-- qualquer e-mail. SECURITY INVOKER: só a função da anonimização (dona) chama.
CREATE FUNCTION dz23_private.f3_privacy_text_identifies(p_text text, p_name_pattern text, p_document text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $identifies$
  SELECT p_text IS NOT NULL AND (
       (p_name_pattern IS NOT NULL AND dz23_private.search_normalize(p_text) ~ p_name_pattern)
    OR (p_document IS NOT NULL AND pg_catalog.char_length(p_document) >= 8
        AND pg_catalog.strpos(pg_catalog.regexp_replace(pg_catalog.upper(p_text), '[^0-9A-Z]', '', 'g'), p_document) > 0)
    OR p_text ~* '[[:alnum:]._%+-]+@[[:alnum:]-]+([.][[:alnum:]-]+)+'
  )
$identifies$;
ALTER FUNCTION dz23_private.f3_privacy_text_identifies(text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_privacy_text_identifies(text, text, text) FROM PUBLIC;

-- 3. Guarda da exceção ---------------------------------------------------------------------------------

-- SECURITY INVOKER: roda com o papel de quem grava (o dono, dentro da função da anonimização). Fora da
-- exceção não decide nada (as guardas de sempre decidem). Argumentos: as colunas que a LGPD pode mudar.
CREATE FUNCTION dz23_private.f3_privacy_finance_redaction_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_new jsonb;
  v_old jsonb;
  v_generated text[];
  v_label CONSTANT text := '^Titular anonimizado LGPD-[0-9]{4}-[0-9]{6}$';
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     OR pg_catalog.current_setting('dz23.privacy_finance_redaction', true) IS DISTINCT FROM 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'DZ23_PRIVACY_FINANCE_REDACTION_INVALID' USING ERRCODE = '42501',
      DETAIL = pg_catalog.format('%s em %s: a anonimização só troca textos e grava a guarda; nunca insere nem apaga.', TG_OP, TG_TABLE_NAME);
  END IF;
  v_new := pg_catalog.to_jsonb(NEW);
  v_old := pg_catalog.to_jsonb(OLD);
  -- Coluna gerada (ex.: competência do razão) ainda não está calculada no NEW de um gatilho BEFORE; o banco
  -- a recalcula das outras colunas, que esta guarda confere.
  v_generated := ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute AS a
                        WHERE a.attrelid = TG_RELID AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated <> '');
  -- Só as colunas da LGPD desta tabela mudam (o resto da linha, valores e datas inclusive, fica igual).
  IF (v_new - TG_ARGV - v_generated) IS DISTINCT FROM (v_old - TG_ARGV - v_generated)
     -- A guarda só é gravada ou estendida (nunca apagada nem encurtada).
     OR (v_new ? 'retention_until' AND (v_new ->> 'retention_until') IS DISTINCT FROM (v_old ->> 'retention_until')
         AND ((v_new ->> 'retention_until') IS NULL OR (v_new ->> 'retention_until') < COALESCE(v_old ->> 'retention_until', '')))
     -- Texto trocado só pelo rótulo do titular anonimizado.
     OR ((v_new ->> 'description') IS DISTINCT FROM (v_old ->> 'description') AND (v_new ->> 'description') !~ v_label)
     OR ((v_new ->> 'counterparty_name') IS DISTINCT FROM (v_old ->> 'counterparty_name') AND (v_new ->> 'counterparty_name') !~ v_label)
     OR ((v_new ->> 'counterparty_document') IS DISTINCT FROM (v_old ->> 'counterparty_document') AND (v_new ->> 'counterparty_document') IS NOT NULL)
     -- Pagador da cobrança: só a marca do titular anonimizado, sem documento, e-mail, telefone ou endereço.
     OR ((v_new -> 'payer') IS DISTINCT FROM (v_old -> 'payer') AND NOT (
          (v_new #>> '{payer,anonymized}') = 'true' AND (v_new #>> '{payer,protocol}') ~ '^LGPD-[0-9]{4}-[0-9]{6}$'
          AND (v_new #>> '{payer,name}') ~ v_label
          AND (v_new #> '{payer,document}') = 'null'::jsonb AND (v_new #> '{payer,email}') = 'null'::jsonb
          AND (v_new #> '{payer,phone}') = 'null'::jsonb AND (v_new #> '{payer,address}') = 'null'::jsonb)) THEN
    RAISE EXCEPTION 'DZ23_PRIVACY_FINANCE_REDACTION_INVALID' USING ERRCODE = '42501',
      DETAIL = pg_catalog.format('UPDATE em %s fora da regra da anonimização: só os textos (pelo rótulo), o pagador (pela marca) e a guarda mudam.', TG_TABLE_NAME);
  END IF;
  IF TG_TABLE_NAME = 'fin_bank_transactions' THEN
    -- O gatilho de guarda do extrato não roda dentro da exceção: a busca é recalculada aqui (mesma fórmula da D1).
    NEW.search_text := dz23_private.search_normalize(pg_catalog.concat_ws(' ', NEW.description, NEW.counterparty_name));
  END IF;
  IF TG_TABLE_NAME <> 'fin_ledger_entries' THEN
    NEW.updated_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_privacy_finance_redaction_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_privacy_finance_redaction_guard() FROM PUBLIC;

-- Os gatilhos de guarda de sempre ganham a condição (pulam só para o dono com a chave ligada).
DROP TRIGGER trg_fin_ledger_entries_append_only ON public.fin_ledger_entries;
CREATE TRIGGER trg_fin_ledger_entries_append_only BEFORE DELETE OR UPDATE ON public.fin_ledger_entries FOR EACH ROW
  WHEN ((CURRENT_USER <> 'dz23_migrator'::name) OR (pg_catalog.current_setting('dz23.privacy_finance_redaction'::text, true) IS DISTINCT FROM 'on'::text))
  EXECUTE FUNCTION dz23_private.fin_reject_mutation();
DROP TRIGGER trg_fin_charges_guard ON public.fin_charges;
CREATE TRIGGER trg_fin_charges_guard BEFORE INSERT OR UPDATE ON public.fin_charges FOR EACH ROW
  WHEN ((CURRENT_USER <> 'dz23_migrator'::name) OR (pg_catalog.current_setting('dz23.privacy_finance_redaction'::text, true) IS DISTINCT FROM 'on'::text))
  EXECUTE FUNCTION dz23_private.fin_charge_guard();
DROP TRIGGER trg_fin_bank_transactions_guard ON public.fin_bank_transactions;
CREATE TRIGGER trg_fin_bank_transactions_guard BEFORE INSERT OR UPDATE ON public.fin_bank_transactions FOR EACH ROW
  WHEN ((CURRENT_USER <> 'dz23_migrator'::name) OR (pg_catalog.current_setting('dz23.privacy_finance_redaction'::text, true) IS DISTINCT FROM 'on'::text))
  EXECUTE FUNCTION dz23_private.fin_bank_transaction_guard();
DROP TRIGGER trg_fin_pix_mandates_guard ON public.fin_pix_mandates;
CREATE TRIGGER trg_fin_pix_mandates_guard BEFORE INSERT OR UPDATE ON public.fin_pix_mandates FOR EACH ROW
  WHEN ((CURRENT_USER <> 'dz23_migrator'::name) OR (pg_catalog.current_setting('dz23.privacy_finance_redaction'::text, true) IS DISTINCT FROM 'on'::text))
  EXECUTE FUNCTION dz23_private.fin_pix_mandate_guard();

CREATE TRIGGER trg_fin_ledger_entries_privacy_redaction BEFORE DELETE OR UPDATE ON public.fin_ledger_entries FOR EACH ROW EXECUTE FUNCTION dz23_private.f3_privacy_finance_redaction_guard('description');
CREATE TRIGGER trg_fin_charges_privacy_redaction BEFORE INSERT OR DELETE OR UPDATE ON public.fin_charges FOR EACH ROW EXECUTE FUNCTION dz23_private.f3_privacy_finance_redaction_guard('payer', 'description', 'retention_until', 'updated_at', 'updated_by');
CREATE TRIGGER trg_fin_bank_transactions_privacy_redaction BEFORE INSERT OR DELETE OR UPDATE ON public.fin_bank_transactions FOR EACH ROW EXECUTE FUNCTION dz23_private.f3_privacy_finance_redaction_guard('description', 'counterparty_name', 'counterparty_document', 'retention_until', 'search_text', 'updated_at', 'updated_by');
CREATE TRIGGER trg_fin_pix_mandates_privacy_redaction BEFORE INSERT OR DELETE OR UPDATE ON public.fin_pix_mandates FOR EACH ROW EXECUTE FUNCTION dz23_private.f3_privacy_finance_redaction_guard('retention_until', 'updated_at', 'updated_by');

-- 4. A anonimização do financeiro ----------------------------------------------------------------------

CREATE FUNCTION dz23_private.f3_anonymize_party_finance(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb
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
GRANT EXECUTE ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3h1_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_table text;
  v_trigger text;
  v_function pg_catalog.regprocedure;
  v_role text;
  v_name text;
  v_definition text;
BEGIN
  -- Colunas novas: date, nulas, sem UPDATE do app; RLS das tabelas tocadas continua ligado e forçado.
  FOREACH v_table IN ARRAY ARRAY['fin_documents', 'fin_charges', 'fin_pix_mandates', 'fin_bank_transactions'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                    WHERE a.attrelid = ('public.' || v_table)::pg_catalog.regclass AND a.attname = 'retention_until'
                      AND a.atttypid = 'date'::pg_catalog.regtype AND NOT a.attnotnull AND NOT a.attisdropped) THEN
      RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_COLUMN_MISSING:%.retention_until', v_table;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_RLS_MISSING:%', v_table;
    END IF;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_documents', 'retention_until', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_charges', 'retention_until', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_pix_mandates', 'retention_until', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_transactions', 'retention_until', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_transactions', 'counterparty_name', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_charges', 'payer', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.fin_ledger_entries', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.fin_ledger_entries', 'DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_PRIVILEGE:dz23_app';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['privacy_retention_records', 'privacy_subject_requests'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_RLS_MISSING:%', v_table;
    END IF;
  END LOOP;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.privacy_retention_records', 'UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_PRIVILEGE:privacy_retention_records';
  END IF;

  -- A regra nova da guarda: validada e com as fontes antigas e as do financeiro.
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_definition
    FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.privacy_retention_records'::pg_catalog.regclass
     AND c.conname = 'privacy_retention_records_source_check' AND c.contype = 'c' AND c.convalidated;
  IF v_definition IS NULL
     OR pg_catalog.strpos(v_definition, '''sales_document''') = 0 OR pg_catalog.strpos(v_definition, '''receivable''') = 0
     OR pg_catalog.strpos(v_definition, '''sales_contract''') = 0 OR pg_catalog.strpos(v_definition, '''fin_document''') = 0
     OR pg_catalog.strpos(v_definition, '''fin_bank_transaction''') = 0 OR pg_catalog.strpos(v_definition, '''fin_pix_mandate''') = 0 THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_CHECK_MISSING';
  END IF;

  -- Gatilhos: os de guarda com a condição (tgqual) e a mesma função; os da LGPD sem condição; TRUNCATE intacto.
  FOREACH v_trigger IN ARRAY ARRAY[
    'fin_ledger_entries:trg_fin_ledger_entries_append_only:dz23_private.fin_reject_mutation()',
    'fin_charges:trg_fin_charges_guard:dz23_private.fin_charge_guard()',
    'fin_bank_transactions:trg_fin_bank_transactions_guard:dz23_private.fin_bank_transaction_guard()',
    'fin_pix_mandates:trg_fin_pix_mandates_guard:dz23_private.fin_pix_mandate_guard()'] LOOP
    v_table := pg_catalog.split_part(v_trigger, ':', 1);
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = ('public.' || v_table)::pg_catalog.regclass AND t.tgname = pg_catalog.split_part(v_trigger, ':', 2)
         AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NOT NULL
         AND t.tgfoid = pg_catalog.split_part(v_trigger, ':', 3)::pg_catalog.regprocedure
         AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 16) = 16
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = ('public.' || v_table)::pg_catalog.regclass AND t.tgname = 'trg_' || v_table || '_privacy_redaction'
         AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NULL
         AND t.tgfoid = 'dz23_private.f3_privacy_finance_redaction_guard()'::pg_catalog.regprocedure
         AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 8) = 8 AND (t.tgtype & 16) = 16
    ) THEN
      RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_TRIGGERS_INVALID:%', v_table;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.fin_ledger_entries'::pg_catalog.regclass AND t.tgname = 'trg_fin_ledger_entries_append_only'
                    AND (t.tgtype & 8) = 8)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                     WHERE t.tgrelid = 'public.fin_ledger_entries'::pg_catalog.regclass AND t.tgname = 'trg_fin_ledger_entries_no_truncate'
                       AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgfoid = 'dz23_private.fin_reject_mutation()'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_TRIGGERS_INVALID:fin_ledger_entries';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, sem EXECUTE público; só a principal é SECURITY DEFINER e só
  -- dz23_app a executa (nenhum outro papel de execução).
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)',
    'dz23_private.f3_privacy_finance_redaction_guard()',
    'dz23_private.f3_privacy_text_identifies(text, text, text)']::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
         AND p.prosecdef = (v_function = 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)'::pg_catalog.regprocedure)
    ) THEN
      RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_FUNCTION_PUBLIC:%', v_function;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_function_privilege(v_role, v_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_FUNCTION_EXPOSED:%:%', v_role, v_function;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_privacy_text_identifies(text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_APP_ACCESS';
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
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3h1_check$;

SET LOCAL search_path TO DEFAULT;
