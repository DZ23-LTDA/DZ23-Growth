-- R27-A3 (REQ-R27-010, REQ-R27-011; plano da R27, seções 4 e 5; R-27-04, R-27-06 e R-27-11; ADR-0001 e ADR-0002): modo do preço
-- (com ou sem CBS e IBS dentro), tributos por fora no total da venda, total a pagar da nota e composição de preço gravada.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado e não muda nenhum valor gravado.
--
-- 1. Escolhas: sales_settings (preço e base da comissão), price_lists (nulo = o da empresa) e sales_contracts.
-- 2. sales_documents: price_tax_mode e taxes_on_top_cents. O total continua fechado pelo banco: itens - desconto + frete + outros +
--    tributos por fora. "Tributos por fora" = total menos o combinado: 0 no preço com imposto dentro; negativo só na venda
--    confirmada com NFS-e, até 3 centavos por item (R-27-04), e só com a composição que explica o centavo.
-- 3. fiscal_documents.payable_cents: o que o cliente paga pela nota; nulo = igual a document_cents. O líquido esperado parte dele.
-- 4. fiscal_price_compositions + fiscal_price_composition_lines, SÓ INSERÇÃO:
--      a) cliente paga = líquido + CBS + IBS + IPI + ICMS-ST, por linha e no total (CHECK); soma das linhas = total, regra do modo e
--         total da venda conferidos na confirmação da transação (gatilho adiado);
--      b) correção = versão seguinte ligada à anterior pela chave (origem, id e versão). A chave única por origem e versão deixa uma
--         só linha de versões; a vigente é a última. Vale também com duas gravações ao mesmo tempo;
--      c) a composição é da ORIGEM: venda, ciclo do contrato, OS ou venda do caixa. A venda gerada pelo contrato, pela OS ou pelo
--         caixa não aceita outra composição como 'venda' (contaria em dobro no relatório);
--      d) fato sem tributo por fora (2026, guia única, MEI) não tem linha aqui, e isso não é erro.
--
-- Tabela grande: as linhas antigas ganham o valor pelo PADRÃO da coluna (só catálogo, sem reescrever e sem gatilho). A trava é
-- ACCESS EXCLUSIVE em cada tabela, com UMA leitura para validar as restrições (um ALTER por tabela). lock_timeout curto: com
-- fila, falha rápido e pode rodar de novo. Tempo medido: evidencias/R27/A3/README.md.
-- Reversão manual: scripts/down/20261228000100_r27_preco_e_tributos.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27a3_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['public.sales_settings', 'public.price_lists', 'public.sales_contracts', 'public.sales_contract_billings', 'public.sales_documents',
                                'public.service_orders', 'public.pos_sales', 'public.fiscal_documents', 'public.company_establishments'] LOOP
    IF pg_catalog.to_regclass(v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation()';
  END IF;
END
$r27a3_role$;

-- 1. Escolhas da empresa, da tabela de preço e do contrato ---------------------------------------------------------------
ALTER TABLE public.sales_settings
    ADD COLUMN price_tax_mode text DEFAULT 'inclui'::text NOT NULL,
    ADD COLUMN commission_tax_base text DEFAULT 'combinado'::text NOT NULL,
    ADD CONSTRAINT sales_settings_price_tax_mode_check CHECK (price_tax_mode = ANY (ARRAY['inclui'::text, 'sem'::text])),
    ADD CONSTRAINT sales_settings_commission_tax_base_check CHECK (commission_tax_base = ANY (ARRAY['combinado'::text, 'sem_cbs_ibs'::text]));
GRANT UPDATE (price_tax_mode, commission_tax_base) ON TABLE public.sales_settings TO dz23_app;

ALTER TABLE public.price_lists
    ADD COLUMN price_tax_mode text,
    ADD CONSTRAINT price_lists_price_tax_mode_check CHECK (price_tax_mode IS NULL OR price_tax_mode = ANY (ARRAY['inclui'::text, 'sem'::text]));
GRANT UPDATE (price_tax_mode) ON TABLE public.price_lists TO dz23_app;

ALTER TABLE public.sales_contracts
    ADD COLUMN price_tax_mode text DEFAULT 'inclui'::text NOT NULL,
    ADD CONSTRAINT sales_contracts_price_tax_mode_check CHECK (price_tax_mode = ANY (ARRAY['inclui'::text, 'sem'::text]));
GRANT UPDATE (price_tax_mode) ON TABLE public.sales_contracts TO dz23_app;

COMMENT ON COLUMN public.sales_settings.price_tax_mode IS 'R27-A3: o preço cadastrado já tem CBS e IBS (inclui) ou eles somam na cobrança (sem).';
COMMENT ON COLUMN public.sales_settings.commission_tax_base IS 'R27-A3: base da comissão: o preço combinado ou o valor sem CBS e IBS.';
COMMENT ON COLUMN public.price_lists.price_tax_mode IS 'R27-A3: modo do preço desta tabela; nulo = o da empresa (sales_settings).';
COMMENT ON COLUMN public.sales_contracts.price_tax_mode IS 'R27-A3: o valor combinado já tem CBS e IBS (inclui) ou eles somam na cobrança (sem). Contrato antigo: inclui.';

-- 2. Venda, pedido e orçamento -------------------------------------------------------------------------------------------
-- O guarda da venda (sales_document_guard) já trava as duas colunas no documento travado: só as listadas nele mudam.
ALTER TABLE public.sales_documents
    ADD COLUMN price_tax_mode text DEFAULT 'inclui'::text NOT NULL,
    ADD COLUMN taxes_on_top_cents bigint DEFAULT 0 NOT NULL,
    DROP CONSTRAINT sales_documents_total_check,
    ADD CONSTRAINT sales_documents_total_check CHECK (total = items_total - discount + freight + other_costs + taxes_on_top_cents::numeric * 0.01),
    ADD CONSTRAINT sales_documents_price_tax_mode_check CHECK (price_tax_mode = ANY (ARRAY['inclui'::text, 'sem'::text])),
    ADD CONSTRAINT sales_documents_taxes_on_top_check CHECK (taxes_on_top_cents <= 99999999999999
      AND (taxes_on_top_cents >= 0 OR (taxes_on_top_cents >= -3000 AND kind = 'venda'::text AND origin <> 'pdv'::text)));
GRANT UPDATE (price_tax_mode, taxes_on_top_cents) ON TABLE public.sales_documents TO dz23_app;

COMMENT ON COLUMN public.sales_documents.price_tax_mode IS 'R27-A3: modo do preço gravado no documento. Documento antigo: inclui. Se há tributo separado, quem diz é a composição, não esta coluna.';
COMMENT ON COLUMN public.sales_documents.taxes_on_top_cents IS 'R27-A3: total menos o combinado, em centavos (CBS, IBS, IPI e ICMS-ST cobrados por fora; na NFS-e com imposto dentro, até -3 por item).';

-- 3. Total a pagar da nota -----------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_documents
    ADD COLUMN payable_cents bigint,
    DROP CONSTRAINT fiscal_documents_money_check,
    ADD CONSTRAINT fiscal_documents_money_check CHECK (((document_cents IS NULL) OR (document_cents BETWEEN 0 AND 9007199254740991))
      AND ((payable_cents IS NULL) OR (document_cents IS NOT NULL AND payable_cents BETWEEN document_cents AND 9007199254740991))
      AND ((withheld_cents IS NULL) OR (withheld_cents >= 0 AND (document_cents IS NULL OR withheld_cents <= document_cents)))
      AND ((expected_net_cents IS NULL) OR (expected_net_cents = COALESCE(payable_cents, document_cents) - withheld_cents)));
COMMENT ON COLUMN public.fiscal_documents.payable_cents IS 'R27-A3: o que o cliente paga pela nota, com os tributos por fora (vNFTot). Nulo = igual a document_cents: leia com COALESCE. Não muda depois da reserva.';

-- 4. Composição de preço -------------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_price_compositions (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    origin_kind text NOT NULL,
    origin_id text NOT NULL,
    sales_document_id uuid,
    contract_id uuid,
    contract_billing_id uuid,
    contract_competence text,
    service_order_id uuid,
    pos_sale_id uuid,
    version integer NOT NULL,
    supersedes_id uuid,
    supersedes_version integer GENERATED ALWAYS AS (CASE WHEN version > 1 THEN version - 1 END) STORED,
    correction_reason text,
    mode text NOT NULL,
    fact_date date NOT NULL,
    known_at timestamp with time zone NOT NULL,
    engine_version text NOT NULL,
    rules jsonb NOT NULL,
    input jsonb NOT NULL,
    input_sha256 text NOT NULL,
    composition_hash text NOT NULL,
    line_count integer NOT NULL,
    agreed_cents bigint NOT NULL,
    net_cents bigint NOT NULL,
    cbs_cents bigint NOT NULL,
    ibs_uf_cents bigint NOT NULL,
    ibs_mun_cents bigint NOT NULL,
    ibs_cents bigint GENERATED ALWAYS AS (ibs_uf_cents + ibs_mun_cents) STORED,
    ipi_cents bigint DEFAULT 0 NOT NULL,
    icms_st_cents bigint DEFAULT 0 NOT NULL,
    other_on_top_cents bigint GENERATED ALWAYS AS (ipi_cents + icms_st_cents) STORED,
    payable_cents bigint NOT NULL,
    unadjusted_cents bigint DEFAULT 0 NOT NULL,
    recorded_xid xid8 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_price_compositions_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_price_compositions_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_price_compositions_version_key UNIQUE (tenant_id, company_id, origin_kind, origin_id, version),
    CONSTRAINT fiscal_price_compositions_chain_key UNIQUE (tenant_id, company_id, origin_kind, origin_id, id, version),
    CONSTRAINT fiscal_price_compositions_supersedes_fkey FOREIGN KEY (tenant_id, company_id, origin_kind, origin_id, supersedes_id, supersedes_version)
      REFERENCES public.fiscal_price_compositions (tenant_id, company_id, origin_kind, origin_id, id, version),
    CONSTRAINT fiscal_price_compositions_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_price_compositions_sale_fkey FOREIGN KEY (tenant_id, company_id, sales_document_id)
      REFERENCES public.sales_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_price_compositions_billing_fkey FOREIGN KEY (tenant_id, company_id, contract_id, contract_competence)
      REFERENCES public.sales_contract_billings (tenant_id, company_id, contract_id, competence),
    CONSTRAINT fiscal_price_compositions_service_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id)
      REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT fiscal_price_compositions_pos_sale_fkey FOREIGN KEY (tenant_id, company_id, pos_sale_id)
      REFERENCES public.pos_sales (tenant_id, company_id, id),
    CONSTRAINT fiscal_price_compositions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_price_compositions_origin_kind_check CHECK (origin_kind = ANY (ARRAY['venda'::text, 'contrato_ciclo'::text, 'ordem_servico'::text, 'pdv'::text])),
    -- O id da origem é o mesmo da nota; cada tipo liga só as tabelas dele.
    CONSTRAINT fiscal_price_compositions_origin_check CHECK (CASE origin_kind
      WHEN 'venda'::text THEN sales_document_id IS NOT NULL AND origin_id = sales_document_id::text
        AND pg_catalog.num_nonnulls(contract_id, contract_billing_id, contract_competence, service_order_id, pos_sale_id) = 0
      WHEN 'contrato_ciclo'::text THEN pg_catalog.num_nulls(sales_document_id, contract_id, contract_billing_id, contract_competence) = 0
        AND origin_id = ((contract_id::text || ':'::text) || contract_billing_id::text) AND pg_catalog.num_nonnulls(service_order_id, pos_sale_id) = 0
      WHEN 'ordem_servico'::text THEN pg_catalog.num_nulls(sales_document_id, service_order_id) = 0 AND origin_id = service_order_id::text
        AND pg_catalog.num_nonnulls(contract_id, contract_billing_id, contract_competence, pos_sale_id) = 0
      WHEN 'pdv'::text THEN pos_sale_id IS NOT NULL AND origin_id = pos_sale_id::text
        AND pg_catalog.num_nonnulls(sales_document_id, contract_id, contract_billing_id, contract_competence, service_order_id) = 0
      ELSE false END),
    CONSTRAINT fiscal_price_compositions_version_check CHECK (version BETWEEN 1 AND 10000 AND (version = 1) = (supersedes_id IS NULL) AND (version = 1) = (correction_reason IS NULL)
      AND (correction_reason IS NULL OR (pg_catalog.btrim(correction_reason) <> ''::text AND pg_catalog.char_length(correction_reason) <= 500))),
    CONSTRAINT fiscal_price_compositions_mode_check CHECK (mode = ANY (ARRAY['inclui'::text, 'sem'::text])),
    CONSTRAINT fiscal_price_compositions_engine_check CHECK (engine_version ~ '^fiscal-engine:v[1-9][0-9]{0,3}$'::text),
    CONSTRAINT fiscal_price_compositions_rules_check CHECK (CASE WHEN pg_catalog.jsonb_typeof(rules) = 'array'::text
      THEN pg_catalog.jsonb_array_length(rules) BETWEEN 1 AND 5000 AND pg_catalog.octet_length(rules::text) <= 1048576
        AND NOT pg_catalog.jsonb_path_exists(rules, '$[*] ? (!(@.id.type() == "string" && @.version.type() == "number"))'::jsonpath)
      ELSE false END),
    CONSTRAINT fiscal_price_compositions_input_check CHECK (pg_catalog.jsonb_typeof(input) = 'object'::text AND pg_catalog.octet_length(input::text) <= 4194304),
    CONSTRAINT fiscal_price_compositions_hash_check CHECK (input_sha256 ~ '^[0-9a-f]{64}$'::text AND composition_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fiscal_price_compositions_line_count_check CHECK (line_count BETWEEN 1 AND 1000),
    CONSTRAINT fiscal_price_compositions_amounts_check CHECK (LEAST(agreed_cents, net_cents, cbs_cents, ibs_uf_cents, ibs_mun_cents, ipi_cents, icms_st_cents, payable_cents, unadjusted_cents) >= 0
      AND GREATEST(agreed_cents, net_cents, cbs_cents, ibs_uf_cents, ibs_mun_cents, ipi_cents, icms_st_cents, payable_cents) <= 9007199254740991 AND unadjusted_cents <= 3 * line_count),
    CONSTRAINT fiscal_price_compositions_payable_check CHECK (payable_cents = net_cents + cbs_cents + ibs_uf_cents + ibs_mun_cents + ipi_cents + icms_st_cents),
    CONSTRAINT fiscal_price_compositions_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fiscal_price_composition_lines (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    composition_id uuid NOT NULL,
    line_index integer NOT NULL,
    item_id text NOT NULL,
    document_model text NOT NULL,
    agreed_cents bigint NOT NULL,
    product_cents bigint NOT NULL,
    discount_cents bigint NOT NULL,
    freight_cents bigint NOT NULL,
    insurance_cents bigint NOT NULL,
    other_cents bigint NOT NULL,
    net_cents bigint NOT NULL,
    cbs_cents bigint NOT NULL,
    ibs_uf_cents bigint NOT NULL,
    ibs_mun_cents bigint NOT NULL,
    ibs_cents bigint GENERATED ALWAYS AS (ibs_uf_cents + ibs_mun_cents) STORED,
    ipi_cents bigint DEFAULT 0 NOT NULL,
    icms_st_cents bigint DEFAULT 0 NOT NULL,
    other_on_top_cents bigint GENERATED ALWAYS AS (ipi_cents + icms_st_cents) STORED,
    payable_cents bigint NOT NULL,
    unadjusted_cents bigint DEFAULT 0 NOT NULL,
    adjusted text[] DEFAULT ARRAY[]::text[] NOT NULL,
    CONSTRAINT fiscal_price_composition_lines_pkey PRIMARY KEY (tenant_id, company_id, composition_id, line_index),
    CONSTRAINT fiscal_price_composition_lines_item_key UNIQUE (tenant_id, company_id, composition_id, item_id),
    CONSTRAINT fiscal_price_composition_lines_composition_fkey FOREIGN KEY (tenant_id, company_id, composition_id)
      REFERENCES public.fiscal_price_compositions (tenant_id, company_id, id),
    CONSTRAINT fiscal_price_composition_lines_item_check CHECK (pg_catalog.btrim(item_id) <> ''::text AND pg_catalog.char_length(item_id) <= 60),
    CONSTRAINT fiscal_price_composition_lines_model_check CHECK (document_model = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text, 'nfse_nacional'::text])),
    CONSTRAINT fiscal_price_composition_lines_amounts_check CHECK (line_index >= 0
      AND LEAST(agreed_cents, product_cents, discount_cents, freight_cents, insurance_cents, other_cents, net_cents, cbs_cents, ibs_uf_cents, ibs_mun_cents, ipi_cents, icms_st_cents, payable_cents, unadjusted_cents) >= 0
      AND GREATEST(agreed_cents, product_cents, discount_cents, freight_cents, insurance_cents, other_cents, net_cents, cbs_cents, ibs_uf_cents, ibs_mun_cents, ipi_cents, icms_st_cents, payable_cents) <= 9007199254740991),
    CONSTRAINT fiscal_price_composition_lines_parts_check CHECK (net_cents = product_cents - discount_cents + freight_cents + insurance_cents + other_cents),
    CONSTRAINT fiscal_price_composition_lines_payable_check CHECK (payable_cents = net_cents + cbs_cents + ibs_uf_cents + ibs_mun_cents + ipi_cents + icms_st_cents),
    -- R-27-04: na NF-e e na NFC-e o centavo que falta vai para o tributo; na NFS-e fica de fora, até 3 por item.
    CONSTRAINT fiscal_price_composition_lines_residue_check CHECK (adjusted <@ ARRAY['cbs'::text, 'ibs_uf'::text, 'ibs_mun'::text] AND pg_catalog.cardinality(adjusted) <= 3
      AND CASE WHEN document_model = ANY (ARRAY['nfe'::text, 'nfce'::text]) THEN unadjusted_cents = 0 ELSE pg_catalog.cardinality(adjusted) = 0 AND unadjusted_cents <= 3 END)
);

