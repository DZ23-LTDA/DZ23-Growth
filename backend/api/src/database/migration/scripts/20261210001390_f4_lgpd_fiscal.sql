-- F4-H5: LGPD do titular no fiscal (REQ-F4-081). Migração para a frente; roda na transação do motor, como dz23_migrator.
-- Não apaga nem muda dado existente.
--
-- Regra central (LGPD art. 16, I; matriz de guarda, classe 5 `nota_fiscal`): anonimizar NUNCA altera documento fiscal nem XML
-- sob guarda. O gatilho de guarda de public.fiscal_documents (dz23_private.f4_fiscal_document_guard, texto da 001320) NÃO muda:
-- identidade, destinatário, valores, prova e arquivos da nota continuam imutáveis; a única gravação na nota é a que o gatilho
-- já permite (apagar o corpo CIFRADO da 1ª transmissão de uma nota final, `provider_request`, e nada mais).
--
-- 1. dz23_private.f4_anonymize_party_fiscal(tenant, empresa, pessoa, protocolo, nome anterior, documento anterior) — SECURITY
--    DEFINER, chamada pela anonimização do titular (privacy/subject-requests) na MESMA transação, depois do cadastro
--    anonimizado e com o pedido em aberto (as mesmas conferências da f3_anonymize_party_finance). Faz, só nas notas em que a
--    pessoa é a destinatária (`recipient_party_id`):
--      a. recusa (PARTY_HAS_PENDING_FISCAL) com nota da pessoa ainda em trânsito (rascunho, enviando, processando, situação
--         incerta, contingência ou cancelamento pendente): o corpo cifrado ainda pode ser preciso para o reenvio;
--      b. apaga o corpo cifrado guardado (`provider_request`, com CPF e endereço) das notas finais;
--      c. troca o e-mail mascarado e o hash do destinatário dos envios ao cliente (`fiscal_deliveries`, só-inserção) por
--         "removido (LGPD)" e um hash do protocolo — a exceção ao gatilho só-inserção vale só dentro desta função
--         (papel dz23_migrator + chave local `dz23.f4_lgpd_fiscal`), e só para essas duas colunas;
--      d. tira o nome e o documento anteriores do motivo e da resolução das pendências da emissão automática ligadas à pessoa
--         (pela venda ou pela nota) — mesma exceção, só para `message` e `resolution` do gatilho da 001360.
--    Devolve só contagens (jsonb), sem dado pessoal.
-- 2. dz23_private.f4_fiscal_delivery_append_only(): gatilho só-inserção próprio de public.fiscal_deliveries (antes
--    f4_fiscal_reject_mutation), igual ao de antes fora da exceção 1.c.
-- 3. dz23_private.f4_auto_issue_pending_guard(): o texto da 001360 com a exceção 1.d no início.
--
-- O corpo cifrado de nota presa (prazo máximo de guarda, ruling da H5) é apagado pela rotina `corpo-envio-vencido` do worker
-- fiscal (fiscal/issuance/provider-request-retention.job.ts), como dz23_app com RLS: nenhum objeto novo de banco para ela.
--
-- Reversão manual: scripts/down/20261210001390_f4_lgpd_fiscal.sql (recusa depois de qualquer anonimização com dado fiscal).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_lgpd_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_LGPD_FISCAL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f4_auto_issue_pending_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f3_anonymize_party_finance(text, text, uuid, text)') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_deliveries') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.fiscal_documents'::pg_catalog.regclass
                     AND attname = 'provider_request' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_LGPD_FISCAL_DEPENDENCY_MISSING'
      USING HINT = 'As migrações até a 20261210001383 precisam estar aplicadas.';
  END IF;
END
$f4_lgpd_role$;

