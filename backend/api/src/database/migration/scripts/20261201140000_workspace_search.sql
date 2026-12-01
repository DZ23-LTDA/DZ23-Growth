-- F1-G1: busca por registros no servidor. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Só acrescenta (coluna, funções, gatilhos, índices); não apaga dado.
--
-- Coluna search_text em três tabelas, sempre calculada pelo banco (gatilho BEFORE INSERT OR UPDATE,
-- em qualquer coluna: o que a aplicação gravar à mão em search_text é recalculado na hora):
--   - workspace_records: name, company, email, phone, document, cnpj, cpf, sku, title, number e
--     description de data, mais telefone e documentos só com letras e dígitos (CNPJ/CPF/telefone
--     com ou sem máscara, inclusive CNPJ alfanumérico);
--   - fiscal_documents: referência, número, série, chave e destinatário de provider_response;
--   - inbox_conversations: nome do cliente, nome e telefone do contato (o gatilho em inbox_contacts
--     recalcula as conversas quando o telefone ou o nome do contato muda).
-- Normalização única (dz23_private.search_normalize): lower(unaccent(...)) com o dicionário
-- qualificado e espaços repetidos reduzidos a um. A consulta usa a mesma função, então "joao" acha
-- "João". Índice GIN com public.gin_trgm_ops acelera o LIKE '%termo%'.
--
-- Isolamento: nada muda no RLS. A busca roda com dz23_app no escopo da transação
-- (dz23.tenant_id/dz23.company_id), e as políticas existentes das três tabelas continuam valendo;
-- a conferência final falha se alguma delas perder o RLS forçado. A permissão fina (view, escopo,
-- ownOnly) é decidida pelo serviço com decideAccess, registro a registro.
--
-- Funções: todas sem EXECUTE para PUBLIC. As de gatilho são SECURITY DEFINER com search_path fixo
-- (quem grava não precisa de EXECUTE nas auxiliares); dz23_app só executa search_normalize e
-- search_compact, usadas na consulta.
--
-- Preenchimento das linhas existentes: workspace_records com o gatilho de atividade desligado
-- só durante o UPDATE (senão cada linha viraria um evento "updated" falso); inbox_conversations
-- empresa a empresa (a política dela não tem exceção para o migrador).
--
-- lock_timeout curto: ADD COLUMN e CREATE INDEX pegam trava forte; com fila de bloqueio, falha rápido
-- em vez de parar a API. Reversão manual: scripts/down/20261201140000_workspace_search.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $workspace_search_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEARCH_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.workspace_records') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_documents') IS NULL
     OR pg_catalog.to_regclass('public.inbox_conversations') IS NULL
     OR pg_catalog.to_regclass('public.inbox_contacts') IS NULL THEN
    RAISE EXCEPTION 'DZ23_SEARCH_TABLE_MISSING'
      USING HINT = 'A linha de base 20261128100000 precisa estar aplicada.';
  END IF;
END
$workspace_search_role$;

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;

-- As funções abaixo chamam public.unaccent e o índice usa public.gin_trgm_ops: se uma extensão já
-- existia em outro schema, a migração para aqui em vez de criar algo que quebra depois.
DO $workspace_search_extensions$
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_extension e
        JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
       WHERE e.extname IN ('pg_trgm', 'unaccent') AND n.nspname = 'public') <> 2 THEN
    RAISE EXCEPTION 'DZ23_SEARCH_EXTENSION_SCHEMA'
      USING HINT = 'pg_trgm e unaccent precisam estar no schema public.';
  END IF;
END
$workspace_search_extensions$;

-- Normalização única (coluna e consulta).
CREATE FUNCTION dz23_private.search_normalize(value text) RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.btrim(pg_catalog.regexp_replace(
    pg_catalog.lower(public.unaccent('public.unaccent'::regdictionary, COALESCE(value, ''))),
    '\s+', ' ', 'g'))
$$;
REVOKE ALL ON FUNCTION dz23_private.search_normalize(text) FROM PUBLIC;

-- Só letras e dígitos: CNPJ, CPF e telefone com ou sem máscara.
CREATE FUNCTION dz23_private.search_compact(value text) RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.regexp_replace(dz23_private.search_normalize(value), '[^0-9a-z]', '', 'g')
$$;
REVOKE ALL ON FUNCTION dz23_private.search_compact(text) FROM PUBLIC;

-- Campos curtos e formas compactas primeiro; a descrição (até 10 mil caracteres) por último, para o
-- corte em 4000 caracteres nunca levar o nome ou o documento.
CREATE FUNCTION dz23_private.workspace_record_search_text(record_data jsonb) RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.left(pg_catalog.concat_ws(' ',
    NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ',
      record_data->>'name', record_data->>'company', record_data->>'email', record_data->>'phone',
      record_data->>'document', record_data->>'cnpj', record_data->>'cpf', record_data->>'sku',
      record_data->>'title', record_data->>'number')), ''),
    NULLIF(dz23_private.search_compact(record_data->>'phone'), ''),
    NULLIF(dz23_private.search_compact(record_data->>'document'), ''),
    NULLIF(dz23_private.search_compact(record_data->>'cnpj'), ''),
    NULLIF(dz23_private.search_compact(record_data->>'cpf'), ''),
    NULLIF(dz23_private.search_normalize(record_data->>'description'), '')), 4000)
