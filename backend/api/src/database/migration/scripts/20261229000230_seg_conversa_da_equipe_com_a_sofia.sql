-- SEG-13: a conversa de uma pessoa da equipe com a Sofia é só dela.
-- Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- A partir desta versão o servidor não grava mais essa conversa nas listas da empresa. Aqui fica o que já estava gravado:
--   * inbox_contacts, inbox_conversations e inbox_messages ganham private_to (a pessoa da conversa; nulo = da equipe). Uma política
--     RESTRICTIVE tira as linhas com dona de toda leitura e escrita da aplicação. Conversa de cliente continua nula: nada muda nela.
--   * workspace_records: o espelho dessas conversas (recurso whatsapp, provedor web_chat) sai da leitura e não entra mais.
--   * tarefas e fila de atendimento: a linha fica, e só o texto da conversa vai para dz23_private.seg_team_chat_texts, sem acesso da
--     aplicação.
-- O visitante do site também usa o canal web_chat; a conversa dele chega pela caixa de entrada e não é marcada.
-- Dados: nenhuma conversa é apagada. Reversão manual: scripts/down/20261229000230_seg_conversa_da_equipe_com_a_sofia.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $segchat_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_CONVERSA_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$segchat_role$;

ALTER TABLE public.inbox_contacts ADD COLUMN private_to text;
ALTER TABLE public.inbox_conversations ADD COLUMN private_to text;
ALTER TABLE public.inbox_messages ADD COLUMN private_to text;
COMMENT ON COLUMN public.inbox_contacts.private_to IS 'SEG-13: pessoa da equipe dona da conversa com a Sofia; nulo = da equipe toda.';
COMMENT ON COLUMN public.inbox_conversations.private_to IS 'SEG-13: pessoa da equipe dona da conversa com a Sofia; nulo = da equipe toda.';
COMMENT ON COLUMN public.inbox_messages.private_to IS 'SEG-13: pessoa da equipe dona da conversa com a Sofia; nulo = da equipe toda.';

CREATE TABLE dz23_private.seg_team_chat_texts (
    source text NOT NULL,
    source_id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text,
    texts jsonb NOT NULL,
    moved_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT seg_team_chat_texts_pkey PRIMARY KEY (source, source_id),
    CONSTRAINT seg_team_chat_texts_source_check CHECK (source IN ('workspace_records', 'sofia_human_queue')),
    CONSTRAINT seg_team_chat_texts_texts_check CHECK (pg_catalog.jsonb_typeof(texts) = 'object')
);
COMMENT ON TABLE dz23_private.seg_team_chat_texts IS 'SEG-13: texto de conversa da equipe com a Sofia retirado das tarefas e da fila; só a volta da migração lê.';
ALTER TABLE dz23_private.seg_team_chat_texts ENABLE ROW LEVEL SECURITY;
CREATE POLICY seg_team_chat_texts_migrator ON dz23_private.seg_team_chat_texts TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE dz23_private.seg_team_chat_texts FROM PUBLIC;
REVOKE ALL ON TABLE dz23_private.seg_team_chat_texts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

-- O que já estava gravado, de todas as empresas: só nesta transação a dona das tabelas lê sem o recorte da empresa. Se ainda sobrar
-- política no caminho, row_security = off faz a consulta falhar em vez de devolver menos linhas.
LOCK TABLE public.inbox_contacts, public.inbox_conversations, public.inbox_messages, public.workspace_records, public.sofia_human_queue, public.sofia_conversation_log IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.inbox_contacts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_conversations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_messages NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_records NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_human_queue NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_conversation_log NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);
ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;

-- O chat da equipe grava a mensagem com a chave web_chat:<mensagem>, registra a mensagem no diário da Sofia com o provedor web_chat
-- e usa a própria pessoa como contato.
UPDATE public.inbox_conversations AS c
   SET private_to = COALESCE(NULLIF(c.provider_conversation_id, ''), 'equipe')
 WHERE c.channel = 'web_chat'
   AND EXISTS (
     SELECT 1 FROM public.inbox_messages AS m
      WHERE m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.conversation_id = c.id AND m.direction = 'inbound'
        AND m.idempotency_key = 'web_chat:' || m.provider_message_id
        AND (EXISTS (SELECT 1 FROM public.sofia_conversation_log AS l
                      WHERE l.message_id = m.provider_message_id AND l.provider = 'web_chat' AND l.tenant_id::text = c.tenant_id)
          OR EXISTS (SELECT 1 FROM public.users AS u WHERE u.id::text = c.provider_conversation_id)));
UPDATE public.inbox_messages AS m
   SET private_to = c.private_to
  FROM public.inbox_conversations AS c
 WHERE c.private_to IS NOT NULL AND c.tenant_id = m.tenant_id AND c.company_id = m.company_id AND c.id = m.conversation_id;
UPDATE public.inbox_contacts AS p
   SET private_to = p.external_id
 WHERE EXISTS (SELECT 1 FROM public.inbox_conversations AS c WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id AND c.contact_id = p.id AND c.private_to IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM public.inbox_conversations AS c WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id AND c.contact_id = p.id AND c.private_to IS NULL);

