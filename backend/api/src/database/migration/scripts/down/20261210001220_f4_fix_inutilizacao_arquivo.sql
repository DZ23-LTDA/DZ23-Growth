-- Desfaz a 20261210001220_f4_fix_inutilizacao_arquivo.sql (F4-FIX-DS-B). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001220_f4_fix_inutilizacao_arquivo.sql  COMMIT;
-- Depois apague a linha 20261210001220_f4_fix_inutilizacao_arquivo.sql de schema_migrations e volte o código (fiscal/events,
-- fiscal/archive, fiscal/delivery/batch-export e o adaptador da Focus).
--
-- RECUSA (DZ23_F4_FIX_INUTILIZACAO_DOWN_HAS_ROWS) enquanto houver XML de inutilização guardado: o arquivo fiscal é só-inserção
-- e está sob guarda legal (nota_fiscal). As tentativas da rotina (fiscal_archive_attempts) são só controle e somem com a tabela.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fixb_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4fixb_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4fixb_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_document_files WHERE number_void_id IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_DOWN_HAS_ROWS'
      USING HINT = 'Há XML de inutilização guardado no arquivo fiscal (sob guarda legal). Não desfaça esta migração.';
  END IF;
END
$f4fixb_down_data$;

-- 3. Tentativas da rotina.
DROP TABLE public.fiscal_archive_attempts;

-- 2. Arquivo fiscal: volta o alvo (nota ou recebido), os tipos e tira a coluna.
DROP TRIGGER trg_fiscal_document_files_void_stamp ON public.fiscal_document_files;
DROP FUNCTION dz23_private.f4_fiscal_void_file_stamp();
DROP INDEX public.fiscal_document_files_number_void_key;
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_target_check;
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_target_check CHECK (((document_id IS NOT NULL) <> (received_id IS NOT NULL))
      AND ((received_id IS NULL) OR (kind = ANY (ARRAY['xml_recebido'::text, 'xml_evento'::text])))
      AND ((document_id IS NULL) OR (kind <> 'xml_recebido'::text))
      AND ((kind = 'xml_evento'::text) = (event_id IS NOT NULL))
      AND ((kind = 'pdf'::text) = (pdf_kind IS NOT NULL))
      AND ((document_id IS NULL) OR ((origin_kind IS NOT NULL) AND (origin_id IS NOT NULL))));
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_kind_check;
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_kind_check CHECK (kind = ANY (ARRAY['xml_autorizado'::text, 'xml_evento'::text, 'xml_recebido'::text, 'pdf'::text]));
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_number_void_fkey;
ALTER TABLE public.fiscal_document_files DROP COLUMN number_void_id;
ALTER TABLE public.fiscal_number_voids DROP CONSTRAINT fiscal_number_voids_scope_id_key;

-- 1. Volta o corpo da 20261210000700 (com o filtro model_version = 2).
CREATE OR REPLACE FUNCTION dz23_private.f4_number_void_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'NUMBER_VOID_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_VOID_IMMUTABLE',
      DETAIL = 'A inutilização de numeração não é apagada.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'pendente' THEN
      RAISE EXCEPTION 'NUMBER_VOID_STATE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_VOID_STATE_INVALID',
        DETAIL = 'A inutilização nasce pendente; o resultado vem do emissor.';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id OR NEW.model IS DISTINCT FROM OLD.model OR NEW.series IS DISTINCT FROM OLD.series
       OR NEW.number_from IS DISTINCT FROM OLD.number_from OR NEW.number_to IS DISTINCT FROM OLD.number_to
       OR NEW.justification IS DISTINCT FROM OLD.justification OR NEW.origin IS DISTINCT FROM OLD.origin
       OR NEW.provider_id IS DISTINCT FROM OLD.provider_id OR NEW.environment IS DISTINCT FROM OLD.environment
       OR NEW.idempotency_key_hash IS DISTINCT FROM OLD.idempotency_key_hash OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'NUMBER_VOID_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_VOID_KEY_IMMUTABLE',
        DETAIL = 'Estabelecimento, faixa, série, justificativa, hashes, provedor, ambiente, quem pediu e quando não mudam.';
    END IF;
    IF NOT ((OLD.state = 'pendente' AND NEW.state = ANY (ARRAY['homologada', 'rejeitada', 'nao_enviada']))
            OR (OLD.state = 'nao_enviada' AND NEW.state = 'pendente')) THEN
      RAISE EXCEPTION 'NUMBER_VOID_TRANSITION_FORBIDDEN' USING ERRCODE = '23514', HINT = 'DZ23_VOID_TRANSITION_FORBIDDEN',
        DETAIL = pg_catalog.format('A inutilização %s não passa para %s.', OLD.state, NEW.state);
    END IF;
  END IF;

  -- Toda entrada em `pendente` (pedido novo ou nova tentativa) confere a faixa, sob trava do lugar (duas chamadas ao mesmo
  -- tempo não passam juntas pela conferência).
  IF NEW.state = 'pendente' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      pg_catalog.concat_ws('|', 'f4_number_void', NEW.tenant_id::text, NEW.company_id::text, NEW.establishment_id::text, NEW.model, NEW.series, NEW.environment), 0));
    IF EXISTS (
      SELECT 1 FROM public.fiscal_number_voids AS v
                WHERE v.tenant_id = NEW.tenant_id AND v.company_id = NEW.company_id AND v.establishment_id = NEW.establishment_id AND v.model = NEW.model
                  AND v.series = NEW.series AND v.environment = NEW.environment AND v.id <> NEW.id AND v.state = ANY (ARRAY['pendente', 'homologada'])
                  AND v.number_from <= NEW.number_to AND v.number_to >= NEW.number_from) THEN
      RAISE EXCEPTION 'NUMBER_VOID_RANGE_OVERLAP' USING ERRCODE = '23514', HINT = 'DZ23_VOID_RANGE_OVERLAP',
        DETAIL = 'A faixa se sobrepõe a outra inutilização pendente ou homologada desta série.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.fiscal_documents AS d
                WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.model_version = 2 AND d.establishment_id = NEW.establishment_id
                  AND d.type = (CASE NEW.model WHEN '55' THEN 'nfe' ELSE 'nfce' END) AND d.environment = NEW.environment
                  AND d.canonical_status = ANY (ARRAY['enviando', 'processando', 'autorizada', 'denegada', 'cancelamento_pendente', 'cancelada', 'erro_envio', 'situacao_incerta', 'em_contingencia'])
                  AND (CASE WHEN d.series ~ '^[0-9]{1,3}$' THEN d.series::integer END) = NEW.series::integer
                  AND (CASE WHEN d.number ~ '^[0-9]{1,9}$' THEN d.number::integer END) BETWEEN NEW.number_from AND NEW.number_to) THEN
      RAISE EXCEPTION 'NUMBER_VOID_RANGE_HAS_DOCUMENT' USING ERRCODE = '23514', HINT = 'DZ23_VOID_RANGE_HAS_DOCUMENT',
        DETAIL = 'A faixa contém o número de uma nota fiscal emitida pelo DZ23; número de nota emitida não se inutiliza.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;

SET LOCAL search_path TO DEFAULT;