COMMENT ON TABLE public.fiscal_price_compositions IS
  'R27-A3: composição de preço por origem (venda, ciclo do contrato, OS, caixa), SÓ INSERÇÃO e com versões; vale a última. Cliente paga = líquido + CBS + IBS + IPI + ICMS-ST. Sem linha = fato sem tributo por fora (2026, guia única, MEI).';
COMMENT ON TABLE public.fiscal_price_composition_lines IS 'R27-A3: linhas da composição de preço, gravadas junto com ela. A soma é conferida na confirmação da transação.';
COMMENT ON COLUMN public.fiscal_price_compositions.input IS 'R27-A3: o que entrou na conta (rascunho fiscal), sem nome, documento nem contato de pessoa.';
COMMENT ON COLUMN public.fiscal_price_compositions.recorded_xid IS 'R27-A3: transação que gravou; só ela pode inserir as linhas.';

-- Relatório por período: os valores estão no índice; a versão trocada sai pelo segundo (só existe linha nele quando houve correção).
CREATE INDEX fiscal_price_compositions_period_idx ON public.fiscal_price_compositions USING btree (tenant_id, company_id, fact_date)
  INCLUDE (id, net_cents, cbs_cents, ibs_cents, other_on_top_cents, payable_cents);
CREATE UNIQUE INDEX fiscal_price_compositions_supersedes_key ON public.fiscal_price_compositions USING btree (tenant_id, company_id, supersedes_id) WHERE (supersedes_id IS NOT NULL);
CREATE INDEX fiscal_price_compositions_sale_idx ON public.fiscal_price_compositions USING btree (tenant_id, company_id, sales_document_id) WHERE (sales_document_id IS NOT NULL);

