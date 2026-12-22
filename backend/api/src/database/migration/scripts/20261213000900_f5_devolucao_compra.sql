-- F5-C5: devolução de compra (mercadoria que volta ao fornecedor) pelo custo da entrada, com abatimento no título.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 2 tabelas, 2 funções de gatilho, gatilhos e
-- índices; não altera tabela existente nem apaga dado.
--
-- Tabelas:
--   purchase_returns       a devolução de UM recebimento confirmado. Nasce 'registrando' (T1 da ADR-0007 §2.9: a inserção é a
--                          reivindicação da chave de envio, que serializa duas confirmações com a mesma chave) e passa UMA vez
--                          a 'confirmada' na mesma transação, com os totais (Σ das linhas), o efeito financeiro (abatimento na
--                          parcela em aberto da conta do recebimento e/ou crédito do fornecedor) e a pendência fiscal (a NF-e
--                          de devolução de compra chega em fase futura). Depois de confirmada não muda nem some.
--   purchase_return_lines  as linhas: a linha do recebimento de origem, a quantidade (unidade do estoque), o movimento
--                          'purchase_return' do razão (o gatilho confere que é DESTA linha, com a quantidade e o valor
--                          efetivo), o valor efetivo e a diferença de custo (desejado − efetivo, com sinal; fica FORA do razão,
--                          ADR-0007 §2.5 (3)). Só inserção.
--
-- Proteções:
--   1. RLS ligado e forçado nas 2 tabelas; políticas <tabela>_app_* pela empresa da transação (dz23.tenant_id/
--      dz23.company_id; sem escopo, nada) e <tabela>_migrator.
--   2. FK COMPOSTAS (tenant_id, company_id, <ref>_id): recebimento e linha do recebimento (F5-C2), pessoa (fornecedor),
--      depósito e unidade, catálogo, lote com o produto (F5-B1) e títulos (F3: a conta do recebimento e o crédito do
--      fornecedor). O movimento do razão é conferido pelo gatilho (o razão é só inserção; sem FK, como na F5-C2).
--   3. Privilégio mínimo: dz23_app com SELECT e INSERT; UPDATE só nas colunas que a confirmação grava em purchase_returns;
--      nenhum DELETE/TRUNCATE/REFERENCES/TRIGGER.
--   4. Regras no banco (valem até para o dono, exceto o migrador): a devolução nasce 'registrando', sem totais e sem efeito
--      financeiro, de um recebimento CONFIRMADO, com o fornecedor, o depósito, a unidade e a conta a pagar do recebimento;
--      chaves imutáveis; só a transição registrando → confirmada (uma vez), com ao menos uma linha, totais iguais à soma das
--      linhas e o financeiro fechando o valor; confirmada não muda; nada se apaga. Linha só entra com a devolução
--      'registrando', da linha de um recebimento DESTA devolução, sem passar do que entrou (Σ devolvido ≤ quantidade do
--      estoque da linha do recebimento) e com o movimento do razão desta linha.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e o dono de TODA
-- função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER em tabelas novas e vazias. Reversão manual:
-- scripts/down/20261213000900_f5_devolucao_compra.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5c5_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.purchase_receipts') IS NULL
     OR pg_catalog.to_regclass('public.purchase_receipt_lines') IS NULL
     OR pg_catalog.to_regclass('public.inventory_stock_movements') IS NULL
     OR pg_catalog.to_regclass('public.inventory_lots') IS NULL
     OR pg_catalog.to_regclass('public.inventory_locations') IS NULL
     OR pg_catalog.to_regclass('public.fin_documents') IS NULL
     OR pg_catalog.to_regclass('public.fin_documents_purchase_receipt_payable_key') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_DEPENDENCY_MISSING:%', 'recebimentos (F5-C2, 20261213000500), razão v2 (F5-B1), títulos (F3) e conta a pagar da compra (F5-C4, 20261213000800)'
      USING HINT = 'As migrações até a 20261213000870 precisam estar aplicadas.';
  END IF;
