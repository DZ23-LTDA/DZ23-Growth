-- F2-A3: numeração de documentos sem buraco (orçamento, pedido, venda, contrato), por empresa e
-- por tipo. Migração para a frente; roda na transação do motor, como dz23_migrator. Não altera
-- tabela existente nem apaga dado.
--
-- Uma linha por (tenant_id, company_id, kind); next_value é o PRÓXIMO número a emitir. A aplicação
-- emite com um único
--   INSERT ... VALUES (..., 2) ON CONFLICT (tenant_id, company_id, kind)
--   DO UPDATE SET next_value = next_value + 1 RETURNING next_value - 1
-- dentro da transação do documento: a linha fica travada até o fim dela, transações concorrentes
-- esperam, e a que desfaz devolve o número (sem buraco e sem repetição).
--
-- Proteções:
--   1. RLS ligado e forçado: dz23_app lê, insere e atualiza só a linha da empresa da transação;
--      sem escopo, nada (current_setting(..., true) devolve NULL e falha fechado).
--   2. Privilégio mínimo: dz23_app tem SELECT, INSERT e UPDATE só de next_value e updated_at.
--      Sem DELETE (apagar a linha recomeçaria do 1 e repetiria número) nem TRUNCATE; por isso não
--      há política _app_delete. Os demais papéis de execução não alcançam a tabela.
--   3. Gatilho BEFORE UPDATE (vale até para o dono): o número nunca volta
--      (SEQUENCE_CANNOT_GO_BACK), a chave não muda (SEQUENCE_KEY_IMMUTABLE) e updated_at é
--      carimbado pelo banco.
--
-- Sem id uuid nem colunas created_by/updated_by/deleted_at do bloco padrão: a linha não é cadastro
-- do usuário, é um contador técnico cuja identidade É a chave (empresa, tipo); quem mudou o número
-- fica na audit_trail da operação que chamou setNext (configurações de venda, C3).
--
-- lock_timeout curto: CREATE TABLE/POLICY/TRIGGER pegam trava rápida; com fila de bloqueio,
-- falha rápido em vez de parar a API.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_sequencias_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$f2_sequencias_role$;

CREATE TABLE public.document_sequences (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    next_value bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT document_sequences_pkey PRIMARY KEY (tenant_id, company_id, kind),
    CONSTRAINT document_sequences_kind_check CHECK (kind IN ('orcamento', 'pedido', 'venda', 'contrato')),
    CONSTRAINT document_sequences_next_value_check CHECK (next_value > 0),
    CONSTRAINT document_sequences_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200)
);

-- O índice (tenant_id, company_id, kind) é a própria chave primária.

ALTER TABLE public.document_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY document_sequences_app_select ON public.document_sequences FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY document_sequences_app_insert ON public.document_sequences FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY document_sequences_app_update ON public.document_sequences FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY document_sequences_migrator ON public.document_sequences TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.document_sequences FROM PUBLIC;
REVOKE ALL ON TABLE public.document_sequences FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.document_sequences TO dz23_app;
GRANT UPDATE (next_value, updated_at) ON TABLE public.document_sequences TO dz23_app;

CREATE FUNCTION dz23_private.document_sequences_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'SEQUENCE_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'A empresa e o tipo de uma numeração não mudam.';
  END IF;
  IF NEW.next_value < OLD.next_value THEN
    RAISE EXCEPTION 'SEQUENCE_CANNOT_GO_BACK' USING ERRCODE = '23514',
      DETAIL = 'A numeração só avança; voltar repetiria número já emitido.';
  END IF;
  NEW.created_at := OLD.created_at;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.document_sequences_guard() FROM PUBLIC;

CREATE TRIGGER trg_document_sequences_guard BEFORE UPDATE ON public.document_sequences FOR EACH ROW EXECUTE FUNCTION dz23_private.document_sequences_guard();

-- Conferência final: RLS forçado, as 4 políticas, privilégio efetivo (tabela e coluna) e gatilho.
-- Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_sequencias_check$
DECLARE
  runtime_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.document_sequences'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_RLS_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.document_sequences'::pg_catalog.regclass
      AND p.polname IN ('document_sequences_app_select', 'document_sequences_app_insert', 'document_sequences_app_update', 'document_sequences_migrator')
  ) <> 4 OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.document_sequences'::pg_catalog.regclass
      AND p.polname NOT IN ('document_sequences_app_select', 'document_sequences_app_insert', 'document_sequences_app_update', 'document_sequences_migrator')
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_POLICY_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.document_sequences', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.document_sequences', 'REFERENCES')
       OR pg_catalog.has_column_privilege(runtime_role, 'public.document_sequences', 'tenant_id', 'UPDATE')
       OR pg_catalog.has_column_privilege(runtime_role, 'public.document_sequences', 'company_id', 'UPDATE')
       OR pg_catalog.has_column_privilege(runtime_role, 'public.document_sequences', 'kind', 'UPDATE')
       OR pg_catalog.has_column_privilege(runtime_role, 'public.document_sequences', 'created_at', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_PRIVILEGE:%', runtime_role;
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.document_sequences', 'SELECT,INSERT,UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_PRIVILEGE:%', runtime_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.document_sequences', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.document_sequences', 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.document_sequences', 'next_value', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.document_sequences', 'updated_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_APP_ACCESS_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.document_sequences'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
      AND t.tgname = 'trg_document_sequences_guard'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_GUARD_MISSING';
  END IF;
END
$f2_sequencias_check$;

SET LOCAL search_path TO DEFAULT;