-- 2. Envios: só-inserção, com a exceção da LGPD --------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_fiscal_delivery_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $delivery$
BEGIN
  -- F4-H5: só a anonimização do titular (função SECURITY DEFINER do migrador, chave local ligada) troca o e-mail mascarado e
  -- o hash do destinatário do envio ao CLIENTE pelo marcador da LGPD; nada mais muda.
  IF TG_OP = 'UPDATE' AND CURRENT_USER = 'dz23_migrator'
     AND COALESCE(pg_catalog.current_setting('dz23.f4_lgpd_fiscal', true), '') = 'on'
     AND OLD.recipient_kind = 'cliente' AND NEW.recipient_mask = 'removido (LGPD)'
     -- (tenant_key e company_key são colunas geradas: no gatilho BEFORE elas ainda não estão no NEW.)
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['recipient_mask', 'recipient_hash', 'tenant_key', 'company_key'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['recipient_mask', 'recipient_hash', 'tenant_key', 'company_key']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'DZ23_FISCAL_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: o envio fiscal só recebe inserção.', TG_OP, TG_TABLE_NAME);
END;
$delivery$;
ALTER FUNCTION dz23_private.f4_fiscal_delivery_append_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_delivery_append_only() FROM PUBLIC;

DROP TRIGGER trg_fiscal_deliveries_append_only ON public.fiscal_deliveries;
CREATE TRIGGER trg_fiscal_deliveries_append_only BEFORE UPDATE OR DELETE ON public.fiscal_deliveries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_delivery_append_only();

-- 3. Pendências da emissão automática: o texto da 001360 com a exceção da LGPD no início ------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.f4_auto_issue_pending_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  -- F4-H5: só a anonimização do titular (função SECURITY DEFINER do migrador, chave local ligada) troca o nome e o documento
  -- no motivo e na resolução; nenhuma outra coluna muda.
  IF TG_OP = 'UPDATE' AND CURRENT_USER = 'dz23_migrator'
     AND COALESCE(pg_catalog.current_setting('dz23.f4_lgpd_fiscal', true), '') = 'on'
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['message', 'resolution', 'tenant_key', 'company_key'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['message', 'resolution', 'tenant_key', 'company_key']) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    IF NEW.status <> 'aberta' THEN
      RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_PENDING_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTO_ISSUE_PENDING_TRANSITION',
        DETAIL = 'Pendência nasce aberta.';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'aberta' OR NEW.status <> 'resolvida'
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.event_seq IS DISTINCT FROM OLD.event_seq
     OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
     OR NEW.message IS DISTINCT FROM OLD.message OR NEW.origin_kind IS DISTINCT FROM OLD.origin_kind OR NEW.origin_id IS DISTINCT FROM OLD.origin_id
     OR NEW.sales_document_id IS DISTINCT FROM OLD.sales_document_id OR NEW.fiscal_document_id IS DISTINCT FROM OLD.fiscal_document_id
     OR NEW.standing_approval_id IS DISTINCT FROM OLD.standing_approval_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_PENDING_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTO_ISSUE_PENDING_TRANSITION',
      DETAIL = 'A pendência só muda de aberta para resolvida, uma vez; o motivo e a origem não mudam.';
  END IF;
  NEW.resolved_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_auto_issue_pending_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_auto_issue_pending_guard() FROM PUBLIC;

