-- F5-C3: entrada de compra pelo XML da nota recebida — uma entrada de estoque por nota, entre os dois caminhos (entrada
-- por XML da C3 e a importação de produtos da NF-e da F2-I2, levada ao razão pela C3; R-F5-01, ADR-0007 P-06).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 2 tabelas, 4 funções de gatilho
-- (SECURITY INVOKER) e os gatilhos; acrescenta 1 coluna, 2 CHECKs e 1 índice único às tabelas do recebimento (F5-C2);
-- semeia as entradas das importações F2-I2 já feitas. Não apaga dado.
--
-- 1. purchase_receipt_lines (F5-C2) ganha xml_item_number (nItem da NF-e, 1 a 990): a linha veio do XML. O valor do
--    produto da linha do XML é o vProd da nota (ADR-0007 §2.3: o total da linha, nunca vUnCom × qCom — o unitário do XML
--    tem até 10 casas), então o CHECK purchase_receipt_lines_product_check (produto = quantidade × preço unitário em
--    centavos) passa a valer só para a linha SEM item do XML. O CHECK antigo sai e entra o novo no mesmo comando de
--    transação (expand: toda linha gravada continua válida). Gatilho novo: linha do XML só em recebimento de origem
--    'xml' e recebimento de origem 'xml' só com linha do XML.
-- 2. purchase_receipts (F5-C2): origem 'xml' exige a nota recebida (CHECK); UMA nota por recebimento e um recebimento
--    por nota (índice único parcial em received_fiscal_document_id — rede de segurança além de purchase_xml_entries);
--    gatilho de restrição ADIADO: recebimento de origem 'xml' só fecha a transação com a sua entrada em
--    purchase_xml_entries.
-- 3. public.purchase_xml_entries — a entrada de estoque de cada nota, UMA por chave de acesso e empresa (UNIQUE tenant,
--    empresa, chave), qualquer que seja o caminho:
--      entrada_xml          a C3 (nota recebida F4 → recebimento F5-C2 de origem 'xml'): nota, recebimento, fornecedor,
--                           pedido (se houver), chave de envio, impressão digital do pedido e previewHash;
--      importacao_produtos  a importação F2-I2 (por chave, via Focus): o registro da importação
--                           (fiscal_received_product_imports.id; sem FK: aquela tabela não tem chave composta com a
--                           empresa) — as importações F2-I2 JÁ FEITAS são semeadas aqui (provider_id 'focus_nfe': o
--                           caminho antigo gravava estoque); a importação de produtos da recebida F4-F3
--                           (provider_id 'xml_recebido') não gravava estoque e não entra;
--      vinculo_recebimento  reservado para a C4 (XML que chega depois de um recebimento manual: liga, não entra de novo).
--    UNIQUE também por nota recebida, por recebimento e por importação. FK compostas: recebimento, fornecedor, pedido e a
--    nota recebida F4 (que tem tenant/empresa em uuid: as colunas geradas received_tenant_id/received_company_id fazem a
--    ponte só quando há nota). Só inserção (gatilho, até para o dono).
-- 4. public.purchase_supplier_product_links — vínculo salvo "fornecedor × código do fornecedor (cProd) × unidade de
--    compra (uCom)" → produto e fator de conversão (×10⁴ em numeric(10,4)), em VERSÕES: salvar de novo grava a versão
--    seguinte (UNIQUE …, versão); a vigente é a de maior versão. Só inserção.
-- 5. RLS ENABLE + FORCE nas 2 tabelas novas, políticas <tabela>_app_select/_app_insert pela empresa da transação
--    (dz23.tenant_id/dz23.company_id) e <tabela>_migrator; dz23_app só SELECT e INSERT.
-- 6. Semeio das importações F2-I2 já feitas: public.fiscal_received_product_imports tem RLS FORÇADO para todo papel (com
--    filtro de unidade); o migrador lê a tabela inteira tirando o FORCE SÓ nesta transação e devolvendo em seguida (o
--    bloco final confere). ON CONFLICT com alvo (chave repetida não duplica). Só a importação COM produto (o caminho
--    antigo gravou a entrada de cada produto); sem produto, nada entrou no estoque e a chave fica livre (FIX-F5-O4, B7).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, CHECKs, índices, FORCE devolvido, funções (dono,
-- search_path, ACL) e o dono de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: os ALTER TABLE pegam trava exclusiva por instantes (purchase_receipt_lines/purchase_receipts são da
-- F5, pequenas; fiscal_received_product_imports só para o semeio). Reversão manual:
-- scripts/down/20261213000700_f5_entrada_por_xml.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5c3_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.purchase_receipts') IS NULL
     OR pg_catalog.to_regclass('public.purchase_receipt_lines') IS NULL
     OR pg_catalog.to_regclass('public.purchase_orders') IS NULL
     OR pg_catalog.to_regclass('public.parties') IS NULL
     OR pg_catalog.to_regclass('public.catalog_items') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_received_product_imports') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_DEPENDENCY_MISSING:%', 'recebimentos (F5-C2, 20261213000500), compras (F5-C1), pessoas e catálogo (F2), notas recebidas (F4) e importação de produtos (F2-I2)'
      USING HINT = 'As migrações até a 20261213000500 precisam estar aplicadas.';
  END IF;
