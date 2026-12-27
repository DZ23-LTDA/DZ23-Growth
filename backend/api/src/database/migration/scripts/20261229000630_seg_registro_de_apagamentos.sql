-- SEG-13: registro mínimo dos apagamentos, para refazê-los depois de restaurar uma cópia de segurança. Migração para a frente; roda na transação
-- do motor, como dz23_migrator. Nenhum dado existente muda.
--
-- dz23_private.privacy_erasures guarda, na MESMA transação de cada apagamento, o que foi apagado, de qual empresa, o identificador, um resumo
-- irreversível e a hora. Nenhum dado pessoal: nem nome, nem número, nem texto. Só-inserção, uma linha por coisa apagada, e nenhum papel de
-- execução lê ou grava a tabela: quem escreve são os gatilhos, quem lê é o comando privacy:erasures, com o papel da migração.
--
-- O comando copia as linhas para um arquivo fora do banco (é ele que sobrevive à restauração) e, depois de restaurar, refaz o que faltar.
-- Exclusão feita antes desta migração não está no registro.
--
-- Reversão manual: scripts/down/20261229000630_seg_registro_de_apagamentos.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_apagamentos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTOS_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_apagamentos_role$;

CREATE TABLE dz23_private.privacy_erasures (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    subject_id uuid NOT NULL,
    digest text NOT NULL,
    erased_at timestamp with time zone NOT NULL,
    CONSTRAINT privacy_erasures_pkey PRIMARY KEY (id),
    CONSTRAINT privacy_erasures_once_key UNIQUE (kind, subject_id),
    CONSTRAINT privacy_erasures_kind_check CHECK (kind = ANY (ARRAY['registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular'])),
    CONSTRAINT privacy_erasures_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_erasures_digest_check CHECK (digest ~ '^[0-9a-f]{64}$')
);
ALTER TABLE dz23_private.privacy_erasures OWNER TO dz23_migrator;
REVOKE ALL ON TABLE dz23_private.privacy_erasures FROM PUBLIC;
ALTER TABLE dz23_private.privacy_erasures ENABLE ROW LEVEL SECURITY;
ALTER TABLE dz23_private.privacy_erasures FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_erasures_migrator ON dz23_private.privacy_erasures TO dz23_migrator USING (true) WITH CHECK (true);
CREATE TRIGGER trg_privacy_erasures_append_only BEFORE DELETE OR UPDATE ON dz23_private.privacy_erasures
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_privacy_erasures_no_truncate BEFORE TRUNCATE ON dz23_private.privacy_erasures
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();

CREATE FUNCTION dz23_private.note_privacy_erasure() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $note$
DECLARE
  v_row jsonb := pg_catalog.to_jsonb(NEW);
  v_tenant text := v_row ->> 'tenant_id';
  -- A linha da Sofia sem empresa é apagada por decisão, na empresa da transação.
  v_company text := COALESCE(v_row ->> 'company_id', pg_catalog.current_setting('dz23.company_id', true));
  v_id text := v_row ->> 'id';
BEGIN
  INSERT INTO dz23_private.privacy_erasures (kind, tenant_id, company_id, subject_id, digest, erased_at)
  VALUES (TG_ARGV[0], v_tenant, v_company, v_id::uuid,
          pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(TG_ARGV[0] || ':' || v_tenant || ':' || v_company || ':' || v_id, 'UTF8')), 'hex'),
          COALESCE((v_row ->> 'anonymized_at')::timestamptz, (v_row ->> 'deleted_at')::timestamptz, pg_catalog.now()))
  ON CONFLICT (kind, subject_id) DO NOTHING;
  RETURN NULL;
END;
$note$;
ALTER FUNCTION dz23_private.note_privacy_erasure() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.note_privacy_erasure() FROM PUBLIC;

CREATE TRIGGER trg_workspace_records_note_erasure AFTER UPDATE OF deleted_at ON public.workspace_records
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION dz23_private.note_privacy_erasure('registro');
CREATE TRIGGER trg_workspace_records_note_content_erasure AFTER UPDATE OF data ON public.workspace_records
  FOR EACH ROW WHEN ((NEW.data -> 'erased') = 'true'::jsonb AND (OLD.data -> 'erased') IS DISTINCT FROM 'true'::jsonb)
  EXECUTE FUNCTION dz23_private.note_privacy_erasure('conversa_registro');