-- 5. Gatilhos ------------------------------------------------------------------------------------------------------------
-- SECURITY INVOKER: leem só a empresa da transação (RLS). Não achar a linha é recusa, nunca passagem.
CREATE FUNCTION dz23_private.price_composition_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
BEGIN
  NEW.recorded_xid := pg_current_xact_id();
  NEW.created_at := now();
  RETURN NEW;
END;
$stamp$;

-- Linha só entra na transação da composição e dentro da quantidade declarada: depois de completa, não cabe mais nenhuma.
CREATE FUNCTION dz23_private.price_composition_line_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  PERFORM 1 FROM public.fiscal_price_compositions AS c
    WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND c.id = NEW.composition_id
      AND c.recorded_xid = pg_current_xact_id() AND NEW.line_index < c.line_count;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRICE_COMPOSITION_LINE_NOT_ALLOWED' USING ERRCODE = '42501',
      DETAIL = 'As linhas entram junto com a composição, na mesma transação e na quantidade declarada. Correção é outra versão.';
  END IF;
  RETURN NEW;
END;
$guard$;

CREATE FUNCTION dz23_private.price_composition_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $check$
DECLARE
  v_sum record;
BEGIN
  SELECT count(*) AS lines, sum(l.agreed_cents) AS agreed, sum(l.net_cents) AS net, sum(l.cbs_cents) AS cbs, sum(l.ibs_uf_cents) AS ibs_uf, sum(l.ibs_mun_cents) AS ibs_mun,
         sum(l.ipi_cents) AS ipi, sum(l.icms_st_cents) AS icms_st, sum(l.payable_cents) AS payable, sum(l.unadjusted_cents) AS unadjusted,
         -- Com o imposto por cima, o combinado é o líquido; com ele dentro, o cliente paga o combinado (menos o centavo da NFS-e) mais IPI e ICMS-ST.
         bool_and(CASE NEW.mode WHEN 'sem' THEN l.net_cents = l.agreed_cents AND l.unadjusted_cents = 0 AND cardinality(l.adjusted) = 0
                                ELSE l.payable_cents = l.agreed_cents - l.unadjusted_cents + l.ipi_cents + l.icms_st_cents END) AS mode_ok
    INTO v_sum
    FROM public.fiscal_price_composition_lines AS l
   WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.composition_id = NEW.id;
  IF v_sum.lines <> NEW.line_count
     OR (v_sum.agreed, v_sum.net, v_sum.cbs, v_sum.ibs_uf, v_sum.ibs_mun, v_sum.ipi, v_sum.icms_st, v_sum.payable, v_sum.unadjusted)
        IS DISTINCT FROM (NEW.agreed_cents::numeric, NEW.net_cents::numeric, NEW.cbs_cents::numeric, NEW.ibs_uf_cents::numeric, NEW.ibs_mun_cents::numeric,
                          NEW.ipi_cents::numeric, NEW.icms_st_cents::numeric, NEW.payable_cents::numeric, NEW.unadjusted_cents::numeric) THEN
    RAISE EXCEPTION 'PRICE_COMPOSITION_TOTALS_MISMATCH' USING ERRCODE = '23514',
      DETAIL = format('Composição %s: %s de %s linhas; as linhas somam %s e o total diz %s centavos.', NEW.id, v_sum.lines, NEW.line_count, v_sum.payable, NEW.payable_cents);
  END IF;
  IF v_sum.mode_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'PRICE_COMPOSITION_MODE_MISMATCH' USING ERRCODE = '23514',
      DETAIL = format('Composição %s: há linha em que o valor pago não bate com o combinado no modo "%s".', NEW.id, NEW.mode);
  END IF;

  -- A conta tem de ser a da operação: o total cobrado é o que o cliente paga, e a origem é onde a venda nasceu.
  IF NEW.origin_kind = 'pdv' THEN
    PERFORM 1 FROM public.pos_sales AS p WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.pos_sale_id AND p.total_cents = NEW.payable_cents;
  ELSE
    PERFORM 1 FROM public.sales_documents AS d
      WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.sales_document_id AND d.kind = 'venda' AND d.status = 'confirmada'
        AND d.total * 100 = NEW.payable_cents AND d.taxes_on_top_cents = NEW.payable_cents - NEW.agreed_cents
        AND CASE NEW.origin_kind
              WHEN 'venda' THEN NOT (d.origin = ANY (ARRAY['contrato', 'ordem_servico', 'pdv']))
              WHEN 'ordem_servico' THEN d.service_order_id = NEW.service_order_id
              ELSE d.origin = 'contrato' AND EXISTS (SELECT 1 FROM public.sales_contract_billings AS b
                     WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id AND b.id = NEW.contract_billing_id AND b.contract_id = NEW.contract_id
                       AND b.competence = NEW.contract_competence AND b.sales_document_id = d.id)
            END;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRICE_COMPOSITION_ORIGIN_MISMATCH' USING ERRCODE = '23514',
      DETAIL = format('Composição %s (%s): a operação não está confirmada com este total, ou a venda nasceu em outra origem (contrato, OS ou caixa).', NEW.id, NEW.origin_kind);
  END IF;
  RETURN NULL;
