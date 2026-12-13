-- F4-E5: contingência e situação incerta — só as do emissor/SEFAZ (REQ-F4-011, REQ-F4-031; adendo DEC-69: REQ-F4-119).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado existente.
--
-- 1. public.fiscal_documents.provider_request (jsonb, NULL): o corpo EXATO da primeira transmissão (o documento entregue ao
--    adaptador do emissor), só para o reenvio com a mesma referência: o emissor deduplica por referência E corpo (ONB-021).
--    O corpo tem dado pessoal (CPF do destinatário e do condutor, endereço): o banco só aceita o ENVELOPE CIFRADO
--    (AES-256-GCM, o mesmo das credenciais de conexão; fiscal/issuance/provider-request-vault.ts), até 2 MiB (corpo em claro
--    até 1 MiB, ONB-074). Nenhuma leitura da nota devolve a coluna (só o reenvio a lê e abre). Retenção (LGPD): o corpo só
--    existe enquanto a nota pode precisar do reenvio (CHECK de retenção); o serviço o apaga na saída da incerteza.
-- 2. Gatilho de guarda dz23_private.f4_fiscal_document_guard (000550, recriado na 001210 — este é o texto da 001210 com
--    QUATRO mudanças, conferidas pelo teste estático): o par erro_envio > enviando entra na tabela de transições; um estado
--    final só sai nesse par, quando a nota tem o corpo guardado e o emissor disse que não a tem (provider_status
--    'nao_localizada') ou que a autoridade não a recebeu (provider_response.erro.reenvio_mesma_referencia = true); uma nota
--    final pode ter SÓ o corpo apagado; e o corpo nunca muda depois da reserva (só vira NULL). No TS, a causa é
--    'reenvio_mesma_referencia' (fiscal/issuance/state-machine.ts) e quem decide é fiscal/events/contingency.ts.
--    A contingência em si não muda o banco: em_contingencia já é estado vivo e pendente (000550); a entrada e a saída viram
--    eventos 'contingencia' (tipo que já existe em fiscal_document_events).
--
-- Reversão manual: scripts/down/20261210001320_f4_contingencia.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $e5_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CONTINGENCIA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_document_guard()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.fiscal_documents'::pg_catalog.regclass
                     AND attname = 'provider_connection_ref' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_CONTINGENCIA_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_document_guard() e fiscal_documents.provider_connection_ref'
      USING HINT = 'As migrações até a 20261210001240 precisam estar aplicadas.';
  END IF;
END
$e5_role$;

-- 1. Corpo da primeira transmissão ---------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_documents ADD COLUMN provider_request jsonb;
-- Só o envelope cifrado (AES-256-GCM, o mesmo formato das credenciais de conexão): nunca o corpo em claro.
ALTER TABLE public.fiscal_documents
  ADD CONSTRAINT fiscal_documents_provider_request_check
  CHECK ((provider_request IS NULL) OR ((pg_catalog.jsonb_typeof(provider_request) = 'object'::text)
         AND (provider_request ->> 'algorithm') = 'AES-256-GCM'::text
         AND (provider_request ?& ARRAY['version'::text, 'keyId'::text, 'salt'::text, 'iv'::text, 'ciphertext'::text, 'authTag'::text])
         AND (pg_catalog.octet_length(provider_request::text) <= 2097152)));
-- Retenção (LGPD): o corpo só existe enquanto a nota pode precisar do reenvio — pendente, ou erro_envio que o emissor disse
-- não ter ('nao_localizada') ou pediu de novo com a mesma referência. Qualquer outro desfecho grava com o corpo apagado.
ALTER TABLE public.fiscal_documents
  ADD CONSTRAINT fiscal_documents_provider_request_retention_check
  CHECK ((provider_request IS NULL)
         OR (canonical_status = ANY (ARRAY['rascunho'::text, 'enviando'::text, 'processando'::text, 'situacao_incerta'::text, 'em_contingencia'::text]))
         OR ((canonical_status = 'erro_envio'::text)
             AND ((provider_status = 'nao_localizada'::text)
                  OR COALESCE((provider_response -> 'erro' ->> 'reenvio_mesma_referencia') = 'true'::text, false))));
COMMENT ON COLUMN public.fiscal_documents.provider_request IS
  'F4-E5: corpo da primeira transmissão ao emissor, CIFRADO (envelope AES-256-GCM; contém dado pessoal), só para o reenvio com a mesma referência. Imutável; apagado quando a nota sai da incerteza. Nunca sai em rota, log, trilha ou evento.';