END
$f5c5_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.purchase_returns (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    receipt_id uuid NOT NULL,
    supplier_party_id uuid NOT NULL,
    location_id uuid NOT NULL,
    business_unit_id uuid,
    status text DEFAULT 'registrando'::text NOT NULL,
    reason text,
    value_cents bigint DEFAULT 0 NOT NULL,
    cost_difference_cents bigint DEFAULT 0 NOT NULL,
    payable_document_id uuid,
    finance_outcome text,
    abated_cents bigint DEFAULT 0 NOT NULL,
    supplier_credit_cents bigint DEFAULT 0 NOT NULL,
    credit_document_id uuid,
    fiscal_note_status text DEFAULT 'pendente_fase_futura'::text NOT NULL,
    idempotency_key text NOT NULL,
    request_fingerprint text NOT NULL,
    confirmed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_returns_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_returns_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_returns_receipt_fkey FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id),
    CONSTRAINT purchase_returns_supplier_fkey FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT purchase_returns_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id),
    CONSTRAINT purchase_returns_business_unit_fkey FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id),
    CONSTRAINT purchase_returns_payable_fkey FOREIGN KEY (tenant_id, company_id, payable_document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT purchase_returns_credit_fkey FOREIGN KEY (tenant_id, company_id, credit_document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT purchase_returns_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_returns_status_check CHECK (status = ANY (ARRAY['registrando'::text, 'confirmada'::text])),
    CONSTRAINT purchase_returns_finance_outcome_check CHECK (finance_outcome IS NULL
      OR finance_outcome = ANY (ARRAY['abatimento'::text, 'credito_fornecedor'::text, 'misto'::text, 'sem_valor'::text, 'sem_financeiro'::text])),
    CONSTRAINT purchase_returns_fiscal_note_check CHECK (fiscal_note_status = ANY (ARRAY['pendente_fase_futura'::text])),
    CONSTRAINT purchase_returns_money_check CHECK (value_cents >= 0 AND value_cents <= 9007199254740991 AND abated_cents >= 0 AND supplier_credit_cents >= 0
      AND abated_cents <= 9007199254740991 AND supplier_credit_cents <= 9007199254740991
      AND cost_difference_cents >= '-9007199254740991'::bigint AND cost_difference_cents <= 9007199254740991),
    -- Confirmada: data, efeito financeiro e o financeiro fechando o valor (sem porta financeira: nada lançado).
    CONSTRAINT purchase_returns_confirm_check CHECK ((status = 'confirmada'::text) = (confirmed_at IS NOT NULL AND finance_outcome IS NOT NULL)),
    CONSTRAINT purchase_returns_finance_check CHECK (finance_outcome IS NULL
      OR (finance_outcome = 'sem_financeiro'::text AND abated_cents = 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL)
      OR (finance_outcome = 'sem_valor'::text AND value_cents = 0 AND abated_cents = 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL)
      OR (finance_outcome = 'abatimento'::text AND abated_cents > 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL AND abated_cents = value_cents)
      OR (finance_outcome = 'credito_fornecedor'::text AND abated_cents = 0 AND supplier_credit_cents > 0 AND credit_document_id IS NOT NULL AND supplier_credit_cents = value_cents)
      OR (finance_outcome = 'misto'::text AND abated_cents > 0 AND supplier_credit_cents > 0 AND credit_document_id IS NOT NULL
          AND abated_cents + supplier_credit_cents = value_cents)),
    CONSTRAINT purchase_returns_idempotency_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128 AND request_fingerprint ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT purchase_returns_text_check CHECK (reason IS NULL OR (pg_catalog.char_length(reason) BETWEEN 1 AND 500 AND pg_catalog.btrim(reason) <> '')),
    CONSTRAINT purchase_returns_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.purchase_returns IS
  'F5-C5: devolução de compra de um recebimento confirmado (registrando → confirmada na mesma transação); pelo custo da entrada, com abatimento no título ou crédito do fornecedor. Não muda depois de confirmada.';
COMMENT ON COLUMN public.purchase_returns.cost_difference_cents IS
  'F5-C5: Σ (valor desejado pelo custo da entrada − valor efetivo que saiu do estoque), com sinal (ADR-0007 §2.5 (3)). Fica fora do razão de estoque.';
COMMENT ON COLUMN public.purchase_returns.fiscal_note_status IS
  'F5-C5: a NF-e de devolução de compra ainda não existe no emissor (F4 sem a origem devolucao_compra): a devolução registra a pendência.';

CREATE TABLE public.purchase_return_lines (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    return_id uuid NOT NULL,
    line_no integer NOT NULL,
    receipt_line_id uuid NOT NULL,
    product_id uuid NOT NULL,
    lot_id uuid,
    qty numeric(15,3) NOT NULL,
    stock_movement_id uuid NOT NULL,
    value_cents bigint NOT NULL,
    cost_difference_cents bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_return_lines_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_return_lines_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_return_lines_line_key UNIQUE (tenant_id, company_id, return_id, line_no),
    -- Idempotência da linha: uma linha do recebimento aparece uma vez por devolução.
    CONSTRAINT purchase_return_lines_receipt_line_key UNIQUE (tenant_id, company_id, return_id, receipt_line_id),
    CONSTRAINT purchase_return_lines_return_fkey FOREIGN KEY (tenant_id, company_id, return_id) REFERENCES public.purchase_returns(tenant_id, company_id, id),
    CONSTRAINT purchase_return_lines_receipt_line_fkey FOREIGN KEY (tenant_id, company_id, receipt_line_id) REFERENCES public.purchase_receipt_lines(tenant_id, company_id, id),
    CONSTRAINT purchase_return_lines_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT purchase_return_lines_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id) REFERENCES public.inventory_lots(tenant_id, company_id, id, product_id),
    CONSTRAINT purchase_return_lines_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_return_lines_line_check CHECK (line_no BETWEEN 1 AND 500),
    CONSTRAINT purchase_return_lines_qty_check CHECK (qty > (0)::numeric),
    CONSTRAINT purchase_return_lines_money_check CHECK (value_cents >= 0 AND value_cents <= 9007199254740991
      AND cost_difference_cents >= '-9007199254740991'::bigint AND cost_difference_cents <= 9007199254740991),
    CONSTRAINT purchase_return_lines_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.purchase_return_lines IS
  'F5-C5: linhas da devolução de compra — linha do recebimento, quantidade, movimento purchase_return do razão, valor efetivo e diferença de custo (com sinal). Só inserção.';

-- A chave de envio é DE QUEM ENVIA (empresa, autor, chave).
CREATE UNIQUE INDEX purchase_returns_idempotency_key ON public.purchase_returns USING btree (tenant_id, company_id, created_by, idempotency_key);
-- Um movimento do razão liga a uma linha de devolução só.
CREATE UNIQUE INDEX purchase_return_lines_movement_key ON public.purchase_return_lines USING btree (tenant_id, company_id, stock_movement_id);
CREATE INDEX purchase_returns_scope_created_idx ON public.purchase_returns USING btree (tenant_id, company_id, created_at, id);
CREATE INDEX purchase_returns_scope_receipt_idx ON public.purchase_returns USING btree (tenant_id, company_id, receipt_id);
CREATE INDEX purchase_returns_scope_supplier_idx ON public.purchase_returns USING btree (tenant_id, company_id, supplier_party_id);
CREATE INDEX purchase_returns_scope_location_idx ON public.purchase_returns USING btree (tenant_id, company_id, location_id);
CREATE INDEX purchase_returns_scope_business_unit_idx ON public.purchase_returns USING btree (tenant_id, company_id, business_unit_id) WHERE (business_unit_id IS NOT NULL);
CREATE INDEX purchase_returns_scope_payable_idx ON public.purchase_returns USING btree (tenant_id, company_id, payable_document_id) WHERE (payable_document_id IS NOT NULL);
CREATE INDEX purchase_returns_scope_credit_idx ON public.purchase_returns USING btree (tenant_id, company_id, credit_document_id) WHERE (credit_document_id IS NOT NULL);
CREATE INDEX purchase_return_lines_scope_receipt_line_idx ON public.purchase_return_lines USING btree (tenant_id, company_id, receipt_line_id);
CREATE INDEX purchase_return_lines_scope_product_idx ON public.purchase_return_lines USING btree (tenant_id, company_id, product_id);
CREATE INDEX purchase_return_lines_scope_lot_idx ON public.purchase_return_lines USING btree (tenant_id, company_id, lot_id, product_id) WHERE (lot_id IS NOT NULL);

-- 2. Gatilhos -----------------------------------------------------------------------------------------

-- Devolução: nasce 'registrando' de um recebimento CONFIRMADO, com fornecedor, depósito, unidade e conta a pagar do
-- recebimento, sem totais e sem efeito financeiro; só passa UMA vez a 'confirmada', com linhas, totais iguais à soma das
-- linhas (o financeiro fechando o valor é CHECK da tabela); confirmada não muda; nada se apaga. SECURITY INVOKER: com RLS,
-- o app só enxerga o recebimento e as linhas da empresa da transação. O migrador (manutenção) pode gravar fora da ordem.
CREATE FUNCTION dz23_private.purchase_return_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_receipt record;
  v_lines bigint;
  v_value numeric;
  v_difference numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF CURRENT_USER = 'dz23_migrator' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'PURCHASE_RETURN_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_RETURN_APPEND_ONLY',
      DETAIL = 'A devolução de compra não se apaga: ela é a origem da saída do estoque e do efeito no título.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF CURRENT_USER = 'dz23_migrator' THEN
      RETURN NEW;
    END IF;
    IF NEW.status <> 'registrando' OR NEW.value_cents <> 0 OR NEW.cost_difference_cents <> 0 OR NEW.finance_outcome IS NOT NULL OR NEW.abated_cents <> 0
       OR NEW.supplier_credit_cents <> 0 OR NEW.credit_document_id IS NOT NULL OR NEW.confirmed_at IS NOT NULL THEN
      RAISE EXCEPTION 'PURCHASE_RETURN_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_TRANSITION_INVALID',
        DETAIL = 'Toda devolução nasce registrando, sem totais e sem efeito financeiro; a confirmação grava os dois.';
    END IF;
    SELECT receipt.status, receipt.supplier_party_id, receipt.location_id, receipt.business_unit_id, receipt.payable_document_id INTO v_receipt
      FROM public.purchase_receipts AS receipt
     WHERE receipt.tenant_id = NEW.tenant_id AND receipt.company_id = NEW.company_id AND receipt.id = NEW.receipt_id;
    IF FOUND AND v_receipt.status IS DISTINCT FROM 'confirmado' THEN
      RAISE EXCEPTION 'PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED',
        DETAIL = 'Só se devolve mercadoria de um recebimento confirmado.';
    END IF;
    IF FOUND AND (v_receipt.supplier_party_id IS DISTINCT FROM NEW.supplier_party_id OR v_receipt.location_id IS DISTINCT FROM NEW.location_id
       OR v_receipt.business_unit_id IS DISTINCT FROM NEW.business_unit_id OR v_receipt.payable_document_id IS DISTINCT FROM NEW.payable_document_id) THEN
      RAISE EXCEPTION 'PURCHASE_RETURN_RECEIPT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_RECEIPT_MISMATCH',
        DETAIL = 'Fornecedor, depósito, unidade e conta a pagar da devolução são os do recebimento.';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.receipt_id IS DISTINCT FROM OLD.receipt_id OR NEW.supplier_party_id IS DISTINCT FROM OLD.supplier_party_id
     OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.payable_document_id IS DISTINCT FROM OLD.payable_document_id OR NEW.fiscal_note_status IS DISTINCT FROM OLD.fiscal_note_status
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_RETURN_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, recebimento, fornecedor, depósito, unidade, motivo, conta, chave e criação de uma devolução não mudam.';
  END IF;
  IF CURRENT_USER = 'dz23_migrator' THEN
    RETURN NEW;
  END IF;
  IF OLD.status <> 'registrando' OR NEW.status <> 'confirmada' THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_CLOSED',
      DETAIL = 'A devolução confirmada não muda; a única alteração é a confirmação, uma vez, na transação que a registrou.';
  END IF;
  SELECT pg_catalog.count(*), COALESCE(pg_catalog.sum(line.value_cents), 0), COALESCE(pg_catalog.sum(line.cost_difference_cents), 0)
    INTO v_lines, v_value, v_difference
    FROM public.purchase_return_lines AS line
   WHERE line.tenant_id = NEW.tenant_id AND line.company_id = NEW.company_id AND line.return_id = NEW.id;
  IF v_lines = 0 THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_EMPTY' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_EMPTY',
      DETAIL = 'Só se confirma a devolução com ao menos uma linha saída do estoque.';
  END IF;
  IF v_value <> NEW.value_cents OR v_difference <> NEW.cost_difference_cents THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_TOTAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_TOTAL_MISMATCH',
      DETAIL = 'O valor e a diferença de custo da devolução precisam ser a soma das linhas.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_return_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_return_guard() FROM PUBLIC;

-- Linhas: só inserção, com a devolução 'registrando'; a linha do recebimento é do recebimento da devolução e do mesmo
-- produto; o devolvido não passa do que entrou; o movimento é o purchase_return DESTA linha (origem devolução/linha, mesmo
-- produto, depósito e lote, devolvendo o purchase_receipt da linha do recebimento, quantidade −qty e valor −value_cents).
CREATE FUNCTION dz23_private.purchase_return_line_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_return record;
  v_receipt_line record;
  v_returned numeric;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF CURRENT_USER = 'dz23_migrator' AND TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'PURCHASE_RETURN_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_RETURN_APPEND_ONLY',
      DETAIL = 'A linha da devolução de compra é só de inserção.';
  END IF;
  IF CURRENT_USER = 'dz23_migrator' THEN
    RETURN NEW;
  END IF;
  SELECT ret.status, ret.receipt_id, ret.location_id INTO v_return FROM public.purchase_returns AS ret
   WHERE ret.tenant_id = NEW.tenant_id AND ret.company_id = NEW.company_id AND ret.id = NEW.return_id;
  IF NOT FOUND OR v_return.status IS DISTINCT FROM 'registrando' THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_CLOSED',
      DETAIL = 'Linhas só entram na devolução que está sendo registrada.';
  END IF;
  SELECT line.receipt_id, line.product_id, line.stock_qty, line.stock_movement_id, line.lot_id INTO v_receipt_line FROM public.purchase_receipt_lines AS line
   WHERE line.tenant_id = NEW.tenant_id AND line.company_id = NEW.company_id AND line.id = NEW.receipt_line_id;
  IF NOT FOUND OR v_receipt_line.receipt_id IS DISTINCT FROM v_return.receipt_id OR v_receipt_line.product_id IS DISTINCT FROM NEW.product_id
     OR v_receipt_line.stock_movement_id IS NULL THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_LINE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_LINE_MISMATCH',
      DETAIL = 'A linha devolvida precisa ser uma linha confirmada do recebimento da devolução, com o mesmo produto.';
  END IF;
  SELECT COALESCE(pg_catalog.sum(other.qty), 0) INTO v_returned FROM public.purchase_return_lines AS other
   WHERE other.tenant_id = NEW.tenant_id AND other.company_id = NEW.company_id AND other.receipt_line_id = NEW.receipt_line_id;
  IF v_returned + NEW.qty > v_receipt_line.stock_qty THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_EXCEEDS_RECEIVED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_EXCEEDS_RECEIVED',
      DETAIL = 'A soma das devoluções passa da quantidade que entrou pela linha do recebimento.';
  END IF;
  PERFORM 1 FROM public.inventory_stock_movements AS movement
   WHERE movement.tenant_id = NEW.tenant_id AND movement.company_id = NEW.company_id AND movement.id = NEW.stock_movement_id
     AND movement.product_id = NEW.product_id AND movement.location_id = v_return.location_id
     AND movement.movement_type = 'purchase_return' AND movement.origin_kind = 'purchase_return'
     AND movement.origin_id = (NEW.return_id)::text AND movement.origin_line_id = (NEW.id)::text
     AND movement.returned_movement_id = v_receipt_line.stock_movement_id
     AND movement.quantity = -NEW.qty AND movement.value_cents = -NEW.value_cents
     AND movement.lot_id IS NOT DISTINCT FROM NEW.lot_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_MOVEMENT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_MOVEMENT_MISMATCH',
      DETAIL = 'O movimento ligado à linha precisa ser a devolução de compra desta linha, com a mesma quantidade, o mesmo valor e o mesmo lote.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_return_line_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_return_line_guard() FROM PUBLIC;

CREATE TRIGGER trg_purchase_returns_guard BEFORE INSERT OR UPDATE OR DELETE ON public.purchase_returns FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_return_guard();
CREATE TRIGGER trg_purchase_return_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON public.purchase_return_lines FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_return_line_guard();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

DO $f5c5_rls$
DECLARE
  v_table text;
  v_scope constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['purchase_returns', 'purchase_return_lines'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_scope);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_scope);
    IF v_table = 'purchase_returns' THEN
      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_table || '_app_update', v_table, v_scope, v_scope);
    END IF;
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    -- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao app) antes do GRANT.
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
END
$f5c5_rls$;

