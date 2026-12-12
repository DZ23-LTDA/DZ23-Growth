-- F4-E4 (REQ-F4-009, REQ-F4-010, REQ-F4-050): pedidos de devolução e de nota complementar — a operação de origem
-- (`fiscal_documents.origin_kind` 'devolucao'/'complementar', `origin_id` = id do pedido) das NF-e finalidade 4 e 2 que
-- referenciam a nota original. Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (1 tabela,
-- 2 gatilhos, índices e políticas); não altera tabela existente nem apaga dado.
--
-- Número: 001310 é da E4 (001250 é a última aplicada, servidor das telas). O pedido congela os itens da nota original como
-- foram faturados (`original`, jsonb) e as linhas pedidas (`lines`) ou o complemento (`complement`): a emissão lê dele na
-- mesma transação (o mesmo previewHash da prévia) e confere a soma das devoluções com nota viva ≤ faturado com trava por
-- nota original. Cada pedido é uma origem própria: várias devoluções parciais da mesma nota não violam "uma nota viva por
-- origem" (índices de 000550 e 001250).
--
--   1. public.fiscal_return_requests — só-inserção (o pedido é a prova do que foi pedido; correção = pedido novo):
--      tipo (devolucao, complementar), fonte (emitida → FK composta para fiscal_documents; recebida → FK composta para
--      fiscal_received_documents), chave da original (44 posições; CNPJ alfanumérico da NT Conjunta 2025.001 nas posições
--      7–18), estabelecimento (o da original; sem FK: `company_establishments` tem tenant/empresa em texto e esta tabela em uuid,
--      como `fiscal_documents`), data do fato, regra de operação (id LÓGICO da regra, `fiscal_operation_rules.rule_id`,
--      comum a todas as versões: sem FK, porque a tabela é versionada e o id da linha muda a cada versão), dono ("só os seus"),
--      hashes.
--      Coerência: devolução tem 1–990 linhas e nenhum complemento; complementar só de nota emitida, com complemento e sem
--      linhas. RLS por dz23.tenant_id/dz23.company_id; app só SELECT e INSERT.
--   2. Gatilhos: UPDATE, DELETE e TRUNCATE recusados (dz23_private.f4_fiscal_reject_mutation, 20261210000400).
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261210001310_f4_devolucao_complementar.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4e4_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_documents', 'public.fiscal_received_documents'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210001250 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation (20261210000400)';
  END IF;
END
$f4e4_role$;

