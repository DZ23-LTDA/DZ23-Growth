-- FIX-CUSTO-2027 (R-F6-34 e R-F6-35; regra e fontes oficiais em evidencias/F08/K1/CUSTO-2027.md): a compra de nota emitida de
-- 01/01/2027 em diante. Migração para a frente; roda na transação do motor, como dz23_migrator. Número dado pelo coordenador
-- (20261222000870).
--
-- Por quê: a CBS, o IBS e o Imposto Seletivo são cobrados POR FORA. O vNF não os contém; o vNFTot contém. Com isso o custo, o valor
-- cobrado pelo fornecedor e o crédito passam a ser três números diferentes, e só havia lugar para um.
--
-- O que muda (só acrescenta; nenhum custo, conta ou devolução já gravados são recalculados):
--   1. fiscal_received_documents.amount_due_source e amount_due_cents: o valor devido lido UMA vez do XML guardado.
--        vnf        nota de 2026 (o valor é o total_cents de sempre; amount_due_cents fica nulo);
--        vnftot     nota de 2027 em diante que traz o vNFTot;
--        calculado  nota de 2027 em diante sem o vNFTot (exigido em produção só a partir de 26/04/2027): vNF + impostos por fora.
--      Nulo = XML ainda não lido. O gatilho recusa mudar depois de lido.
--   2. purchase_receipt_line_reform_taxes: por linha da entrada por XML de nota de 2027 em diante, os impostos como vieram na nota, o
--      que entrou no custo, o crédito de CBS e o de IBS e a parte da linha no valor devido. O crédito fica SEPARADO do de ICMS, PIS e
--      COFINS e nasce 'a_confirmar': não é saldo disponível (a apropriação depende da extinção do débito, LC 214, arts. 47 e 48; é da
--      F8). Só inserção; RLS ENABLE + FORCE.
--   3. purchase_returns.payable_value_cents e purchase_return_lines.payable_value_cents: quanto a devolução volta na CONTA do
--      fornecedor (o que ele cobrou), separado do valor que sai do estoque (o custo). Nulo = igual ao value_cents (nota de 2026,
--      recebimento manual e tudo o que já existe). O CHECK do financeiro passa a fechar com COALESCE(payable_value_cents, value_cents).
--
-- O regime do Simples para CBS e IBS (guia única ou regime regular) NÃO precisa de coluna nova: fiscal_profile_versions.ibs_cbs_regime
-- já o guarda com vigência ('simples_hibrido' = optou pelo regime regular).
--
-- lock_timeout curto: ADD COLUMN sem padrão não reescreve a tabela; o CHECK recriado lê purchase_returns (tabela pequena). Reversão
-- manual: scripts/down/20261222000870_f6_custo_compra_2027.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6c27_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL
     OR pg_catalog.to_regclass('public.purchase_receipts') IS NULL
     OR pg_catalog.to_regclass('public.purchase_receipt_lines') IS NULL
     OR pg_catalog.to_regclass('public.purchase_returns') IS NULL
     OR pg_catalog.to_regclass('public.purchase_return_lines') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_DEPENDENCY_MISSING:%', 'notas recebidas (F4), recebimentos (F5-C2) e devolução de compra (F5-C5)'
      USING HINT = 'As migrações até a 20261222000700 precisam estar aplicadas.';
  END IF;
END
$f6c27_role$;

-- 1. O valor devido da nota recebida ------------------------------------------------------------------------------------------

ALTER TABLE public.fiscal_received_documents
  ADD COLUMN amount_due_source text,
  ADD COLUMN amount_due_cents bigint;
ALTER TABLE public.fiscal_received_documents
  ADD CONSTRAINT fiscal_received_documents_amount_due_check CHECK (
    (amount_due_source IS NULL AND amount_due_cents IS NULL)
    OR (amount_due_source = 'vnf'::text AND amount_due_cents IS NULL AND xml_downloaded)
    OR (amount_due_source = ANY (ARRAY['vnftot'::text, 'calculado'::text]) AND amount_due_cents IS NOT NULL AND amount_due_cents BETWEEN 0 AND 9007199254740991 AND xml_downloaded));