$$;
REVOKE ALL ON FUNCTION dz23_private.workspace_record_search_text(jsonb) FROM PUBLIC;

CREATE FUNCTION dz23_private.fiscal_document_search_text(reference text, provider_response jsonb) RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.left(pg_catalog.concat_ws(' ',
    NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ',
      reference, provider_response->>'numero', provider_response->>'serie', provider_response->>'chave_nfe',
      provider_response->>'chave_nfce', provider_response->>'chave', provider_response->>'nome_destinatario',
      provider_response->>'cnpj_destinatario', provider_response->>'cpf_destinatario')), ''),
    NULLIF(dz23_private.search_compact(provider_response->>'cnpj_destinatario'), ''),
    NULLIF(dz23_private.search_compact(provider_response->>'cpf_destinatario'), '')), 4000)
$$;
REVOKE ALL ON FUNCTION dz23_private.fiscal_document_search_text(text, jsonb) FROM PUBLIC;

-- Lê o contato da MESMA empresa da conversa (filtro explícito, além do RLS de quem grava).
CREATE FUNCTION dz23_private.inbox_conversation_search_text(conversation_tenant_id text, conversation_company_id text, conversation_contact_id uuid, customer_name text) RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.left(pg_catalog.concat_ws(' ',
    NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ', customer_name, contact.display_name, contact.phone)), ''),
    NULLIF(dz23_private.search_compact(contact.phone), '')), 4000)
    FROM (SELECT 1) AS one
    LEFT JOIN public.inbox_contacts contact
      ON contact.tenant_id = conversation_tenant_id
     AND contact.company_id = conversation_company_id
     AND contact.id = conversation_contact_id
$$;
REVOKE ALL ON FUNCTION dz23_private.inbox_conversation_search_text(text, text, uuid, text) FROM PUBLIC;

-- Gatilhos.
CREATE FUNCTION dz23_private.set_workspace_record_search_text() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.search_text := dz23_private.workspace_record_search_text(NEW.data);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.set_workspace_record_search_text() FROM PUBLIC;

CREATE FUNCTION dz23_private.set_fiscal_document_search_text() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.search_text := dz23_private.fiscal_document_search_text(NEW.reference, NEW.provider_response);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.set_fiscal_document_search_text() FROM PUBLIC;

CREATE FUNCTION dz23_private.set_inbox_conversation_search_text() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.search_text := dz23_private.inbox_conversation_search_text(NEW.tenant_id, NEW.company_id, NEW.contact_id, NEW.customer_name);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.set_inbox_conversation_search_text() FROM PUBLIC;

-- Contato mudou de nome ou telefone: as conversas dele recalculam (o gatilho delas faz a conta).
CREATE FUNCTION dz23_private.refresh_inbox_contact_search_text() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF NEW.phone IS DISTINCT FROM OLD.phone OR NEW.display_name IS DISTINCT FROM OLD.display_name THEN
    UPDATE public.inbox_conversations SET search_text = NULL
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND contact_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.refresh_inbox_contact_search_text() FROM PUBLIC;

ALTER TABLE public.workspace_records ADD COLUMN search_text text;
ALTER TABLE public.fiscal_documents ADD COLUMN search_text text;
ALTER TABLE public.inbox_conversations ADD COLUMN search_text text;

CREATE TRIGGER trg_workspace_records_search_text BEFORE INSERT OR UPDATE ON public.workspace_records FOR EACH ROW EXECUTE FUNCTION dz23_private.set_workspace_record_search_text();
CREATE TRIGGER trg_fiscal_documents_search_text BEFORE INSERT OR UPDATE ON public.fiscal_documents FOR EACH ROW EXECUTE FUNCTION dz23_private.set_fiscal_document_search_text();
CREATE TRIGGER trg_inbox_conversations_search_text BEFORE INSERT OR UPDATE ON public.inbox_conversations FOR EACH ROW EXECUTE FUNCTION dz23_private.set_inbox_conversation_search_text();
CREATE TRIGGER trg_inbox_contacts_search_text AFTER UPDATE OF phone, display_name ON public.inbox_contacts FOR EACH ROW EXECUTE FUNCTION dz23_private.refresh_inbox_contact_search_text();

-- Preenchimento das linhas existentes. F1-FIX3 (guarda de linha da F0-E1b): sob FORCE RLS o
-- dz23_migrator (sem bypass de RLS) só vê o que a política deixa; o UPDATE pularia linhas e a conferência
-- "nenhuma linha sem search_text" daria falso em silêncio. Então: trava exclusiva, NO FORCE (só o
-- dono consegue; o migrador é o dono), row_security off (se ainda houver RLS no caminho, a consulta
-- dá ERRO em vez de mentir), preenche, confere, volta o row_security e restaura o FORCE — tudo na
-- mesma transação do motor. A conferência final abaixo exige o FORCE de volta.
LOCK TABLE public.workspace_records, public.fiscal_documents IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.workspace_records NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_documents NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
UPDATE public.workspace_records SET search_text = dz23_private.workspace_record_search_text(data);
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;