CREATE TRIGGER trg_tenant_documents_note_erasure AFTER UPDATE OF status ON public.tenant_documents
  FOR EACH ROW WHEN (OLD.status <> 'deleted' AND NEW.status = 'deleted') EXECUTE FUNCTION dz23_private.note_privacy_erasure('documento');
CREATE TRIGGER trg_tenant_assets_note_erasure AFTER UPDATE OF status ON public.tenant_assets
  FOR EACH ROW WHEN (OLD.status <> 'deleted' AND NEW.status = 'deleted') EXECUTE FUNCTION dz23_private.note_privacy_erasure('arquivo');
CREATE TRIGGER trg_tenant_assets_note_name_erasure AFTER UPDATE OF filename ON public.tenant_assets
  FOR EACH ROW WHEN (NEW.object_key = 'apagado/' || NEW.id::text AND OLD.object_key IS DISTINCT FROM NEW.object_key)
  EXECUTE FUNCTION dz23_private.note_privacy_erasure('arquivo_nome');
CREATE TRIGGER trg_inbox_conversations_note_erasure AFTER UPDATE OF customer_name ON public.inbox_conversations
  FOR EACH ROW WHEN (NEW.customer_name = 'Titular anonimizado' AND OLD.customer_name IS DISTINCT FROM NEW.customer_name)
  EXECUTE FUNCTION dz23_private.note_privacy_erasure('conversa');
CREATE TRIGGER trg_sofia_conversation_log_note_erasure AFTER UPDATE OF message_id ON public.sofia_conversation_log
  FOR EACH ROW WHEN (NEW.message_id = 'anonimizado:' || NEW.id::text AND OLD.message_id IS DISTINCT FROM NEW.message_id)
  EXECUTE FUNCTION dz23_private.note_privacy_erasure('registro_sofia');
CREATE TRIGGER trg_sofia_human_queue_note_erasure AFTER UPDATE OF message_id ON public.sofia_human_queue
  FOR EACH ROW WHEN (NEW.message_id = 'anonimizado:' || NEW.id::text AND OLD.message_id IS DISTINCT FROM NEW.message_id)
  EXECUTE FUNCTION dz23_private.note_privacy_erasure('registro_sofia');
CREATE TRIGGER trg_sofia_response_evaluations_note_erasure AFTER UPDATE OF message_id ON public.sofia_response_evaluations
  FOR EACH ROW WHEN (NEW.message_id = 'anonimizado:' || NEW.id::text AND OLD.message_id IS DISTINCT FROM NEW.message_id)
  EXECUTE FUNCTION dz23_private.note_privacy_erasure('registro_sofia');
CREATE TRIGGER trg_parties_note_erasure AFTER UPDATE OF anonymized_at ON public.parties
  FOR EACH ROW WHEN (OLD.anonymized_at IS NULL AND NEW.anonymized_at IS NOT NULL) EXECUTE FUNCTION dz23_private.note_privacy_erasure('titular');

-- Conferência final: os dez gatilhos ligados e nenhum papel de execução com acesso.
DO $seg_apagamentos_check$
DECLARE
  runtime_role text;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE t.tgfoid = 'dz23_private.note_privacy_erasure()'::regprocedure AND t.tgenabled = 'O') <> 10 THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTOS_TRIGGER_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'dz23_private.privacy_erasures', 'SELECT')
       OR pg_catalog.has_table_privilege(runtime_role, 'dz23_private.privacy_erasures', 'INSERT')
       OR pg_catalog.has_table_privilege(runtime_role, 'dz23_private.privacy_erasures', 'UPDATE')
       OR pg_catalog.has_table_privilege(runtime_role, 'dz23_private.privacy_erasures', 'DELETE')
       OR pg_catalog.has_table_privilege(runtime_role, 'dz23_private.privacy_erasures', 'TRUNCATE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.note_privacy_erasure()', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_SEG_APAGAMENTOS_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$seg_apagamentos_check$;

SET LOCAL search_path TO DEFAULT;