INSERT INTO dz23_private.seg_team_chat_texts (source, source_id, tenant_id, company_id, texts)
SELECT 'workspace_records', w.id, w.tenant_id, w.company_id,
       (SELECT pg_catalog.jsonb_object_agg(e.key, e.value) FROM pg_catalog.jsonb_each(w.data) AS e WHERE e.key IN ('summary', 'customerSummary', 'sofiaSummary'))
  FROM public.workspace_records AS w
 WHERE w.resource = 'tasks' AND w.data ->> 'provider' = 'web_chat' AND w.data ->> 'createdByAgent' = 'sofia'
   AND w.data ?| ARRAY['summary', 'customerSummary', 'sofiaSummary'];
UPDATE public.workspace_records AS w
   SET data = w.data - ARRAY['summary', 'customerSummary', 'sofiaSummary']
  FROM dz23_private.seg_team_chat_texts AS t
 WHERE t.source = 'workspace_records' AND t.source_id = w.id;

INSERT INTO dz23_private.seg_team_chat_texts (source, source_id, tenant_id, company_id, texts)
SELECT 'sofia_human_queue', q.id, q.tenant_id::text, q.company_id::text, pg_catalog.jsonb_build_object('message_text', q.message_text)
  FROM public.sofia_human_queue AS q
 WHERE q.message_text IS NOT NULL
   AND (EXISTS (SELECT 1 FROM public.sofia_conversation_log AS l WHERE l.message_id = q.message_id AND l.provider = 'web_chat' AND l.tenant_id = q.tenant_id)
     OR EXISTS (SELECT 1 FROM public.users AS u WHERE u.id::text = q.contact_wa_id));
UPDATE public.sofia_human_queue AS q
   SET message_text = NULL
  FROM dz23_private.seg_team_chat_texts AS t
 WHERE t.source = 'sofia_human_queue' AND t.source_id = q.id;

-- As conferências deixadas para o fim da transação rodam agora: com elas pendentes, o ALTER TABLE seria recusado.
SET CONSTRAINTS ALL IMMEDIATE;
SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;
ALTER TABLE public.inbox_contacts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_conversations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_messages FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_records FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_human_queue FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_conversation_log FORCE ROW LEVEL SECURITY;
ALTER TABLE dz23_private.seg_team_chat_texts FORCE ROW LEVEL SECURITY;

-- RESTRICTIVE: soma com a política da empresa (as duas têm de valer), para qualquer papel que não seja o da migração.
CREATE POLICY inbox_contacts_team_only ON public.inbox_contacts AS RESTRICTIVE
  USING ((private_to IS NULL) OR (CURRENT_USER = 'dz23_migrator'::name)) WITH CHECK ((private_to IS NULL) OR (CURRENT_USER = 'dz23_migrator'::name));
CREATE POLICY inbox_conversations_team_only ON public.inbox_conversations AS RESTRICTIVE
  USING ((private_to IS NULL) OR (CURRENT_USER = 'dz23_migrator'::name)) WITH CHECK ((private_to IS NULL) OR (CURRENT_USER = 'dz23_migrator'::name));
CREATE POLICY inbox_messages_team_only ON public.inbox_messages AS RESTRICTIVE
  USING ((private_to IS NULL) OR (CURRENT_USER = 'dz23_migrator'::name)) WITH CHECK ((private_to IS NULL) OR (CURRENT_USER = 'dz23_migrator'::name));
CREATE POLICY workspace_records_team_only ON public.workspace_records AS RESTRICTIVE
  USING ((resource <> 'whatsapp'::text) OR ((data ->> 'provider'::text) IS DISTINCT FROM 'web_chat'::text) OR (CURRENT_USER = 'dz23_migrator'::name))
  WITH CHECK ((resource <> 'whatsapp'::text) OR ((data ->> 'provider'::text) IS DISTINCT FROM 'web_chat'::text) OR (CURRENT_USER = 'dz23_migrator'::name));

-- Conferência final. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $segchat_check$
DECLARE
  runtime_role text;
  privilege text;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy
       WHERE NOT polpermissive AND polname IN ('inbox_contacts_team_only', 'inbox_conversations_team_only', 'inbox_messages_team_only', 'workspace_records_team_only')) <> 4
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_class
       WHERE oid IN ('public.inbox_contacts'::regclass, 'public.inbox_conversations'::regclass, 'public.inbox_messages'::regclass, 'public.workspace_records'::regclass,
                     'public.sofia_human_queue'::regclass, 'public.sofia_conversation_log'::regclass, 'dz23_private.seg_team_chat_texts'::regclass) AND NOT (relrowsecurity AND relforcerowsecurity)) THEN
    RAISE EXCEPTION 'DZ23_SEG_CONVERSA_RLS_MISSING';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.workspace_records'::regclass AND tgname = 'trg_workspace_activity' AND tgenabled <> 'O') THEN
    RAISE EXCEPTION 'DZ23_SEG_CONVERSA_TRIGGER_DISABLED';
  END IF;
  FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'dz23_private.seg_team_chat_texts', privilege) THEN
        RAISE EXCEPTION 'DZ23_SEG_CONVERSA_RUNTIME_ACCESS:%:%', runtime_role, privilege;
      END IF;
    END LOOP;
  END LOOP;
END
$segchat_check$;

SET LOCAL search_path TO DEFAULT;