COMMENT ON COLUMN public.fiscal_received_documents.amount_due_source IS
  'FIX-CUSTO-2027: de onde veio o valor devido ao fornecedor: vnf (nota de 2026: vale o total_cents), vnftot (nota de 2027 em diante) ou calculado (2027 em diante sem o vNFTot); NULL = XML não lido.';
COMMENT ON COLUMN public.fiscal_received_documents.amount_due_cents IS
  'FIX-CUSTO-2027: valor devido da nota de 2027 em diante, com CBS, IBS e Imposto Seletivo, em centavos; NULL na nota de 2026 ou não lida.';

CREATE FUNCTION dz23_private.fiscal_received_amount_due_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF OLD.amount_due_source IS NOT NULL
     AND (NEW.amount_due_source, NEW.amount_due_cents) IS DISTINCT FROM (OLD.amount_due_source, OLD.amount_due_cents) THEN
    RAISE EXCEPTION 'FISCAL_RECEIVED_AMOUNT_DUE_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_RECEIVED_AMOUNT_DUE_IMMUTABLE',
      DETAIL = 'O valor devido lido do XML guardado não muda depois de lido.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fiscal_received_amount_due_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fiscal_received_amount_due_guard() FROM PUBLIC;
CREATE TRIGGER trg_fiscal_received_amount_due_guard BEFORE UPDATE ON public.fiscal_received_documents
  FOR EACH ROW EXECUTE FUNCTION dz23_private.fiscal_received_amount_due_guard();
GRANT UPDATE (amount_due_source, amount_due_cents) ON TABLE public.fiscal_received_documents TO dz23_app;

-- 2. Os impostos por fora de cada linha da entrada ------------------------------------------------------------------------------