-- 1. Anonimização do titular no fiscal -------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_anonymize_party_fiscal(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text,
    p_previous_name text, p_previous_document text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  c_pending constant text[] := ARRAY['rascunho', 'enviando', 'processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente'];
  v_label text;
  v_tenant uuid;
  v_company uuid;
  v_pending integer := 0;
  v_name_pattern text;
  v_document_pattern text;
  v_row record;
  v_message text;
  v_resolution text;
  c_documents integer := 0;
  c_requests integer := 0;
  c_deliveries integer := 0;
  c_pendings integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL OR p_protocol IS NULL
     OR p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A anonimização do fiscal só vale para a empresa da transação e um protocolo LGPD-AAAA-NNNNNN.';
  END IF;
  v_label := 'Titular anonimizado ' || p_protocol;

  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL AND p.name = v_label;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada por este protocolo, nesta empresa, tem o fiscal anonimizado.';
  END IF;
  PERFORM 1 FROM public.privacy_subject_requests r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.protocol = p_protocol
     AND (r.party_id IS NULL OR r.party_id = p_party_id)
     AND r.type = ANY (ARRAY['anonimizacao', 'eliminacao'])
     AND r.status = ANY (ARRAY['aberto', 'em_andamento'])
     AND r.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN' USING ERRCODE = '42501',
      DETAIL = 'O fiscal só é anonimizado dentro do pedido de anonimização ou eliminação em aberto.';
  END IF;
  -- As tabelas fiscais guardam inquilino e empresa como uuid: escopo que não é uuid não tem nada fiscal.
  IF p_tenant_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR p_company_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN pg_catalog.jsonb_build_object('documents', 0, 'providerRequests', 0, 'deliveries', 0, 'autoIssuePendings', 0);
  END IF;
  v_tenant := p_tenant_id::uuid;
  v_company := p_company_id::uuid;

  -- a. Nota em trânsito: nada muda (o serviço já devolve 409 antes).
  SELECT pg_catalog.count(*) INTO v_pending FROM public.fiscal_documents d
   WHERE d.tenant_id = v_tenant AND d.company_id = v_company AND d.model_version = 2 AND d.recipient_party_id = p_party_id
     AND d.canonical_status = ANY (c_pending);
  IF v_pending > 0 THEN
    RAISE EXCEPTION 'PARTY_HAS_PENDING_FISCAL' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('%s nota(s) fiscal(is) da pessoa ainda em trânsito: espere a resposta da autoridade antes de anonimizar.', v_pending);
  END IF;
  SELECT pg_catalog.count(*) INTO c_documents FROM public.fiscal_documents d
   WHERE d.tenant_id = v_tenant AND d.company_id = v_company AND d.model_version = 2 AND d.recipient_party_id = p_party_id;

  -- b. Corpo cifrado da 1ª transmissão (CPF, endereço) das notas finais: o gatilho de guarda só deixa apagar ele, e nada mais.
  UPDATE public.fiscal_documents AS d
     SET provider_request = NULL, row_version = d.row_version + 1
   WHERE d.tenant_id = v_tenant AND d.company_id = v_company AND d.model_version = 2 AND d.recipient_party_id = p_party_id
     AND d.provider_request IS NOT NULL;
  GET DIAGNOSTICS c_requests = ROW_COUNT;

  PERFORM pg_catalog.set_config('dz23.f4_lgpd_fiscal', 'on', true);
  -- c. Envio da nota ao cliente: e-mail mascarado e hash do destinatário trocados pelo marcador.
  UPDATE public.fiscal_deliveries AS x
     SET recipient_mask = 'removido (LGPD)',
         recipient_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('lgpd:' || p_protocol || ':' || x.id::text, 'UTF8')), 'hex')
    FROM public.fiscal_documents AS d
   WHERE x.tenant_id = v_tenant AND x.company_id = v_company AND x.recipient_kind = 'cliente' AND x.recipient_mask <> 'removido (LGPD)'
     AND d.tenant_id = x.tenant_id AND d.company_id = x.company_id AND d.id = x.document_id AND d.recipient_party_id = p_party_id;
  GET DIAGNOSTICS c_deliveries = ROW_COUNT;

  -- d. Pendências da emissão automática ligadas à pessoa (pela venda ou pela nota): nome e documento anteriores trocados.
  IF COALESCE(pg_catalog.btrim(p_previous_name), '') <> '' THEN
    v_name_pattern := pg_catalog.regexp_replace(pg_catalog.btrim(p_previous_name), '([.^$*+?()\[\]{}|\\-])', '\\\1', 'g');
  END IF;
  IF COALESCE(pg_catalog.regexp_replace(COALESCE(p_previous_document, ''), '[^0-9A-Za-z]', '', 'g'), '') <> '' THEN
    v_document_pattern := pg_catalog.array_to_string(pg_catalog.regexp_split_to_array(
      pg_catalog.regexp_replace(p_previous_document, '[^0-9A-Za-z]', '', 'g'), ''), '[.\-/ ]?');
  END IF;
  FOR v_row IN
    SELECT q.id, q.message, q.resolution FROM public.fiscal_auto_issue_pendings AS q
     WHERE q.tenant_id = v_tenant AND q.company_id = v_company
       AND (q.sales_document_id IN (SELECT s.id FROM public.sales_documents s
                                     WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.party_id = p_party_id)
            OR q.fiscal_document_id IN (SELECT d.id FROM public.fiscal_documents d
                                         WHERE d.tenant_id = v_tenant AND d.company_id = v_company AND d.recipient_party_id = p_party_id))
  LOOP
    v_message := v_row.message;
    v_resolution := v_row.resolution;
    IF v_name_pattern IS NOT NULL THEN
      v_message := pg_catalog.regexp_replace(v_message, v_name_pattern, v_label, 'gi');
      v_resolution := pg_catalog.regexp_replace(v_resolution, v_name_pattern, v_label, 'gi');
    END IF;
    IF v_document_pattern IS NOT NULL THEN
      v_message := pg_catalog.regexp_replace(v_message, v_document_pattern, 'documento removido (LGPD)', 'gi');
      v_resolution := pg_catalog.regexp_replace(v_resolution, v_document_pattern, 'documento removido (LGPD)', 'gi');
    END IF;
    IF v_message IS DISTINCT FROM v_row.message OR v_resolution IS DISTINCT FROM v_row.resolution THEN
      UPDATE public.fiscal_auto_issue_pendings SET message = pg_catalog.left(v_message, 1000), resolution = pg_catalog.left(v_resolution, 500)
       WHERE tenant_id = v_tenant AND company_id = v_company AND id = v_row.id;
      c_pendings := c_pendings + 1;
    END IF;
  END LOOP;
  PERFORM pg_catalog.set_config('dz23.f4_lgpd_fiscal', '', true);

  RETURN pg_catalog.jsonb_build_object('documents', c_documents, 'providerRequests', c_requests, 'deliveries', c_deliveries,
    'autoIssuePendings', c_pendings);
