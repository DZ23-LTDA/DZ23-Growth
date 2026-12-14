-- F5-E1 (REQ-F5-080, 081, 082, 083, 121): domínio da ordem de serviço — itens, técnico, vendedor, checklist, fotos,
-- aceite e estados. Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (10 tabelas,
-- 7 funções de gatilho SECURITY INVOKER, gatilhos, índices e políticas); não altera tabela existente nem apaga dado.
--
--   1. public.service_order_sequences — numeração sem buraco (OS-000001) por empresa, com a MESMA regra e o MESMO gatilho
--      de public.document_sequences (dz23_private.document_sequences_guard, F2-A3), numa tabela própria para não mexer no
--      CHECK compartilhado de document_sequences (o mesmo desenho da purchase_sequences da F5-C1).
--   2. public.service_order_settings — regra da empresa: exige o aceite do cliente para concluir (padrão: exige).
--   3. public.service_orders — a OS: cliente (FK composta para parties), técnico e vendedor (identificador da pessoa),
--      unidade (FK composta), estado, equipamento, defeito, diagnóstico, total em centavos, versão otimista, regra de aceite
--      copiada na abertura e motivo do cancelamento. Gatilho f5_service_order_guard: transições da máquina de estados
--      (lista v_allowed = SERVICE_ORDER_TRANSITIONS do TypeScript), versão + 1 em toda mudança, chaves imutáveis, estado
--      final, concluir só com aceite (quando exigido) e conteúdo congelado fora da edição.
--   4. public.service_order_items — itens peca | servico | mao_de_obra; quantidade numeric(15,3); centavos bigint; o
--      total do item é conferido pelo CHECK com a NBR 5891 (empate → par): total = arredondado(qtd × preço) − desconto.
--      A soma dos itens = total da OS é conferida pelo gatilho adiado (constraint trigger) no COMMIT.
--   5. public.service_order_checklist_templates / service_order_checklist_answers — modelos por empresa (jsonb) e
--      respostas por OS com quem e quando (rótulo e tipo copiados do modelo no momento).
--   6. public.service_order_attachments — fotos e o traço do aceite no armazenamento do DZ23 (objeto, sha256, tipo,
--      tamanho), classe de guarda ordem_servico (nova; prazo "a validar com contador e advogado", PEND-85: enquanto a
--      validar, não expira). Nunca se apaga a linha; remover foto só fora da guarda (OS em edição e sem aceite).
--   7. public.service_order_acceptances — o aceite (um por OS), só-inserção; a ÚNICA mudança é a anonimização LGPD do
--      titular (nome → rótulo, documento → nulo, anonymized_at), sem mudar o hash do conteúdo.
--   8. public.service_order_events — linha do tempo (seq por OS), só-inserção.
--   9. public.service_order_requests — chaves de repetição (idempotencyKey, só o hash), só-inserção.
--
-- RLS ENABLE + FORCE em todas, políticas por dz23.tenant_id/dz23.company_id; REVOKE ALL e GRANT mínimo ao dz23_app (sem
-- DELETE, salvo os itens da OS em edição). Bloco final: falha fechada se faltar ou sobrar algo.
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261213000350_f5_ordens_de_servico.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5e1_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.parties', 'public.catalog_items', 'public.business_units', 'public.inventory_locations'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 (pessoas e catálogo) e a 20261213000200 (depósitos da F5-B1) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.document_sequences_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_DEPENDENCY_MISSING:%', 'dz23_private.document_sequences_guard (20261202000200)';
  END IF;
END
$f5e1_role$;

-- 1. Tabelas ---------------------------------------------------------------------------------------------------------

CREATE TABLE public.service_order_sequences (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    next_value bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT service_order_sequences_pkey PRIMARY KEY (tenant_id, company_id, kind),
    CONSTRAINT service_order_sequences_kind_check CHECK (kind = ANY (ARRAY['ordem_servico'::text])),
    CONSTRAINT service_order_sequences_next_value_check CHECK (next_value > 0),
    CONSTRAINT service_order_sequences_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200)
);

CREATE TABLE public.service_order_settings (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    acceptance_required boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT service_order_settings_pkey PRIMARY KEY (tenant_id, company_id),
    CONSTRAINT service_order_settings_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200 AND pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)
);

