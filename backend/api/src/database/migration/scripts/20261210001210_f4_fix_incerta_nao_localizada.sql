-- FIX-DS-A (achados A-02 e A-03 da auditoria da F4). Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não apaga nem muda dado existente.
--
-- 1. A-02 (nota presa em situacao_incerta): o gatilho dz23_private.f4_fiscal_document_guard (migração 20261210000550)
--    passa a aceitar o par situacao_incerta > erro_envio. No TS (fiscal/issuance/state-machine.ts) esse par só vale com
--    a causa `consulta_nao_localizada`: a reconsulta recebeu do emissor o "documento não encontrado" inequívoco (HTTP
--    404 com o código de não encontrado e sem "pode ter sido processada"), ou seja, o envio nunca chegou lá e a origem
--    pode reemitir (tentativa nova, referência nova, substitui_referencia). Timeout e erro genérico continuam incertos.
--    O resto da função é cópia fiel da 550 (o teste estático compara os pares com a máquina de estados do TS).
-- 2. A-03 (perfil fiscal coerente com o regime): CHECK fiscal_profile_versions_regime_defaults_check —
--    MEI ⇒ CRT 4; Lucro Presumido e imune/isenta ⇒ PIS/COFINS cumulativo (Lei 9.718/1998; Lei 10.833/2003, art. 10).
--    O mesmo que `assertCoherent` (fiscal/profile/fiscal-profile.service.ts). As versões do perfil são imutáveis (gatilho
--    da C2): a regra entra NOT VALID e só é validada se nenhuma versão gravada a fere; se alguma ferir, ela continua
--    como está (histórico) e a regra vale para toda versão nova (aviso com a quantidade).
--
-- Reversão manual: scripts/down/20261210001210_f4_fix_incerta_nao_localizada.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $fixdsa_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_document_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_document_guard()'
      USING HINT = 'A migração 20261210000550 (documentos fiscais v2) precisa estar aplicada.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_profile_versions') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_DEPENDENCY_MISSING:%', 'public.fiscal_profile_versions'
      USING HINT = 'A migração 20261210000500 (perfil fiscal) precisa estar aplicada.';
  END IF;
END
$fixdsa_role$;

-- 1. Gatilho de guarda com o par situacao_incerta > erro_envio -----------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.f4_fiscal_document_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_transitions constant text[] := ARRAY['rascunho>enviando', 'enviando>processando', 'enviando>autorizada', 'enviando>rejeitada', 'enviando>denegada', 'enviando>erro_envio', 'enviando>situacao_incerta', 'enviando>em_contingencia', 'processando>autorizada', 'processando>rejeitada', 'processando>denegada', 'processando>situacao_incerta', 'processando>em_contingencia', 'situacao_incerta>processando', 'situacao_incerta>autorizada', 'situacao_incerta>rejeitada', 'situacao_incerta>denegada', 'situacao_incerta>em_contingencia', 'situacao_incerta>erro_envio', 'em_contingencia>processando', 'em_contingencia>autorizada', 'em_contingencia>rejeitada', 'em_contingencia>denegada', 'em_contingencia>situacao_incerta', 'autorizada>cancelamento_pendente', 'autorizada>cancelada', 'cancelamento_pendente>cancelada', 'cancelamento_pendente>autorizada'];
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
  IF OLD.canonical_status = ANY (v_final) THEN
    RAISE EXCEPTION 'FISCAL_DOCUMENT_FINAL' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_DOCUMENT_FINAL',
      DETAIL = pg_catalog.format('Nota em estado final (%s) não muda; a tentativa nova é outra nota.', OLD.canonical_status);
  END IF;
  IF (to_jsonb(NEW) - v_mutable) IS DISTINCT FROM (to_jsonb(OLD) - v_mutable) THEN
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

-- 2. Perfil fiscal: MEI ⇒ CRT 4; Presumido e imune/isenta ⇒ PIS/COFINS cumulativo -------------------------------------
ALTER TABLE public.fiscal_profile_versions
  ADD CONSTRAINT fiscal_profile_versions_regime_defaults_check CHECK (
    ((regime <> 'mei'::text) OR (crt = '4'::text))
    AND ((regime <> ALL (ARRAY['lucro_presumido'::text, 'imune_isenta'::text])) OR (pis_cofins_regime = 'cumulativo'::text))
  ) NOT VALID;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $fixdsa_profiles$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fiscal_profile_versions
   WHERE NOT (((regime <> 'mei'::text) OR (crt = '4'::text))
              AND ((regime <> ALL (ARRAY['lucro_presumido'::text, 'imune_isenta'::text])) OR (pis_cofins_regime = 'cumulativo'::text)));
  IF v_rows = 0 THEN
    ALTER TABLE public.fiscal_profile_versions VALIDATE CONSTRAINT fiscal_profile_versions_regime_defaults_check;
  ELSE
    RAISE WARNING 'DZ23_F4_FIX_DS_A_PERFIS_INCOERENTES:%', v_rows
      USING HINT = 'Versões antigas do perfil fiscal ficam como estão (histórico imutável); toda versão nova segue a regra. Peça ao contador uma versão nova corrigida.';
  END IF;
END
$fixdsa_profiles$;

-- Falha fechada: par novo no gatilho, regra do perfil, função do migrador e fora do PUBLIC ------------------------------
DO $fixdsa_check$
BEGIN
  IF pg_catalog.strpos(pg_catalog.pg_get_functiondef('dz23_private.f4_fiscal_document_guard()'::regprocedure), '''situacao_incerta>erro_envio''') = 0 THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_CHECK:gatilho';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc
              WHERE oid = 'dz23_private.f4_fiscal_document_guard()'::regprocedure
                AND (prosecdef OR pg_catalog.pg_get_userbyid(proowner) <> 'dz23_migrator')) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_CHECK:funcao';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.f4_fiscal_document_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_CHECK:funcao_publica';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.fiscal_profile_versions'::regclass AND conname = 'fiscal_profile_versions_regime_defaults_check') THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_CHECK:perfil';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                  WHERE tgrelid = 'public.fiscal_documents'::regclass AND tgname = 'trg_fiscal_documents_v2_guard' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_CHECK:gatilho_ligado';
  END IF;
END
$fixdsa_check$;

SET LOCAL search_path TO DEFAULT;