-- 2. Gatilho de guarda com o reenvio pela mesma referência ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.f4_fiscal_document_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_transitions constant text[] := ARRAY['rascunho>enviando', 'enviando>processando', 'enviando>autorizada', 'enviando>rejeitada', 'enviando>denegada', 'enviando>erro_envio', 'enviando>situacao_incerta', 'enviando>em_contingencia', 'processando>autorizada', 'processando>rejeitada', 'processando>denegada', 'processando>situacao_incerta', 'processando>em_contingencia', 'situacao_incerta>processando', 'situacao_incerta>autorizada', 'situacao_incerta>rejeitada', 'situacao_incerta>denegada', 'situacao_incerta>em_contingencia', 'situacao_incerta>erro_envio', 'em_contingencia>processando', 'em_contingencia>autorizada', 'em_contingencia>rejeitada', 'em_contingencia>denegada', 'em_contingencia>situacao_incerta', 'autorizada>cancelamento_pendente', 'autorizada>cancelada', 'cancelamento_pendente>cancelada', 'cancelamento_pendente>autorizada', 'erro_envio>enviando'];
  v_authorized_family constant text[] := ARRAY['autorizada', 'cancelamento_pendente', 'cancelada'];
  v_final constant text[] := ARRAY['cancelada', 'rejeitada', 'denegada', 'erro_envio'];
  v_mutable constant text[] := ARRAY['canonical_status', 'provider_status', 'provider_http_status', 'provider_response', 'access_key', 'number', 'series',
    'verification_code', 'protocol', 'authorized_at', 'processed_at', 'authority_status_code', 'authority_environment', 'rejection_code', 'rejection_message',
    'pending_since', 'next_check_at', 'check_count', 'recheck_alert_at', 'last_checked_at', 'row_version', 'updated_at', 'search_text',
    'cancel_idempotency_key_hash', 'cancel_request_hash', 'cancelled_at', 'tenant_key', 'company_key'];
  v_proof_columns constant text[] := ARRAY['access_key', 'number', 'series', 'verification_code', 'protocol', 'authorized_at', 'processed_at',
    'authority_status_code', 'authority_environment'];
  v_key text;
  v_protocol text;
  v_number text;
  v_code text;
  v_series text;
  v_sefaz text;
  v_ambiente text;
  v_head uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.model_version = 2 THEN
      RAISE EXCEPTION 'FISCAL_DOCUMENT_V2_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_DOCUMENT_V2_IMMUTABLE',
        DETAIL = 'Nota fiscal v2 não é apagada: é prova fiscal (guarda legal). Para desfazer, use o cancelamento.';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.model_version IS DISTINCT FROM OLD.model_version THEN
    RAISE EXCEPTION 'FISCAL_DOCUMENT_V2_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_DOCUMENT_V2_IMMUTABLE',
      DETAIL = 'A versão do modelo da nota (caminho antigo × v2) não muda.';
  END IF;

  -- Caminho antigo: estado canônico e prova pelo mapeamento, a cada gravação.
  IF NEW.model_version = 1 THEN
    NEW.canonical_status := dz23_private.f4_fiscal_legacy_status(NEW.type, NEW.provider_status, NEW.provider_response);
    IF NEW.canonical_status = ANY (v_authorized_family) THEN
      v_key := NULLIF(regexp_replace(COALESCE(NEW.provider_response ->> 'chave_nfe', ''), '^NFe', ''), '');
      v_protocol := btrim(COALESCE(NEW.provider_response ->> 'protocolo', ''));
      v_number := btrim(COALESCE(NEW.provider_response ->> 'numero', ''));
      v_code := btrim(COALESCE(NEW.provider_response ->> 'codigo_verificacao', ''));
      v_series := btrim(COALESCE(NEW.provider_response ->> 'serie', ''));
      v_sefaz := btrim(COALESCE(NEW.provider_response ->> 'status_sefaz', ''));
      NEW.access_key := CASE WHEN v_key ~ '^[0-9]{6}[A-Z0-9]{12}[0-9]{26}$' THEN v_key END;
      NEW.protocol := CASE WHEN v_protocol ~ '^[0-9A-Za-z./-]{1,60}$' THEN v_protocol END;
      NEW.number := CASE WHEN char_length(v_number) BETWEEN 1 AND 20 THEN v_number END;
      NEW.verification_code := CASE WHEN char_length(v_code) BETWEEN 1 AND 60 THEN v_code END;
      NEW.series := CASE WHEN char_length(v_series) BETWEEN 1 AND 10 THEN v_series END;
      NEW.authority_status_code := CASE WHEN v_sefaz ~ '^[0-9]{3}$' THEN v_sefaz END;
    ELSE
      NEW.access_key := NULL; NEW.protocol := NULL; NEW.number := NULL; NEW.verification_code := NULL; NEW.series := NULL;
      NEW.authority_status_code := NULL;
    END IF;
    v_ambiente := NEW.provider_response -> 'protocolo_nota_fiscal' ->> 'ambiente';
    NEW.environment := CASE v_ambiente WHEN '1' THEN 'producao' WHEN '2' THEN 'homologacao' END;
    NEW.authority := CASE WHEN NEW.environment IS NULL THEN NULL WHEN NEW.type = 'nfse' THEN 'prefeitura'
                          WHEN NEW.type = 'nfse_nacional' THEN 'sefin_nacional' ELSE 'sefaz' END;
    NEW.authority_environment := CASE WHEN v_ambiente IN ('1', '2') THEN v_ambiente END;
    NEW.purpose := 'normal';
    NEW.origin_kind := 'manual';
    NEW.origin_id := 'legado:' || NEW.id::text;
    NEW.origin_owner_id := NEW.created_by;
    NEW.attempt := 1;
    IF NEW.establishment_id IS NULL THEN
      SELECT e.id INTO v_head FROM public.company_establishments AS e
       WHERE e.tenant_id = NEW.tenant_id::text AND e.company_id = NEW.company_id::text AND e.is_head_office
       LIMIT 1;
      NEW.establishment_id := v_head;
    END IF;
    RETURN NEW;
  END IF;

  -- v2: nasce em rascunho ou enviando, com o instante do banco.
  IF TG_OP = 'INSERT' THEN
    IF NEW.model_version <> 2 OR NEW.canonical_status IS NULL OR NOT (NEW.canonical_status = ANY (ARRAY['rascunho', 'enviando'])) THEN
      RAISE EXCEPTION 'FISCAL_DOCUMENT_INVALID_INITIAL_STATUS' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_DOCUMENT_INVALID_INITIAL_STATUS',
        DETAIL = 'Nota v2 nasce como rascunho ou enviando; o estado só muda pela resposta do emissor.';
    END IF;
    NEW.row_version := 0;
    NEW.created_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  -- v2, UPDATE: só pelo caminho v2 (versão da linha + 1).
  IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
    RAISE EXCEPTION 'FISCAL_DOCUMENT_V2_LEGACY_WRITE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_DOCUMENT_V2_LEGACY_WRITE',
      DETAIL = 'Nota v2 só muda pela rota /api/fiscal/v2 (versão da linha); o caminho antigo não altera nota v2.';
  END IF;
  -- F4-E5 (retenção LGPD): apagar o corpo guardado de uma nota final, e nada mais, é permitido.
  IF OLD.canonical_status = ANY (v_final) AND OLD.provider_request IS NOT NULL AND NEW.provider_request IS NULL
     AND (to_jsonb(NEW) - ARRAY['provider_request', 'row_version', 'updated_at', 'search_text', 'tenant_key', 'company_key'])
         IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['provider_request', 'row_version', 'updated_at', 'search_text', 'tenant_key', 'company_key']) THEN
    NEW.updated_at := now();
    RETURN NEW;
  END IF;
  -- F4-E5: a única saída de um estado final é erro_envio > enviando, o reenvio da MESMA nota (mesma referência, mesmo corpo
  -- guardado) quando o emissor disse que não a tem ('nao_localizada') ou que a autoridade não a recebeu
  -- (erro.reenvio_mesma_referencia).
  IF OLD.canonical_status = ANY (v_final)
     AND NOT COALESCE(OLD.canonical_status = 'erro_envio' AND NEW.canonical_status = 'enviando' AND OLD.provider_request IS NOT NULL
              AND (OLD.provider_status = 'nao_localizada'
                   OR (OLD.provider_response -> 'erro' ->> 'reenvio_mesma_referencia') = 'true'), false) THEN
    RAISE EXCEPTION 'FISCAL_DOCUMENT_FINAL' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_DOCUMENT_FINAL',
      DETAIL = pg_catalog.format('Nota em estado final (%s) não muda; a tentativa nova é outra nota.', OLD.canonical_status);
  END IF;
  -- F4-E5: o corpo guardado nunca muda depois da reserva; só pode ser apagado (NULL).
  IF (to_jsonb(NEW) - v_mutable - 'provider_request') IS DISTINCT FROM (to_jsonb(OLD) - v_mutable - 'provider_request')
     OR (NEW.provider_request IS NOT NULL AND NEW.provider_request IS DISTINCT FROM OLD.provider_request) THEN
    RAISE EXCEPTION 'FISCAL_DOCUMENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_DOCUMENT_IMMUTABLE',
      DETAIL = 'Identidade, origem, tentativa, cálculo, totais, ambiente e emissor da nota não mudam depois da reserva.';
  END IF;
  IF NEW.canonical_status IS DISTINCT FROM OLD.canonical_status
     AND NOT ((OLD.canonical_status || '>' || NEW.canonical_status) = ANY (v_transitions)) THEN
    RAISE EXCEPTION 'FISCAL_TRANSITION_FORBIDDEN' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_TRANSITION_FORBIDDEN',
      DETAIL = pg_catalog.format('Mudança de %s para %s não é permitida.', OLD.canonical_status, NEW.canonical_status);
  END IF;
  IF NEW.canonical_status = ANY (v_authorized_family)
     AND NOT dz23_private.f4_fiscal_document_has_proof(NEW.type, NEW.access_key, NEW.protocol, NEW.number, NEW.verification_code,
                                                       NEW.processed_at, NEW.authority_status_code) THEN
    RAISE EXCEPTION 'FISCAL_AUTHORIZATION_PROOF_MISSING' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTHORIZATION_PROOF_MISSING',
      DETAIL = 'Autorizada só com a prova do modelo vinda do emissor (chave + protocolo, ou número + código de verificação, ou chave 50 + dhProc).';
  END IF;
  IF OLD.canonical_status = ANY (v_authorized_family)
     AND (to_jsonb(NEW) -> 'access_key', to_jsonb(NEW) -> 'protocol', to_jsonb(NEW) -> 'number', to_jsonb(NEW) -> 'verification_code',
          to_jsonb(NEW) -> 'processed_at', to_jsonb(NEW) -> 'authorized_at')
         IS DISTINCT FROM
         (to_jsonb(OLD) -> 'access_key', to_jsonb(OLD) -> 'protocol', to_jsonb(OLD) -> 'number', to_jsonb(OLD) -> 'verification_code',
          to_jsonb(OLD) -> 'processed_at', to_jsonb(OLD) -> 'authorized_at') THEN
    RAISE EXCEPTION 'FISCAL_AUTHORIZATION_PROOF_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_AUTHORIZATION_PROOF_IMMUTABLE',
      DETAIL = pg_catalog.format('A prova da autorização (%s) não muda depois de gravada.', pg_catalog.array_to_string(v_proof_columns, ', '));
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_fiscal_document_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_document_guard() FROM PUBLIC;