UPDATE public.fiscal_documents SET search_text = dz23_private.fiscal_document_search_text(reference, provider_response);

DO $workspace_search_backfill_check$
BEGIN
  IF EXISTS (SELECT 1 FROM public.workspace_records WHERE search_text IS NULL) THEN
    RAISE EXCEPTION 'DZ23_SEARCH_BACKFILL_INCOMPLETE:workspace_records';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fiscal_documents WHERE search_text IS NULL) THEN
    RAISE EXCEPTION 'DZ23_SEARCH_BACKFILL_INCOMPLETE:fiscal_documents';
  END IF;
END
$workspace_search_backfill_check$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.workspace_records FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_documents FORCE ROW LEVEL SECURITY;

DO $workspace_search_inbox_backfill$
DECLARE
  previous_tenant text := pg_catalog.current_setting('dz23.tenant_id', true);
  previous_company text := pg_catalog.current_setting('dz23.company_id', true);
  scope record;
BEGIN
  FOR scope IN SELECT company.tenant_id, company.id::text AS company_id FROM public.companies company LOOP
    PERFORM pg_catalog.set_config('dz23.tenant_id', scope.tenant_id, true),
            pg_catalog.set_config('dz23.company_id', scope.company_id, true);
    UPDATE public.inbox_conversations
       SET search_text = dz23_private.inbox_conversation_search_text(tenant_id, company_id, contact_id, customer_name);
  END LOOP;
  PERFORM pg_catalog.set_config('dz23.tenant_id', COALESCE(previous_tenant, ''), true),
          pg_catalog.set_config('dz23.company_id', COALESCE(previous_company, ''), true);
END
$workspace_search_inbox_backfill$;

-- Índices depois do preenchimento (montar de uma vez é mais rápido que atualizar linha a linha).
CREATE INDEX idx_workspace_records_search_text ON public.workspace_records USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);
CREATE INDEX idx_fiscal_documents_search_text ON public.fiscal_documents USING gin (search_text public.gin_trgm_ops);
CREATE INDEX idx_inbox_conversations_search_text ON public.inbox_conversations USING gin (search_text public.gin_trgm_ops);

-- A consulta normaliza o termo com a mesma função da coluna.
GRANT EXECUTE ON FUNCTION dz23_private.search_normalize(text) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.search_compact(text) TO dz23_app;

-- Conferência final: RLS forçado nas três tabelas, gatilhos ligados (inclusive o de atividade,
-- desligado só no preenchimento), funções sem PUBLIC e app com a normalização (o preenchimento já foi conferido).
-- Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $workspace_search_check$
DECLARE
  search_table text;
  search_function regprocedure;
BEGIN
  FOREACH search_table IN ARRAY ARRAY['public.workspace_records', 'public.fiscal_documents', 'public.inbox_conversations'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
       WHERE c.oid = search_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = search_table::pg_catalog.regclass
    ) THEN
      RAISE EXCEPTION 'DZ23_SEARCH_RLS_MISSING:%', search_table;
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.workspace_records'::pg_catalog.regclass, 'trg_workspace_records_search_text'),
           ('public.workspace_records'::pg_catalog.regclass, 'trg_workspace_activity'),
           ('public.fiscal_documents'::pg_catalog.regclass, 'trg_fiscal_documents_search_text'),
           ('public.inbox_conversations'::pg_catalog.regclass, 'trg_inbox_conversations_search_text'),
           ('public.inbox_contacts'::pg_catalog.regclass, 'trg_inbox_contacts_search_text'))) <> 5 THEN
    RAISE EXCEPTION 'DZ23_SEARCH_TRIGGER_MISSING';
  END IF;

  FOREACH search_function IN ARRAY ARRAY[
    'dz23_private.search_normalize(text)', 'dz23_private.search_compact(text)',
    'dz23_private.workspace_record_search_text(jsonb)', 'dz23_private.fiscal_document_search_text(text, jsonb)',
    'dz23_private.inbox_conversation_search_text(text, text, uuid, text)',
    'dz23_private.set_workspace_record_search_text()', 'dz23_private.set_fiscal_document_search_text()',
    'dz23_private.set_inbox_conversation_search_text()', 'dz23_private.refresh_inbox_contact_search_text()'
  ]::pg_catalog.regprocedure[] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = search_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_SEARCH_FUNCTION_PUBLIC';
    END IF;
  END LOOP;

  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.search_normalize(text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.search_compact(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_SEARCH_APP_ACCESS_MISSING';
  END IF;
  -- O preenchimento já foi conferido acima, enxergando todas as linhas ($workspace_search_backfill_check$).
END
$workspace_search_check$;

SET LOCAL search_path TO DEFAULT;