CREATE TABLE public.purchase_receipt_line_reform_taxes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    receipt_id uuid NOT NULL,
    receipt_line_id uuid NOT NULL,
    issued_on date NOT NULL,
    treatment text NOT NULL,
    cbs_cents bigint NOT NULL,
    ibs_cents bigint NOT NULL,
    mono_cbs_cents bigint NOT NULL,
    mono_ibs_cents bigint NOT NULL,
    selective_cents bigint NOT NULL,
    added_to_cost_cents bigint NOT NULL,
    cbs_credit_cents bigint NOT NULL,
    ibs_credit_cents bigint NOT NULL,
    credit_status text NOT NULL,
    payable_cents bigint NOT NULL,
    amount_due_source text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_receipt_line_reform_taxes_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_receipt_line_reform_taxes_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_line_reform_taxes_line_key UNIQUE (tenant_id, company_id, receipt_line_id),
    CONSTRAINT purchase_receipt_line_reform_taxes_receipt_fkey FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_line_reform_taxes_line_fkey FOREIGN KEY (tenant_id, company_id, receipt_line_id) REFERENCES public.purchase_receipt_lines(tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_line_reform_taxes_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_receipt_line_reform_taxes_issued_check CHECK (issued_on >= '2027-01-01'::date),
    CONSTRAINT purchase_receipt_line_reform_taxes_treatment_check CHECK (treatment = ANY (ARRAY['credito_a_confirmar'::text, 'soma_ao_custo'::text])),
    CONSTRAINT purchase_receipt_line_reform_taxes_source_check CHECK (amount_due_source = ANY (ARRAY['vnftot'::text, 'calculado'::text])),
    CONSTRAINT purchase_receipt_line_reform_taxes_money_check CHECK (cbs_cents BETWEEN 0 AND 9007199254740991 AND ibs_cents BETWEEN 0 AND 9007199254740991
      AND mono_cbs_cents BETWEEN 0 AND 9007199254740991 AND mono_ibs_cents BETWEEN 0 AND 9007199254740991 AND selective_cents BETWEEN 0 AND 9007199254740991
      AND added_to_cost_cents BETWEEN 0 AND 9007199254740991 AND cbs_credit_cents BETWEEN 0 AND 9007199254740991 AND ibs_credit_cents BETWEEN 0 AND 9007199254740991
      AND payable_cents BETWEEN 0 AND 9007199254740991),
    -- Imposto que somou ao custo não é crédito; crédito nasce a confirmar (nenhum outro estado existe até a F8).
    CONSTRAINT purchase_receipt_line_reform_taxes_credit_check CHECK (
      (credit_status = 'a_confirmar'::text AND treatment = 'credito_a_confirmar'::text AND (cbs_credit_cents > 0 OR ibs_credit_cents > 0))
      OR (credit_status = 'sem_credito'::text AND cbs_credit_cents = 0 AND ibs_credit_cents = 0)),
    CONSTRAINT purchase_receipt_line_reform_taxes_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.purchase_receipt_line_reform_taxes IS
  'FIX-CUSTO-2027: CBS, IBS, monofásico e Imposto Seletivo de cada linha da entrada por XML de nota emitida de 01/01/2027 em diante. Crédito de CBS e IBS a confirmar, separado do de ICMS, PIS e COFINS; não é saldo disponível. Só inserção.';
COMMENT ON COLUMN public.purchase_receipt_line_reform_taxes.added_to_cost_cents IS 'FIX-CUSTO-2027: quanto dos impostos por fora já está dentro do cost_cents da linha.';
COMMENT ON COLUMN public.purchase_receipt_line_reform_taxes.payable_cents IS 'FIX-CUSTO-2027: a parte da linha no valor devido da nota (Σ das linhas = valor devido). A devolução abate a conta por ela.';

CREATE INDEX purchase_receipt_line_reform_taxes_receipt_idx ON public.purchase_receipt_line_reform_taxes USING btree (tenant_id, company_id, receipt_id);

-- Só inserção, e só na linha do XML de um recebimento que ainda não foi confirmado (o app; o migrador faz manutenção).
CREATE FUNCTION dz23_private.purchase_receipt_line_reform_taxes_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF CURRENT_USER = 'dz23_migrator' AND TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'PURCHASE_REFORM_TAXES_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_REFORM_TAXES_APPEND_ONLY',
      DETAIL = 'Os impostos da linha da entrada são só de inserção: eles vêm da nota.';
  END IF;
  IF CURRENT_USER <> 'dz23_migrator' THEN
    PERFORM 1 FROM public.purchase_receipt_lines AS line
      JOIN public.purchase_receipts AS receipt ON receipt.tenant_id = line.tenant_id AND receipt.company_id = line.company_id AND receipt.id = line.receipt_id
     WHERE line.tenant_id = NEW.tenant_id AND line.company_id = NEW.company_id AND line.id = NEW.receipt_line_id AND line.receipt_id = NEW.receipt_id
       AND line.xml_item_number IS NOT NULL AND receipt.source = 'xml' AND receipt.status = 'em_conferencia';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PURCHASE_REFORM_TAXES_LINE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_REFORM_TAXES_LINE_INVALID',
        DETAIL = 'Os impostos entram junto com a linha do XML, no recebimento que está sendo registrado.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_receipt_line_reform_taxes_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_line_reform_taxes_guard() FROM PUBLIC;
CREATE TRIGGER trg_purchase_receipt_line_reform_taxes_guard BEFORE INSERT OR UPDATE OR DELETE ON public.purchase_receipt_line_reform_taxes
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_receipt_line_reform_taxes_guard();

ALTER TABLE public.purchase_receipt_line_reform_taxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_receipt_line_reform_taxes FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_receipt_line_reform_taxes_app_select ON public.purchase_receipt_line_reform_taxes FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY purchase_receipt_line_reform_taxes_app_insert ON public.purchase_receipt_line_reform_taxes FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY purchase_receipt_line_reform_taxes_migrator ON public.purchase_receipt_line_reform_taxes TO dz23_migrator USING (true) WITH CHECK (true);
-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente antes do GRANT.
REVOKE ALL ON TABLE public.purchase_receipt_line_reform_taxes FROM PUBLIC;
REVOKE ALL ON TABLE public.purchase_receipt_line_reform_taxes FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.purchase_receipt_line_reform_taxes TO dz23_app;

-- 3. A devolução volta na conta pelo que o fornecedor cobrou ----------------------------------------------------------------------

ALTER TABLE public.purchase_return_lines ADD COLUMN payable_value_cents bigint;
ALTER TABLE public.purchase_return_lines
  ADD CONSTRAINT purchase_return_lines_payable_value_check CHECK (payable_value_cents IS NULL OR payable_value_cents BETWEEN 0 AND 9007199254740991);
ALTER TABLE public.purchase_returns ADD COLUMN payable_value_cents bigint;
ALTER TABLE public.purchase_returns
  ADD CONSTRAINT purchase_returns_payable_value_check CHECK (payable_value_cents IS NULL OR payable_value_cents BETWEEN 0 AND 9007199254740991);
ALTER TABLE public.purchase_returns DROP CONSTRAINT purchase_returns_finance_check;
ALTER TABLE public.purchase_returns ADD CONSTRAINT purchase_returns_finance_check CHECK (finance_outcome IS NULL
  OR (finance_outcome = 'sem_financeiro'::text AND abated_cents = 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL)
  OR (finance_outcome = 'sem_valor'::text AND COALESCE(payable_value_cents, value_cents) = 0 AND abated_cents = 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL)
  OR (finance_outcome = 'abatimento'::text AND abated_cents > 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL AND abated_cents = COALESCE(payable_value_cents, value_cents))
  OR (finance_outcome = 'credito_fornecedor'::text AND abated_cents = 0 AND supplier_credit_cents > 0 AND credit_document_id IS NOT NULL
      AND supplier_credit_cents = COALESCE(payable_value_cents, value_cents))
  OR (finance_outcome = 'misto'::text AND abated_cents > 0 AND supplier_credit_cents > 0 AND credit_document_id IS NOT NULL
      AND abated_cents + supplier_credit_cents = COALESCE(payable_value_cents, value_cents)));

COMMENT ON COLUMN public.purchase_returns.payable_value_cents IS
  'FIX-CUSTO-2027: Σ do que a devolução volta na conta do fornecedor (nota de 2027 em diante); NULL = igual ao value_cents.';
COMMENT ON COLUMN public.purchase_return_lines.payable_value_cents IS
  'FIX-CUSTO-2027: a parte do valor cobrado pela linha que volta na conta do fornecedor (nota de 2027 em diante); NULL = igual ao value_cents.';

GRANT UPDATE (payable_value_cents) ON TABLE public.purchase_returns TO dz23_app;

-- A linha devolvida traz a parte da conta se, e só se, a linha da entrada tem os impostos por fora; o que volta não passa do cobrado.
CREATE FUNCTION dz23_private.purchase_return_line_payable_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_payable bigint;
  v_returned numeric;
BEGIN
  IF CURRENT_USER = 'dz23_migrator' THEN
    RETURN NEW;
  END IF;
  SELECT taxes.payable_cents INTO v_payable FROM public.purchase_receipt_line_reform_taxes AS taxes
   WHERE taxes.tenant_id = NEW.tenant_id AND taxes.company_id = NEW.company_id AND taxes.receipt_line_id = NEW.receipt_line_id;
  IF (v_payable IS NULL) IS DISTINCT FROM (NEW.payable_value_cents IS NULL) THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_PAYABLE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_PAYABLE_MISMATCH',
      DETAIL = 'A parte da conta do fornecedor só existe, e é obrigatória, na devolução de linha de nota de 2027 em diante.';
  END IF;
  IF v_payable IS NOT NULL THEN
    SELECT COALESCE(pg_catalog.sum(other.payable_value_cents), 0) INTO v_returned FROM public.purchase_return_lines AS other
     WHERE other.tenant_id = NEW.tenant_id AND other.company_id = NEW.company_id AND other.receipt_line_id = NEW.receipt_line_id;
    IF v_returned + NEW.payable_value_cents > v_payable THEN
      RAISE EXCEPTION 'PURCHASE_RETURN_PAYABLE_EXCEEDS' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_PAYABLE_EXCEEDS',
        DETAIL = 'A soma das devoluções passa do que o fornecedor cobrou pela linha.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_return_line_payable_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_return_line_payable_guard() FROM PUBLIC;
CREATE TRIGGER trg_purchase_return_lines_payable_guard BEFORE INSERT ON public.purchase_return_lines
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_return_line_payable_guard();

-- O cabeçalho nasce sem a parte da conta e a confirmação a grava igual à soma das linhas.
CREATE FUNCTION dz23_private.purchase_return_payable_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_payable numeric;
BEGIN
  IF CURRENT_USER = 'dz23_migrator' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    SELECT pg_catalog.sum(line.payable_value_cents) INTO v_payable FROM public.purchase_return_lines AS line
     WHERE line.tenant_id = NEW.tenant_id AND line.company_id = NEW.company_id AND line.return_id = NEW.id;
  END IF;
  IF NEW.payable_value_cents IS DISTINCT FROM v_payable THEN
    RAISE EXCEPTION 'PURCHASE_RETURN_PAYABLE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RETURN_PAYABLE_MISMATCH',
      DETAIL = 'A parte da conta do fornecedor da devolução precisa ser a soma das linhas.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_return_payable_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_return_payable_guard() FROM PUBLIC;
CREATE TRIGGER trg_purchase_returns_payable_guard BEFORE INSERT OR UPDATE ON public.purchase_returns
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_return_payable_guard();

-- 4. Conferência final (falha fechada) ---------------------------------------------------------------------------------------------

DO $f6c27_check$
DECLARE
  v_problem text;
  v_role text;
  v_privilege text;
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'public.purchase_receipt_line_reform_taxes'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_CHECK:rls';
  END IF;
  IF (SELECT pg_catalog.array_agg(polname::text ORDER BY polname) FROM pg_catalog.pg_policy WHERE polrelid = 'public.purchase_receipt_line_reform_taxes'::pg_catalog.regclass)
     IS DISTINCT FROM ARRAY['purchase_receipt_line_reform_taxes_app_insert', 'purchase_receipt_line_reform_taxes_app_select', 'purchase_receipt_line_reform_taxes_migrator'] THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_CHECK:politicas';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.purchase_receipt_line_reform_taxes', v_privilege)
         IS DISTINCT FROM (v_role = 'dz23_app' AND v_privilege IN ('SELECT', 'INSERT')) THEN
        RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_CHECK:privilegio:%:%', v_role, v_privilege;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['amount_due_source', 'amount_due_cents'] LOOP
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_received_documents', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_CHECK:privilegio_nota:%', v_name;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_returns', 'payable_value_cents', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_return_lines', 'payable_value_cents', 'INSERT')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.purchase_return_lines', 'payable_value_cents', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_CHECK:privilegio_devolucao';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND (t.tgrelid, t.tgname) IN (
        ('public.fiscal_received_documents'::pg_catalog.regclass, 'trg_fiscal_received_amount_due_guard'),
        ('public.purchase_receipt_line_reform_taxes'::pg_catalog.regclass, 'trg_purchase_receipt_line_reform_taxes_guard'),
        ('public.purchase_return_lines'::pg_catalog.regclass, 'trg_purchase_return_lines_payable_guard'),
        ('public.purchase_returns'::pg_catalog.regclass, 'trg_purchase_returns_payable_guard'))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_CHECK:gatilhos';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c WHERE (c.conrelid, c.conname) IN (
        ('public.fiscal_received_documents'::pg_catalog.regclass, 'fiscal_received_documents_amount_due_check'),
        ('public.purchase_returns'::pg_catalog.regclass, 'purchase_returns_finance_check'),
        ('public.purchase_returns'::pg_catalog.regclass, 'purchase_returns_payable_value_check'),
        ('public.purchase_return_lines'::pg_catalog.regclass, 'purchase_return_lines_payable_value_check'))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_CHECK:regras';
  END IF;
  SELECT p.proname INTO v_problem FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE n.nspname = 'dz23_private' AND p.proname IN ('fiscal_received_amount_due_guard', 'purchase_receipt_line_reform_taxes_guard', 'purchase_return_line_payable_guard', 'purchase_return_payable_guard')
     AND (p.prosecdef OR pg_catalog.pg_get_userbyid(p.proowner) <> 'dz23_migrator' OR NOT ('search_path=pg_catalog' = ANY (COALESCE(p.proconfig, ARRAY[]::text[])))
          OR pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE'))
   LIMIT 1;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_CHECK:funcao:%', v_problem;
  END IF;
END
$f6c27_check$;

SET LOCAL search_path TO DEFAULT;