CREATE TABLE public.service_orders (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    number text NOT NULL,
    sequence_number bigint NOT NULL,
    customer_party_id uuid NOT NULL,
    technician_member_id text,
    vendor_member_id text,
    business_unit_id uuid,
    status text DEFAULT 'aberta' NOT NULL,
    equipment_description text,
    equipment_serial text,
    reported_issue text NOT NULL,
    diagnosis text,
    total_cents bigint DEFAULT 0 NOT NULL,
    acceptance_required boolean DEFAULT true NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    cancel_reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT service_orders_pkey PRIMARY KEY (id),
    CONSTRAINT service_orders_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT service_orders_number_key UNIQUE (tenant_id, company_id, number),
    CONSTRAINT service_orders_customer_fkey FOREIGN KEY (tenant_id, company_id, customer_party_id) REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT service_orders_business_unit_fkey FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units (tenant_id, company_id, id),
    CONSTRAINT service_orders_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT service_orders_status_check CHECK (status = ANY (ARRAY['aberta'::text, 'agendada'::text, 'em_execucao'::text, 'aguardando_aceite'::text, 'concluida'::text, 'faturada'::text, 'cancelada'::text])),
    CONSTRAINT service_orders_sequence_check CHECK (sequence_number > 0),
    CONSTRAINT service_orders_number_format_check CHECK (number = ('OS-'::text || pg_catalog.lpad((sequence_number)::text, GREATEST(6, pg_catalog.char_length((sequence_number)::text)), '0'::text))),
    CONSTRAINT service_orders_member_check CHECK (((technician_member_id IS NULL) OR (pg_catalog.char_length(technician_member_id) BETWEEN 1 AND 200))
      AND ((vendor_member_id IS NULL) OR (pg_catalog.char_length(vendor_member_id) BETWEEN 1 AND 200))),
    CONSTRAINT service_orders_equipment_check CHECK (((equipment_description IS NULL) AND (equipment_serial IS NULL))
      OR ((pg_catalog.char_length(equipment_description) BETWEEN 1 AND 200) AND ((equipment_serial IS NULL) OR (pg_catalog.char_length(equipment_serial) BETWEEN 1 AND 100)))),
    CONSTRAINT service_orders_text_check CHECK ((pg_catalog.char_length(reported_issue) BETWEEN 1 AND 2000)
      AND ((diagnosis IS NULL) OR (pg_catalog.char_length(diagnosis) BETWEEN 1 AND 4000))),
    CONSTRAINT service_orders_total_check CHECK (total_cents >= 0),
    CONSTRAINT service_orders_version_check CHECK (version >= 1),
    CONSTRAINT service_orders_cancel_reason_check CHECK (((status = 'cancelada'::text) = (cancel_reason IS NOT NULL))
      AND ((cancel_reason IS NULL) OR (pg_catalog.char_length(cancel_reason) BETWEEN 3 AND 500))),
    CONSTRAINT service_orders_actor_check CHECK ((pg_catalog.char_length(created_by) BETWEEN 1 AND 200) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)))
);

COMMENT ON TABLE public.service_orders IS
  'F5-E1: ordem de serviço. Estados, versão e conteúdo guardados pelo gatilho f5_service_order_guard; total = Σ itens (gatilho adiado). Travada em T1 (ADR-0007 §2.9) por quem mexe nela.';
COMMENT ON COLUMN public.service_orders.acceptance_required IS 'F5-E1: a regra de aceite da empresa no momento da abertura (service_order_settings).';

CREATE INDEX service_orders_list_idx ON public.service_orders USING btree (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX service_orders_status_idx ON public.service_orders USING btree (tenant_id, company_id, status, created_at DESC, id DESC);
CREATE INDEX service_orders_technician_idx ON public.service_orders USING btree (tenant_id, company_id, technician_member_id, created_at DESC, id DESC);
CREATE INDEX service_orders_vendor_idx ON public.service_orders USING btree (tenant_id, company_id, vendor_member_id, created_at DESC, id DESC);
CREATE INDEX service_orders_customer_idx ON public.service_orders USING btree (tenant_id, company_id, customer_party_id);

CREATE TABLE public.service_order_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    service_order_id uuid NOT NULL,
    position integer NOT NULL,
    kind text NOT NULL,
    product_id uuid,
    description text NOT NULL,
    qty numeric(15,3) NOT NULL,
    unit_price_cents bigint NOT NULL,
    discount_cents bigint DEFAULT 0 NOT NULL,
    total_cents bigint NOT NULL,
    location_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT service_order_items_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_items_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT service_order_items_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT service_order_items_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items (tenant_id, company_id, id),
    -- Junção F5 onda 1: depósito da peça da MESMA empresa (FK composta; a 20261213000200 da B1 vem antes pela numeração).
    CONSTRAINT service_order_items_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations (tenant_id, company_id, id),
    CONSTRAINT service_order_items_kind_check CHECK (kind = ANY (ARRAY['peca'::text, 'servico'::text, 'mao_de_obra'::text])),
    CONSTRAINT service_order_items_product_check CHECK ((kind <> 'peca'::text) OR (product_id IS NOT NULL)),
    CONSTRAINT service_order_items_location_check CHECK ((kind = 'peca'::text) OR (location_id IS NULL)),
    CONSTRAINT service_order_items_position_check CHECK (position BETWEEN 0 AND 999),
    CONSTRAINT service_order_items_description_check CHECK (pg_catalog.char_length(description) BETWEEN 1 AND 500),
    CONSTRAINT service_order_items_values_check CHECK ((qty > (0)::numeric) AND (unit_price_cents >= 0) AND (discount_cents >= 0) AND (total_cents >= 0)),
    CONSTRAINT service_order_items_total_check CHECK ((total_cents)::numeric = ((CASE WHEN ((qty * (unit_price_cents)::numeric) - pg_catalog.trunc(qty * (unit_price_cents)::numeric)) = 0.5 THEN pg_catalog.trunc(qty * (unit_price_cents)::numeric) + pg_catalog.mod(pg_catalog.trunc(qty * (unit_price_cents)::numeric), (2)::numeric) ELSE pg_catalog.round(qty * (unit_price_cents)::numeric) END) - discount_cents))
);

COMMENT ON COLUMN public.service_order_items.total_cents IS 'F5-E1: NBR 5891 (empate → par) de qtd × preço, menos o desconto; conferido pelo CHECK service_order_items_total_check.';
COMMENT ON COLUMN public.service_order_items.location_id IS 'F5-E1: depósito da peça (FK composta para inventory_locations, junção da onda 1); a E3 liga ao razão de estoque (reserva).';

CREATE INDEX service_order_items_order_idx ON public.service_order_items USING btree (tenant_id, company_id, service_order_id, position, id);

