-- F4-H1 (REQ-F4-001…004, 050): nota a partir da venda, do ciclo do contrato e da venda do PDV. Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Não apaga dado.
--
--   1. public.sales_documents.fiscal_operation_rule_id — a regra de operação da C2 (natureza de operação) escolhida para a
--      nota da venda. Coluna nova, nula; o app atualiza só esta coluna (GRANT por coluna, como as outras da 000700).
--   2. public.fiscal_document_origins — vínculo SÓ-INSERÇÃO nota ↔ operação de origem ↔ parcelas da F3 (para a H2 achar a
--      nota pela venda e a H4 ligar nota e título): um por documento (cada tentativa), FK COMPOSTA para fiscal_documents,
--      RLS por empresa, valores em centavos (bigint) e parcelas em jsonb (número, vencimento, centavos).
--   3. dz23_private.sales_document_guard() recriado (mesma assinatura, SECURITY DEFINER, dono dz23_migrator, search_path
--      fixo) igual ao da 20261203000150 com DUAS mudanças:
--        a) a venda CONFIRMADA que continua confirmada aceita trocar fiscal_operation_rule_id;
--        b) venda com nota fiscal VIVA (origem 'venda' com o id da venda, ou ligada por fiscal_document_origins) não muda
--           de situação nem de regra de operação: SALE_LOCKED_BY_FISCAL_DOCUMENT (cancele a nota antes). Vivas: as do
--           índice "uma viva por origem" da 000550.
--
-- lock_timeout curto: ALTER TABLE pega trava forte; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261210000850_f4_vinculo_origem_nota.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4h1_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.sales_documents', 'public.fiscal_documents'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000550 (documentos fiscais v2) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND a.attname = 'canonical_status' AND NOT a.attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND a.attname = 'origin_kind' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_DEPENDENCY_MISSING:%', 'fiscal_documents.canonical_status/origin_kind (20261210000550)';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.sales_document_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.sales_document_editable(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.sales_transition_allowed(text, text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_DEPENDENCY_MISSING:%', 'funções do documento de venda (000700/003400/F3) e f4_fiscal_reject_mutation (000400)';
  END IF;
END
$f4h1_role$;

-- 1. Regra de operação da venda -----------------------------------------------------------------------------------------
ALTER TABLE public.sales_documents ADD COLUMN fiscal_operation_rule_id uuid;
COMMENT ON COLUMN public.sales_documents.fiscal_operation_rule_id IS
  'F4-H1: regra de operação da C2 (natureza de operação) escolhida para a nota da venda. Na venda confirmada muda enquanto não há nota viva.';
GRANT UPDATE (fiscal_operation_rule_id) ON TABLE public.sales_documents TO dz23_app;

-- 2. Vínculo nota ↔ origem ↔ parcelas ------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_document_origins (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    fiscal_document_id uuid NOT NULL,
    origin_kind text NOT NULL,
    origin_id text NOT NULL,
    sales_document_id uuid NOT NULL,
    contract_id uuid,
    contract_billing_id uuid,
    pos_sale_id uuid,
    installments jsonb DEFAULT '[]'::jsonb NOT NULL,
    total_cents bigint NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_document_origins_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_document_origins_document_key UNIQUE (tenant_id, company_id, fiscal_document_id),
    CONSTRAINT fiscal_document_origins_document_fkey FOREIGN KEY (tenant_id, company_id, fiscal_document_id)
      REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_document_origins_kind_check CHECK (origin_kind = ANY (ARRAY['venda'::text, 'contrato_ciclo'::text, 'pdv'::text])),
    CONSTRAINT fiscal_document_origins_origin_check CHECK (origin_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text),
    -- Contrato: ciclo e contrato juntos; PDV: a venda do caixa; venda direta: nenhum dos dois.
    CONSTRAINT fiscal_document_origins_refs_check CHECK (
      ((origin_kind = 'venda'::text) AND (contract_id IS NULL) AND (contract_billing_id IS NULL) AND (pos_sale_id IS NULL))
      OR ((origin_kind = 'contrato_ciclo'::text) AND (contract_id IS NOT NULL) AND (contract_billing_id IS NOT NULL) AND (pos_sale_id IS NULL))
      OR ((origin_kind = 'pdv'::text) AND (pos_sale_id IS NOT NULL) AND (contract_id IS NULL) AND (contract_billing_id IS NULL))),
    CONSTRAINT fiscal_document_origins_installments_check CHECK ((pg_catalog.jsonb_typeof(installments) = 'array'::text)
      AND (pg_catalog.jsonb_array_length(installments) <= 120)),
    CONSTRAINT fiscal_document_origins_total_check CHECK (total_cents BETWEEN 0 AND 99999999999999),
    CONSTRAINT fiscal_document_origins_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200))
);