END;
$anonymize$;
ALTER FUNCTION dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text) TO dz23_app;

COMMENT ON FUNCTION dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text) IS
  'F4-H5: LGPD do titular no fiscal. Nunca altera documento fiscal nem XML sob guarda (LGPD art. 16, I): apaga só o corpo cifrado da 1ª transmissão das notas finais da pessoa, o e-mail mascarado dos envios ao cliente e o nome/documento nas pendências da emissão automática. Devolve contagens.';
COMMENT ON COLUMN public.fiscal_documents.provider_request IS
  'F4-E5: corpo da primeira transmissão ao emissor, CIFRADO (envelope AES-256-GCM; contém dado pessoal), só para o reenvio com a mesma referência. Imutável; apagado quando a nota sai da incerteza, na anonimização do titular (F4-H5) ou pela rotina corpo-envio-vencido depois do prazo máximo de guarda (F4-H5: 30 dias da reserva). Nunca sai em rota, log, trilha ou evento.';

-- Falha fechada --------------------------------------------------------------------------------------------------------------------
DO $f4_lgpd_check$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc
              WHERE oid = ANY (ARRAY['dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text)'::pg_catalog.regprocedure,
                                     'dz23_private.f4_fiscal_delivery_append_only()'::pg_catalog.regprocedure,
                                     'dz23_private.f4_auto_issue_pending_guard()'::pg_catalog.regprocedure])
                AND (pg_catalog.pg_get_userbyid(proowner) <> 'dz23_migrator' OR proconfig IS NULL
                     OR NOT ('search_path=pg_catalog' = ANY (proconfig)))) THEN
    RAISE EXCEPTION 'DZ23_F4_LGPD_FISCAL_CHECK:funcao';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_LGPD_FISCAL_CHECK:privilegio';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                  WHERE tgrelid = 'public.fiscal_deliveries'::pg_catalog.regclass AND tgname = 'trg_fiscal_deliveries_append_only'
                    AND tgfoid = 'dz23_private.f4_fiscal_delivery_append_only()'::pg_catalog.regprocedure AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'DZ23_F4_LGPD_FISCAL_CHECK:gatilho_envio';
  END IF;
  -- O gatilho de guarda da nota fiscal continua o da 001320 (sem exceção nova para a LGPD).
  IF pg_catalog.strpos(pg_catalog.pg_get_functiondef('dz23_private.f4_fiscal_document_guard()'::pg_catalog.regprocedure), 'f4_lgpd_fiscal') > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_LGPD_FISCAL_CHECK:guarda_da_nota';
  END IF;
END
$f4_lgpd_check$;

SET LOCAL search_path TO DEFAULT;
