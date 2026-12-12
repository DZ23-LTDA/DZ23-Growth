-- F4-D4 (+ adendo DEC-69): documentos fiscais v2 ligados à operação de origem, estado canônico, idempotência e eventos.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. EXPAND de public.fiscal_documents (o caminho
-- antigo fiscal-focus/* continua gravando até a L1) + tabela nova public.fiscal_document_events. Não apaga dado.
--
-- 1. Funções (SECURITY INVOKER, search_path fixo, dono dz23_migrator; EXECUTE para dz23_app porque o CHECK e o gatilho
--    rodam com o papel de quem grava):
--    - dz23_private.f4_access_key_is_valid(chave, modelo): chave de 44 posições (forma oficial, CNPJ alfanumérico pela NT
--      Conjunta 2025.001), DV módulo 11 com ASCII − 48 (a mesma regra de backend/shared/src/fiscal-keys.ts) e o modelo nas
--      posições 21–22;
--    - dz23_private.f4_fiscal_document_has_proof(...): a prova de "autorizada" POR MODELO, igual ao catálogo da D1b
--      (backend/shared/src/fiscal-document-models.ts; o teste estático compara): chave 44 do modelo + nProt de 15 ou 16
--      dígitos + cStat de autorização (quando veio); NFS-e Nacional chave 50 + número + dhProc; NFS-e municipal número +
--      código de verificação;
--    - dz23_private.f4_fiscal_legacy_status(tipo, status do provedor, resposta): estado canônico das linhas do caminho
--      antigo, sem inventar autorização (autorizado sem prova → situacao_incerta; cancelado sem protocolo do evento →
--      cancelamento_pendente; erro → situacao_incerta, porque o caminho antigo não distingue "não saiu" de "pode ter saído").
-- 2. public.fiscal_documents (expand): model_version (1 = caminho antigo, 2 = v2), estabelecimento, ambiente × autoridade
--    (CHECK: simulação ⇔ simulador; produção nunca com simulador), finalidade, origem (tipo, id e DONO — "só os seus"),
--    tentativa e substitui_referencia (ONB-021), estado canônico, prova (chave 44 ou 50, número, série, código de
--    verificação, protocolo, autorizada_em, dhProc, cStat, tpAmb), data do fato, cálculo (FK composta para o snapshot da
--    C1), totais em centavos (líquido = documento − retido), destinatário, documento referenciado, previewHash, autorização
--    permanente (H2), rejeição, versão da linha (concorrência) e agenda da reconsulta. Tipo aceita os 11 modelos com motor
--    (DEC-69). Índices: UNIQUE parcial "uma nota viva por origem + tipo + finalidade" e "uma linha por tentativa" (só v2).
--    tenant_key/company_key (texto, gerados) servem às FK compostas para as tabelas da F4 (tenant_id/company_id em texto).
-- 3. Gatilho dz23_private.f4_fiscal_document_guard (BEFORE INSERT/UPDATE/DELETE):
--    - linha antiga (model_version 1): estado canônico e prova pelo mapeamento a cada gravação, origem 'manual'
--      ('legado:<id>'), dono = quem emitiu, estabelecimento = a matriz;
--    - v2: nasce rascunho/enviando; muda só com row_version + 1 (o caminho antigo nunca altera nota v2); colunas de
--      identidade, origem, cálculo, totais e ambiente nunca mudam; transição só entre os pares da máquina de estados
--      (backend/api/src/fiscal/issuance/state-machine.ts; o teste estático compara); autorizada/cancelamento pendente/
--      cancelada exigem a prova do modelo e a prova não muda depois; estado final não muda; não se apaga nota v2.
-- 4. public.fiscal_document_events: SÓ-INSERÇÃO (dz23_private.f4_fiscal_reject_mutation da C1), RLS por empresa, tipos
--    do plano + DEC-69, sequência por (documento, tipo), instante do banco.
-- 5. fiscal_audit_events.type aceita os 11 modelos (a chamada ao provedor de cada nota v2 é registrada lá).
-- 6. Backfill das linhas antigas e relatório por empresa em public.legacy_migration_reports (migration '20261210000550':
--    contagem por estado e a lista das que ficaram incertas, só id e status cru, sem dado pessoal).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, índices, funções (dono, search_path, ACL) e dono de
-- TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- Nenhuma função desta migração é SECURITY DEFINER. lock_timeout curto (ALTER TABLE pega trava exclusiva por instantes).
-- Reversão manual: scripts/down/20261210000550_f4_documentos_fiscais_v2.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4d4_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_documents', 'public.fiscal_audit_events', 'public.company_establishments',
                                    'public.fiscal_tax_calculations', 'public.legacy_migration_reports'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000400 (estabelecimentos e cálculos) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation()';
  END IF;
END
$f4d4_role$;

-- 1. Funções ------------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_access_key_is_valid(p_key text, p_model text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $key$
DECLARE
  v_total integer := 0;
  v_weight integer := 2;
  v_index integer;
  v_digit integer;
BEGIN
  IF p_key IS NULL OR p_key !~ '^[0-9]{6}[A-Z0-9]{12}[0-9]{26}$' THEN
    RETURN false;
  END IF;
  IF p_model IS NOT NULL AND substr(p_key, 21, 2) <> p_model THEN
    RETURN false;
  END IF;
  FOR v_index IN REVERSE 43..1 LOOP
    v_total := v_total + (ascii(substr(p_key, v_index, 1)) - 48) * v_weight;
    v_weight := CASE WHEN v_weight = 9 THEN 2 ELSE v_weight + 1 END;
  END LOOP;
  v_digit := 11 - (v_total % 11);
  IF v_digit >= 10 THEN
    v_digit := 0;
  END IF;
  RETURN substr(p_key, 44, 1) = v_digit::text;
END;
$key$;
ALTER FUNCTION dz23_private.f4_access_key_is_valid(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_access_key_is_valid(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_access_key_is_valid(text, text) TO dz23_app;

-- Uma linha por modelo (o teste estático lê cada linha WHEN e compara com FISCAL_MODEL_INFO).
CREATE FUNCTION dz23_private.f4_fiscal_document_has_proof(p_type text, p_access_key text, p_protocol text, p_number text, p_verification_code text,
    p_processed_at timestamp with time zone, p_authority_status_code text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $proof$
  SELECT COALESCE(CASE p_type
    WHEN 'nfe' THEN dz23_private.f4_access_key_is_valid(p_access_key, '55') AND p_protocol ~ '^[0-9]{15}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100', '150']))
    WHEN 'nfce' THEN dz23_private.f4_access_key_is_valid(p_access_key, '65') AND p_protocol ~ '^[0-9]{15}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100', '150']))
    WHEN 'cte' THEN dz23_private.f4_access_key_is_valid(p_access_key, '57') AND p_protocol ~ '^[0-9]{15}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100']))
    WHEN 'cteos' THEN dz23_private.f4_access_key_is_valid(p_access_key, '67') AND p_protocol ~ '^[0-9]{15}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100']))
    WHEN 'cte_simplificado' THEN dz23_private.f4_access_key_is_valid(p_access_key, '57') AND p_protocol ~ '^[0-9]{15}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100']))
    WHEN 'mdfe' THEN dz23_private.f4_access_key_is_valid(p_access_key, '58') AND p_protocol ~ '^[0-9]{15}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100']))
    WHEN 'dce' THEN dz23_private.f4_access_key_is_valid(p_access_key, '99') AND p_protocol ~ '^[0-9]{16}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100']))
    WHEN 'nfcom' THEN dz23_private.f4_access_key_is_valid(p_access_key, '62') AND p_protocol ~ '^[0-9]{16}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100', '150']))
    WHEN 'nfgas' THEN dz23_private.f4_access_key_is_valid(p_access_key, '76') AND p_protocol ~ '^[0-9]{16}$' AND (p_authority_status_code IS NULL OR p_authority_status_code = ANY (ARRAY['100', '150']))
    WHEN 'nfse_nacional' THEN p_access_key ~ '^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$' AND btrim(p_number) <> '' AND p_processed_at IS NOT NULL
    WHEN 'nfse' THEN btrim(p_number) <> '' AND btrim(p_verification_code) <> ''
    ELSE false
  END, false)
$proof$;
ALTER FUNCTION dz23_private.f4_fiscal_document_has_proof(text, text, text, text, text, timestamp with time zone, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_document_has_proof(text, text, text, text, text, timestamp with time zone, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_fiscal_document_has_proof(text, text, text, text, text, timestamp with time zone, text) TO dz23_app;

-- Estado canônico das linhas do caminho antigo (Focus NFe, fiscal-focus.service.ts). Mesma régua da D1: autorização só
-- com prova; duplicidade (204/539) e erro sem distinção → incerteza.
CREATE FUNCTION dz23_private.f4_fiscal_legacy_status(p_type text, p_provider_status text, p_response jsonb) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $legacy$
DECLARE
  v_status text := lower(btrim(COALESCE(p_provider_status, '')));
  v_sefaz text := btrim(COALESCE(p_response ->> 'status_sefaz', ''));
  v_key text := regexp_replace(COALESCE(p_response ->> 'chave_nfe', ''), '^NFe', '');
  v_protocol text := btrim(COALESCE(p_response ->> 'protocolo', ''));
  v_number text := btrim(COALESCE(p_response ->> 'numero', ''));
  v_code text := btrim(COALESCE(p_response ->> 'codigo_verificacao', ''));
  v_event_protocol text := btrim(COALESCE(p_response ->> 'numero_protocolo', ''));
  v_authorized boolean;
BEGIN
  v_authorized := dz23_private.f4_fiscal_document_has_proof(p_type, NULLIF(v_key, ''),
    CASE WHEN v_protocol ~ '^[0-9A-Za-z./-]{1,60}$' THEN v_protocol END,
    CASE WHEN char_length(v_number) BETWEEN 1 AND 20 THEN v_number END,
    CASE WHEN char_length(v_code) BETWEEN 1 AND 60 THEN v_code END,
    NULL, CASE WHEN v_sefaz ~ '^[0-9]{3}$' THEN v_sefaz END);
  IF v_status IN ('submitting', 'enviando') THEN
    RETURN 'enviando';
  ELSIF v_status IN ('processing', 'processando', 'processando_autorizacao') THEN
    RETURN 'processando';
  ELSIF v_status IN ('autorizado', 'authorized', 'autorizada') THEN
    RETURN CASE WHEN v_authorized THEN 'autorizada' ELSE 'situacao_incerta' END;
  ELSIF v_status IN ('erro_autorizacao', 'rejeitado', 'rejected') THEN
    RETURN CASE WHEN v_sefaz IN ('204', '539') THEN 'situacao_incerta'
                WHEN v_sefaz IN ('110', '301', '302', '303') THEN 'denegada'
                ELSE 'rejeitada' END;
  ELSIF v_status IN ('denegado', 'negado', 'denied') THEN
    RETURN 'denegada';
  ELSIF v_status IN ('cancelado', 'cancelled', 'cancelada') THEN
    IF NOT v_authorized THEN
      RETURN 'situacao_incerta';
    END IF;
    RETURN CASE WHEN v_event_protocol <> '' AND (p_type NOT IN ('nfe', 'nfce') OR v_event_protocol ~ '^[0-9]{15}$')
                THEN 'cancelada' ELSE 'cancelamento_pendente' END;
  ELSIF v_status IN ('cancelling', 'cancelando') THEN
    RETURN CASE WHEN v_authorized THEN 'cancelamento_pendente' ELSE 'situacao_incerta' END;
  END IF;
  RETURN 'situacao_incerta';
END;
$legacy$;
ALTER FUNCTION dz23_private.f4_fiscal_legacy_status(text, text, jsonb) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_legacy_status(text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_fiscal_legacy_status(text, text, jsonb) TO dz23_app;

-- 2. Expand de fiscal_documents ------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_documents
    ADD COLUMN model_version smallint DEFAULT 1 NOT NULL,
    ADD COLUMN tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    ADD COLUMN company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    ADD COLUMN establishment_id uuid,
    ADD COLUMN environment text,
    ADD COLUMN authority text,
    ADD COLUMN purpose text,
    ADD COLUMN origin_kind text,
    ADD COLUMN origin_id text,
    ADD COLUMN origin_owner_id text,
    ADD COLUMN attempt integer,
    ADD COLUMN replaces_reference text,
    ADD COLUMN replaces_document_id uuid,
    ADD COLUMN canonical_status text,
    ADD COLUMN access_key text,
    ADD COLUMN number text,
    ADD COLUMN series text,
    ADD COLUMN verification_code text,
    ADD COLUMN protocol text,
    ADD COLUMN authorized_at timestamp with time zone,
    ADD COLUMN processed_at timestamp with time zone,
    ADD COLUMN authority_status_code text,
    ADD COLUMN authority_environment text,
    ADD COLUMN fact_date date,
    ADD COLUMN calculation_id uuid,
    ADD COLUMN document_cents bigint,
    ADD COLUMN withheld_cents bigint,
    ADD COLUMN expected_net_cents bigint,
    ADD COLUMN recipient_party_id uuid,
    ADD COLUMN referenced_document_id uuid,
    ADD COLUMN preview_hash text,
    ADD COLUMN standing_approval_id uuid,
    ADD COLUMN rejection_code text,
    ADD COLUMN rejection_message text,
    ADD COLUMN row_version integer DEFAULT 0 NOT NULL,
    ADD COLUMN pending_since timestamp with time zone,
    ADD COLUMN next_check_at timestamp with time zone,
    ADD COLUMN check_count integer DEFAULT 0 NOT NULL,
    ADD COLUMN recheck_alert_at timestamp with time zone,
    ADD COLUMN last_checked_at timestamp with time zone;

ALTER TABLE public.fiscal_documents ADD CONSTRAINT fiscal_documents_tenant_company_id_key UNIQUE (tenant_id, company_id, id);

-- 3. Gatilho de guarda ---------------------------------------------------------------------------------------------
-- SECURITY INVOKER: lê só a matriz da própria empresa (RLS) e a própria linha.
CREATE FUNCTION dz23_private.f4_fiscal_document_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_transitions constant text[] := ARRAY['rascunho>enviando', 'enviando>processando', 'enviando>autorizada', 'enviando>rejeitada', 'enviando>denegada', 'enviando>erro_envio', 'enviando>situacao_incerta', 'enviando>em_contingencia', 'processando>autorizada', 'processando>rejeitada', 'processando>denegada', 'processando>situacao_incerta', 'processando>em_contingencia', 'situacao_incerta>processando', 'situacao_incerta>autorizada', 'situacao_incerta>rejeitada', 'situacao_incerta>denegada', 'situacao_incerta>em_contingencia', 'em_contingencia>processando', 'em_contingencia>autorizada', 'em_contingencia>rejeitada', 'em_contingencia>denegada', 'em_contingencia>situacao_incerta', 'autorizada>cancelamento_pendente', 'autorizada>cancelada', 'cancelamento_pendente>cancelada', 'cancelamento_pendente>autorizada'];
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

CREATE TRIGGER trg_fiscal_documents_v2_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_documents
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_document_guard();

-- 4. Backfill das linhas antigas (o gatilho calcula estado, prova, origem e matriz) e relatório -----------------------
UPDATE public.fiscal_documents SET updated_at = updated_at WHERE model_version = 1;

INSERT INTO public.legacy_migration_reports (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings, created_by, updated_by)
SELECT d.tenant_id::text, d.company_id::text, '20261210000550',
       pg_catalog.jsonb_build_object('total', pg_catalog.count(*)) || COALESCE((
         SELECT pg_catalog.jsonb_object_agg(s.canonical_status, s.quantity)
           FROM (SELECT x.canonical_status, pg_catalog.count(*) AS quantity FROM public.fiscal_documents AS x
                  WHERE x.tenant_id = d.tenant_id AND x.company_id = d.company_id AND x.model_version = 1
                  GROUP BY x.canonical_status) AS s), '{}'::jsonb),
       '[]'::jsonb, 0,
       COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('documentId', d.id::text, 'providerStatus', pg_catalog.left(d.provider_status, 100),
         'motivo', 'Estado incerto pelo mapeamento: sem prova da autorização ou sem saber se o pedido chegou ao emissor; reconsulte a nota.'))
         FILTER (WHERE d.canonical_status = 'situacao_incerta'), '[]'::jsonb),
       'system:migracao-f4-d4', 'system:migracao-f4-d4'
  FROM public.fiscal_documents AS d
 WHERE d.model_version = 1
 GROUP BY d.tenant_id, d.company_id
ON CONFLICT (tenant_id, company_id, migration) DO NOTHING;

ALTER TABLE public.fiscal_documents ALTER COLUMN canonical_status SET NOT NULL;

-- 5. Restrições, FK e índices --------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_documents DROP CONSTRAINT fiscal_documents_type_check;
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_type_check CHECK ((type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text, 'nfse_nacional'::text, 'cte'::text, 'cteos'::text, 'cte_simplificado'::text, 'mdfe'::text, 'dce'::text, 'nfcom'::text, 'nfgas'::text])));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_model_version_check CHECK (model_version = ANY (ARRAY[1, 2]));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_v2_required_check CHECK ((model_version = 1) OR (establishment_id IS NOT NULL AND environment IS NOT NULL
      AND authority IS NOT NULL AND purpose IS NOT NULL AND origin_kind IS NOT NULL AND origin_id IS NOT NULL AND origin_owner_id IS NOT NULL
      AND attempt IS NOT NULL AND fact_date IS NOT NULL AND calculation_id IS NOT NULL AND document_cents IS NOT NULL AND withheld_cents IS NOT NULL
      AND expected_net_cents IS NOT NULL AND preview_hash IS NOT NULL));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_environment_value_check CHECK (((environment IS NULL) OR (environment = ANY (ARRAY['simulacao'::text, 'homologacao'::text, 'producao'::text])))
      AND ((authority IS NULL) OR (authority = ANY (ARRAY['sefaz'::text, 'prefeitura'::text, 'sefin_nacional'::text, 'simulador'::text]))));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_environment_check CHECK (((environment IS NULL) AND (authority IS NULL))
      OR ((environment IS NOT NULL) AND (authority IS NOT NULL) AND ((environment = 'simulacao'::text) = (authority = 'simulador'::text))));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_purpose_check CHECK ((purpose IS NULL) OR (purpose = ANY (ARRAY['normal'::text, 'devolucao'::text, 'complementar'::text, 'ajuste'::text])));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_origin_kind_check CHECK ((origin_kind IS NULL) OR (origin_kind = ANY (ARRAY['venda'::text, 'contrato_ciclo'::text, 'pdv'::text, 'manual'::text, 'devolucao'::text, 'complementar'::text, 'prestacao_transporte'::text, 'manifesto'::text, 'declaracao_conteudo'::text])));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_origin_check CHECK (((origin_id IS NULL) OR (origin_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text))
      AND ((origin_owner_id IS NULL) OR (pg_catalog.char_length(origin_owner_id) BETWEEN 1 AND 200)));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_canonical_status_check CHECK (canonical_status = ANY (ARRAY['rascunho'::text, 'enviando'::text, 'processando'::text, 'autorizada'::text, 'rejeitada'::text, 'denegada'::text, 'cancelamento_pendente'::text, 'cancelada'::text, 'erro_envio'::text, 'situacao_incerta'::text, 'em_contingencia'::text]));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_attempt_check CHECK (((attempt IS NULL) OR (attempt BETWEEN 1 AND 1000))
      AND ((attempt IS DISTINCT FROM 1) OR (replaces_reference IS NULL))
      AND ((replaces_reference IS NULL) = (replaces_document_id IS NULL))
      AND ((replaces_reference IS NULL) OR (replaces_reference ~ '^[A-Za-z0-9]{1,64}$'::text)));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_proof_format_check CHECK (((access_key IS NULL) OR (access_key ~ '^[0-9]{6}[A-Z0-9]{12}[0-9]{26}$'::text)
        OR ((type = 'nfse_nacional'::text) AND (access_key ~ '^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$'::text)))
      AND ((protocol IS NULL) OR (protocol ~ '^[0-9A-Za-z./-]{1,60}$'::text))
      AND ((number IS NULL) OR (pg_catalog.char_length(number) BETWEEN 1 AND 20))
      AND ((series IS NULL) OR (pg_catalog.char_length(series) BETWEEN 1 AND 10))
      AND ((verification_code IS NULL) OR (pg_catalog.char_length(verification_code) BETWEEN 1 AND 60))
      AND ((authority_status_code IS NULL) OR (authority_status_code ~ '^[0-9]{3}$'::text))
      AND ((authority_environment IS NULL) OR (authority_environment = ANY (ARRAY['1'::text, '2'::text]))));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_authorized_proof_check CHECK ((NOT (canonical_status = ANY (ARRAY['autorizada'::text, 'cancelamento_pendente'::text, 'cancelada'::text])))
      OR dz23_private.f4_fiscal_document_has_proof(type, access_key, protocol, number, verification_code, processed_at, authority_status_code));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_money_check CHECK (((document_cents IS NULL) OR (document_cents BETWEEN 0 AND 9007199254740991))
      AND ((withheld_cents IS NULL) OR (withheld_cents >= 0 AND (document_cents IS NULL OR withheld_cents <= document_cents)))
      AND ((expected_net_cents IS NULL) OR (expected_net_cents = document_cents - withheld_cents)));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_preview_hash_check CHECK ((preview_hash IS NULL) OR (preview_hash ~ '^[0-9a-f]{64}$'::text));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_rejection_check CHECK (((rejection_code IS NULL) = (rejection_message IS NULL))
      AND ((rejection_code IS NULL) OR (pg_catalog.char_length(rejection_code) BETWEEN 1 AND 60))
      AND ((rejection_message IS NULL) OR (pg_catalog.char_length(rejection_message) <= 500)));
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_recheck_check CHECK ((check_count >= 0) AND (row_version >= 0));

ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id);
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_calculation_fkey FOREIGN KEY (tenant_key, company_key, calculation_id) REFERENCES public.fiscal_tax_calculations (tenant_id, company_id, id);
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_replaces_fkey FOREIGN KEY (tenant_id, company_id, replaces_document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id);
ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_referenced_fkey FOREIGN KEY (tenant_id, company_id, referenced_document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id);

CREATE UNIQUE INDEX fiscal_documents_one_live_per_origin ON public.fiscal_documents USING btree (tenant_id, company_id, origin_kind, origin_id, type, purpose)
  WHERE ((model_version = 2) AND (canonical_status = ANY (ARRAY['rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia'])));
CREATE UNIQUE INDEX fiscal_documents_attempt_key ON public.fiscal_documents USING btree (tenant_id, company_id, origin_kind, origin_id, type, purpose, attempt)
  WHERE (model_version = 2);
CREATE INDEX fiscal_documents_recheck_idx ON public.fiscal_documents USING btree (tenant_id, company_id, next_check_at) WHERE (next_check_at IS NOT NULL);
CREATE INDEX fiscal_documents_v2_list_idx ON public.fiscal_documents USING btree (tenant_id, company_id, fact_date DESC, created_at DESC) WHERE (model_version = 2);
CREATE INDEX fiscal_documents_origin_owner_idx ON public.fiscal_documents USING btree (tenant_id, company_id, origin_owner_id) WHERE (model_version = 2);

COMMENT ON COLUMN public.fiscal_documents.model_version IS 'F4-D4: 1 = caminho antigo (fiscal-focus, até a L1); 2 = documento v2 por origem.';
COMMENT ON COLUMN public.fiscal_documents.origin_owner_id IS 'F4-D4: dono da operação de origem ("só os seus" do vendedor); na emissão manual, quem emitiu.';
COMMENT ON COLUMN public.fiscal_documents.canonical_status IS 'F4-D4: estado canônico (D1); autorizada só com a prova do modelo (catálogo D1b).';

-- 6. fiscal_audit_events aceita os 11 modelos ------------------------------------------------------------------------
ALTER TABLE public.fiscal_audit_events DROP CONSTRAINT fiscal_audit_events_type_check;
ALTER TABLE public.fiscal_audit_events
    ADD CONSTRAINT fiscal_audit_events_type_check CHECK ((type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text, 'nfse_nacional'::text, 'cte'::text, 'cteos'::text, 'cte_simplificado'::text, 'mdfe'::text, 'dce'::text, 'nfcom'::text, 'nfgas'::text])));

-- 7. Eventos do documento (só-inserção) ------------------------------------------------------------------------------
CREATE TABLE public.fiscal_document_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    document_id uuid NOT NULL,
    kind text NOT NULL,
    sequence integer NOT NULL,
    result text NOT NULL,
    status_before text,
    status_after text,
    protocol text,
    provider_status text,
    http_status integer,
    error_code text,
    message text,
    actor_id text NOT NULL,
    actor_kind text NOT NULL,
    occurred_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_document_events_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_document_events_sequence_key UNIQUE (tenant_id, company_id, document_id, kind, sequence),
    CONSTRAINT fiscal_document_events_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_document_events_kind_check CHECK (kind = ANY (ARRAY['emissao'::text, 'consulta'::text, 'cancelamento'::text, 'cce'::text, 'devolucao'::text, 'contingencia'::text, 'manifestacao'::text, 'reenvio'::text, 'encerramento'::text, 'inclusao_condutor'::text, 'inclusao_dfe'::text, 'pagamento_operacao'::text, 'epec'::text, 'comprovante_entrega'::text, 'cancelamento_comprovante_entrega'::text, 'informacoes_gtv'::text, 'desacordo'::text, 'cancelamento_desacordo'::text, 'rtc'::text])),
    CONSTRAINT fiscal_document_events_sequence_check CHECK (sequence BETWEEN 1 AND 1000000),
    CONSTRAINT fiscal_document_events_result_check CHECK (result = ANY (ARRAY['registrado'::text, 'rejeitado'::text, 'processando'::text, 'situacao_incerta'::text, 'sucesso'::text, 'falha'::text, 'alerta'::text])),
    CONSTRAINT fiscal_document_events_status_check CHECK (((status_before IS NULL) OR (status_before = ANY (ARRAY['rascunho'::text, 'enviando'::text, 'processando'::text, 'autorizada'::text, 'rejeitada'::text, 'denegada'::text, 'cancelamento_pendente'::text, 'cancelada'::text, 'erro_envio'::text, 'situacao_incerta'::text, 'em_contingencia'::text])))
      AND ((status_after IS NULL) OR (status_after = ANY (ARRAY['rascunho'::text, 'enviando'::text, 'processando'::text, 'autorizada'::text, 'rejeitada'::text, 'denegada'::text, 'cancelamento_pendente'::text, 'cancelada'::text, 'erro_envio'::text, 'situacao_incerta'::text, 'em_contingencia'::text])))),
    CONSTRAINT fiscal_document_events_text_check CHECK (((protocol IS NULL) OR (protocol ~ '^[0-9A-Za-z./-]{1,60}$'::text))
      AND ((provider_status IS NULL) OR (pg_catalog.char_length(provider_status) BETWEEN 1 AND 100))
      AND ((http_status IS NULL) OR (http_status BETWEEN 0 AND 599))
      AND ((error_code IS NULL) OR (error_code ~ '^[A-Za-z0-9_.:-]{1,80}$'::text))
      AND ((message IS NULL) OR (pg_catalog.char_length(message) <= 500))
      AND (pg_catalog.char_length(actor_id) BETWEEN 1 AND 200)
      AND (actor_kind = ANY (ARRAY['pessoa'::text, 'sistema'::text])))
);

COMMENT ON TABLE public.fiscal_document_events IS
  'F4-D4: linha do tempo SÓ-INSERÇÃO do documento fiscal (emissão, consulta, cancelamento, CC-e, eventos dos modelos da DEC-69), com protocolo, resultado, quem e quando. Sem payload nem segredo.';

CREATE INDEX fiscal_document_events_document_idx ON public.fiscal_document_events USING btree (tenant_id, company_id, document_id, occurred_at);

-- Instante do banco (o app não data o evento).
CREATE FUNCTION dz23_private.f4_fiscal_document_event_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
BEGIN
  NEW.occurred_at := now();
  NEW.created_at := now();
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.f4_fiscal_document_event_stamp() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_document_event_stamp() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_document_events_stamp BEFORE INSERT ON public.fiscal_document_events FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_document_event_stamp();
CREATE TRIGGER trg_fiscal_document_events_append_only BEFORE UPDATE OR DELETE ON public.fiscal_document_events FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_document_events_no_truncate BEFORE TRUNCATE ON public.fiscal_document_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

ALTER TABLE public.fiscal_document_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_document_events FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_document_events_app_select ON public.fiscal_document_events FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_document_events_app_insert ON public.fiscal_document_events FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_document_events_migrator ON public.fiscal_document_events TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_document_events FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_document_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_document_events TO dz23_app;

-- 8. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------
DO $f4d4_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_role text;
  v_function pg_catalog.regprocedure;
  v_name text;
  v_policies constant text[] := ARRAY['fiscal_document_events_app_select', 'fiscal_document_events_app_insert', 'fiscal_document_events_migrator'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.fiscal_document_events'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                     WHERE c.oid = 'public.fiscal_documents'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = 'public.fiscal_document_events'::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                 WHERE p.polrelid = 'public.fiscal_document_events'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_document_events', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_document_events', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_document_events', 'SELECT,INSERT') THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_PRIVILEGE:dz23_app:select-insert';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (('public.fiscal_documents'::pg_catalog.regclass, 'trg_fiscal_documents_v2_guard'),
                                       ('public.fiscal_document_events'::pg_catalog.regclass, 'trg_fiscal_document_events_stamp'),
                                       ('public.fiscal_document_events'::pg_catalog.regclass, 'trg_fiscal_document_events_append_only'),
                                       ('public.fiscal_document_events'::pg_catalog.regclass, 'trg_fiscal_document_events_no_truncate'))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_TRIGGER_MISSING';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_index AS i JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
       WHERE c.relname IN ('fiscal_documents_one_live_per_origin', 'fiscal_documents_attempt_key') AND i.indisunique AND i.indpred IS NOT NULL) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_INDEX_MISSING';
  END IF;

  -- Backfill completo: garantido pelo SET NOT NULL de canonical_status acima (falha a migração se sobrar linha sem estado).
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND a.attname = 'canonical_status' AND a.attnotnull) THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_BACKFILL_INCOMPLETE';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC; EXECUTE só para as do CHECK.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f4_access_key_is_valid(text, text)',
    'dz23_private.f4_fiscal_document_has_proof(text, text, text, text, text, timestamp with time zone, text)',
    'dz23_private.f4_fiscal_legacy_status(text, text, jsonb)',
    'dz23_private.f4_fiscal_document_guard()',
    'dz23_private.f4_fiscal_document_event_stamp()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_FUNCTION_UNSAFE:public:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
                WHERE p.oid = v_function AND acl.grantee <> p.proowner
                  AND NOT (acl.grantee = v_app AND v_function = ANY (ARRAY[
                    'dz23_private.f4_access_key_is_valid(text, text)',
                    'dz23_private.f4_fiscal_document_has_proof(text, text, text, text, text, timestamp with time zone, text)',
                    'dz23_private.f4_fiscal_legacy_status(text, text, jsonb)']::pg_catalog.regprocedure[]))) THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4d4_check$;

SET LOCAL search_path TO DEFAULT;