-- Falha fechada: par novo e saída do estado final no gatilho, função do migrador fora do PUBLIC, coluna e restrição ---------
DO $e5_check$
DECLARE
  v_def text := pg_catalog.pg_get_functiondef('dz23_private.f4_fiscal_document_guard()'::pg_catalog.regprocedure);
BEGIN
  IF pg_catalog.strpos(v_def, '''erro_envio>enviando''') = 0 OR pg_catalog.strpos(v_def, 'reenvio_mesma_referencia') = 0
     OR pg_catalog.strpos(v_def, '''situacao_incerta>erro_envio''') = 0 THEN
    RAISE EXCEPTION 'DZ23_F4_CONTINGENCIA_CHECK:gatilho';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc
              WHERE oid = 'dz23_private.f4_fiscal_document_guard()'::pg_catalog.regprocedure
                AND (prosecdef OR pg_catalog.pg_get_userbyid(proowner) <> 'dz23_migrator' OR proconfig IS NULL
                     OR NOT ('search_path=pg_catalog' = ANY (proconfig)))) THEN
    RAISE EXCEPTION 'DZ23_F4_CONTINGENCIA_CHECK:funcao';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.f4_fiscal_document_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_CONTINGENCIA_CHECK:funcao_publica';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                  WHERE tgrelid = 'public.fiscal_documents'::pg_catalog.regclass AND tgname = 'trg_fiscal_documents_v2_guard' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'DZ23_F4_CONTINGENCIA_CHECK:gatilho_ligado';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint
       WHERE conrelid = 'public.fiscal_documents'::pg_catalog.regclass
         AND conname IN ('fiscal_documents_provider_request_check', 'fiscal_documents_provider_request_retention_check')) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_CONTINGENCIA_CHECK:restricao';
  END IF;
END
$e5_check$;

SET LOCAL search_path TO DEFAULT;