-- 1. Pedidos de devolução e complementar ------------------------------------------------------------------------------
CREATE TABLE public.fiscal_return_requests (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    kind text NOT NULL,
    source text NOT NULL,
    original_document_id uuid,
    original_received_id uuid,
    original_access_key text NOT NULL,
    establishment_id uuid NOT NULL,
    fact_date date NOT NULL,
    operation_rule_id uuid NOT NULL,
    owner_user_id text NOT NULL,
    original jsonb NOT NULL,
    lines jsonb NOT NULL,
    complement jsonb,
    idempotency_key_hash text NOT NULL,
    request_hash text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fiscal_return_requests_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_return_requests_key_key UNIQUE (tenant_id, company_id, idempotency_key_hash),
    CONSTRAINT fiscal_return_requests_document_fkey FOREIGN KEY (tenant_id, company_id, original_document_id)
      REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_return_requests_received_fkey FOREIGN KEY (tenant_id, company_id, original_received_id)
      REFERENCES public.fiscal_received_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_return_requests_kind_check CHECK (kind = ANY (ARRAY['devolucao'::text, 'complementar'::text])),
    CONSTRAINT fiscal_return_requests_source_check CHECK (source = ANY (ARRAY['emitida'::text, 'recebida'::text])),
    -- A fonte diz qual referência existe (uma e só uma).
    CONSTRAINT fiscal_return_requests_original_check CHECK (
      ((source = 'emitida'::text) AND (original_document_id IS NOT NULL) AND (original_received_id IS NULL))
      OR ((source = 'recebida'::text) AND (original_received_id IS NOT NULL) AND (original_document_id IS NULL))),
    CONSTRAINT fiscal_return_requests_access_key_check CHECK (original_access_key ~ '^[0-9]{6}[A-Z0-9]{12}[0-9]{26}$'),
    CONSTRAINT fiscal_return_requests_payload_check CHECK (
      (pg_catalog.jsonb_typeof(original) = 'object') AND (pg_catalog.jsonb_typeof(lines) = 'array')
      AND ((complement IS NULL) OR (pg_catalog.jsonb_typeof(complement) = 'object'))),
    -- Devolução: 1–990 linhas e nenhum complemento. Complementar: só de nota emitida, com complemento e sem linhas.
    CONSTRAINT fiscal_return_requests_kind_payload_check CHECK (
      ((kind = 'devolucao'::text) AND (complement IS NULL) AND (pg_catalog.jsonb_array_length(lines) BETWEEN 1 AND 990))
      OR ((kind = 'complementar'::text) AND (source = 'emitida'::text) AND (complement IS NOT NULL) AND (pg_catalog.jsonb_array_length(lines) = 0))),
    CONSTRAINT fiscal_return_requests_hash_check CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$' AND request_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT fiscal_return_requests_people_check CHECK (pg_catalog.char_length(owner_user_id) BETWEEN 1 AND 200
      AND pg_catalog.char_length(created_by) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_return_requests IS
  'F4-E4: pedido de devolução (NF-e finalidade 4) ou de complementar (finalidade 2) referenciando a nota original; é a operação de origem da nota (fiscal_documents.origin_kind devolucao/complementar, origin_id = id). Só-inserção.';
COMMENT ON COLUMN public.fiscal_return_requests.original IS
  'F4-E4: itens da nota original como foram faturados (NCM, quantidade, preço, desconto, valor bruto), destinatário e cabeçalho, congelados no pedido.';
COMMENT ON COLUMN public.fiscal_return_requests.lines IS 'F4-E4: itens e quantidades devolvidos (texto decimal de até 4 casas); vazio na complementar.';

CREATE INDEX fiscal_return_requests_document_idx ON public.fiscal_return_requests USING btree (tenant_id, company_id, original_document_id, created_at)
  WHERE (original_document_id IS NOT NULL);
CREATE INDEX fiscal_return_requests_received_idx ON public.fiscal_return_requests USING btree (tenant_id, company_id, original_received_id, created_at)
  WHERE (original_received_id IS NOT NULL);

-- 2. Só-inserção --------------------------------------------------------------------------------------------------------
CREATE TRIGGER trg_fiscal_return_requests_append_only BEFORE UPDATE OR DELETE ON public.fiscal_return_requests
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_return_requests_no_truncate BEFORE TRUNCATE ON public.fiscal_return_requests
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. RLS e privilégios ------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_return_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_return_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_return_requests_app_select ON public.fiscal_return_requests FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_return_requests_app_insert ON public.fiscal_return_requests FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_return_requests_migrator ON public.fiscal_return_requests TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.fiscal_return_requests FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_return_requests FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_return_requests TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------------------
DO $f4e4_check$
DECLARE
  v_role text;
  v_policies constant text[] := ARRAY['fiscal_return_requests_app_select', 'fiscal_return_requests_app_insert', 'fiscal_return_requests_migrator'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.fiscal_return_requests'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_return_requests'::pg_catalog.regclass AND p.polname = ANY (v_policies))
       <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_return_requests'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_return_requests', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_return_requests', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_return_requests', 'SELECT,INSERT') THEN
    RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_PRIVILEGE:dz23_app:acesso-minimo';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.fiscal_return_requests'::pg_catalog.regclass
         AND t.tgname = ANY (ARRAY['trg_fiscal_return_requests_append_only', 'trg_fiscal_return_requests_no_truncate'])) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_TRIGGER_MISSING';
  END IF;
END
$f4e4_check$;

SET LOCAL search_path TO DEFAULT;