END
$f5c3_role$;

-- 1. Itens do XML no recebimento (F5-C2) -------------------------------------------------------------------------------

ALTER TABLE public.purchase_receipt_lines ADD COLUMN xml_item_number integer;
ALTER TABLE public.purchase_receipt_lines
  ADD CONSTRAINT purchase_receipt_lines_xml_item_check CHECK ((xml_item_number IS NULL) OR (xml_item_number BETWEEN 1 AND 990));
-- O produto da linha do XML é o vProd da nota (ADR-0007 §2.3); a linha conferida à mão continua com a conta do pedido.
ALTER TABLE public.purchase_receipt_lines DROP CONSTRAINT purchase_receipt_lines_product_check;
ALTER TABLE public.purchase_receipt_lines
  ADD CONSTRAINT purchase_receipt_lines_product_check CHECK ((xml_item_number IS NOT NULL) OR (product_cents = (
      pg_catalog.floor(qty * (unit_price_cents)::numeric)
      + CASE
          WHEN qty * (unit_price_cents)::numeric - pg_catalog.floor(qty * (unit_price_cents)::numeric) > 0.5 THEN (1)::numeric
          WHEN qty * (unit_price_cents)::numeric - pg_catalog.floor(qty * (unit_price_cents)::numeric) = 0.5
            THEN pg_catalog.mod(pg_catalog.floor(qty * (unit_price_cents)::numeric), (2)::numeric)
          ELSE (0)::numeric
        END)::bigint));
COMMENT ON COLUMN public.purchase_receipt_lines.xml_item_number IS
  'F5-C3: nItem da NF-e recebida de onde a linha veio (recebimento de origem xml). Preenchido: o produto da linha é o vProd do XML (ADR-0007 §2.3).';

-- 2. O recebimento de origem 'xml' (F5-C2) ------------------------------------------------------------------------------

ALTER TABLE public.purchase_receipts
  ADD CONSTRAINT purchase_receipts_xml_source_check CHECK ((source <> 'xml'::text) OR (received_fiscal_document_id IS NOT NULL));
-- Uma nota recebida liga a UM recebimento (rede de segurança além de purchase_xml_entries).
CREATE UNIQUE INDEX purchase_receipts_fiscal_document_key ON public.purchase_receipts USING btree (tenant_id, company_id, received_fiscal_document_id)
  WHERE (received_fiscal_document_id IS NOT NULL);

-- 3. Entradas de estoque por nota --------------------------------------------------------------------------------------