CREATE TABLE public.service_order_checklist_templates (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    items jsonb NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT service_order_checklist_templates_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_checklist_templates_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT service_order_checklist_templates_name_check CHECK (pg_catalog.char_length(name) BETWEEN 1 AND 120),
    CONSTRAINT service_order_checklist_templates_items_check CHECK ((pg_catalog.jsonb_typeof(items) = 'array'::text) AND (pg_catalog.jsonb_array_length(items) BETWEEN 1 AND 100))
);

CREATE TABLE public.service_order_checklist_answers (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    service_order_id uuid NOT NULL,
    template_id uuid NOT NULL,
    item_key text NOT NULL,
    item_label text NOT NULL,
    item_type text NOT NULL,
    answer_bool boolean,
    answer_text text,
    answer_number numeric(18,4),
    answered_by text NOT NULL,
    answered_at timestamp with time zone NOT NULL,
    CONSTRAINT service_order_checklist_answers_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_checklist_answers_item_key UNIQUE (tenant_id, company_id, service_order_id, template_id, item_key),
    CONSTRAINT service_order_checklist_answers_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT service_order_checklist_answers_template_fkey FOREIGN KEY (tenant_id, company_id, template_id) REFERENCES public.service_order_checklist_templates (tenant_id, company_id, id),
    CONSTRAINT service_order_checklist_answers_type_check CHECK (item_type = ANY (ARRAY['sim_nao'::text, 'texto'::text, 'numero'::text])),
    CONSTRAINT service_order_checklist_answers_key_check CHECK ((item_key ~ '^[a-z0-9_]{1,40}$'::text) AND (pg_catalog.char_length(item_label) BETWEEN 1 AND 200)),
    CONSTRAINT service_order_checklist_answers_value_check CHECK (((item_type = 'sim_nao'::text) AND (answer_bool IS NOT NULL) AND (answer_text IS NULL) AND (answer_number IS NULL))
      OR ((item_type = 'texto'::text) AND (answer_bool IS NULL) AND (pg_catalog.char_length(answer_text) BETWEEN 1 AND 1000) AND (answer_number IS NULL))
      OR ((item_type = 'numero'::text) AND (answer_bool IS NULL) AND (answer_text IS NULL) AND (answer_number IS NOT NULL))),
    CONSTRAINT service_order_checklist_answers_actor_check CHECK (pg_catalog.char_length(answered_by) BETWEEN 1 AND 200)
);

CREATE TABLE public.service_order_attachments (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    service_order_id uuid NOT NULL,
    kind text NOT NULL,
    mime_type text NOT NULL,
    sha256 text NOT NULL,
    size_bytes bigint NOT NULL,
    object_key text NOT NULL,
    retention_class text DEFAULT 'ordem_servico' NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    removed_at timestamp with time zone,
    removed_by text,
    CONSTRAINT service_order_attachments_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_attachments_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT service_order_attachments_order_id_key UNIQUE (tenant_id, company_id, service_order_id, id),
    CONSTRAINT service_order_attachments_object_key UNIQUE (object_key),
    CONSTRAINT service_order_attachments_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT service_order_attachments_kind_check CHECK (kind = ANY (ARRAY['foto'::text, 'assinatura'::text])),
    CONSTRAINT service_order_attachments_mime_check CHECK (mime_type = ANY (ARRAY['image/jpeg'::text, 'image/png'::text, 'image/webp'::text])),
    CONSTRAINT service_order_attachments_sha_check CHECK (sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT service_order_attachments_size_check CHECK ((size_bytes BETWEEN 1 AND 10485760) AND ((kind <> 'assinatura'::text) OR ((size_bytes <= 524288) AND (mime_type = 'image/png'::text)))),
    CONSTRAINT service_order_attachments_object_check CHECK ((pg_catalog.char_length(object_key) BETWEEN 1 AND 512) AND (pg_catalog.left(object_key, 15) = 'service-orders/'::text)),
    CONSTRAINT service_order_attachments_retention_check CHECK (retention_class = 'ordem_servico'::text),
    CONSTRAINT service_order_attachments_removed_check CHECK (((removed_at IS NULL) = (removed_by IS NULL)) AND ((kind = 'foto'::text) OR (removed_at IS NULL))),
    CONSTRAINT service_order_attachments_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200)
);

COMMENT ON COLUMN public.service_order_attachments.retention_class IS
  'F5-E1: classe de guarda ordem_servico da matriz (prazo "a validar com contador e advogado", PEND-85; enquanto a validar, não expira). Linha nunca apagada.';

CREATE INDEX service_order_attachments_order_idx ON public.service_order_attachments USING btree (tenant_id, company_id, service_order_id, created_at, id);
-- A mesma foto (mesmo conteúdo) uma vez por OS enquanto não foi removida (rede de segurança do replay).
CREATE UNIQUE INDEX service_order_attachments_live_sha_key ON public.service_order_attachments USING btree (tenant_id, company_id, service_order_id, kind, sha256)
  WHERE (removed_at IS NULL);

