-- F4-M4 (DEC-69, REQ-F4-111): declaração de conteúdo — a operação de origem da DC-e (Declaração de Conteúdo eletrônica,
-- modelo 99). Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (2 tabelas, 2 funções, 6
-- gatilhos, índices e políticas); não altera tabela existente nem apaga dado.
--
-- Número: 000625 é da M4 (000620 é da M1, CT-e; 000600 da G1; 000615 da M7). O adendo previa a M4 sem migração (a origem
-- seria o pedido manual guardado no snapshot da D4); a declaração guardada em tabela própria deixa a DC-e relida no
-- servidor na tentativa nova, na prévia e na auditoria, com o dono da operação ("só os seus") e RLS por empresa.
--
--   1. public.fiscal_content_declarations — a declaração (estabelecimento emitente, papel de quem assina, remetente,
--      destinatário, data do fato, transporte, informações complementares, site do marketplace, total e dono). RLS por
--      dz23.tenant_id/dz23.company_id; FK COMPOSTA para o estabelecimento e para as pessoas (um id de outra empresa nunca
--      liga). Total e quantidade de itens conferidos contra os itens no COMMIT (gatilho adiado).
--   2. public.fiscal_content_declaration_items — itens (descrição 1–120, NCM de 2 ou 8 dígitos, quantidade 11v0-4,
--      valor unitário e valor do item em centavos, com o valor do item = quantidade × unitário a menos do arredondamento).
--   3. dz23_private.f4_dce_guard() — id, empresa e dono não mudam; DELETE recusado; declaração que já tem documento fiscal
--      (public.fiscal_documents, origem 'declaracao_conteudo') NÃO muda mais (nem itens).
--   4. dz23_private.f4_dce_totals_check() — total e contagem da declaração = soma e contagem dos itens (gatilho de
--      restrição adiado: vale no COMMIT, depois de trocar os itens).
--
-- Limites com fonte (Manual DC-e Anexo I e NT 2024.001 v1.40): até 999 itens (H01); valor do item e total até
-- R$ 100.000.000,00 (I06-10, W16-10). Nenhuma alíquota: DC-e não tem tributo.
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261210000625_f4_declaracao_de_conteudo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m4_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.company_establishments', 'public.parties', 'public.fiscal_documents'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_DCE_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000550 (documentos fiscais v2) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND a.attname IN ('origin_kind') AND NOT a.attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND a.attname = 'origin_id' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_DEPENDENCY_MISSING:%', 'fiscal_documents.origin_kind/origin_id (20261210000550)';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation (20261210000400)';
  END IF;
END
$f4m4_role$;

-- 1. Declaração -----------------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_content_declarations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    emitter_role text NOT NULL,
    sender_party_id uuid,
    recipient_party_id uuid NOT NULL,
    fact_date date NOT NULL,
    transport_mode text NOT NULL,
    carrier_cnpj text,
    additional_info text,
    marketplace_site text,
    total_cents bigint NOT NULL,
    item_count integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT fiscal_content_declarations_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_content_declarations_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_content_declarations_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_content_declarations_sender_fkey FOREIGN KEY (tenant_id, company_id, sender_party_id)
      REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT fiscal_content_declarations_recipient_fkey FOREIGN KEY (tenant_id, company_id, recipient_party_id)
      REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT fiscal_content_declarations_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_content_declarations_role_check CHECK (emitter_role = ANY (ARRAY['marketplace'::text, 'transportadora'::text, 'proprio'::text])),
    -- Marketplace e transportadora remetem por um cliente (CPF ou CNPJ); só a emissão própria tem o estabelecimento como remetente.
    CONSTRAINT fiscal_content_declarations_sender_check CHECK ((emitter_role = 'proprio'::text) OR (sender_party_id IS NOT NULL)),
    CONSTRAINT fiscal_content_declarations_transport_check CHECK (transport_mode = ANY (ARRAY['correios'::text, 'conta_propria'::text, 'transportadora'::text])),
    -- PL_DCe v1.00a (TCnpjOpc): 14 dígitos numéricos; CNPJ da transportadora só no transporte por transportadora (X02, X03).
    CONSTRAINT fiscal_content_declarations_carrier_check CHECK ((carrier_cnpj IS NULL)
      OR ((carrier_cnpj ~ '^[0-9]{14}$'::text) AND (transport_mode = 'transportadora'::text))),
    CONSTRAINT fiscal_content_declarations_site_check CHECK (((emitter_role <> 'marketplace'::text) AND (marketplace_site IS NULL))
      OR ((emitter_role = 'marketplace'::text) AND (marketplace_site IS NOT NULL)
          AND (pg_catalog.btrim(marketplace_site) <> ''::text) AND (pg_catalog.char_length(marketplace_site) <= 120))),
    CONSTRAINT fiscal_content_declarations_info_check CHECK ((additional_info IS NULL)
      OR ((pg_catalog.btrim(additional_info) <> ''::text) AND (pg_catalog.char_length(additional_info) <= 5000))),
    CONSTRAINT fiscal_content_declarations_total_check CHECK (total_cents BETWEEN 0 AND 10000000000),
    CONSTRAINT fiscal_content_declarations_items_check CHECK (item_count BETWEEN 1 AND 999),
    CONSTRAINT fiscal_content_declarations_text_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.btrim(updated_by) <> ''::text AND pg_catalog.char_length(updated_by) <= 200)
);

