-- F3-FIX4 (auditoria da onda 5 + pendências da onda 6). Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Cria 1 tabela, 2 colunas em fin_dunning_messages, 1 coluna em fin_dda_boletos, 5 funções e 3
-- gatilhos; recria 1 gatilho (fin_dda_boletos) com uma condição e redefine 1 função de guarda (régua, E7). Não
-- apaga dado.
--
--   1. (5.1) fin_charge_payment_rechecks: aviso "pago" que chegou com o provedor ainda dizendo "ativa" não vira
--      `ignorado` para sempre — o webhook grava aqui a reconsulta e a rotina `cobranca-reconsulta-pagamento` pergunta
--      de novo e dá a baixa (a mesma do aviso, chave `cobranca:<id>`) quando o provedor confirmar. Uma por cobrança
--      (PK tenant/empresa/cobrança), FK composta para a cobrança, RLS forçado, app com SELECT/INSERT e UPDATE só nas
--      colunas de andamento; sem DELETE.
--   2. (7.2) Baixa MANUAL de parcela que está num item vivo de lote de pagamento (pendente, enviando, agendado ou a
--      conferir, em lote ainda não encerrado) é recusada pelo banco: INSTALLMENT_IN_PAYMENT_BATCH (o app devolve 409).
--      Evita pagar o fornecedor duas vezes (baixa à mão + o lote pagando). Conciliação, cobrança e o próprio lote
--      seguem livres (o lote já marca "pago sem baixa" com alerta).
--   3. (H1) LGPD no DDA (D6): fin_dda_boletos.retention_until; privacy_retention_records aceita 'fin_dda_boleto';
--      dz23_private.f3_anonymize_party_dda(tenant, empresa, pessoa, protocolo, documento) SECURITY DEFINER (dono
--      dz23_migrator, search_path fixo, EXECUTE só dz23_app), no padrão da 001700: só na empresa da transação, pessoa
--      já anonimizada por ESTE protocolo e pedido em aberto; boletos da pessoa (ligados a ela ou com o documento dela)
--      ganham a guarda (nome e documento em privacy_retention_records, 31/12 do 5º ano depois do vencimento/decisão)
--      e têm o nome trocado pelo rótulo e o documento apagado. A guarda do DDA (fin_dda_boleto_guard) ganha a mesma
--      condição da 001700 (pula só para o dono com a chave local dz23.privacy_finance_redaction ligada) e o gatilho
--      novo dz23_private.f3_privacy_dda_redaction_guard deixa, dentro da exceção, mudar SÓ nome (pelo rótulo),
--      documento (vazio), guarda (só estende) e autoria. O app segue sem UPDATE nessas colunas.
--   4. (E7) Aviso de entrega da régua: fin_dunning_messages.delivery_status ('nao_entregue'|'entregue'|'lida') e
--      delivered_at, só em mensagem 'enviada' (CHECK); a guarda da mensagem (fin_dunning_message_guard, E7) passa a
--      deixar a mensagem enviada mudar SÓ essas colunas, e só para a frente. dz23_private.fin_dunning_message_scope
--      (canal, id do provedor) SECURITY DEFINER devolve só tenant/company (rota pública, sem sessão), EXECUTE só
--      dz23_app. App com UPDATE nas duas colunas novas.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e dono
-- (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: ALTER TABLE e CREATE/DROP TRIGGER pegam trava forte por um instante — com fila, falha rápido.
-- Reversão manual: scripts/down/20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix4_role$
DECLARE
  v_dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_dependency IN ARRAY ARRAY['public.fin_charges', 'public.fin_settlements', 'public.fin_payment_batches', 'public.fin_payment_batch_items',
    'public.fin_dda_boletos', 'public.fin_dunning_messages', 'public.privacy_retention_records', 'public.privacy_subject_requests', 'public.parties'] LOOP
    IF pg_catalog.to_regclass(v_dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F3_FIX4_DEPENDENCY_MISSING:%', v_dependency
        USING HINT = 'As migrações da F3 até a 20261203001700 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.fin_dda_boleto_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_dunning_message_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f3_anonymize_party_finance(text, text, uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_DEPENDENCY_MISSING:%', 'guardas do DDA e da régua e a anonimização do financeiro (001500, 001600, 001700)';
  END IF;
END
$f3fix4_role$;

-- 1. (5.1) Reconsulta do aviso "pago" não confirmado ----------------------------------------------------

CREATE TABLE public.fin_charge_payment_rechecks (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    charge_id uuid NOT NULL,
    provider text NOT NULL,
    provider_charge_id text NOT NULL,
    first_notice_at timestamp with time zone NOT NULL,
    next_check_at timestamp with time zone NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_provider_status text,
    resolved_at timestamp with time zone,
    resolution text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_charge_payment_rechecks_pkey PRIMARY KEY (tenant_id, company_id, charge_id),
    CONSTRAINT fin_charge_payment_rechecks_charge_fkey FOREIGN KEY (tenant_id, company_id, charge_id) REFERENCES public.fin_charges(tenant_id, company_id, id),
    CONSTRAINT fin_charge_payment_rechecks_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_charge_payment_rechecks_provider_check CHECK (provider ~ '^(pix_bcb|stripe|parceiro_[a-z0-9_]{1,40})$'::text),
    CONSTRAINT fin_charge_payment_rechecks_provider_charge_check CHECK (pg_catalog.btrim(provider_charge_id) <> '' AND pg_catalog.char_length(provider_charge_id) <= 255),
    CONSTRAINT fin_charge_payment_rechecks_attempts_check CHECK (attempts BETWEEN 0 AND 100000),
    CONSTRAINT fin_charge_payment_rechecks_status_check CHECK ((last_provider_status IS NULL) OR (last_provider_status ~ '^[a-z_]{2,40}$'::text)),
    CONSTRAINT fin_charge_payment_rechecks_resolution_check CHECK (((resolved_at IS NULL) = (resolution IS NULL))
      AND ((resolution IS NULL) OR (resolution = ANY (ARRAY['paga'::text, 'encerrada'::text, 'prazo_esgotado'::text])))),
    CONSTRAINT fin_charge_payment_rechecks_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE INDEX fin_charge_payment_rechecks_due_idx ON public.fin_charge_payment_rechecks USING btree (tenant_id, company_id, next_check_at)
  WHERE (resolved_at IS NULL);

CREATE FUNCTION dz23_private.fin_charge_payment_recheck_touch() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $touch$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.charge_id IS DISTINCT FROM OLD.charge_id OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by) THEN
    RAISE EXCEPTION 'CHARGE_RECHECK_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_CHARGE_RECHECK_IMMUTABLE',
      DETAIL = 'Empresa, cobrança e autoria da reconsulta não mudam.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$touch$;
ALTER FUNCTION dz23_private.fin_charge_payment_recheck_touch() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_charge_payment_recheck_touch() FROM PUBLIC;
CREATE TRIGGER trg_fin_charge_payment_rechecks_touch BEFORE INSERT OR UPDATE ON public.fin_charge_payment_rechecks FOR EACH ROW
  EXECUTE FUNCTION dz23_private.fin_charge_payment_recheck_touch();

ALTER TABLE public.fin_charge_payment_rechecks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_charge_payment_rechecks FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_charge_payment_rechecks_app_select ON public.fin_charge_payment_rechecks FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_charge_payment_rechecks_app_insert ON public.fin_charge_payment_rechecks FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_charge_payment_rechecks_app_update ON public.fin_charge_payment_rechecks FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_charge_payment_rechecks_migrator ON public.fin_charge_payment_rechecks TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app) antes do GRANT.
REVOKE ALL ON TABLE public.fin_charge_payment_rechecks FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_charge_payment_rechecks FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_charge_payment_rechecks TO dz23_app;
GRANT UPDATE (first_notice_at, next_check_at, attempts, last_provider_status, resolved_at, resolution, updated_at, updated_by)
  ON TABLE public.fin_charge_payment_rechecks TO dz23_app;

-- 2. (7.2) Baixa manual de parcela em lote de pagamento vivo ---------------------------------------------

-- SECURITY INVOKER: como dz23_app, enxerga só a empresa dele (é a mesma da baixa). Roda DEPOIS da trava da
-- parcela (o serviço do razão faz SELECT … FOR UPDATE antes de gravar a baixa; o lote trava as parcelas antes de
-- incluir itens), então baixa manual e inclusão no lote não passam juntas.
CREATE FUNCTION dz23_private.f3_settlement_payment_batch_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_number integer;
BEGIN
  SELECT b.number INTO v_number
    FROM public.fin_payment_batch_items AS i
    JOIN public.fin_payment_batches AS b ON b.tenant_id = i.tenant_id AND b.company_id = i.company_id AND b.id = i.batch_id
   WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.installment_id = NEW.installment_id
     AND i.active AND i.status = ANY (ARRAY['pendente', 'enviando', 'agendado', 'verificar'])
     AND b.status = ANY (ARRAY['rascunho', 'aguardando_aprovacao', 'aprovado', 'enviado', 'interrompido'])
   ORDER BY b.number
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'INSTALLMENT_IN_PAYMENT_BATCH' USING ERRCODE = '55000', HINT = 'DZ23_INSTALLMENT_IN_PAYMENT_BATCH',
      DETAIL = pg_catalog.format('A parcela está no lote de pagamento nº %s: tire a parcela do lote ou cancele o lote antes de baixar à mão.', v_number);
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_settlement_payment_batch_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_settlement_payment_batch_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_settlements_payment_batch_guard BEFORE INSERT ON public.fin_settlements FOR EACH ROW
  WHEN ((NEW.kind = 'baixa'::text) AND (NEW.source = 'manual'::text))
  EXECUTE FUNCTION dz23_private.f3_settlement_payment_batch_guard();

-- 3. (H1) LGPD no DDA ------------------------------------------------------------------------------------

ALTER TABLE public.fin_dda_boletos ADD COLUMN retention_until date;

ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_source_check;
ALTER TABLE public.privacy_retention_records ADD CONSTRAINT privacy_retention_records_source_check CHECK (source IN ('sales_document', 'receivable', 'sales_contract',
  'fin_document', 'fin_bank_transaction', 'fin_pix_mandate', 'fin_dda_boleto')) NOT VALID;
ALTER TABLE public.privacy_retention_records VALIDATE CONSTRAINT privacy_retention_records_source_check;

-- SECURITY INVOKER: roda com o papel de quem grava (o dono, dentro da função da anonimização). Fora da exceção não
-- decide nada (a guarda do DDA de sempre decide).
CREATE FUNCTION dz23_private.f3_privacy_dda_redaction_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  c_columns CONSTANT text[] := ARRAY['beneficiary_name', 'beneficiary_document', 'retention_until', 'updated_at', 'updated_by'];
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
  IF (pg_catalog.to_jsonb(NEW) - c_columns) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - c_columns)
     OR (NEW.beneficiary_name IS DISTINCT FROM OLD.beneficiary_name AND NEW.beneficiary_name !~ '^Titular anonimizado LGPD-[0-9]{4}-[0-9]{6}$')
     OR (NEW.beneficiary_document IS DISTINCT FROM OLD.beneficiary_document AND NEW.beneficiary_document <> '')
     OR (NEW.retention_until IS DISTINCT FROM OLD.retention_until
         AND (NEW.retention_until IS NULL OR (OLD.retention_until IS NOT NULL AND NEW.retention_until < OLD.retention_until))) THEN
    RAISE EXCEPTION 'DZ23_PRIVACY_FINANCE_REDACTION_INVALID' USING ERRCODE = '42501',
      DETAIL = 'UPDATE em fin_dda_boletos fora da regra da anonimização: só nome (pelo rótulo), documento (vazio) e a guarda (só estende) mudam.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_privacy_dda_redaction_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_privacy_dda_redaction_guard() FROM PUBLIC;