GRANT UPDATE (status, value_cents, cost_difference_cents, finance_outcome, abated_cents, supplier_credit_cents, credit_document_id, confirmed_at)
  ON TABLE public.purchase_returns TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f5c5_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
  v_function text;
  v_privilege text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['purchase_returns', 'purchase_return_lines'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator'];
    IF v_table = 'purchase_returns' THEN
      v_policies := v_policies || (v_table || '_app_update');
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_POLICY_MISSING:%', v_table;
    END IF;
    -- Um privilégio por chamada (FIX-O9: a lista com vírgula vale se QUALQUER um existir).
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER', 'UPDATE', 'DELETE'] LOOP
        IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
        END IF;
      END LOOP;
      IF (v_role <> 'dz23_app' OR v_table = 'purchase_return_lines') AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_PRIVILEGE:%:%:UPDATE', v_role, v_table;
      END IF;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'REFERENCES'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_PRIVILEGE:dz23_app:%:faltando', v_table;
    END IF;
  END LOOP;

  -- Chaves nunca alteráveis pelo app.
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'receipt_id', 'supplier_party_id', 'location_id', 'business_unit_id', 'reason',
                                  'payable_document_id', 'fiscal_note_status', 'idempotency_key', 'request_fingerprint', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_returns', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_PRIVILEGE:dz23_app:purchase_returns.%', v_column;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_returns', 'status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_returns', 'finance_outcome', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_PRIVILEGE:dz23_app:colunas';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.purchase_returns'::pg_catalog.regclass, 'trg_purchase_returns_guard'),
           ('public.purchase_return_lines'::pg_catalog.regclass, 'trg_purchase_return_lines_guard'))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_TRIGGER_MISSING';
  END IF;

  -- Funções de guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.purchase_return_guard()', 'dz23_private.purchase_return_line_guard()'] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_FUNCTION_PUBLIC:%', v_function;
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
    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5c5_check$;

SET LOCAL search_path TO DEFAULT;