COMMENT ON TABLE public.fiscal_content_declarations IS
  'F4-M4: declaração de conteúdo (operação de origem da DC-e, modelo 99): remetente, destinatário, itens, transporte e papel de quem assina. Não é nota fiscal e não tem tributo. Com documento fiscal emitido, não muda mais.';

CREATE INDEX fiscal_content_declarations_scope_idx ON public.fiscal_content_declarations USING btree (tenant_id, company_id, created_at DESC);
CREATE INDEX fiscal_content_declarations_owner_idx ON public.fiscal_content_declarations USING btree (tenant_id, company_id, created_by);
CREATE INDEX fiscal_content_declarations_recipient_idx ON public.fiscal_content_declarations USING btree (tenant_id, company_id, recipient_party_id);

-- 2. Itens ----------------------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_content_declaration_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    declaration_id uuid NOT NULL,
    item_number integer NOT NULL,
    description text NOT NULL,
    ncm text,
    quantity_dec numeric(15,4) NOT NULL,
    unit_value_cents bigint NOT NULL,
    line_value_cents bigint NOT NULL,
    additional_info text,
    CONSTRAINT fiscal_content_declaration_items_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_content_declaration_items_number_key UNIQUE (tenant_id, company_id, declaration_id, item_number),
    CONSTRAINT fiscal_content_declaration_items_declaration_fkey FOREIGN KEY (tenant_id, company_id, declaration_id)
      REFERENCES public.fiscal_content_declarations (tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT fiscal_content_declaration_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_content_declaration_items_number_check CHECK (item_number BETWEEN 1 AND 999),
    CONSTRAINT fiscal_content_declaration_items_description_check CHECK (pg_catalog.btrim(description) <> ''::text AND pg_catalog.char_length(description) <= 120),
    CONSTRAINT fiscal_content_declaration_items_ncm_check CHECK ((ncm IS NULL) OR (ncm ~ '^([0-9]{2}|[0-9]{8})$'::text)),
    CONSTRAINT fiscal_content_declaration_items_quantity_check CHECK (quantity_dec > 0 AND quantity_dec < 100000000000::numeric),
    CONSTRAINT fiscal_content_declaration_items_unit_check CHECK (unit_value_cents BETWEEN 0 AND 10000000000),
    CONSTRAINT fiscal_content_declaration_items_line_check CHECK (line_value_cents BETWEEN 0 AND 10000000000),
    -- vProd = vUnCom × qCom (I06-20), a menos do arredondamento do centavo (a conta do DZ23 é a NBR 5891).
    CONSTRAINT fiscal_content_declaration_items_value_check CHECK (pg_catalog.abs(line_value_cents::numeric - (quantity_dec * unit_value_cents::numeric)) <= 0.5),
    CONSTRAINT fiscal_content_declaration_items_info_check CHECK ((additional_info IS NULL)
      OR ((pg_catalog.btrim(additional_info) <> ''::text) AND (pg_catalog.char_length(additional_info) <= 500)))
);

COMMENT ON TABLE public.fiscal_content_declaration_items IS
  'F4-M4: itens da declaração de conteúdo (descrição, NCM, quantidade 11v0-4, valores em centavos).';

-- 3. Guarda ---------------------------------------------------------------------------------------------------------
-- SECURITY INVOKER: lê `fiscal_documents` com o papel de quem grava (o app enxerga só a empresa dele pela RLS).
CREATE FUNCTION dz23_private.f4_dce_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_declaration uuid;
  v_tenant text;
  v_company text;
