-- F7-A1 (REQ-F7-004, 005, 006 e 065; ADR-0010 §3.2; R-F7-03): contato do atendimento ligado ao cadastro, identidades do contato
-- e vínculos da conversa com o negócio. Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado.
--
--   1. public.inbox_contacts ganha party_id (só quando o vínculo é certo: automatico ou confirmado; em sugerido e ambiguo o
--      cadastro NÃO fica gravado), party_link_status, party_linked_by, party_linked_at, merged_into_id e merged_at. Contato
--      juntado a outro continua na tabela, apontando quem ficou.
--   2. public.inbox_contact_identities: as identidades do contato no canal (telefone, BSUID, usuário, jid, web). A mesma
--      identidade ativa pertence a um contato só, por empresa e canal; a trocada fica com replaced_at e replaced_by.
--   3. public.inbox_conversation_links: conversa ligada a oportunidade, orçamento, pedido, venda, cobrança ou nota. Um vínculo
--      ativo por conversa, tipo e alvo; chave de idempotência por empresa; desligar grava unlinked_at e nunca apaga.
--   4. Preenche as identidades dos contatos que já existem pelo endereço gravado (a mesma regra de derivedIdentities, em
--      backend/api/src/inbox/links/contact-match.ts). O vínculo com o cadastro é do trabalho backfill-contacts, com simulação.
--
-- Proteções: FK composta por empresa; RLS ligado e forçado; dz23_app sem DELETE e com UPDATE só nas colunas de estado; vínculo
-- desligado não volta (gatilho). Bloco final confere e falha fechado.
--
-- lock_timeout curto: ALTER TABLE pega trava forte; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20270101000100_f7_vinculos_atendimento.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7a1_role$
DECLARE
  v_dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_dependency IN ARRAY ARRAY['public.inbox_contacts', 'public.inbox_conversations', 'public.parties', 'public.party_contacts'] LOOP
    IF pg_catalog.to_regclass(v_dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_DEPENDENCY_MISSING:%', v_dependency;
    END IF;
  END LOOP;
END
$f7a1_role$;

-- 1. Contato --------------------------------------------------------------------------------------------------------------

ALTER TABLE public.inbox_contacts
  ADD COLUMN party_id uuid,
  ADD COLUMN party_link_status text DEFAULT 'sem_vinculo'::text NOT NULL,
  ADD COLUMN party_linked_by text,
  ADD COLUMN party_linked_at timestamp with time zone,
  ADD COLUMN merged_into_id uuid,
  ADD COLUMN merged_at timestamp with time zone;
ALTER TABLE public.inbox_contacts
  ADD CONSTRAINT inbox_contacts_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties (tenant_id, company_id, id),
  ADD CONSTRAINT inbox_contacts_merged_into_fkey FOREIGN KEY (tenant_id, company_id, merged_into_id) REFERENCES public.inbox_contacts (tenant_id, company_id, id),
  ADD CONSTRAINT inbox_contacts_party_link_status_check CHECK (party_link_status = ANY (ARRAY['sem_vinculo'::text, 'automatico'::text, 'confirmado'::text, 'sugerido'::text, 'ambiguo'::text, 'recusado'::text])),
  ADD CONSTRAINT inbox_contacts_party_certain_check CHECK ((party_id IS NOT NULL) = (party_link_status = ANY (ARRAY['automatico'::text, 'confirmado'::text]))),
  ADD CONSTRAINT inbox_contacts_party_linked_check CHECK ((party_linked_by IS NULL) = (party_linked_at IS NULL) AND (party_id IS NULL OR party_linked_by IS NOT NULL)
    AND (party_linked_by IS NULL OR pg_catalog.char_length(party_linked_by) BETWEEN 1 AND 200)),
  ADD CONSTRAINT inbox_contacts_merged_check CHECK ((merged_into_id IS NULL) = (merged_at IS NULL) AND (merged_into_id IS NULL OR merged_into_id <> id));

COMMENT ON COLUMN public.inbox_contacts.party_id IS 'F7-A1: cadastro ligado; só com party_link_status automatico ou confirmado (R-F7-03).';
COMMENT ON COLUMN public.inbox_contacts.merged_into_id IS 'F7-A1: contato que ficou depois da junção. Quem busca contato ativo filtra merged_into_id IS NULL.';

-- 2. Identidades ------------------------------------------------------------------------------------------------------------

CREATE TABLE public.inbox_contact_identities (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contact_id uuid NOT NULL,
    channel text NOT NULL,
    kind text NOT NULL,
    value text NOT NULL,
    source text NOT NULL,
    replaced_at timestamp with time zone,
    replaced_by uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT inbox_contact_identities_pkey PRIMARY KEY (id),
    CONSTRAINT inbox_contact_identities_scope_id_key UNIQUE (tenant_id, company_id, id),
    -- CASCADE: a identidade não existe sem o contato. A aplicação não apaga contato; quem apaga é a limpeza de teste.
    CONSTRAINT inbox_contact_identities_contact_fkey FOREIGN KEY (tenant_id, company_id, contact_id) REFERENCES public.inbox_contacts (tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT inbox_contact_identities_replaced_by_fkey FOREIGN KEY (tenant_id, company_id, replaced_by) REFERENCES public.inbox_contact_identities (tenant_id, company_id, id),
    CONSTRAINT inbox_contact_identities_channel_check CHECK (channel = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text])),
    CONSTRAINT inbox_contact_identities_kind_check CHECK (kind = ANY (ARRAY['telefone'::text, 'bsuid'::text, 'usuario'::text, 'jid'::text, 'web'::text])),
    CONSTRAINT inbox_contact_identities_value_check CHECK (pg_catalog.btrim(value) <> ''::text AND pg_catalog.char_length(value) <= 500
      AND (kind <> 'telefone'::text OR value ~ '^[1-9][0-9]{7,14}$'::text)),
    CONSTRAINT inbox_contact_identities_source_check CHECK (source = ANY (ARRAY['derivada'::text, 'aviso'::text])),
    CONSTRAINT inbox_contact_identities_replaced_check CHECK ((replaced_by IS NULL OR replaced_at IS NOT NULL) AND (replaced_by IS NULL OR replaced_by <> id))
);
COMMENT ON TABLE public.inbox_contact_identities IS 'F7-A1: identidades do contato por canal. Uma identidade ativa é de um contato só; a trocada fica como histórico. ADR-0010.';