END;
$check$;

-- Venda confirmada com tributo por fora (ou centavo a menos na NFS-e) só existe com a composição vigente que explica a diferença.
CREATE FUNCTION dz23_private.sales_taxes_on_top_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $check$
DECLARE
  v_payable bigint;
  v_agreed bigint;
BEGIN
  SELECT c.payable_cents, c.agreed_cents INTO v_payable, v_agreed
    FROM public.fiscal_price_compositions AS c
   WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id
     AND CASE WHEN NEW.origin = 'pdv'
              -- A venda espelho do caixa guarda de qual venda veio ({"pdvSaleId": ...}); a composição é da venda do caixa.
              THEN c.origin_kind = 'pdv' AND c.origin_id = lower(substring(NEW.internal_notes FROM '"pdvSaleId"\s*:\s*"([0-9a-fA-F-]{36})"'))
              ELSE c.sales_document_id = NEW.id END
   ORDER BY c.version DESC LIMIT 1;
  IF v_payable IS NULL OR v_payable <> NEW.total * 100 OR v_payable - v_agreed <> NEW.taxes_on_top_cents THEN
    RAISE EXCEPTION 'SALES_TAXES_ON_TOP_WITHOUT_COMPOSITION' USING ERRCODE = '23514',
      DETAIL = format('Venda %s: %s centavos por fora sem a composição de preço que os explique.', NEW.id, NEW.taxes_on_top_cents);
  END IF;
  RETURN NULL;