BEGIN
  IF TG_TABLE_NAME = 'fiscal_content_declarations' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'DCE_DECLARATION_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DCE_DECLARATION_IMMUTABLE',
        DETAIL = 'A declaração de conteúdo não é apagada.';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'DCE_DECLARATION_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DCE_DECLARATION_KEY_IMMUTABLE',
        DETAIL = 'Id, empresa e dono da declaração não mudam.';
    END IF;
    v_declaration := OLD.id;
    v_tenant := OLD.tenant_id;
    v_company := OLD.company_id;
  ELSE
    IF TG_OP = 'UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
                             OR NEW.declaration_id IS DISTINCT FROM OLD.declaration_id) THEN
      RAISE EXCEPTION 'DCE_DECLARATION_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DCE_DECLARATION_KEY_IMMUTABLE',
        DETAIL = 'O item não muda de declaração.';
    END IF;
    v_declaration := CASE WHEN TG_OP = 'DELETE' THEN OLD.declaration_id ELSE NEW.declaration_id END;
    v_tenant := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
    v_company := CASE WHEN TG_OP = 'DELETE' THEN OLD.company_id ELSE NEW.company_id END;
  END IF;

  -- Com documento fiscal emitido a partir da declaração (qualquer tentativa), ela e os itens não mudam mais.
  -- fiscal_documents.tenant_id e company_id são uuid (tabela do caminho antigo); aqui o escopo é texto. Escopo que não é
  -- uuid não tem documento (a tabela de notas não o aceita), então a conferência só roda para uuid, pelo índice.
  IF v_tenant ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND v_company ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     AND EXISTS (SELECT 1 FROM public.fiscal_documents AS d
                  WHERE d.tenant_id = v_tenant::uuid AND d.company_id = v_company::uuid AND d.origin_kind = 'declaracao_conteudo' AND d.origin_id = v_declaration::text) THEN
    RAISE EXCEPTION 'DCE_DECLARATION_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_DCE_DECLARATION_LOCKED',
      DETAIL = 'A declaração já tem uma DC-e emitida e não pode mais ser alterada. Crie uma declaração nova.';
  END IF;

  IF TG_TABLE_NAME = 'fiscal_content_declarations' THEN
    NEW.updated_at := pg_catalog.now();
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_dce_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_dce_guard() FROM PUBLIC;

-- Total e quantidade de itens da declaração = soma e contagem dos itens, conferidos no COMMIT.
CREATE FUNCTION dz23_private.f4_dce_totals_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $totals$
DECLARE
  v_declaration uuid;
  v_tenant text;
  v_company text;
  v_total bigint;
  v_count integer;
  v_header record;
BEGIN
  IF TG_TABLE_NAME = 'fiscal_content_declarations' THEN
    v_declaration := NEW.id; v_tenant := NEW.tenant_id; v_company := NEW.company_id;
  ELSE
    v_declaration := CASE WHEN TG_OP = 'DELETE' THEN OLD.declaration_id ELSE NEW.declaration_id END;
    v_tenant := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
    v_company := CASE WHEN TG_OP = 'DELETE' THEN OLD.company_id ELSE NEW.company_id END;
  END IF;
  SELECT h.total_cents, h.item_count INTO v_header
    FROM public.fiscal_content_declarations AS h
   WHERE h.tenant_id = v_tenant AND h.company_id = v_company AND h.id = v_declaration;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(pg_catalog.sum(i.line_value_cents), 0)::bigint, pg_catalog.count(*)::integer INTO v_total, v_count
    FROM public.fiscal_content_declaration_items AS i
   WHERE i.tenant_id = v_tenant AND i.company_id = v_company AND i.declaration_id = v_declaration;
  IF v_header.total_cents <> v_total OR v_header.item_count <> v_count THEN
    RAISE EXCEPTION 'DCE_DECLARATION_TOTAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_DCE_DECLARATION_TOTAL_MISMATCH',
      DETAIL = pg_catalog.format('Total (%s) e itens (%s) da declaração diferem da soma (%s) e da contagem (%s) dos itens.', v_header.total_cents, v_header.item_count, v_total, v_count);
  END IF;
  RETURN NULL;