DROP TRIGGER trg_fin_dda_boletos_guard ON public.fin_dda_boletos;
CREATE TRIGGER trg_fin_dda_boletos_guard BEFORE INSERT OR UPDATE ON public.fin_dda_boletos FOR EACH ROW
  WHEN ((CURRENT_USER <> 'dz23_migrator'::name) OR (pg_catalog.current_setting('dz23.privacy_finance_redaction'::text, true) IS DISTINCT FROM 'on'::text))
  EXECUTE FUNCTION dz23_private.fin_dda_boleto_guard();
CREATE TRIGGER trg_fin_dda_boletos_privacy_redaction BEFORE INSERT OR DELETE OR UPDATE ON public.fin_dda_boletos FOR EACH ROW
  EXECUTE FUNCTION dz23_private.f3_privacy_dda_redaction_guard();

CREATE FUNCTION dz23_private.f3_anonymize_party_dda(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text, p_document text) RETURNS integer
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
ALTER FUNCTION dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text) TO dz23_app;

-- 4. (E7) Aviso de entrega da régua ---------------------------------------------------------------------

ALTER TABLE public.fin_dunning_messages ADD COLUMN delivery_status text;
ALTER TABLE public.fin_dunning_messages ADD COLUMN delivered_at timestamp with time zone;
ALTER TABLE public.fin_dunning_messages ADD CONSTRAINT fin_dunning_messages_delivery_check CHECK (
  ((delivery_status IS NULL) OR (delivery_status = ANY (ARRAY['nao_entregue'::text, 'entregue'::text, 'lida'::text])))
  AND ((status = 'enviada'::text) OR (delivery_status IS NULL AND delivered_at IS NULL))
  AND ((delivered_at IS NULL) OR (delivery_status = ANY (ARRAY['entregue'::text, 'lida'::text])))) NOT VALID;
