-- F1-D1: trilha de auditoria única (audit_trail), só inserção. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- Uma linha por ação relevante (cadastro, configuração, permissão, exportação...), por empresa:
-- quem (actor_id + actor_kind), o quê (action, resource, record_id), resumo legível e só os
-- campos alterados em changes ({ campo: [antes, depois] }), já mascarados pela aplicação
-- (audit-trail/redact.ts: senha, token, segredo, certificado e cartão viram "[oculto]").
-- O IP nunca é gravado: ip_hash é HMAC-SHA-256 do IP com o sal AUDIT_IP_SALT.
--
-- Só inserção, em duas camadas:
--   1. privilégio: dz23_app só tem SELECT e INSERT; nenhum papel de execução tem UPDATE,
--      DELETE, TRUNCATE, REFERENCES ou TRIGGER (o ALTER DEFAULT PRIVILEGES do ambiente é
--      desfeito aqui com REVOKE ALL antes do GRANT mínimo);
--   2. gatilho: BEFORE UPDATE OR DELETE recusa até o dono (dz23_migrator) com
--      AUDIT_TRAIL_APPEND_ONLY; o padrão dz23_private.reject_audit_mutation (C4) também fica
--      ligado, para linha e para TRUNCATE, como em toda tabela de auditoria.
--
-- Retenção legal: NÃO há expurgo automático (nenhum job, política ou gatilho apaga evento).
-- Remover evento antigo exige decisão registrada e migração própria.
--
-- lock_timeout curto: CREATE TABLE/POLICY/TRIGGER pegam trava rápida; com fila de bloqueio,
-- falha rápido em vez de parar a API.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $audit_trail_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.reject_audit_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_C4_GUARD_MISSING'
      USING HINT = 'A 20261128110000 (reject_audit_mutation) precisa estar aplicada.';
  END IF;
END
$audit_trail_role$;

CREATE TABLE public.audit_trail (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    actor_id text NOT NULL,
    actor_kind text NOT NULL,
    action text NOT NULL,
    resource text NOT NULL,
    record_id text,
    summary text NOT NULL,
    changes jsonb,
    request_id text,
    ip_hash text,
    CONSTRAINT audit_trail_pkey PRIMARY KEY (id),
    CONSTRAINT audit_trail_actor_kind_check CHECK (actor_kind IN ('user', 'contador', 'system', 'agent')),
    CONSTRAINT audit_trail_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT audit_trail_actor_check CHECK (pg_catalog.char_length(actor_id) BETWEEN 1 AND 200),
    CONSTRAINT audit_trail_action_check CHECK (pg_catalog.char_length(action) BETWEEN 1 AND 80),
    CONSTRAINT audit_trail_resource_check CHECK (pg_catalog.char_length(resource) BETWEEN 1 AND 80),
    CONSTRAINT audit_trail_record_check CHECK (record_id IS NULL OR pg_catalog.char_length(record_id) BETWEEN 1 AND 200),
    CONSTRAINT audit_trail_summary_check CHECK (pg_catalog.char_length(summary) BETWEEN 1 AND 500),
    CONSTRAINT audit_trail_changes_check CHECK (changes IS NULL OR pg_catalog.jsonb_typeof(changes) = 'object'),
    CONSTRAINT audit_trail_ip_hash_check CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX idx_audit_trail_company_occurred
  ON public.audit_trail USING btree (tenant_id, company_id, occurred_at DESC);
CREATE INDEX idx_audit_trail_company_record
  ON public.audit_trail USING btree (tenant_id, company_id, resource, record_id);

-- RLS por empresa (padrão C4 das tabelas de auditoria): a aplicação só lê e só insere na
-- empresa da transação; sem escopo, nada (current_setting(..., true) devolve NULL e falha fechado).
ALTER TABLE public.audit_trail ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_trail FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_trail_app_read ON public.audit_trail FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY audit_trail_app_insert ON public.audit_trail FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY audit_trail_migrator ON public.audit_trail TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo.
REVOKE ALL ON TABLE public.audit_trail FROM PUBLIC;
REVOKE ALL ON TABLE public.audit_trail FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.audit_trail TO dz23_app;

-- Gatilho próprio: mensagem AUDIT_TRAIL_APPEND_ONLY para qualquer papel, inclusive o dono.
CREATE FUNCTION dz23_private.reject_audit_trail_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  RAISE EXCEPTION 'AUDIT_TRAIL_APPEND_ONLY' USING ERRCODE = '42501',
    DETAIL = 'A trilha de auditoria só aceita inserção.';
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.reject_audit_trail_mutation() FROM PUBLIC;

-- Gatilhos BEFORE disparam em ordem de nome: o "_a_" (mensagem própria) vem antes do padrão C4.
CREATE TRIGGER trg_audit_trail_a_append_only BEFORE DELETE OR UPDATE ON public.audit_trail FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_trail_mutation();
CREATE TRIGGER trg_audit_trail_append_only BEFORE DELETE OR UPDATE ON public.audit_trail FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_audit_trail_no_truncate BEFORE TRUNCATE ON public.audit_trail FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();

-- Conferência final pelo privilégio efetivo (tabela e coluna), RLS forçado e gatilhos.
-- Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $audit_trail_check$
DECLARE
  runtime_role text;
BEGIN
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.audit_trail', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.audit_trail', 'UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_WRITABLE:%', runtime_role;
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_table_privilege(runtime_role, 'public.audit_trail', 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_WRITABLE:%', runtime_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.audit_trail', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.audit_trail', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_APP_ACCESS_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.audit_trail'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) OR (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.audit_trail'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
      AND t.tgname IN ('trg_audit_trail_a_append_only', 'trg_audit_trail_append_only', 'trg_audit_trail_no_truncate')
  ) <> 3 THEN
    RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_GUARD_MISSING';
  END IF;
END
$audit_trail_check$;

SET LOCAL search_path TO DEFAULT;