END;
$totals$;
ALTER FUNCTION dz23_private.f4_dce_totals_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_dce_totals_check() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_content_declarations_guard BEFORE UPDATE OR DELETE ON public.fiscal_content_declarations
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_dce_guard();
CREATE TRIGGER trg_fiscal_content_declarations_no_truncate BEFORE TRUNCATE ON public.fiscal_content_declarations
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_content_declaration_items_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_content_declaration_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_dce_guard();
CREATE TRIGGER trg_fiscal_content_declaration_items_no_truncate BEFORE TRUNCATE ON public.fiscal_content_declaration_items
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE CONSTRAINT TRIGGER trg_fiscal_content_declarations_totals AFTER INSERT OR UPDATE ON public.fiscal_content_declarations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_dce_totals_check();
CREATE CONSTRAINT TRIGGER trg_fiscal_content_declaration_items_totals AFTER INSERT OR UPDATE OR DELETE ON public.fiscal_content_declaration_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_dce_totals_check();

-- 4. RLS e privilégios ------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_content_declarations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_content_declarations FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_content_declarations_app_select ON public.fiscal_content_declarations FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_content_declarations_app_insert ON public.fiscal_content_declarations FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_content_declarations_app_update ON public.fiscal_content_declarations FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_content_declarations_migrator ON public.fiscal_content_declarations TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_content_declaration_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_content_declaration_items FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_content_declaration_items_app_select ON public.fiscal_content_declaration_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_content_declaration_items_app_insert ON public.fiscal_content_declaration_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_content_declaration_items_app_update ON public.fiscal_content_declaration_items FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_content_declaration_items_app_delete ON public.fiscal_content_declaration_items FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_content_declaration_items_migrator ON public.fiscal_content_declaration_items TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.fiscal_content_declarations, public.fiscal_content_declaration_items FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_content_declarations, public.fiscal_content_declaration_items
  FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_content_declarations TO dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fiscal_content_declaration_items TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------------------
DO $f4m4_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_role text;
  v_function pg_catalog.regprocedure;
  v_policies text[];
  v_expected_policies constant jsonb := '{
    "public.fiscal_content_declarations": ["fiscal_content_declarations_app_select", "fiscal_content_declarations_app_insert", "fiscal_content_declarations_app_update", "fiscal_content_declarations_migrator"],
    "public.fiscal_content_declaration_items": ["fiscal_content_declaration_items_app_select", "fiscal_content_declaration_items_app_insert", "fiscal_content_declaration_items_app_update", "fiscal_content_declaration_items_app_delete", "fiscal_content_declaration_items_migrator"]
  }'::jsonb;
BEGIN
  FOR v_table IN SELECT pg_catalog.jsonb_object_keys(v_expected_policies) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_DCE_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_expected_policies -> v_table));
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass AND p.polname = ANY (v_policies))
         <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F4_DCE_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT,INSERT,UPDATE,REFERENCES'))
         OR (v_role <> 'dz23_app' AND pg_catalog.has_table_privilege(v_role, v_table, 'DELETE')) THEN
        RAISE EXCEPTION 'DZ23_F4_DCE_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_DCE_PRIVILEGE:dz23_app:acesso-minimo:%', v_table;
    END IF;
  END LOOP;
  -- A declaração nunca é apagada pelo app; os itens são trocados (apagados e regravados) enquanto não há documento.
  IF pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_content_declarations', 'DELETE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_content_declaration_items', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_PRIVILEGE:dz23_app:delete';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.fiscal_content_declarations'::pg_catalog.regclass, 'trg_fiscal_content_declarations_guard'),
           ('public.fiscal_content_declarations'::pg_catalog.regclass, 'trg_fiscal_content_declarations_no_truncate'),
           ('public.fiscal_content_declarations'::pg_catalog.regclass, 'trg_fiscal_content_declarations_totals'),
           ('public.fiscal_content_declaration_items'::pg_catalog.regclass, 'trg_fiscal_content_declaration_items_guard'),
           ('public.fiscal_content_declaration_items'::pg_catalog.regclass, 'trg_fiscal_content_declaration_items_no_truncate'),
           ('public.fiscal_content_declaration_items'::pg_catalog.regclass, 'trg_fiscal_content_declaration_items_totals'))) <> 6 THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_TRIGGER_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE t.tgname IN ('trg_fiscal_content_declarations_totals', 'trg_fiscal_content_declaration_items_totals') AND t.tgdeferrable AND t.tginitdeferred) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_TRIGGER_NOT_DEFERRED';
  END IF;

  FOREACH v_function IN ARRAY ARRAY['dz23_private.f4_dce_guard()', 'dz23_private.f4_dce_totals_check()']::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_DCE_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = v_function AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F4_DCE_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
END
$f4m4_check$;

SET LOCAL search_path TO DEFAULT;
