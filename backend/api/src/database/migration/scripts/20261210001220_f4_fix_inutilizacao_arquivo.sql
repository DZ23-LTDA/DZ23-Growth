-- F4-FIX-DS-B: correções da inutilização (E3) e do arquivo fiscal (G1). Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não apaga nem regrava dado existente.
--
--   1. B-08: dz23_private.f4_number_void_guard() deixa de filtrar `model_version = 2` na conferência "faixa com nota viva": a nota
--      do caminho antigo (model_version 1) ganha, pelo carimbo da 20261210000550, a matriz, o ambiente (protocolo_nota_fiscal.ambiente),
--      o estado canônico, o número e a série — e o número dela também não se inutiliza. (O serviço faz a mesma conferência sem o filtro.)
--   2. Item 3 (pendência do G1): XML da inutilização homologada no arquivo fiscal, no mesmo padrão dos XML de evento —
--      public.fiscal_document_files ganha `number_void_id` (FK composta para public.fiscal_number_voids, que ganha a chave
--      (tenant_id, company_id, id)), o tipo `xml_inutilizacao` (só com `number_void_id`; o alvo é sempre um só: nota, recebido
--      ou inutilização), o índice único (inutilização, sha256) e o carimbo dz23_private.f4_fiscal_void_file_stamp(): só
--      inutilização HOMOLOGADA desta empresa, do emissor que a recebeu; estabelecimento, ambiente e competência (mês do registro
--      no fuso do estabelecimento) vêm da inutilização.
--   3. B-01: public.fiscal_archive_attempts — tentativas da rotina `arquivo-fiscal-pendente` para o PDF da nota autorizada e para o
--      XML da inutilização: contagem, próxima tentativa (recuo) e `unavailable` (o emissor não oferece / desistiu), para a rotina
--      não repescar para sempre. RLS por empresa; dz23_app lê, insere e atualiza.
-- lock_timeout curto. Reversão manual: scripts/down/20261210001220_f4_fix_inutilizacao_arquivo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fixb_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_number_voids', 'public.fiscal_document_files', 'public.fiscal_documents'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações 20261210000600 (arquivo fiscal), 20261210000700 (inutilização) e 20261210000800 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_number_void_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_DEPENDENCY_MISSING:%', 'dz23_private.f4_number_void_guard (20261210000700)';
  END IF;
END
$f4fixb_role$;