END;
$check$;

ALTER FUNCTION dz23_private.price_composition_stamp() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.price_composition_line_guard() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.price_composition_check() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.sales_taxes_on_top_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.price_composition_stamp() FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.price_composition_line_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.price_composition_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.sales_taxes_on_top_check() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_price_compositions_stamp BEFORE INSERT ON public.fiscal_price_compositions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.price_composition_stamp();
CREATE CONSTRAINT TRIGGER trg_fiscal_price_compositions_check AFTER INSERT ON public.fiscal_price_compositions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.price_composition_check();
CREATE TRIGGER trg_fiscal_price_compositions_append_only BEFORE UPDATE OR DELETE ON public.fiscal_price_compositions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_price_compositions_no_truncate BEFORE TRUNCATE ON public.fiscal_price_compositions
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_price_composition_lines_guard BEFORE INSERT ON public.fiscal_price_composition_lines
  FOR EACH ROW EXECUTE FUNCTION dz23_private.price_composition_line_guard();
CREATE TRIGGER trg_fiscal_price_composition_lines_append_only BEFORE UPDATE OR DELETE ON public.fiscal_price_composition_lines
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_price_composition_lines_no_truncate BEFORE TRUNCATE ON public.fiscal_price_composition_lines
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE CONSTRAINT TRIGGER trg_sales_documents_taxes_on_top AFTER INSERT OR UPDATE ON public.sales_documents
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.taxes_on_top_cents <> 0 AND NEW.kind = 'venda'::text AND NEW.status = 'confirmada'::text)
  EXECUTE FUNCTION dz23_private.sales_taxes_on_top_check();