COMMENT ON TABLE public.fiscal_document_origins IS
  'F4-H1: vínculo SÓ-INSERÇÃO documento fiscal ↔ operação de origem (venda, ciclo do contrato, venda do PDV) ↔ parcelas da F3. Um por documento.';

CREATE INDEX fiscal_document_origins_sale_idx ON public.fiscal_document_origins USING btree (tenant_id, company_id, sales_document_id);
CREATE INDEX fiscal_document_origins_origin_idx ON public.fiscal_document_origins USING btree (tenant_id, company_id, origin_kind, origin_id);

CREATE TRIGGER trg_fiscal_document_origins_append_only BEFORE UPDATE OR DELETE ON public.fiscal_document_origins
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_document_origins_no_truncate BEFORE TRUNCATE ON public.fiscal_document_origins
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

ALTER TABLE public.fiscal_document_origins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_document_origins FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_document_origins_app_select ON public.fiscal_document_origins FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_document_origins_app_insert ON public.fiscal_document_origins FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_document_origins_migrator ON public.fiscal_document_origins TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_document_origins FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_document_origins FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_document_origins TO dz23_app;

-- 3. Guarda do documento de venda: regra de operação livre na venda confirmada; nota viva trava a venda ----------------
CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_free text[] := ARRAY['status', 'notes', 'internal_notes', 'updated_at', 'updated_by', 'search_text'];
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.source_document_id IS DISTINCT FROM OLD.source_document_id
     OR NEW.is_demo IS DISTINCT FROM OLD.is_demo
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'SALES_DOCUMENT_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Id, empresa, tipo, número, origem e dados de criação de um documento de venda não mudam.';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT dz23_private.sales_transition_allowed(OLD.kind, OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'SALES_TRANSITION_INVALID' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('%s: %s → %s não é permitido.', OLD.kind, OLD.status, NEW.status);
  END IF;
  -- F4-H1: venda com nota fiscal viva não muda de situação nem de regra de operação (cancele a nota antes). A tabela de
  -- notas guarda a empresa em uuid; a venda, em texto (escopo que não é uuid não tem nota).
  IF OLD.kind = 'venda'
     AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.fiscal_operation_rule_id IS DISTINCT FROM OLD.fiscal_operation_rule_id)
     AND OLD.tenant_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     AND OLD.company_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     AND EXISTS (
       SELECT 1 FROM public.fiscal_documents AS d
        WHERE d.tenant_id = OLD.tenant_id::uuid AND d.company_id = OLD.company_id::uuid AND d.model_version = 2
          AND d.canonical_status = ANY (ARRAY['rascunho'::text, 'enviando'::text, 'processando'::text, 'autorizada'::text,
                                              'cancelamento_pendente'::text, 'situacao_incerta'::text, 'em_contingencia'::text])
          AND ((d.origin_kind = 'venda' AND d.origin_id = OLD.id::text)
               OR EXISTS (SELECT 1 FROM public.fiscal_document_origins AS o
                           WHERE o.tenant_id = d.tenant_id AND o.company_id = d.company_id AND o.fiscal_document_id = d.id
                             AND o.sales_document_id = OLD.id))) THEN
    RAISE EXCEPTION 'SALE_LOCKED_BY_FISCAL_DOCUMENT' USING ERRCODE = '42501',
      DETAIL = 'A venda tem nota fiscal em andamento ou autorizada: cancele a nota antes de alterar ou cancelar a venda.';
  END IF;
  IF NOT dz23_private.sales_document_editable(OLD.kind, OLD.status) THEN
    -- F2-FIX16: o vendedor só pode ser LIGADO numa venda que ficou sem nenhum (PDV); trocar ou tirar, não.
    -- F2-FIX18: só em VENDA CONFIRMADA (como o app, sales-prepare attachingSalesperson); orçamento
    -- convertido/recusado, pedido faturado/cancelado e venda cancelada continuam travados.
    IF OLD.kind = 'venda' AND OLD.status = 'confirmada'
       AND OLD.salesperson_id IS NULL AND NEW.salesperson_id IS NOT NULL THEN
      v_free := v_free || ARRAY['salesperson_id'];
    END IF;
    -- F3-H3: o dono (owner_id) da VENDA CONFIRMADA pode mudar (carteira passada a outro vendedor; o app
    -- exige sales.approve e repassa os títulos em aberto). Junto com mudança de situação, não.
    IF OLD.kind = 'venda' AND OLD.status = 'confirmada' AND NEW.status = OLD.status
       AND NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
      v_free := v_free || ARRAY['owner_id'];
    END IF;
    -- F4-H1: a regra de operação (natureza de operação) da VENDA CONFIRMADA pode ser escolhida para a nota.
    IF OLD.kind = 'venda' AND OLD.status = 'confirmada' AND NEW.status = OLD.status THEN
      v_free := v_free || ARRAY['fiscal_operation_rule_id'];
    END IF;
    -- F2-FIX13: a anonimização do titular (LGPD) também reescreve as observações fiscais do documento
    -- travado — só com a chave local da transação ligada e só de pessoa (desta empresa) já anonimizada.
    IF NEW.fiscal_notes IS DISTINCT FROM OLD.fiscal_notes
       AND pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'
       AND EXISTS (SELECT 1 FROM public.parties p
                    WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.party_id
                      AND p.anonymized_at IS NOT NULL) THEN
      v_free := v_free || ARRAY['fiscal_notes'];
    END IF;
    -- F2-FIX16: remoção lógica de documento de DEMONSTRAÇÃO travado (convertido/recusado/decidido), só
    -- com a chave local da transação ligada pelo repositório da demonstração; nunca de documento real.
    IF OLD.is_demo AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
       AND pg_catalog.current_setting('dz23.demo_removal', true) = 'on' THEN
      v_free := v_free || ARRAY['deleted_at'];
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_free) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_free) THEN
      RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
        DETAIL = 'Documento travado: só mudam estado e observações.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------------