CREATE UNIQUE INDEX uq_inbox_contact_identities_ativa ON public.inbox_contact_identities USING btree (tenant_id, company_id, channel, kind, value) WHERE (replaced_at IS NULL);
CREATE INDEX idx_inbox_contact_identities_contact ON public.inbox_contact_identities USING btree (tenant_id, company_id, contact_id);
CREATE INDEX idx_inbox_contact_identities_trocada ON public.inbox_contact_identities USING btree (tenant_id, company_id, channel, kind, value) WHERE (replaced_at IS NOT NULL);
CREATE INDEX idx_inbox_contacts_party ON public.inbox_contacts USING btree (tenant_id, company_id, party_id) WHERE (party_id IS NOT NULL);
CREATE INDEX idx_inbox_contacts_merged_into ON public.inbox_contacts USING btree (tenant_id, company_id, merged_into_id) WHERE (merged_into_id IS NOT NULL);
CREATE INDEX idx_inbox_conversations_contact ON public.inbox_conversations USING btree (tenant_id, company_id, contact_id);
-- O telefone do contato da empresa não está em parties.search_text: os 8 últimos dígitos acham sem varrer a empresa.
CREATE INDEX idx_party_contacts_phone_tail ON public.party_contacts USING btree (tenant_id, company_id, (pg_catalog."right"(pg_catalog.regexp_replace(phone, '[^0-9]'::text, ''::text, 'g'::text), 8)))
  WHERE ((phone IS NOT NULL) AND (deleted_at IS NULL));

-- 3. Vínculos da conversa -----------------------------------------------------------------------------------------------------