-- 6. RLS e privilégio mínimo ---------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_price_compositions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_price_compositions FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_price_compositions_app_select ON public.fiscal_price_compositions FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_price_compositions_app_insert ON public.fiscal_price_compositions FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_price_compositions_migrator ON public.fiscal_price_compositions TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_price_composition_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_price_composition_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_price_composition_lines_app_select ON public.fiscal_price_composition_lines FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_price_composition_lines_app_insert ON public.fiscal_price_composition_lines FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_price_composition_lines_migrator ON public.fiscal_price_composition_lines TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes de dar o mínimo.
REVOKE ALL ON TABLE public.fiscal_price_compositions FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_price_compositions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_price_compositions TO dz23_app;
REVOKE ALL ON TABLE public.fiscal_price_composition_lines FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_price_composition_lines FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_price_composition_lines TO dz23_app;

-- 7. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar -----------------------------------------------------
DO $r27a3_check$
DECLARE
  v_migrator oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator');
  v_name text;
  v_table pg_catalog.regclass;
  v_role text;
  v_privilege text;
  v_pair text[];
  v_function pg_catalog.regprocedure;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['fiscal_price_compositions', 'fiscal_price_composition_lines'] LOOP
    v_table := ('public.' || v_name)::pg_catalog.regclass;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%', 'RLS ENABLE + FORCE em ' || v_name;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = v_table) <> 3
       OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = v_table
              AND polname = ANY (ARRAY[v_name || '_app_insert', v_name || '_app_select', v_name || '_migrator'])) <> 3 THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%', 'políticas de ' || v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF (pg_catalog.has_table_privilege(v_role, v_table, v_privilege)
            OR (v_privilege = ANY (ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AND pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege)))
           IS DISTINCT FROM (v_role = 'dz23_app' AND v_privilege = ANY (ARRAY['SELECT', 'INSERT'])) THEN
          RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%', pg_catalog.format('privilégio %s de %s em %s', v_privilege, v_role, v_name);
        END IF;
      END LOOP;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c, pg_catalog.aclexplode(c.relacl) AS acl WHERE c.oid = v_table AND acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%', 'PUBLIC em ' || v_name;
    END IF;
  END LOOP;

  FOREACH v_pair SLICE 1 IN ARRAY ARRAY[
    ['fiscal_price_compositions', 'trg_fiscal_price_compositions_stamp', 'price_composition_stamp'],
    ['fiscal_price_compositions', 'trg_fiscal_price_compositions_check', 'price_composition_check'],
    ['fiscal_price_compositions', 'trg_fiscal_price_compositions_append_only', 'f4_fiscal_reject_mutation'],
    ['fiscal_price_compositions', 'trg_fiscal_price_compositions_no_truncate', 'f4_fiscal_reject_mutation'],
    ['fiscal_price_composition_lines', 'trg_fiscal_price_composition_lines_guard', 'price_composition_line_guard'],
    ['fiscal_price_composition_lines', 'trg_fiscal_price_composition_lines_append_only', 'f4_fiscal_reject_mutation'],
    ['fiscal_price_composition_lines', 'trg_fiscal_price_composition_lines_no_truncate', 'f4_fiscal_reject_mutation'],
    ['sales_documents', 'trg_sales_documents_taxes_on_top', 'sales_taxes_on_top_check'],
    ['sales_documents', 'trg_sales_documents_guard', 'sales_document_guard'],
    ['sales_documents', 'trg_sales_documents_reconcile', 'sales_document_reconcile']] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = ('public.' || v_pair[1])::pg_catalog.regclass AND t.tgname = v_pair[2] AND NOT t.tgisinternal AND t.tgenabled = 'O'
                      AND t.tgfoid = ('dz23_private.' || v_pair[3] || '()')::pg_catalog.regprocedure) THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%', 'gatilho ' || v_pair[2];
    END IF;
  END LOOP;

  FOREACH v_pair SLICE 1 IN ARRAY ARRAY[
    ['sales_settings', 'sales_settings_price_tax_mode_check', 'price_tax_mode'],
    ['sales_settings', 'sales_settings_commission_tax_base_check', 'commission_tax_base'],
    ['price_lists', 'price_lists_price_tax_mode_check', 'price_tax_mode'],
    ['sales_contracts', 'sales_contracts_price_tax_mode_check', 'price_tax_mode'],
    ['sales_documents', 'sales_documents_price_tax_mode_check', 'price_tax_mode'],
    ['sales_documents', 'sales_documents_total_check', 'taxes_on_top_cents'],
    ['sales_documents', 'sales_documents_taxes_on_top_check', 'taxes_on_top_cents'],
    ['fiscal_documents', 'fiscal_documents_money_check', 'payable_cents'],
    ['fiscal_price_compositions', 'fiscal_price_compositions_payable_check', 'payable_cents'],
    ['fiscal_price_composition_lines', 'fiscal_price_composition_lines_payable_check', 'payable_cents']] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c WHERE c.conrelid = ('public.' || v_pair[1])::pg_catalog.regclass AND c.conname = v_pair[2]
                      AND c.contype = 'c' AND c.convalidated AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(c.oid), v_pair[3]) > 0) THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%', 'restrição ' || v_pair[2];
    END IF;
  END LOOP;

  FOREACH v_pair SLICE 1 IN ARRAY ARRAY[
    ['sales_settings', 'price_tax_mode'], ['sales_settings', 'commission_tax_base'], ['price_lists', 'price_tax_mode'], ['sales_contracts', 'price_tax_mode'],
    ['sales_documents', 'price_tax_mode'], ['sales_documents', 'taxes_on_top_cents']] LOOP
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || v_pair[1], v_pair[2], 'SELECT')
       OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || v_pair[1], v_pair[2], 'INSERT')
       OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || v_pair[1], v_pair[2], 'UPDATE')
       OR pg_catalog.has_table_privilege('dz23_app', 'public.' || v_pair[1], 'UPDATE')
       OR pg_catalog.has_table_privilege('dz23_app', 'public.' || v_pair[1], 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%', pg_catalog.format('privilégio de dz23_app em %s.%s', v_pair[1], v_pair[2]);
    END IF;
  END LOOP;

  FOREACH v_function IN ARRAY ARRAY['dz23_private.price_composition_stamp()', 'dz23_private.price_composition_line_guard()', 'dz23_private.price_composition_check()',
                                    'dz23_private.sales_taxes_on_top_check()']::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
                      AND p.proconfig = ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
                      AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner)) THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%', 'função ' || v_function::text;
    END IF;
  END LOOP;
END
$r27a3_check$;

SET LOCAL search_path TO DEFAULT;