CREATE TABLE public.service_order_acceptances (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    service_order_id uuid NOT NULL,
    kind text NOT NULL,
    signer_name text NOT NULL,
    signer_document text,
    signed_at timestamp with time zone NOT NULL,
    content_sha256 text NOT NULL,
    signature_attachment_id uuid,
    anonymized_at timestamp with time zone,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT service_order_acceptances_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_acceptances_order_key UNIQUE (tenant_id, company_id, service_order_id),
    CONSTRAINT service_order_acceptances_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT service_order_acceptances_signature_fkey FOREIGN KEY (tenant_id, company_id, service_order_id, signature_attachment_id) REFERENCES public.service_order_attachments (tenant_id, company_id, service_order_id, id),
    CONSTRAINT service_order_acceptances_kind_check CHECK (kind = ANY (ARRAY['assinatura'::text, 'nome_digitado'::text])),
    CONSTRAINT service_order_acceptances_signature_check CHECK ((kind = 'assinatura'::text) = (signature_attachment_id IS NOT NULL)),
    CONSTRAINT service_order_acceptances_signer_check CHECK ((pg_catalog.char_length(signer_name) BETWEEN 2 AND 200)
      AND ((signer_document IS NULL) OR (signer_document ~ '^([0-9]{11}|[0-9A-Z]{12}[0-9]{2})$'::text))),
    CONSTRAINT service_order_acceptances_sha_check CHECK (content_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT service_order_acceptances_anonymized_check CHECK ((anonymized_at IS NULL) OR (signer_document IS NULL)),
    CONSTRAINT service_order_acceptances_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.service_order_acceptances IS
  'F5-E1: aceite do cliente (traço ou nome digitado + nome + documento opcional + data/hora + SHA-256 do conteúdo canônico da OS). Só-inserção; a única mudança é a anonimização LGPD do titular.';

CREATE TABLE public.service_order_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    service_order_id uuid NOT NULL,
    seq integer NOT NULL,
    kind text NOT NULL,
    from_status text,
    to_status text,
    reason text,
    actor_id text NOT NULL,
    occurred_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT service_order_events_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_events_seq_key UNIQUE (tenant_id, company_id, service_order_id, seq),
    CONSTRAINT service_order_events_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT service_order_events_seq_check CHECK (seq > 0),
    CONSTRAINT service_order_events_kind_check CHECK (kind = ANY (ARRAY['aberta'::text, 'atualizada'::text, 'transicao'::text, 'checklist_respondido'::text, 'foto_incluida'::text, 'foto_removida'::text, 'aceite'::text, 'aceite_anonimizado'::text])),
    CONSTRAINT service_order_events_status_check CHECK (((from_status IS NULL) OR (from_status = ANY (ARRAY['aberta'::text, 'agendada'::text, 'em_execucao'::text, 'aguardando_aceite'::text, 'concluida'::text, 'faturada'::text, 'cancelada'::text])))
      AND ((to_status IS NULL) OR (to_status = ANY (ARRAY['aberta'::text, 'agendada'::text, 'em_execucao'::text, 'aguardando_aceite'::text, 'concluida'::text, 'faturada'::text, 'cancelada'::text])))),
    CONSTRAINT service_order_events_reason_check CHECK ((reason IS NULL) OR (pg_catalog.char_length(reason) BETWEEN 1 AND 500)),
    CONSTRAINT service_order_events_actor_check CHECK (pg_catalog.char_length(actor_id) BETWEEN 1 AND 200)
);

CREATE TABLE public.service_order_requests (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    key_hash text NOT NULL,
    operation text NOT NULL,
    fingerprint text NOT NULL,
    service_order_id uuid NOT NULL,
    actor_id text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT service_order_requests_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_requests_key_key UNIQUE (tenant_id, company_id, key_hash),
    CONSTRAINT service_order_requests_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT service_order_requests_operation_check CHECK (operation = ANY (ARRAY['open'::text, 'transition'::text, 'cancel'::text, 'accept'::text, 'photo'::text, 'checklist'::text])),
    CONSTRAINT service_order_requests_hash_check CHECK ((key_hash ~ '^[0-9a-f]{64}$'::text) AND (fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT service_order_requests_actor_check CHECK (pg_catalog.char_length(actor_id) BETWEEN 1 AND 200)
);

-- 2. Funções de gatilho (SECURITY INVOKER: leem com o papel de quem grava; o app enxerga só a empresa dele pela RLS) ------

CREATE FUNCTION dz23_private.f5_service_order_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'SERVICE_ORDER_APPEND_ONLY:%', TG_TABLE_NAME USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_APPEND_ONLY',
    DETAIL = 'Linha do tempo e chaves de repetição da ordem de serviço são só-inserção.';
END;
$reject$;
ALTER FUNCTION dz23_private.f5_service_order_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_reject_mutation() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_service_order_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_allowed constant text[] := ARRAY['aberta>agendada', 'aberta>em_execucao', 'aberta>cancelada', 'agendada>em_execucao', 'agendada>cancelada',
                                     'em_execucao>aguardando_aceite', 'em_execucao>cancelada', 'aguardando_aceite>concluida',
                                     'aguardando_aceite>em_execucao', 'concluida>faturada', 'concluida>cancelada'];
  v_editable constant text[] := ARRAY['aberta', 'agendada', 'em_execucao'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SERVICE_ORDER_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_IMMUTABLE',
      DETAIL = 'A ordem de serviço não é apagada; cancele com motivo.';
  END IF;
  -- FIX-F5-O1: a OS só nasce aberta, na versão 1 (o resto da vida passa pelas transições acima). Só o migrador (carga
  -- de dado legado, testes de banco) grava outro estado na inserção.
  IF TG_OP = 'INSERT' THEN
    IF CURRENT_USER <> 'dz23_migrator' AND (NEW.status IS DISTINCT FROM 'aberta' OR NEW.version IS DISTINCT FROM 1) THEN
      RAISE EXCEPTION 'SERVICE_ORDER_INSERT_NOT_OPEN' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_INVALID_TRANSITION',
        DETAIL = 'A ordem de serviço nasce aberta, na versão 1.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.number IS DISTINCT FROM OLD.number OR NEW.sequence_number IS DISTINCT FROM OLD.sequence_number
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.acceptance_required IS DISTINCT FROM OLD.acceptance_required THEN
    RAISE EXCEPTION 'SERVICE_ORDER_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_IMMUTABLE',
      DETAIL = 'Número, empresa, quem abriu, quando e a regra de aceite da abertura não mudam.';
  END IF;
  IF OLD.status = ANY (ARRAY['faturada', 'cancelada']) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_FINAL',
      DETAIL = pg_catalog.format('A ordem de serviço %s está encerrada (%s).', OLD.number, OLD.status);
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'SERVICE_ORDER_VERSION_REQUIRED' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_VERSION_REQUIRED',
      DETAIL = 'Toda mudança da ordem de serviço sobe a versão em 1 (versão otimista).';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT ((OLD.status || '>' || NEW.status) = ANY (v_allowed)) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_INVALID_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_INVALID_TRANSITION',
      DETAIL = pg_catalog.format('A ordem de serviço não passa de %s para %s.', OLD.status, NEW.status);
  END IF;
  IF NEW.status = 'concluida' AND OLD.status <> 'concluida' AND NEW.acceptance_required
     AND NOT EXISTS (SELECT 1 FROM public.service_order_acceptances AS a
                      WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.service_order_id = NEW.id) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_ACCEPTANCE_REQUIRED' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_ACCEPTANCE_REQUIRED',
      DETAIL = 'A empresa exige o aceite do cliente para concluir a ordem de serviço.';
  END IF;
  IF NOT (OLD.status = ANY (v_editable))
     AND (NEW.customer_party_id IS DISTINCT FROM OLD.customer_party_id OR NEW.technician_member_id IS DISTINCT FROM OLD.technician_member_id
          OR NEW.vendor_member_id IS DISTINCT FROM OLD.vendor_member_id OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id
          OR NEW.equipment_description IS DISTINCT FROM OLD.equipment_description OR NEW.equipment_serial IS DISTINCT FROM OLD.equipment_serial
          OR NEW.reported_issue IS DISTINCT FROM OLD.reported_issue OR NEW.diagnosis IS DISTINCT FROM OLD.diagnosis
          OR NEW.total_cents IS DISTINCT FROM OLD.total_cents) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_NOT_EDITABLE' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_NOT_EDITABLE',
      DETAIL = 'O conteúdo da ordem de serviço só muda até a execução.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f5_service_order_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_service_order_item_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $item$
DECLARE
  v_editable constant text[] := ARRAY['aberta', 'agendada', 'em_execucao'];
  v_status text;
  v_tenant text;
  v_company text;
  v_order uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_tenant := OLD.tenant_id; v_company := OLD.company_id; v_order := OLD.service_order_id;
  ELSE
    v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_order := NEW.service_order_id;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
                           OR NEW.service_order_id IS DISTINCT FROM OLD.service_order_id OR NEW.created_at IS DISTINCT FROM OLD.created_at
                           OR NEW.created_by IS DISTINCT FROM OLD.created_by) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_ITEM_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_ITEM_IMMUTABLE',
      DETAIL = 'O item não muda de ordem de serviço nem de empresa.';
  END IF;
  SELECT o.status INTO v_status FROM public.service_orders AS o WHERE o.tenant_id = v_tenant AND o.company_id = v_company AND o.id = v_order;
  IF v_status IS NULL OR NOT (v_status = ANY (v_editable)) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_NOT_EDITABLE' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_NOT_EDITABLE',
      DETAIL = 'Os itens da ordem de serviço só mudam até a execução.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$item$;
ALTER FUNCTION dz23_private.f5_service_order_item_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_item_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_service_order_answer_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $answer$
DECLARE
  v_editable constant text[] := ARRAY['aberta', 'agendada', 'em_execucao'];
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SERVICE_ORDER_ANSWER_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_ANSWER_IMMUTABLE',
      DETAIL = 'A resposta do checklist é substituída, nunca apagada.';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
                           OR NEW.service_order_id IS DISTINCT FROM OLD.service_order_id OR NEW.template_id IS DISTINCT FROM OLD.template_id
                           OR NEW.item_key IS DISTINCT FROM OLD.item_key) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_ANSWER_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_ANSWER_IMMUTABLE',
      DETAIL = 'A resposta não muda de ordem de serviço, modelo ou item.';
  END IF;
  SELECT o.status INTO v_status FROM public.service_orders AS o WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.service_order_id;
  IF v_status IS NULL OR NOT (v_status = ANY (v_editable)) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_NOT_EDITABLE' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_NOT_EDITABLE',
      DETAIL = 'O checklist da ordem de serviço só muda até a execução.';
  END IF;
  RETURN NEW;
END;
$answer$;
ALTER FUNCTION dz23_private.f5_service_order_answer_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_answer_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_service_order_attachment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $attachment$
DECLARE
  v_editable constant text[] := ARRAY['aberta', 'agendada', 'em_execucao'];
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DOCUMENT_UNDER_LEGAL_RETENTION' USING ERRCODE = '42501', HINT = 'DZ23_DOCUMENT_UNDER_LEGAL_RETENTION',
      DETAIL = 'Anexo da ordem de serviço (classe de guarda ordem_servico) não é apagado.';
  END IF;
  SELECT o.status INTO v_status FROM public.service_orders AS o WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.service_order_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.removed_at IS NOT NULL
       OR (NEW.kind = 'foto' AND (v_status IS NULL OR NOT (v_status = ANY (v_editable))))
       OR (NEW.kind = 'assinatura' AND v_status IS DISTINCT FROM 'aguardando_aceite') THEN
      RAISE EXCEPTION 'SERVICE_ORDER_NOT_EDITABLE' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_NOT_EDITABLE',
        DETAIL = 'Foto só até a execução; o traço do aceite só em aguardando aceite.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.service_order_id IS DISTINCT FROM OLD.service_order_id OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.mime_type IS DISTINCT FROM OLD.mime_type
     OR NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes OR NEW.object_key IS DISTINCT FROM OLD.object_key
     OR NEW.retention_class IS DISTINCT FROM OLD.retention_class OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL THEN
    RAISE EXCEPTION 'SERVICE_ORDER_ATTACHMENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_ATTACHMENT_IMMUTABLE',
      DETAIL = 'O anexo só muda para marcar a remoção, uma vez.';
  END IF;
  IF OLD.kind <> 'foto' OR v_status IS NULL OR NOT (v_status = ANY (v_editable))
     OR EXISTS (SELECT 1 FROM public.service_order_acceptances AS a
                 WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.service_order_id = NEW.service_order_id) THEN
    RAISE EXCEPTION 'DOCUMENT_UNDER_LEGAL_RETENTION' USING ERRCODE = '23514', HINT = 'DZ23_DOCUMENT_UNDER_LEGAL_RETENTION',
      DETAIL = 'A foto está sob guarda (ordem de serviço fora da edição ou com aceite).';
  END IF;
  RETURN NEW;
END;
$attachment$;
ALTER FUNCTION dz23_private.f5_service_order_attachment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_attachment_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_service_order_acceptance_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $acceptance$
DECLARE
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SERVICE_ORDER_ACCEPTANCE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_ACCEPTANCE_IMMUTABLE',
      DETAIL = 'O aceite do cliente não é apagado (a LGPD anonimiza nome e documento).';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT o.status INTO v_status FROM public.service_orders AS o WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.service_order_id;
    IF v_status IS DISTINCT FROM 'aguardando_aceite' OR NEW.anonymized_at IS NOT NULL THEN
      RAISE EXCEPTION 'SERVICE_ORDER_INVALID_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_INVALID_TRANSITION',
        DETAIL = 'O aceite só é gravado com a ordem de serviço aguardando aceite.';
    END IF;
    -- FIX-F5-O1: o traço do aceite é um anexo `assinatura` vivo da MESMA OS (nunca uma foto); nome digitado não tem anexo
    -- (o CHECK service_order_acceptances_signature_check amarra tipo ⇔ anexo).
    IF NEW.signature_attachment_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.service_order_attachments AS s
          WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id AND s.service_order_id = NEW.service_order_id
            AND s.id = NEW.signature_attachment_id AND s.kind = 'assinatura' AND s.removed_at IS NULL) THEN
      RAISE EXCEPTION 'SERVICE_ORDER_SIGNATURE_ATTACHMENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_SIGNATURE_ATTACHMENT_INVALID',
        DETAIL = 'O aceite aponta só para o anexo do traço (tipo assinatura) desta ordem de serviço.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.service_order_id IS DISTINCT FROM OLD.service_order_id OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.signed_at IS DISTINCT FROM OLD.signed_at
     OR NEW.content_sha256 IS DISTINCT FROM OLD.content_sha256 OR NEW.signature_attachment_id IS DISTINCT FROM OLD.signature_attachment_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR OLD.anonymized_at IS NOT NULL OR NEW.anonymized_at IS NULL OR NEW.signer_document IS NOT NULL
     OR NEW.signer_name IS DISTINCT FROM 'Titular anonimizado (LGPD)' THEN
    RAISE EXCEPTION 'SERVICE_ORDER_ACCEPTANCE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_ACCEPTANCE_IMMUTABLE',
      DETAIL = 'O aceite só muda pela anonimização LGPD do titular (nome → rótulo, documento → nulo), uma vez.';
  END IF;
  RETURN NEW;
END;
$acceptance$;
ALTER FUNCTION dz23_private.f5_service_order_acceptance_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_acceptance_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_service_order_total_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $total$
DECLARE
  v_tenant text;
  v_company text;
  v_order uuid;
  v_total bigint;
  v_sum numeric;
BEGIN
  IF TG_TABLE_NAME = 'service_orders' THEN
    v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_order := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    v_tenant := OLD.tenant_id; v_company := OLD.company_id; v_order := OLD.service_order_id;
  ELSE
    v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_order := NEW.service_order_id;
  END IF;
  SELECT o.total_cents INTO v_total FROM public.service_orders AS o WHERE o.tenant_id = v_tenant AND o.company_id = v_company AND o.id = v_order;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(pg_catalog.sum(i.total_cents), 0) INTO v_sum FROM public.service_order_items AS i
   WHERE i.tenant_id = v_tenant AND i.company_id = v_company AND i.service_order_id = v_order;
  IF v_sum <> v_total THEN
    RAISE EXCEPTION 'SERVICE_ORDER_TOTAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_TOTAL_MISMATCH',
      DETAIL = pg_catalog.format('Total da ordem de serviço (%s) diferente da soma dos itens (%s).', v_total, v_sum);
  END IF;
  RETURN NULL;
END;
$total$;
ALTER FUNCTION dz23_private.f5_service_order_total_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_total_check() FROM PUBLIC;

-- 3. Gatilhos ---------------------------------------------------------------------------------------------------------

CREATE TRIGGER trg_service_order_sequences_guard BEFORE UPDATE ON public.service_order_sequences FOR EACH ROW EXECUTE FUNCTION dz23_private.document_sequences_guard();
CREATE TRIGGER trg_service_orders_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_orders
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_guard();
CREATE TRIGGER trg_service_order_items_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_order_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_item_guard();
CREATE CONSTRAINT TRIGGER trg_service_orders_total_matches_items AFTER INSERT OR UPDATE OF total_cents ON public.service_orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_total_check();
CREATE CONSTRAINT TRIGGER trg_service_order_items_total_matches_order AFTER INSERT OR UPDATE OR DELETE ON public.service_order_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_total_check();
CREATE TRIGGER trg_service_order_checklist_answers_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_order_checklist_answers
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_answer_guard();
CREATE TRIGGER trg_service_order_attachments_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_order_attachments
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_attachment_guard();
CREATE TRIGGER trg_service_order_attachments_no_truncate BEFORE TRUNCATE ON public.service_order_attachments
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_service_order_reject_mutation();
CREATE TRIGGER trg_service_order_acceptances_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_order_acceptances
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_acceptance_guard();
CREATE TRIGGER trg_service_order_acceptances_no_truncate BEFORE TRUNCATE ON public.service_order_acceptances
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_service_order_reject_mutation();
CREATE TRIGGER trg_service_order_events_append_only BEFORE UPDATE OR DELETE ON public.service_order_events
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_reject_mutation();
CREATE TRIGGER trg_service_order_events_no_truncate BEFORE TRUNCATE ON public.service_order_events
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_service_order_reject_mutation();
CREATE TRIGGER trg_service_order_requests_append_only BEFORE UPDATE OR DELETE ON public.service_order_requests
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_reject_mutation();
CREATE TRIGGER trg_service_order_requests_no_truncate BEFORE TRUNCATE ON public.service_order_requests
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_service_order_reject_mutation();

-- 4. RLS e privilégios ------------------------------------------------------------------------------------------------

ALTER TABLE public.service_order_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_sequences_app_select ON public.service_order_sequences FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_sequences_app_insert ON public.service_order_sequences FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_sequences_app_update ON public.service_order_sequences FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_sequences_migrator ON public.service_order_sequences TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_settings_app_select ON public.service_order_settings FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_settings_app_insert ON public.service_order_settings FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_settings_app_update ON public.service_order_settings FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_settings_migrator ON public.service_order_settings TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY service_orders_app_select ON public.service_orders FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_orders_app_insert ON public.service_orders FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_orders_app_update ON public.service_orders FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_orders_migrator ON public.service_orders TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_items_app_select ON public.service_order_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_items_app_insert ON public.service_order_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_items_app_update ON public.service_order_items FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_items_app_delete ON public.service_order_items FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_items_migrator ON public.service_order_items TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_checklist_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_checklist_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_checklist_templates_app_select ON public.service_order_checklist_templates FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_checklist_templates_app_insert ON public.service_order_checklist_templates FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_checklist_templates_app_update ON public.service_order_checklist_templates FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_checklist_templates_migrator ON public.service_order_checklist_templates TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_checklist_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_checklist_answers FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_checklist_answers_app_select ON public.service_order_checklist_answers FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_checklist_answers_app_insert ON public.service_order_checklist_answers FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_checklist_answers_app_update ON public.service_order_checklist_answers FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_checklist_answers_migrator ON public.service_order_checklist_answers TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_attachments FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_attachments_app_select ON public.service_order_attachments FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_attachments_app_insert ON public.service_order_attachments FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_attachments_app_update ON public.service_order_attachments FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_attachments_migrator ON public.service_order_attachments TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_acceptances FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_acceptances_app_select ON public.service_order_acceptances FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_acceptances_app_insert ON public.service_order_acceptances FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_acceptances_app_update ON public.service_order_acceptances FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_acceptances_migrator ON public.service_order_acceptances TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_events FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_events_app_select ON public.service_order_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_events_app_insert ON public.service_order_events FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_events_migrator ON public.service_order_events TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_requests_app_select ON public.service_order_requests FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_requests_app_insert ON public.service_order_requests FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_requests_migrator ON public.service_order_requests TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.service_order_sequences FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_sequences FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.service_order_sequences TO dz23_app;
GRANT UPDATE (next_value, updated_at) ON TABLE public.service_order_sequences TO dz23_app;
REVOKE ALL ON TABLE public.service_order_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_settings FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.service_order_settings TO dz23_app;
REVOKE ALL ON TABLE public.service_orders FROM PUBLIC;
REVOKE ALL ON TABLE public.service_orders FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.service_orders TO dz23_app;
REVOKE ALL ON TABLE public.service_order_items FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.service_order_items TO dz23_app;
REVOKE ALL ON TABLE public.service_order_checklist_templates FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_checklist_templates FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.service_order_checklist_templates TO dz23_app;
REVOKE ALL ON TABLE public.service_order_checklist_answers FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_checklist_answers FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.service_order_checklist_answers TO dz23_app;
REVOKE ALL ON TABLE public.service_order_attachments FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_attachments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.service_order_attachments TO dz23_app;
GRANT UPDATE (removed_at, removed_by) ON TABLE public.service_order_attachments TO dz23_app;
REVOKE ALL ON TABLE public.service_order_acceptances FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_acceptances FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.service_order_acceptances TO dz23_app;
GRANT UPDATE (signer_name, signer_document, anonymized_at) ON TABLE public.service_order_acceptances TO dz23_app;
REVOKE ALL ON TABLE public.service_order_events FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.service_order_events TO dz23_app;
REVOKE ALL ON TABLE public.service_order_requests FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_requests FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.service_order_requests TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ------------------------------------------------
DO $f5e1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_tables constant text[] := ARRAY['service_order_sequences', 'service_order_settings', 'service_orders', 'service_order_items',
                                    'service_order_checklist_templates', 'service_order_checklist_answers', 'service_order_attachments',
                                    'service_order_acceptances', 'service_order_events', 'service_order_requests'];
  v_with_update constant text[] := ARRAY['service_order_sequences', 'service_order_settings', 'service_orders', 'service_order_items',
                                         'service_order_checklist_templates', 'service_order_checklist_answers', 'service_order_attachments',
                                         'service_order_acceptances'];
  v_table_update constant text[] := ARRAY['service_order_settings', 'service_orders', 'service_order_items', 'service_order_checklist_templates',
                                          'service_order_checklist_answers'];
  v_functions constant text[] := ARRAY['dz23_private.f5_service_order_reject_mutation()', 'dz23_private.f5_service_order_guard()',
                                       'dz23_private.f5_service_order_item_guard()', 'dz23_private.f5_service_order_answer_guard()',
                                       'dz23_private.f5_service_order_attachment_guard()', 'dz23_private.f5_service_order_acceptance_guard()',
                                       'dz23_private.f5_service_order_total_check()'];
  v_table text;
  v_relation pg_catalog.regclass;
  v_policies text[];
  v_role text;
  v_privilege text;
  v_function text;
  v_definer text;
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    v_relation := pg_catalog.to_regclass('public.' || v_table);
    IF v_relation IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_relation AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator'];
    IF v_table = ANY (v_with_update) THEN
      v_policies := v_policies || (v_table || '_app_update');
    END IF;
    IF v_table = 'service_order_items' THEN
      v_policies := v_policies || (v_table || '_app_delete');
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_relation AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_relation AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_POLICY_MISSING:%', v_table;
    END IF;
    -- dz23_app: SELECT e INSERT sempre (um privilégio por vez: a lista com vírgula aceita QUALQUER um, lição F4-FIX-O8).
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
      IF NOT pg_catalog.has_table_privilege('dz23_app', v_relation, v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_PRIVILEGE:dz23_app:%:%', v_table, v_privilege;
      END IF;
    END LOOP;
    IF (v_table = ANY (v_table_update)) <> pg_catalog.has_table_privilege('dz23_app', v_relation, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_PRIVILEGE:dz23_app:%:UPDATE', v_table;
    END IF;
    IF (v_table = 'service_order_items') <> pg_catalog.has_table_privilege('dz23_app', v_relation, 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_PRIVILEGE:dz23_app:%:DELETE', v_table;
    END IF;
    FOREACH v_privilege IN ARRAY ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege('dz23_app', v_relation, v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_PRIVILEGE:dz23_app:%:%', v_table, v_privilege;
      END IF;
    END LOOP;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_relation, 'SELECT') OR pg_catalog.has_table_privilege(v_role, v_relation, 'INSERT')
         OR pg_catalog.has_table_privilege(v_role, v_relation, 'UPDATE') OR pg_catalog.has_table_privilege(v_role, v_relation, 'DELETE')
         OR pg_catalog.has_table_privilege(v_role, v_relation, 'TRUNCATE') OR pg_catalog.has_any_column_privilege(v_role, v_relation, 'SELECT')
         OR pg_catalog.has_any_column_privilege(v_role, v_relation, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;
  -- Colunas que o app atualiza nas tabelas sem UPDATE de tabela inteira; as outras colunas, não.
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.service_order_sequences', 'next_value', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.service_order_sequences', 'kind', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.service_order_attachments', 'removed_at', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.service_order_attachments', 'object_key', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.service_order_acceptances', 'signer_name', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.service_order_acceptances', 'content_sha256', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.service_order_events', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.service_order_requests', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_PRIVILEGE:dz23_app:colunas';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.service_order_sequences'::pg_catalog.regclass, 'trg_service_order_sequences_guard'),
           ('public.service_orders'::pg_catalog.regclass, 'trg_service_orders_guard'),
           ('public.service_orders'::pg_catalog.regclass, 'trg_service_orders_total_matches_items'),
           ('public.service_order_items'::pg_catalog.regclass, 'trg_service_order_items_guard'),
           ('public.service_order_items'::pg_catalog.regclass, 'trg_service_order_items_total_matches_order'),
           ('public.service_order_checklist_answers'::pg_catalog.regclass, 'trg_service_order_checklist_answers_guard'),
           ('public.service_order_attachments'::pg_catalog.regclass, 'trg_service_order_attachments_guard'),
           ('public.service_order_attachments'::pg_catalog.regclass, 'trg_service_order_attachments_no_truncate'),
           ('public.service_order_acceptances'::pg_catalog.regclass, 'trg_service_order_acceptances_guard'),
           ('public.service_order_acceptances'::pg_catalog.regclass, 'trg_service_order_acceptances_no_truncate'),
           ('public.service_order_events'::pg_catalog.regclass, 'trg_service_order_events_append_only'),
           ('public.service_order_events'::pg_catalog.regclass, 'trg_service_order_events_no_truncate'),
           ('public.service_order_requests'::pg_catalog.regclass, 'trg_service_order_requests_append_only'),
           ('public.service_order_requests'::pg_catalog.regclass, 'trg_service_order_requests_no_truncate'))) <> 14 THEN
    RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_TRIGGER_MISSING';
  END IF;
  FOREACH v_function IN ARRAY v_functions LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = pg_catalog.to_regprocedure(v_function) AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = pg_catalog.to_regprocedure(v_function)
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
  -- Toda função com privilégio de dono nos esquemas da aplicação continua com dono dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_definer
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_definer IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_DEFINER_OWNER:%', v_definer;
  END IF;
END
$f5e1_check$;

SET LOCAL search_path TO DEFAULT;