CREATE TABLE public.inbox_conversation_links (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    conversation_id uuid NOT NULL,
    kind text NOT NULL,
    target_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    unlinked_at timestamp with time zone,
    unlinked_by text,
    CONSTRAINT inbox_conversation_links_pkey PRIMARY KEY (id),
    CONSTRAINT inbox_conversation_links_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT inbox_conversation_links_conversation_fkey FOREIGN KEY (tenant_id, company_id, conversation_id) REFERENCES public.inbox_conversations (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inbox_conversation_links_kind_check CHECK (kind = ANY (ARRAY['oportunidade'::text, 'orcamento'::text, 'pedido'::text, 'venda'::text, 'cobranca'::text, 'nota'::text])),
    CONSTRAINT inbox_conversation_links_key_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 300),
    CONSTRAINT inbox_conversation_links_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT inbox_conversation_links_unlinked_check CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL) AND (unlinked_by IS NULL OR pg_catalog.char_length(unlinked_by) BETWEEN 1 AND 200))
);
COMMENT ON TABLE public.inbox_conversation_links IS 'F7-A1: conversa ligada ao negócio. Desligar grava unlinked_at; nunca apaga. O alvo é conferido pelo serviço, com o acesso de quem pede. ADR-0010.';

CREATE UNIQUE INDEX uq_inbox_conversation_links_ativo ON public.inbox_conversation_links USING btree (tenant_id, company_id, conversation_id, kind, target_id) WHERE (unlinked_at IS NULL);
CREATE INDEX idx_inbox_conversation_links_conversation ON public.inbox_conversation_links USING btree (tenant_id, company_id, conversation_id, created_at);
CREATE INDEX idx_inbox_conversation_links_target ON public.inbox_conversation_links USING btree (tenant_id, company_id, kind, target_id) WHERE (unlinked_at IS NULL);

CREATE FUNCTION dz23_private.inbox_conversation_link_forward_only() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $forward$
BEGIN
  IF OLD.unlinked_at IS NOT NULL AND (NEW.unlinked_at IS DISTINCT FROM OLD.unlinked_at OR NEW.unlinked_by IS DISTINCT FROM OLD.unlinked_by) THEN
    RAISE EXCEPTION 'DZ23_INBOX_LINK_FORWARD_ONLY' USING ERRCODE = '23514', HINT = 'Vínculo desligado não volta: crie outro.';
  END IF;
  RETURN NEW;
END;
$forward$;
ALTER FUNCTION dz23_private.inbox_conversation_link_forward_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inbox_conversation_link_forward_only() FROM PUBLIC;
CREATE TRIGGER trg_inbox_conversation_links_forward_only BEFORE UPDATE ON public.inbox_conversation_links
  FOR EACH ROW EXECUTE FUNCTION dz23_private.inbox_conversation_link_forward_only();

-- 4. Identidades dos contatos que já existem --------------------------------------------------------------------------------------
-- inbox_contacts tem RLS forçado e o migrador não passa por cima dele: sem isto o preenchimento pularia linhas em silêncio. O
-- dono tira o FORCE, lê, e o FORCE volta na mesma transação (a conferência final exige). Endereço repetido: fica com o contato
-- mais antigo; o outro é resolvido no próximo aviso. Vem antes do RLS da tabela nova: com row_security desligado, ele recusaria.
ALTER TABLE public.inbox_contacts NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);
INSERT INTO public.inbox_contact_identities (tenant_id, company_id, contact_id, channel, kind, value, source, created_at)
SELECT found.tenant_id, found.company_id, found.contact_id, found.channel, found.kind, found.value, 'derivada', found.created_at
  FROM (
    SELECT contact.tenant_id, contact.company_id, contact.id AS contact_id, contact.channel, contact.created_at, identity.kind, identity.value
      FROM public.inbox_contacts AS contact
     CROSS JOIN LATERAL (
       SELECT 'telefone'::text AS kind, COALESCE(
                pg_catalog."substring"(contact.external_id, '^\+?([1-9][0-9]{7,14})(?:@s\.whatsapp\.net)?$'::text),
                pg_catalog."substring"(contact.phone, '^\+?([1-9][0-9]{7,14})$'::text)) AS value
        WHERE contact.channel = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text])
       UNION ALL
       SELECT 'bsuid'::text, contact.external_id WHERE contact.channel = 'meta_whatsapp'::text AND contact.external_id ~ '^[A-Z]{2}\.[0-9A-Za-z.]+$'::text
       UNION ALL
       SELECT 'jid'::text, contact.external_id WHERE contact.channel = 'evolution'::text AND contact.external_id ~ '^[^@[:space:]]+@[^@[:space:]]+$'::text
       UNION ALL
       SELECT 'web'::text, contact.external_id WHERE contact.channel = 'web_chat'::text
     ) AS identity
     WHERE identity.value IS NOT NULL AND pg_catalog.btrim(identity.value) <> ''::text AND pg_catalog.char_length(identity.value) <= 500
  ) AS found
 ORDER BY found.created_at, found.contact_id