CREATE TABLE public.purchase_xml_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    access_key text NOT NULL,
    received_fiscal_document_id uuid,
    received_tenant_id uuid GENERATED ALWAYS AS (CASE WHEN received_fiscal_document_id IS NULL THEN NULL::uuid ELSE (tenant_id)::uuid END) STORED,
    received_company_id uuid GENERATED ALWAYS AS (CASE WHEN received_fiscal_document_id IS NULL THEN NULL::uuid ELSE (company_id)::uuid END) STORED,
    receipt_id uuid,
    fiscal_product_import_id uuid,
    supplier_party_id uuid,
    purchase_order_id uuid,
    idempotency_key text,
    request_fingerprint text,
    preview_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_xml_entries_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_xml_entries_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_xml_entries_access_key_key UNIQUE (tenant_id, company_id, access_key),
    CONSTRAINT purchase_xml_entries_received_document_key UNIQUE (tenant_id, company_id, received_fiscal_document_id),
    CONSTRAINT purchase_xml_entries_receipt_key UNIQUE (tenant_id, company_id, receipt_id),
    CONSTRAINT purchase_xml_entries_product_import_key UNIQUE (tenant_id, company_id, fiscal_product_import_id),
    CONSTRAINT purchase_xml_entries_receipt_fkey FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id),
    CONSTRAINT purchase_xml_entries_received_document_fkey FOREIGN KEY (received_tenant_id, received_company_id, received_fiscal_document_id)
      REFERENCES public.fiscal_received_documents(tenant_id, company_id, id),
    CONSTRAINT purchase_xml_entries_supplier_fkey FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT purchase_xml_entries_order_fkey FOREIGN KEY (tenant_id, company_id, purchase_order_id) REFERENCES public.purchase_orders(tenant_id, company_id, id),
    CONSTRAINT purchase_xml_entries_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_xml_entries_kind_check CHECK (kind = ANY (ARRAY['entrada_xml'::text, 'importacao_produtos'::text, 'vinculo_recebimento'::text])),
    CONSTRAINT purchase_xml_entries_access_key_check CHECK (access_key ~ '^[0-9]{6}[0-9A-Z]{12}[0-9]{26}$'::text),
    CONSTRAINT purchase_xml_entries_shape_check CHECK (
      ((kind = 'entrada_xml'::text) AND received_fiscal_document_id IS NOT NULL AND receipt_id IS NOT NULL AND supplier_party_id IS NOT NULL
        AND fiscal_product_import_id IS NULL AND idempotency_key IS NOT NULL AND request_fingerprint IS NOT NULL AND preview_hash IS NOT NULL)
      OR ((kind = 'importacao_produtos'::text) AND fiscal_product_import_id IS NOT NULL AND received_fiscal_document_id IS NULL AND receipt_id IS NULL
        AND supplier_party_id IS NULL AND purchase_order_id IS NULL AND idempotency_key IS NULL AND request_fingerprint IS NULL AND preview_hash IS NULL)
      OR ((kind = 'vinculo_recebimento'::text) AND received_fiscal_document_id IS NOT NULL AND receipt_id IS NOT NULL AND fiscal_product_import_id IS NULL)),
    CONSTRAINT purchase_xml_entries_idempotency_check CHECK ((idempotency_key IS NULL OR pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)
      AND (request_fingerprint IS NULL OR request_fingerprint ~ '^[0-9a-f]{64}$'::text) AND (preview_hash IS NULL OR preview_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT purchase_xml_entries_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.purchase_xml_entries IS
  'F5-C3: a entrada de estoque de cada nota fiscal, UMA por chave de acesso e empresa, qualquer que seja o caminho (entrada por XML da recebida, importação F2-I2, vínculo da C4). Só inserção.';

-- A chave de envio da entrada por XML é de quem envia (empresa, autor, chave).
CREATE UNIQUE INDEX purchase_xml_entries_idempotency_key ON public.purchase_xml_entries USING btree (tenant_id, company_id, created_by, idempotency_key)
  WHERE (idempotency_key IS NOT NULL);
CREATE INDEX purchase_xml_entries_scope_created_idx ON public.purchase_xml_entries USING btree (tenant_id, company_id, created_at, id);
CREATE INDEX purchase_xml_entries_scope_supplier_idx ON public.purchase_xml_entries USING btree (tenant_id, company_id, supplier_party_id) WHERE (supplier_party_id IS NOT NULL);
CREATE INDEX purchase_xml_entries_scope_order_idx ON public.purchase_xml_entries USING btree (tenant_id, company_id, purchase_order_id) WHERE (purchase_order_id IS NOT NULL);
CREATE INDEX purchase_xml_entries_received_idx ON public.purchase_xml_entries USING btree (received_tenant_id, received_company_id, received_fiscal_document_id)
  WHERE (received_fiscal_document_id IS NOT NULL);

-- 4. Vínculo salvo fornecedor × código × unidade → produto e fator (versões) ---------------------------------------------

CREATE TABLE public.purchase_supplier_product_links (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    supplier_party_id uuid NOT NULL,
    supplier_code text NOT NULL,
    purchase_unit text NOT NULL,
    product_id uuid NOT NULL,
    conversion_factor numeric(10,4) NOT NULL,
    version integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_supplier_product_links_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_supplier_product_links_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_supplier_product_links_version_key UNIQUE (tenant_id, company_id, supplier_party_id, supplier_code, purchase_unit, version),
    CONSTRAINT purchase_supplier_product_links_supplier_fkey FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT purchase_supplier_product_links_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT purchase_supplier_product_links_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_supplier_product_links_code_check CHECK (pg_catalog.char_length(supplier_code) BETWEEN 1 AND 60 AND pg_catalog.btrim(supplier_code) = supplier_code),
    CONSTRAINT purchase_supplier_product_links_unit_check CHECK (purchase_unit ~ '^[A-Z0-9]{1,6}$'::text),
    CONSTRAINT purchase_supplier_product_links_factor_check CHECK (conversion_factor > (0)::numeric),
    CONSTRAINT purchase_supplier_product_links_version_check CHECK (version >= 1),
    CONSTRAINT purchase_supplier_product_links_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.purchase_supplier_product_links IS
  'F5-C3: vínculo salvo do item do fornecedor (cProd × uCom) com o produto e o fator de conversão (×10⁴). Cada gravação é uma versão nova; vale a de maior versão. Só inserção.';

CREATE INDEX purchase_supplier_product_links_product_idx ON public.purchase_supplier_product_links USING btree (tenant_id, company_id, product_id);

-- 5. Gatilhos ------------------------------------------------------------------------------------------------------------

-- Só inserção nas 2 tabelas novas (vale até para o dono): a entrada da nota não muda; vínculo novo é versão nova.
CREATE FUNCTION dz23_private.purchase_xml_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  RAISE EXCEPTION 'PURCHASE_XML_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_XML_APPEND_ONLY',
    DETAIL = pg_catalog.format('A tabela %s é só de inserção: a entrada da nota não muda e o vínculo salvo muda por uma versão nova.', TG_TABLE_NAME);
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_xml_append_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_xml_append_only() FROM PUBLIC;

-- Linha do XML só em recebimento de origem 'xml' e recebimento de origem 'xml' só com linha do XML. SECURITY INVOKER (o
-- app enxerga o recebimento da empresa da transação pela RLS); o migrador (manutenção) pode gravar fora da regra.
CREATE FUNCTION dz23_private.purchase_receipt_line_xml_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_source text;
BEGIN
  SELECT receipt.source INTO v_source FROM public.purchase_receipts AS receipt
   WHERE receipt.tenant_id = NEW.tenant_id AND receipt.company_id = NEW.company_id AND receipt.id = NEW.receipt_id;
  IF COALESCE(v_source = 'xml', false) IS DISTINCT FROM (NEW.xml_item_number IS NOT NULL) AND CURRENT_USER <> 'dz23_migrator' THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_XML_LINE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_XML_LINE_MISMATCH',
      DETAIL = 'Item do XML (nItem) só em recebimento de origem xml, e recebimento de origem xml só com itens do XML.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_receipt_line_xml_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_line_xml_guard() FROM PUBLIC;

-- Recebimento de origem 'xml' só fecha a transação com a sua entrada em purchase_xml_entries (a da mesma nota).
CREATE FUNCTION dz23_private.purchase_receipt_xml_entry_required() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.source = 'xml' AND CURRENT_USER <> 'dz23_migrator' THEN
    PERFORM 1 FROM public.purchase_xml_entries AS entry
     WHERE entry.tenant_id = NEW.tenant_id AND entry.company_id = NEW.company_id AND entry.receipt_id = NEW.id
       AND entry.kind = 'entrada_xml' AND entry.received_fiscal_document_id = NEW.received_fiscal_document_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PURCHASE_XML_ENTRY_REQUIRED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_XML_ENTRY_REQUIRED',
        DETAIL = 'Recebimento de origem xml precisa da entrada da nota (purchase_xml_entries) na mesma transação.';
    END IF;
  END IF;
  RETURN NULL;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_receipt_xml_entry_required() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_xml_entry_required() FROM PUBLIC;

-- A entrada por XML aponta um recebimento de origem 'xml' da MESMA nota; a importação F2-I2 não aponta recebimento.
CREATE FUNCTION dz23_private.purchase_xml_entry_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_source text;
  v_document uuid;
BEGIN
  IF NEW.kind = 'entrada_xml' AND CURRENT_USER <> 'dz23_migrator' THEN
    SELECT receipt.source, receipt.received_fiscal_document_id INTO v_source, v_document FROM public.purchase_receipts AS receipt
     WHERE receipt.tenant_id = NEW.tenant_id AND receipt.company_id = NEW.company_id AND receipt.id = NEW.receipt_id;
    IF v_source IS DISTINCT FROM 'xml' OR v_document IS DISTINCT FROM NEW.received_fiscal_document_id THEN
      RAISE EXCEPTION 'PURCHASE_XML_ENTRY_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_XML_ENTRY_MISMATCH',
        DETAIL = 'A entrada por XML aponta o recebimento de origem xml da mesma nota recebida.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_xml_entry_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_xml_entry_guard() FROM PUBLIC;

CREATE TRIGGER trg_purchase_xml_entries_append_only BEFORE UPDATE OR DELETE ON public.purchase_xml_entries FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_xml_append_only();
CREATE TRIGGER trg_purchase_xml_entries_guard BEFORE INSERT ON public.purchase_xml_entries FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_xml_entry_guard();
CREATE TRIGGER trg_purchase_supplier_product_links_append_only BEFORE UPDATE OR DELETE ON public.purchase_supplier_product_links FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_xml_append_only();
CREATE TRIGGER trg_purchase_receipt_lines_xml_guard BEFORE INSERT ON public.purchase_receipt_lines FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_receipt_line_xml_guard();
CREATE CONSTRAINT TRIGGER trg_purchase_receipts_xml_entry_required AFTER INSERT ON public.purchase_receipts DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_receipt_xml_entry_required();

-- 6. RLS e privilégios ----------------------------------------------------------------------------------------------------

DO $f5c3_rls$
DECLARE
  v_table text;
  v_scope constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['purchase_xml_entries', 'purchase_supplier_product_links'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_scope);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_scope);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    -- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao app) antes do GRANT.
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
END
$f5c3_rls$;

-- 7. Semeio: as importações F2-I2 já feitas (o caminho antigo gravou estoque) ocupam a chave da nota ----------------------

ALTER TABLE public.fiscal_received_product_imports NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.purchase_xml_entries (tenant_id, company_id, kind, access_key, fiscal_product_import_id, created_at, created_by)
SELECT import_row.tenant_id, import_row.company_id, 'importacao_produtos', import_row.access_key, import_row.id, import_row.created_at, import_row.created_by
  FROM public.fiscal_received_product_imports AS import_row
 WHERE import_row.provider_id = 'focus_nfe'
   AND import_row.access_key ~ '^[0-9]{6}[0-9A-Z]{12}[0-9]{26}$'
   AND pg_catalog.char_length(import_row.tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(import_row.company_id) BETWEEN 1 AND 200
   AND pg_catalog.btrim(import_row.created_by) <> '' AND pg_catalog.char_length(import_row.created_by) <= 200
   -- FIX-F5-O4 (B7): o caminho antigo gravava a entrada de estoque POR PRODUTO; importação sem produto (created 0,
   -- updated 0, products vazio) não gravou estoque nenhum e não ocupa a chave (a entrada por XML continua possível).
   AND CASE WHEN pg_catalog.jsonb_typeof(import_row.result -> 'products') = 'array'
            THEN pg_catalog.jsonb_array_length(import_row.result -> 'products') > 0 ELSE false END
 ORDER BY import_row.created_at, import_row.id
ON CONFLICT (tenant_id, company_id, access_key) DO NOTHING;
ALTER TABLE public.fiscal_received_product_imports FORCE ROW LEVEL SECURITY;

-- 8. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------------
DO $f5c3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_policies text[];
  v_role text;
  v_name text;
  v_function text;
  v_privilege text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['purchase_xml_entries', 'purchase_supplier_product_links'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator'];
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_POLICY_MISSING:%', v_table;
    END IF;
    -- Um privilégio por chamada (FIX-O9: a lista com vírgula vale se QUALQUER um existir).
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
        END IF;
      END LOOP;
      FOREACH v_privilege IN ARRAY ARRAY['UPDATE', 'REFERENCES'] LOOP
        IF pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_PRIVILEGE:dz23_app:%:faltando', v_table;
    END IF;
  END LOOP;

  -- A coluna nova do item não é alterável pelo app (o item conferido não muda no lugar).
  IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipt_lines', 'xml_item_number', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_PRIVILEGE:dz23_app:purchase_receipt_lines.xml_item_number';
  END IF;

  -- O semeio devolveu o FORCE da tabela da importação F2-I2.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.fiscal_received_product_imports'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_RLS_MISSING:fiscal_received_product_imports';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS con
       WHERE (con.conrelid, con.conname) IN (
         ('public.purchase_receipt_lines'::pg_catalog.regclass, 'purchase_receipt_lines_product_check'),
         ('public.purchase_receipt_lines'::pg_catalog.regclass, 'purchase_receipt_lines_xml_item_check'),
         ('public.purchase_receipts'::pg_catalog.regclass, 'purchase_receipts_xml_source_check'))) <> 3
     OR pg_catalog.to_regclass('public.purchase_receipts_fiscal_document_key') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_CONSTRAINT_MISSING';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.purchase_xml_entries'::pg_catalog.regclass, 'trg_purchase_xml_entries_append_only'),
           ('public.purchase_xml_entries'::pg_catalog.regclass, 'trg_purchase_xml_entries_guard'),
           ('public.purchase_supplier_product_links'::pg_catalog.regclass, 'trg_purchase_supplier_product_links_append_only'),
           ('public.purchase_receipt_lines'::pg_catalog.regclass, 'trg_purchase_receipt_lines_xml_guard'))) <> 4
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                     WHERE t.tgrelid = 'public.purchase_receipts'::pg_catalog.regclass AND t.tgname = 'trg_purchase_receipts_xml_entry_required'
                       AND t.tgenabled <> 'D' AND t.tgdeferrable AND t.tginitdeferred) THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_TRIGGER_MISSING';
  END IF;

  -- Funções de guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.purchase_xml_append_only()', 'dz23_private.purchase_receipt_line_xml_guard()',
                                    'dz23_private.purchase_receipt_xml_entry_required()', 'dz23_private.purchase_xml_entry_guard()'] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5c3_check$;

SET LOCAL search_path TO DEFAULT;