DO $f4h1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.sales_documents'::pg_catalog.regclass AND a.attname = 'fiscal_operation_rule_id'
                    AND NOT a.attnotnull AND NOT a.attisdropped)
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.sales_documents', 'fiscal_operation_rule_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_COLUMN:sales_documents.fiscal_operation_rule_id';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.fiscal_document_origins'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_document_origins'::pg_catalog.regclass) <> 3
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
          WHERE p.polrelid = 'public.fiscal_document_origins'::pg_catalog.regclass
            AND p.polname IN ('fiscal_document_origins_app_select', 'fiscal_document_origins_app_insert', 'fiscal_document_origins_migrator')) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_document_origins', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_document_origins', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_document_origins', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_document_origins', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_PRIVILEGE:dz23_app:acesso-minimo';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.fiscal_document_origins'::pg_catalog.regclass
         AND t.tgname IN ('trg_fiscal_document_origins_append_only', 'trg_fiscal_document_origins_no_truncate')) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_TRIGGER_MISSING';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND pg_catalog.strpos(p.prosrc, 'SALE_LOCKED_BY_FISCAL_DOCUMENT') > 0 AND pg_catalog.strpos(p.prosrc, 'fiscal_operation_rule_id') > 0) THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_GUARD_UNSAFE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
              WHERE p.oid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_GUARD_UNSAFE:acl';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.sales_documents'::pg_catalog.regclass AND t.tgname = 'trg_sales_documents_guard' AND t.tgenabled <> 'D'
                    AND t.tgfoid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_GUARD_TRIGGER';
  END IF;
END
$f4h1_check$;

SET LOCAL search_path TO DEFAULT;