ON CONFLICT DO NOTHING;
SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.inbox_contacts FORCE ROW LEVEL SECURITY;

-- 5. RLS e privilégios ----------------------------------------------------------------------------------------------------------

ALTER TABLE public.inbox_contact_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_contact_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_contact_identities_app_select ON public.inbox_contact_identities FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_contact_identities_app_insert ON public.inbox_contact_identities FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_contact_identities_app_update ON public.inbox_contact_identities FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_contact_identities_migrator ON public.inbox_contact_identities TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.inbox_conversation_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_conversation_links FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_conversation_links_app_select ON public.inbox_conversation_links FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_conversation_links_app_insert ON public.inbox_conversation_links FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_conversation_links_app_update ON public.inbox_conversation_links FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_conversation_links_migrator ON public.inbox_conversation_links TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE ao dz23_app em tabela nova: tira tudo antes do mínimo.
REVOKE ALL ON TABLE public.inbox_contact_identities FROM PUBLIC;
REVOKE ALL ON TABLE public.inbox_contact_identities FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.inbox_conversation_links FROM PUBLIC;
REVOKE ALL ON TABLE public.inbox_conversation_links FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inbox_contact_identities TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.inbox_conversation_links TO dz23_app;
GRANT UPDATE (contact_id, replaced_at, replaced_by) ON TABLE public.inbox_contact_identities TO dz23_app;
GRANT UPDATE (unlinked_at, unlinked_by) ON TABLE public.inbox_conversation_links TO dz23_app;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------------------------
DO $f7a1_check$
DECLARE
  v_name text;
  v_table pg_catalog.regclass;
  v_policies text[];
  v_role text;
  v_column text;
  v_updatable text[] := ARRAY['inbox_contact_identities.contact_id', 'inbox_contact_identities.replaced_at', 'inbox_contact_identities.replaced_by',
    'inbox_conversation_links.unlinked_at', 'inbox_conversation_links.unlinked_by'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.inbox_contacts'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_RLS_MISSING:%', 'inbox_contacts';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['inbox_contact_identities', 'inbox_conversation_links'] LOOP
    v_table := pg_catalog.to_regclass('public.' || v_name);
    IF v_table IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_RLS_MISSING:%', v_name;
    END IF;
    v_policies := ARRAY[v_name || '_app_select', v_name || '_app_insert', v_name || '_app_update', v_name || '_migrator'];
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table AND p.polname = ANY (v_policies)) <> 4
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_POLICY:%', v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE') OR pg_catalog.has_table_privilege(v_role, v_table, 'TRUNCATE')
         OR pg_catalog.has_table_privilege(v_role, v_table, 'TRIGGER') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'REFERENCES')
         OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT')
                                       OR pg_catalog.has_any_column_privilege(v_role, v_table, 'UPDATE'))) THEN
        RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_PRIVILEGE:%:%', v_name, v_role;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_PRIVILEGE:%:acesso-minimo', v_name;
    END IF;
    FOR v_column IN SELECT a.attname::text FROM pg_catalog.pg_attribute AS a WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped LOOP
      IF pg_catalog.has_column_privilege('dz23_app', v_table, v_column, 'UPDATE') <> ((v_name || '.' || v_column) = ANY (v_updatable)) THEN
        RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_PRIVILEGE:%:UPDATE:%', v_name, v_column;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.aclexplode((SELECT c.relacl FROM pg_catalog.pg_class AS c WHERE c.oid = v_table)) AS acl WHERE acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_PRIVILEGE:%:PUBLIC', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.inbox_conversation_links'::pg_catalog.regclass
       AND t.tgname = 'trg_inbox_conversation_links_forward_only' AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
    RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_TRIGGER_MISSING:%', 'inbox_conversation_links';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = 'dz23_private.inbox_conversation_link_forward_only()'::pg_catalog.regprocedure
       AND NOT p.prosecdef AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner)) THEN
    RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_FUNCTION_UNSAFE';
  END IF;
END
$f7a1_check$;

SET LOCAL search_path TO DEFAULT;