-- 1. B-08: a conferência "faixa com nota viva" enxerga também a nota do caminho antigo ------------------------------------
-- Mesmo corpo da 20261210000700, só sem `d.model_version = 2`. SECURITY INVOKER (como antes).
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
    -- FIX-DS-B (B-08): nota v2 E nota do caminho antigo (versão 1 do documento).
    IF EXISTS (
      SELECT 1 FROM public.fiscal_documents AS d
                WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.establishment_id = NEW.establishment_id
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

-- 2. Item 3: XML da inutilização no arquivo fiscal --------------------------------------------------------------------------
ALTER TABLE public.fiscal_number_voids ADD CONSTRAINT fiscal_number_voids_scope_id_key UNIQUE (tenant_id, company_id, id);

ALTER TABLE public.fiscal_document_files ADD COLUMN number_void_id uuid;
COMMENT ON COLUMN public.fiscal_document_files.number_void_id IS
  'F4-FIX-DS-B: inutilização de numeração (fiscal_number_voids) cujo XML (retInutNFe/procInutNFe) é este arquivo (kind xml_inutilizacao).';
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_number_void_fkey FOREIGN KEY (tenant_id, company_id, number_void_id) REFERENCES public.fiscal_number_voids (tenant_id, company_id, id);
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_kind_check;
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_kind_check CHECK (kind = ANY (ARRAY['xml_autorizado'::text, 'xml_evento'::text, 'xml_recebido'::text, 'xml_inutilizacao'::text, 'pdf'::text]));
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_target_check;
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_target_check CHECK (
      (((document_id IS NOT NULL)::integer + (received_id IS NOT NULL)::integer + (number_void_id IS NOT NULL)::integer) = 1)
      AND ((received_id IS NULL) OR (kind = ANY (ARRAY['xml_recebido'::text, 'xml_evento'::text])))
      AND ((document_id IS NULL) OR (kind <> ALL (ARRAY['xml_recebido'::text, 'xml_inutilizacao'::text])))
      AND ((kind = 'xml_inutilizacao'::text) = (number_void_id IS NOT NULL))
      AND ((kind = 'xml_evento'::text) = (event_id IS NOT NULL))
      AND ((kind = 'pdf'::text) = (pdf_kind IS NOT NULL))
      AND ((document_id IS NULL) OR ((origin_kind IS NOT NULL) AND (origin_id IS NOT NULL))));
CREATE UNIQUE INDEX fiscal_document_files_number_void_key ON public.fiscal_document_files USING btree (tenant_id, company_id, number_void_id, sha256)
  WHERE (number_void_id IS NOT NULL);

-- SECURITY INVOKER: lê a inutilização e o estabelecimento pela RLS de quem grava. Roda depois do carimbo da nota (ordem dos nomes).
CREATE FUNCTION dz23_private.f4_fiscal_void_file_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
DECLARE
  v_void record;
BEGIN
  IF NEW.number_void_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT v.state, v.provider_id, v.environment, v.establishment_id, v.registered_at, e.time_zone
    INTO v_void
    FROM public.fiscal_number_voids AS v
    JOIN public.company_establishments AS e ON e.tenant_id = v.tenant_key AND e.company_id = v.company_key AND e.id = v.establishment_id
   WHERE v.tenant_id = NEW.tenant_id AND v.company_id = NEW.company_id AND v.id = NEW.number_void_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FISCAL_FILE_NUMBER_VOID_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FISCAL_FILE_NUMBER_VOID_NOT_FOUND',
      DETAIL = 'O XML da inutilização se liga a uma inutilização desta empresa.';
  END IF;
  IF v_void.state <> 'homologada' THEN
    RAISE EXCEPTION 'FISCAL_FILE_NUMBER_VOID_NOT_HOMOLOGATED' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_FILE_NUMBER_VOID_NOT_HOMOLOGATED',
      DETAIL = pg_catalog.format('XML de inutilização só da homologada (a inutilização está %s).', v_void.state);
  END IF;
  IF NEW.source IS DISTINCT FROM v_void.provider_id THEN
    RAISE EXCEPTION 'FISCAL_FILE_SOURCE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_FILE_SOURCE_MISMATCH',
      DETAIL = 'O XML vem do emissor que recebeu a inutilização.';
  END IF;
  NEW.establishment_id := v_void.establishment_id;
  NEW.environment := v_void.environment;
  NEW.access_key := NULL;
  NEW.origin_kind := NULL;
  NEW.origin_id := NULL;
  NEW.event_id := NULL;
  NEW.pdf_kind := NULL;
  NEW.competence := pg_catalog.to_char(v_void.registered_at AT TIME ZONE v_void.time_zone, 'YYYY-MM');
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.f4_fiscal_void_file_stamp() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_void_file_stamp() FROM PUBLIC;
CREATE TRIGGER trg_fiscal_document_files_void_stamp BEFORE INSERT ON public.fiscal_document_files FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_void_file_stamp();

-- 3. B-01: tentativas da rotina do arquivo fiscal (PDF e XML da inutilização) --------------------------------------------
CREATE TABLE public.fiscal_archive_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    document_id uuid,
    number_void_id uuid,
    file_kind text NOT NULL,
    attempts integer NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    unavailable boolean NOT NULL,
    last_error_code text,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT fiscal_archive_attempts_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_archive_attempts_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_archive_attempts_number_void_fkey FOREIGN KEY (tenant_id, company_id, number_void_id) REFERENCES public.fiscal_number_voids (tenant_id, company_id, id),
    CONSTRAINT fiscal_archive_attempts_target_check CHECK (
      ((document_id IS NOT NULL) <> (number_void_id IS NOT NULL))
      AND (((file_kind = 'pdf'::text) AND (document_id IS NOT NULL)) OR ((file_kind = 'xml_inutilizacao'::text) AND (number_void_id IS NOT NULL)))),
    CONSTRAINT fiscal_archive_attempts_attempts_check CHECK (attempts BETWEEN 0 AND 1000),
    CONSTRAINT fiscal_archive_attempts_error_check CHECK ((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z0-9_]{1,80}$'))
);

COMMENT ON TABLE public.fiscal_archive_attempts IS
  'F4-FIX-DS-B (B-01): tentativas da rotina arquivo-fiscal-pendente para o PDF da nota autorizada e o XML da inutilização: recuo entre tentativas e desistência (unavailable) quando o emissor não oferece o arquivo, para não repescar para sempre. Só códigos, nunca conteúdo.';

CREATE UNIQUE INDEX fiscal_archive_attempts_document_key ON public.fiscal_archive_attempts USING btree (tenant_id, company_id, document_id, file_kind)
  WHERE (document_id IS NOT NULL);
CREATE UNIQUE INDEX fiscal_archive_attempts_number_void_key ON public.fiscal_archive_attempts USING btree (tenant_id, company_id, number_void_id, file_kind)
  WHERE (number_void_id IS NOT NULL);

ALTER TABLE public.fiscal_archive_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_archive_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_archive_attempts_app_select ON public.fiscal_archive_attempts FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_archive_attempts_app_insert ON public.fiscal_archive_attempts FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_archive_attempts_app_update ON public.fiscal_archive_attempts FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_archive_attempts_migrator ON public.fiscal_archive_attempts TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.fiscal_archive_attempts FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_archive_attempts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_archive_attempts TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------------
DO $f4fixb_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_function pg_catalog.regprocedure;
  v_policies constant text[] := ARRAY['fiscal_archive_attempts_app_select', 'fiscal_archive_attempts_app_insert', 'fiscal_archive_attempts_app_update', 'fiscal_archive_attempts_migrator'];
BEGIN
  FOREACH v_function IN ARRAY ARRAY['dz23_private.f4_number_void_guard()'::pg_catalog.regprocedure, 'dz23_private.f4_fiscal_void_file_stamp()'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                   WHERE p.oid = v_function AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_FUNCTION_UNSAFE:%', v_function;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = 'dz23_private.f4_number_void_guard()'::pg_catalog.regprocedure AND pg_catalog.strpos(p.prosrc, 'model_version') > 0) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_GUARD_STILL_FILTERED';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.fiscal_document_files'::pg_catalog.regclass AND t.tgname = 'trg_fiscal_document_files_void_stamp'
                    AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.fiscal_archive_attempts'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = 'public.fiscal_archive_attempts'::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                 WHERE p.polrelid = 'public.fiscal_archive_attempts'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_archive_attempts', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_archive_attempts', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_archive_attempts', 'SELECT,INSERT,UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_document_files', 'number_void_id', 'SELECT,INSERT') THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_INUTILIZACAO_PRIVILEGE:dz23_app:acesso-minimo';
  END IF;
END
$f4fixb_check$;

SET LOCAL search_path TO DEFAULT;