ALTER TABLE public.fin_dunning_messages VALIDATE CONSTRAINT fin_dunning_messages_delivery_check;

-- A guarda da mensagem (E7, 001600) com UMA mudança: a mensagem enviada aceita só a situação de entrega, para a frente.
CREATE OR REPLACE FUNCTION dz23_private.fin_dunning_message_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  c_delivery CONSTANT text[] := ARRAY['delivery_status', 'delivered_at', 'updated_at', 'updated_by'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'agendada' OR NEW.attempts <> 0 OR NEW.sent_at IS NOT NULL OR NEW.provider_message_id IS NOT NULL
       OR NEW.dispatch_id IS NOT NULL OR NEW.body_sha256 IS NOT NULL THEN
      RAISE EXCEPTION 'DUNNING_MESSAGE_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_STATUS_INVALID',
        DETAIL = 'A mensagem da régua nasce agendada, sem envio.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.installment_id IS DISTINCT FROM OLD.installment_id OR NEW.step_id IS DISTINCT FROM OLD.step_id OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE',
      DETAIL = 'Parcela, passo, cliente e canal da mensagem não mudam.';
  END IF;
  -- F3-FIX4 (E7): aviso de entrega do provedor na mensagem enviada — só essas colunas, e só para a frente.
  IF OLD.status = 'enviada' AND NEW.status = 'enviada'
     AND (pg_catalog.to_jsonb(NEW) - c_delivery) = (pg_catalog.to_jsonb(OLD) - c_delivery)
     AND (NEW.delivery_status IS DISTINCT FROM OLD.delivery_status OR NEW.delivered_at IS DISTINCT FROM OLD.delivered_at) THEN
    IF COALESCE(pg_catalog.array_position(ARRAY['nao_entregue', 'entregue', 'lida']::text[], NEW.delivery_status), 0)
         < COALESCE(pg_catalog.array_position(ARRAY['nao_entregue', 'entregue', 'lida']::text[], OLD.delivery_status), 0)
       OR (OLD.delivered_at IS NOT NULL AND NEW.delivered_at IS DISTINCT FROM OLD.delivered_at) THEN
      RAISE EXCEPTION 'DUNNING_DELIVERY_BACKWARD' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_DELIVERY_BACKWARD',
        DETAIL = 'A situação de entrega só anda para a frente (não entregue → entregue → lida) e a hora da entrega é gravada uma vez.';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF OLD.status = ANY (ARRAY['enviada', 'cancelada', 'pulada']) THEN
    RAISE EXCEPTION 'DUNNING_MESSAGE_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_FINAL',
      DETAIL = 'Mensagem enviada, cancelada ou pulada não muda mais.';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'DUNNING_MESSAGE_ATTEMPTS' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_ATTEMPTS', DETAIL = 'Tentativas só sobem.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_dunning_message_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dunning_message_guard() FROM PUBLIC;

-- Empresa das mensagens enviadas com este id do provedor (rota pública, sem sessão). Devolve só ids; no máximo 5.
CREATE FUNCTION dz23_private.fin_dunning_message_scope(p_channel text, p_provider_message_id text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $scope$
BEGIN
  IF p_channel IS NULL OR NOT (p_channel = ANY (ARRAY['email', 'sms', 'whatsapp']))
     OR p_provider_message_id IS NULL OR pg_catalog.char_length(p_provider_message_id) NOT BETWEEN 1 AND 200 THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT DISTINCT m.tenant_id, m.company_id
      FROM public.fin_dunning_messages AS m
     WHERE m.channel = p_channel AND m.provider_message_id = p_provider_message_id AND m.status = 'enviada'
     ORDER BY m.tenant_id, m.company_id
     LIMIT 5;
END;
$scope$;
ALTER FUNCTION dz23_private.fin_dunning_message_scope(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dunning_message_scope(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.fin_dunning_message_scope(text, text) TO dz23_app;

GRANT UPDATE (delivery_status, delivered_at) ON TABLE public.fin_dunning_messages TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3fix4_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_policy text;
  v_role text;
  v_function pg_catalog.regprocedure;
  v_name text;
  v_definition text;
BEGIN
  -- Reconsulta: RLS ligado e forçado, as 4 políticas, privilégio mínimo (sem DELETE/TRUNCATE; UPDATE só no andamento).
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.fin_charge_payment_rechecks'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_RLS_MISSING:fin_charge_payment_rechecks';
  END IF;
  FOREACH v_policy IN ARRAY ARRAY['fin_charge_payment_rechecks_app_select', 'fin_charge_payment_rechecks_app_insert', 'fin_charge_payment_rechecks_app_update',
    'fin_charge_payment_rechecks_migrator'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fin_charge_payment_rechecks'::pg_catalog.regclass AND p.polname = v_policy) THEN
      RAISE EXCEPTION 'DZ23_F3_FIX4_POLICY_MISSING:%', v_policy;
    END IF;
  END LOOP;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.fin_charge_payment_rechecks', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_charge_payment_rechecks', 'charge_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_charge_payment_rechecks', 'tenant_id', 'UPDATE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fin_charge_payment_rechecks', 'SELECT,INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_charge_payment_rechecks', 'next_check_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_PRIVILEGE:fin_charge_payment_rechecks';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fin_charge_payment_rechecks', 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'DZ23_F3_FIX4_PRIVILEGE:%:fin_charge_payment_rechecks', v_role;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                  WHERE c.conrelid = 'public.fin_charge_payment_rechecks'::pg_catalog.regclass AND c.conname = 'fin_charge_payment_rechecks_charge_fkey'
                    AND c.contype = 'f' AND pg_catalog.array_length(c.conkey, 1) = 3) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_FK_MISSING:fin_charge_payment_rechecks_charge_fkey';
  END IF;

  -- Gatilhos novos e o do DDA com a condição.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.fin_settlements'::pg_catalog.regclass
                    AND t.tgname = 'trg_fin_settlements_payment_batch_guard' AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NOT NULL
                    AND t.tgfoid = 'dz23_private.f3_settlement_payment_batch_guard()'::pg_catalog.regprocedure)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.fin_charge_payment_rechecks'::pg_catalog.regclass
                    AND t.tgname = 'trg_fin_charge_payment_rechecks_touch' AND NOT t.tgisinternal AND t.tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.fin_dda_boletos'::pg_catalog.regclass
                    AND t.tgname = 'trg_fin_dda_boletos_guard' AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NOT NULL
                    AND t.tgfoid = 'dz23_private.fin_dda_boleto_guard()'::pg_catalog.regprocedure)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.fin_dda_boletos'::pg_catalog.regclass
                    AND t.tgname = 'trg_fin_dda_boletos_privacy_redaction' AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NULL
                    AND t.tgfoid = 'dz23_private.f3_privacy_dda_redaction_guard()'::pg_catalog.regprocedure)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.fin_dunning_messages'::pg_catalog.regclass
                    AND t.tgname = 'trg_fin_dunning_messages_guard' AND NOT t.tgisinternal AND t.tgenabled = 'O'
                    AND t.tgfoid = 'dz23_private.fin_dunning_message_guard()'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_TRIGGERS_INVALID';
  END IF;

  -- Colunas novas: sem UPDATE do app no DDA (só a função da LGPD); régua com UPDATE só nas duas colunas novas.
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_dda_boletos', 'retention_until', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_dda_boletos', 'beneficiary_name', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_dda_boletos', 'beneficiary_document', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_dunning_messages', 'delivery_status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_dunning_messages', 'delivered_at', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.fin_dunning_messages', 'DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_PRIVILEGE:colunas';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['fin_dda_boletos', 'fin_dunning_messages', 'fin_settlements', 'privacy_retention_records'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = ('public.' || v_name)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_FIX4_RLS_MISSING:%', v_name;
    END IF;
  END LOOP;

  -- A regra nova da guarda: validada e com todas as fontes.
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_definition
    FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.privacy_retention_records'::pg_catalog.regclass
     AND c.conname = 'privacy_retention_records_source_check' AND c.contype = 'c' AND c.convalidated;
  IF v_definition IS NULL OR pg_catalog.strpos(v_definition, '''fin_dda_boleto''') = 0 OR pg_catalog.strpos(v_definition, '''fin_pix_mandate''') = 0
     OR pg_catalog.strpos(v_definition, '''sales_document''') = 0 THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_CHECK_MISSING:privacy_retention_records';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c WHERE c.conrelid = 'public.fin_dunning_messages'::pg_catalog.regclass
                  AND c.conname = 'fin_dunning_messages_delivery_check' AND c.convalidated) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_CHECK_MISSING:fin_dunning_messages_delivery_check';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, sem EXECUTE público; SECURITY DEFINER só as duas que o app chama.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.fin_charge_payment_recheck_touch()',
    'dz23_private.f3_settlement_payment_batch_guard()',
    'dz23_private.f3_privacy_dda_redaction_guard()',
    'dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text)',
    'dz23_private.fin_dunning_message_guard()',
    'dz23_private.fin_dunning_message_scope(text, text)']::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
         AND p.prosecdef = (v_function = ANY (ARRAY['dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text)',
           'dz23_private.fin_dunning_message_scope(text, text)']::pg_catalog.regprocedure[]))
    ) THEN
      RAISE EXCEPTION 'DZ23_F3_FIX4_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = v_function AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_FIX4_FUNCTION_PUBLIC:%', v_function;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_function_privilege(v_role, v_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_F3_FIX4_FUNCTION_EXPOSED:%:%', v_role, v_function;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.fin_dunning_message_scope(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_APP_ACCESS';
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
    RAISE EXCEPTION 'DZ23_F3_FIX4_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3fix4_check$;

SET LOCAL search_path TO DEFAULT;
