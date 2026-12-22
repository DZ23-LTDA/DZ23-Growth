-- F5-D5 (plano: Tarefa D5; ADR-0008 §7 PEND-83 e §9; ADR-0001): conciliação de cartões pelo arquivo do adquirente. Migração
-- para a frente; roda na transação do motor, como dz23_migrator. Só cria (nenhum dado existente muda).
--
-- 1. public.card_acquirer_files: um arquivo importado (SINTETICO enquanto não há adquirente real, PEND-83). SHA-256 do
--    conteúdo ÚNICO por empresa (o mesmo arquivo duas vezes, também em corrida, = uma importação) e chave idempotente única
--    por empresa com a impressão do pedido. O conteúdo bruto NUNCA é gravado: só os campos já conferidos de cada linha.
-- 2. public.card_acquirer_lines: uma linha do arquivo (venda capturada, liquidação, cancelamento ou chargeback) em centavos,
--    com bruto − taxa MDR − taxa de antecipação = líquido (CHECK exato). Chave da linha única por empresa (a mesma linha em
--    outro arquivo é ignorada). Nenhum dado de cartão: NSU, autorização, bandeira, estabelecimento e nome do arquivo passam
--    pelo detector de número de cartão (o MESMO da D4, pelo invólucro dz23_private.f5_card_recon_contains_card_number) e só
--    os 4 últimos dígitos entram. Só inserção.
-- 3. public.card_reconciliation_matches: o casamento de cada linha (pagamento do PDV ↔ linha, regra, confiança, diferença,
--    estado conciliado | divergente | sem_par), com a confirmação no financeiro (título da taxa, baixa e transferência do
--    líquido) e o desfazer. Um casamento ATIVO por linha e uma linha ativa por parcela do pagamento (índices únicos); o
--    resultado gravado não muda (gatilho de guarda), confirmar e desfazer acontecem uma vez; nada é apagado. RLS por
--    empresa e unidade da venda (como o PDV).
--
-- Sem FK para as tabelas da F5 que outras tarefas revertem (pos_terminals, pos_card_transactions): o down/ delas não pode
-- ficar preso nesta. A cobrança da maquininha fica como referência (card_transaction_id), conferida pelo serviço; a venda
-- (pos_sales, desde a base) e o financeiro (F3) têm FK composta.
--
-- Tamanho: só tabelas novas (vazias) e os índices delas; nenhuma tabela existente ganha índice nem é reescrita.
-- lock_timeout curto: falha rápido em vez de parar a API. Reversão manual: scripts/down/20261213000870_f5_conciliacao_cartoes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5d5_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.pos_sales', 'public.fin_bank_accounts', 'public.fin_documents', 'public.fin_settlements', 'public.fin_transfers'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'A base, a F3 (títulos e razão) e a F5-D4 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f5_contains_card_number(text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_DEPENDENCY_MISSING:%', 'dz23_private.f5_contains_card_number(text) (F5-D4, 20261213000450)';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['pos_sales_tenant_company_id_key', 'fin_bank_accounts_tenant_company_id_key', 'fin_documents_tenant_company_id_key',
    'fin_settlements_tenant_company_id_key', 'fin_transfers_tenant_company_id_key'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = dependency AND contype = 'u') THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_DEPENDENCY_MISSING:%', dependency;
    END IF;
  END LOOP;
END
$f5d5_role$;

-- Invólucro do detector da D4: o CHECK aponta para ESTA função (o corpo PL/pgSQL chama a da D4 na hora), então o down/ da
-- 000450 não fica preso nesta migração. Mesma regra, mesmo corpus (tests/fixtures/tef/cartao-corpus.SINTETICO.json).
CREATE FUNCTION dz23_private.f5_card_recon_contains_card_number(p_value text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $card$
BEGIN
  RETURN dz23_private.f5_contains_card_number(p_value);
END;
$card$;
ALTER FUNCTION dz23_private.f5_card_recon_contains_card_number(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_card_recon_contains_card_number(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f5_card_recon_contains_card_number(text) TO dz23_app;

-- Só inserção (arquivo e linha): recusa UPDATE e DELETE até para o dono da tabela.
CREATE FUNCTION dz23_private.f5_card_recon_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'CARD_RECONCILIATION_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_CARD_RECONCILIATION_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s só recebe inserção: o arquivo do adquirente importado é prova e não muda.', TG_TABLE_NAME);
END;
$reject$;
ALTER FUNCTION dz23_private.f5_card_recon_append_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_card_recon_append_only() FROM PUBLIC;

-- 1. Arquivos ----------------------------------------------------------------------------------------------------------
CREATE TABLE public.card_acquirer_files (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    acquirer_document text NOT NULL,
    file_name text NOT NULL,
    content_sha256 text NOT NULL,
    size_bytes integer NOT NULL,
    line_count integer NOT NULL,
    bank_account_id uuid,
    idempotency_key text NOT NULL,
    request_fingerprint text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT card_acquirer_files_pkey PRIMARY KEY (id),
    CONSTRAINT card_acquirer_files_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT card_acquirer_files_sha256_key UNIQUE (tenant_id, company_id, content_sha256),
    CONSTRAINT card_acquirer_files_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT card_acquirer_files_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT card_acquirer_files_acquirer_check CHECK (acquirer_document ~ '^[0-9A-Z]{12}[0-9]{2}$'::text),
    CONSTRAINT card_acquirer_files_name_check CHECK ((file_name ~ '^[A-Za-z0-9._ -]{1,200}$'::text) AND (file_name !~ '[0-9]{13,}'::text)
      AND NOT dz23_private.f5_card_recon_contains_card_number(file_name)),
    CONSTRAINT card_acquirer_files_sha256_check CHECK (content_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT card_acquirer_files_size_check CHECK ((size_bytes BETWEEN 1 AND 5242880) AND (line_count BETWEEN 1 AND 50000)),
    CONSTRAINT card_acquirer_files_idempotency_check CHECK ((pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)
      AND (request_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT card_acquirer_files_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT card_acquirer_files_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id)
      REFERENCES public.fin_bank_accounts (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.card_acquirer_files IS
  'F5-D5: arquivo do adquirente importado (hoje SINTETICO, PEND-83). Só os campos conferidos das linhas são gravados (card_acquirer_lines); o conteúdo bruto nunca. SHA-256 único por empresa: o mesmo arquivo de novo → 409 CARD_FILE_ALREADY_IMPORTED. Só inserção.';
COMMENT ON COLUMN public.card_acquirer_files.bank_account_id IS 'Conta em que o adquirente deposita o líquido (opcional): na confirmação, o líquido vai da conta de cartões do PDV para ela.';

CREATE INDEX card_acquirer_files_recent_idx ON public.card_acquirer_files USING btree (tenant_id, company_id, created_at DESC, id DESC);

-- 2. Linhas ------------------------------------------------------------------------------------------------------------
CREATE TABLE public.card_acquirer_lines (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    file_id uuid NOT NULL,
    line_number integer NOT NULL,
    kind text NOT NULL,
    acquirer_document text NOT NULL,
    merchant_code text NOT NULL,
    sale_date date NOT NULL,
    nsu text NOT NULL,
    authorization_code text NOT NULL,
    brand text NOT NULL,
    method text NOT NULL,
    installment_number integer NOT NULL,
    installments_total integer NOT NULL,
    gross_cents bigint NOT NULL,
    mdr_fee_cents bigint NOT NULL,
    advance_fee_cents bigint NOT NULL,
    net_cents bigint NOT NULL,
    expected_date date,
    paid_date date,
    card_last4 text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT card_acquirer_lines_pkey PRIMARY KEY (id),
    CONSTRAINT card_acquirer_lines_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT card_acquirer_lines_file_line_key UNIQUE (tenant_id, company_id, file_id, line_number),
    CONSTRAINT card_acquirer_lines_natural_key UNIQUE (tenant_id, company_id, acquirer_document, kind, nsu, authorization_code, installment_number),
    CONSTRAINT card_acquirer_lines_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT card_acquirer_lines_kind_check CHECK ((kind = ANY (ARRAY['venda'::text, 'liquidacao'::text, 'cancelamento'::text, 'chargeback'::text]))),
    CONSTRAINT card_acquirer_lines_acquirer_check CHECK (acquirer_document ~ '^[0-9A-Z]{12}[0-9]{2}$'::text),
    CONSTRAINT card_acquirer_lines_merchant_check CHECK ((merchant_code ~ '^[0-9A-Za-z][0-9A-Za-z-]{0,39}$'::text)
      AND NOT dz23_private.f5_card_recon_contains_card_number(merchant_code)),
    CONSTRAINT card_acquirer_lines_nsu_check CHECK ((nsu ~ '^[0-9A-Za-z]{1,20}$'::text) AND NOT dz23_private.f5_card_recon_contains_card_number(nsu)),
    CONSTRAINT card_acquirer_lines_authorization_check CHECK ((authorization_code ~ '^[0-9A-Za-z]{1,12}$'::text)
      AND NOT dz23_private.f5_card_recon_contains_card_number(authorization_code)),
    CONSTRAINT card_acquirer_lines_brand_check CHECK ((brand ~ '^[A-Z][A-Z0-9 ]{0,29}$'::text) AND (brand !~ '[0-9]{13,}'::text)
      AND NOT dz23_private.f5_card_recon_contains_card_number(brand)),
    CONSTRAINT card_acquirer_lines_method_check CHECK ((method = ANY (ARRAY['debito'::text, 'credito'::text]))),
    CONSTRAINT card_acquirer_lines_installments_check CHECK ((installments_total BETWEEN 1 AND 12) AND (installment_number BETWEEN 1 AND installments_total)
      AND ((method = 'credito'::text) OR (installments_total = 1))),
    CONSTRAINT card_acquirer_lines_amounts_check CHECK ((gross_cents > 0) AND (gross_cents <= '99999999999999'::bigint) AND (mdr_fee_cents >= 0)
      AND (advance_fee_cents >= 0) AND (net_cents >= 0) AND ((gross_cents - mdr_fee_cents - advance_fee_cents) = net_cents)),
    CONSTRAINT card_acquirer_lines_dates_check CHECK (((kind <> 'venda'::text) OR ((paid_date IS NULL) AND (expected_date IS NOT NULL)))
      AND ((kind <> 'liquidacao'::text) OR (paid_date IS NOT NULL))),
    CONSTRAINT card_acquirer_lines_last4_check CHECK ((card_last4 IS NULL) OR (card_last4 ~ '^[0-9]{4}$'::text)),
    CONSTRAINT card_acquirer_lines_line_number_check CHECK (line_number BETWEEN 2 AND 50001),
    CONSTRAINT card_acquirer_lines_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT card_acquirer_lines_file_fkey FOREIGN KEY (tenant_id, company_id, file_id)
      REFERENCES public.card_acquirer_files (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.card_acquirer_lines IS
  'F5-D5: linha conferida do arquivo do adquirente, em centavos (bruto − MDR − antecipação = líquido). Nenhum dado de cartão: só NSU, autorização, bandeira, parcela, valores e os 4 últimos dígitos. A mesma linha (chave natural) em outro arquivo é ignorada. Só inserção.';

CREATE INDEX card_acquirer_lines_file_idx ON public.card_acquirer_lines USING btree (tenant_id, company_id, file_id, line_number, id);
CREATE INDEX card_acquirer_lines_nsu_idx ON public.card_acquirer_lines USING btree (tenant_id, company_id, nsu, authorization_code);

-- 3. Casamentos --------------------------------------------------------------------------------------------------------
CREATE TABLE public.card_reconciliation_matches (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    line_id uuid NOT NULL,
    kind text NOT NULL,
    installment_number integer NOT NULL,
    sale_id uuid,
    payment_index integer,
    card_transaction_id uuid,
    rule text NOT NULL,
    state text NOT NULL,
    reasons text[] DEFAULT '{}'::text[] NOT NULL,
    confidence smallint NOT NULL,
    expected_gross_cents bigint,
    difference_cents bigint DEFAULT 0 NOT NULL,
    contracted_fee_cents bigint,
    fee_difference_cents bigint,
    legacy_rounding boolean DEFAULT false NOT NULL,
    confirmed_at timestamp with time zone,
    confirmed_by text,
    card_account_id uuid,
    bank_account_id uuid,
    expense_cents bigint,
    fee_document_id uuid,
    fee_settlement_id uuid,
    transfer_id uuid,
    undone_at timestamp with time zone,
    undone_by text,
    undo_reason text,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT card_reconciliation_matches_pkey PRIMARY KEY (id),
    CONSTRAINT card_reconciliation_matches_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT card_reconciliation_matches_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT card_reconciliation_matches_kind_check CHECK ((kind = ANY (ARRAY['venda'::text, 'liquidacao'::text, 'cancelamento'::text, 'chargeback'::text]))),
    CONSTRAINT card_reconciliation_matches_rule_check CHECK ((rule = ANY (ARRAY['nsu_autorizacao'::text, 'valor_data'::text, 'sem_par'::text]))),
    CONSTRAINT card_reconciliation_matches_state_check CHECK ((state = ANY (ARRAY['conciliado'::text, 'divergente'::text, 'sem_par'::text]))),
    CONSTRAINT card_reconciliation_matches_pair_check CHECK (((state = 'sem_par'::text) AND (rule = 'sem_par'::text) AND (sale_id IS NULL) AND (payment_index IS NULL)
        AND (business_unit_id IS NULL))
      OR ((state <> 'sem_par'::text) AND (rule <> 'sem_par'::text) AND (sale_id IS NOT NULL) AND (payment_index IS NOT NULL))),
    CONSTRAINT card_reconciliation_matches_reasons_check CHECK (reasons <@ ARRAY['valor_diferente'::text, 'arredondamento_rota_antiga'::text,
      'taxa_acima_contratada'::text, 'taxa_abaixo_contratada'::text, 'data_diferente'::text, 'venda_cancelada_no_pdv'::text,
      'cancelado_no_adquirente'::text, 'chargeback'::text, 'ambigua'::text, 'nenhuma_venda'::text, 'liquido_acima_do_registrado'::text,
      'parcelamento_diferente'::text]),
    CONSTRAINT card_reconciliation_matches_numbers_check CHECK ((confidence BETWEEN 0 AND 100) AND (installment_number BETWEEN 1 AND 12)
      AND ((payment_index IS NULL) OR (payment_index BETWEEN 0 AND 100)) AND ((expected_gross_cents IS NULL) OR (expected_gross_cents >= 0))
      AND ((contracted_fee_cents IS NULL) OR (contracted_fee_cents >= 0)) AND (version >= 1)),
    -- Confirmação no financeiro: só liquidação casada; tudo gravado junto e uma vez (o gatilho congela).
    CONSTRAINT card_reconciliation_matches_confirm_check CHECK (((confirmed_at IS NULL) AND (confirmed_by IS NULL) AND (card_account_id IS NULL)
        AND (expense_cents IS NULL) AND (fee_document_id IS NULL) AND (fee_settlement_id IS NULL) AND (transfer_id IS NULL) AND (bank_account_id IS NULL))
      OR ((confirmed_at IS NOT NULL) AND (kind = 'liquidacao'::text) AND (state <> 'sem_par'::text) AND (pg_catalog.btrim(confirmed_by) <> '')
        AND (card_account_id IS NOT NULL) AND (expense_cents >= 0) AND ((expense_cents = 0) = (fee_document_id IS NULL))
        AND ((fee_document_id IS NULL) = (fee_settlement_id IS NULL)))),
    CONSTRAINT card_reconciliation_matches_undo_check CHECK (((undone_at IS NULL) AND (undone_by IS NULL) AND (undo_reason IS NULL))
      OR ((undone_at IS NOT NULL) AND (pg_catalog.btrim(undone_by) <> '') AND (pg_catalog.char_length(pg_catalog.btrim(undo_reason)) BETWEEN 10 AND 500)
        AND (undo_reason !~ '[0-9]{13,}'::text) AND NOT dz23_private.f5_card_recon_contains_card_number(undo_reason))),
    CONSTRAINT card_reconciliation_matches_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT card_reconciliation_matches_line_fkey FOREIGN KEY (tenant_id, company_id, line_id)
      REFERENCES public.card_acquirer_lines (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT card_reconciliation_matches_sale_fkey FOREIGN KEY (tenant_id, company_id, sale_id)
      REFERENCES public.pos_sales (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT card_reconciliation_matches_card_account_fkey FOREIGN KEY (tenant_id, company_id, card_account_id)
      REFERENCES public.fin_bank_accounts (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT card_reconciliation_matches_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id)
      REFERENCES public.fin_bank_accounts (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT card_reconciliation_matches_fee_document_fkey FOREIGN KEY (tenant_id, company_id, fee_document_id)
      REFERENCES public.fin_documents (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT card_reconciliation_matches_fee_settlement_fkey FOREIGN KEY (tenant_id, company_id, fee_settlement_id)
      REFERENCES public.fin_settlements (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT card_reconciliation_matches_transfer_fkey FOREIGN KEY (tenant_id, company_id, transfer_id)
      REFERENCES public.fin_transfers (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.card_reconciliation_matches IS
  'F5-D5: casamento de uma linha do adquirente com um pagamento em cartão do PDV (regra nsu_autorizacao | valor_data | sem_par; estado conciliado | divergente | sem_par). Confirmar (liquidação) grava no financeiro da F3 a taxa como despesa (tarifas, baixada na conta de cartões) e a transferência do líquido; desfazer estorna as duas. Um casamento ativo por linha e uma linha ativa por parcela. Nunca apagado.';
COMMENT ON COLUMN public.card_reconciliation_matches.card_transaction_id IS 'Cobrança da maquininha (pos_card_transactions, F5-D4) usada no casamento por NSU/autorização; sem FK para não prender o down/ da 000450 (conferida pelo serviço).';
COMMENT ON COLUMN public.card_reconciliation_matches.legacy_rounding IS 'Diferença de 1 centavo aceita por vir da rota antiga do PDV (ADR-0008 §9, FIX-F5-O4/O4b): conciliado, não divergente.';

CREATE UNIQUE INDEX card_reconciliation_matches_line_active_key ON public.card_reconciliation_matches USING btree (tenant_id, company_id, line_id)
  WHERE (undone_at IS NULL);
CREATE UNIQUE INDEX card_reconciliation_matches_parcel_active_key ON public.card_reconciliation_matches
  USING btree (tenant_id, company_id, sale_id, payment_index, kind, installment_number) WHERE ((undone_at IS NULL) AND (sale_id IS NOT NULL));
CREATE INDEX card_reconciliation_matches_list_idx ON public.card_reconciliation_matches USING btree (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX card_reconciliation_matches_sale_idx ON public.card_reconciliation_matches USING btree (tenant_id, company_id, sale_id) WHERE (sale_id IS NOT NULL);

-- Guarda: o resultado do casamento não muda; confirmação e desfazer gravados uma vez; depois de desfeito, nada muda.
CREATE FUNCTION dz23_private.f5_card_reconciliation_matches_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.line_id IS DISTINCT FROM OLD.line_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.installment_number IS DISTINCT FROM OLD.installment_number OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.payment_index IS DISTINCT FROM OLD.payment_index OR NEW.card_transaction_id IS DISTINCT FROM OLD.card_transaction_id
     OR NEW.rule IS DISTINCT FROM OLD.rule OR NEW.state IS DISTINCT FROM OLD.state OR NEW.reasons IS DISTINCT FROM OLD.reasons
     OR NEW.confidence IS DISTINCT FROM OLD.confidence OR NEW.expected_gross_cents IS DISTINCT FROM OLD.expected_gross_cents
     OR NEW.difference_cents IS DISTINCT FROM OLD.difference_cents OR NEW.contracted_fee_cents IS DISTINCT FROM OLD.contracted_fee_cents
     OR NEW.fee_difference_cents IS DISTINCT FROM OLD.fee_difference_cents OR NEW.legacy_rounding IS DISTINCT FROM OLD.legacy_rounding
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.confirmed_at IS NOT NULL AND (NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at OR NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by
         OR NEW.card_account_id IS DISTINCT FROM OLD.card_account_id OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
         OR NEW.expense_cents IS DISTINCT FROM OLD.expense_cents OR NEW.fee_document_id IS DISTINCT FROM OLD.fee_document_id
         OR NEW.fee_settlement_id IS DISTINCT FROM OLD.fee_settlement_id OR NEW.transfer_id IS DISTINCT FROM OLD.transfer_id))
     OR OLD.undone_at IS NOT NULL THEN
    RAISE EXCEPTION 'CARD_RECONCILIATION_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_CARD_RECONCILIATION_IMMUTABLE',
      DETAIL = 'O casamento gravado, a confirmação e o desfazer não mudam (desfeito, nada mais muda).';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'CARD_RECONCILIATION_VERSION' USING ERRCODE = '23514', HINT = 'DZ23_CARD_RECONCILIATION_VERSION',
      DETAIL = 'Versão fora de sequência: outra ação mudou o casamento ao mesmo tempo.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f5_card_reconciliation_matches_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_card_reconciliation_matches_guard() FROM PUBLIC;

-- Na inserção: nasce sem confirmação e sem desfazer; a unidade é a da VENDA (quem grava não escolhe).
CREATE FUNCTION dz23_private.f5_card_reconciliation_matches_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $scope$
DECLARE
  v_unit uuid;
BEGIN
  IF NEW.confirmed_at IS NOT NULL OR NEW.undone_at IS NOT NULL OR NEW.version <> 1 THEN
    RAISE EXCEPTION 'CARD_RECONCILIATION_INSERT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_CARD_RECONCILIATION_INSERT_INVALID',
      DETAIL = 'Todo casamento nasce sem confirmação e sem desfazer.';
  END IF;
  IF NEW.sale_id IS NOT NULL THEN
    SELECT sale.business_unit_id INTO v_unit
      FROM public.pos_sales AS sale
     WHERE sale.tenant_id = NEW.tenant_id AND sale.company_id = NEW.company_id AND sale.id = NEW.sale_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'CARD_RECONCILIATION_SALE_NOT_FOUND' USING ERRCODE = '42501', HINT = 'DZ23_CARD_RECONCILIATION_SALE_NOT_FOUND',
        DETAIL = 'A venda não existe nesta empresa (ou é de uma unidade fora do alcance da transação).';
    END IF;
    NEW.business_unit_id := v_unit;
  ELSE
    NEW.business_unit_id := NULL;
  END IF;
  NEW.created_at := pg_catalog.now();
  NEW.updated_at := NEW.created_at;
  RETURN NEW;
END;
$scope$;
ALTER FUNCTION dz23_private.f5_card_reconciliation_matches_scope() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_card_reconciliation_matches_scope() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_card_reconciliation_matches_no_delete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'CARD_RECONCILIATION_NO_DELETE' USING ERRCODE = '42501', HINT = 'DZ23_CARD_RECONCILIATION_NO_DELETE',
    DETAIL = 'Casamento de cartão é registro de dinheiro: nunca é apagado (desfaz-se com motivo).';
END;
$reject$;
ALTER FUNCTION dz23_private.f5_card_reconciliation_matches_no_delete() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_card_reconciliation_matches_no_delete() FROM PUBLIC;

CREATE TRIGGER trg_card_acquirer_files_append_only BEFORE UPDATE OR DELETE ON public.card_acquirer_files
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_card_recon_append_only();
CREATE TRIGGER trg_card_acquirer_lines_append_only BEFORE UPDATE OR DELETE ON public.card_acquirer_lines
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_card_recon_append_only();
CREATE TRIGGER trg_card_reconciliation_matches_scope BEFORE INSERT ON public.card_reconciliation_matches
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_card_reconciliation_matches_scope();
CREATE TRIGGER trg_card_reconciliation_matches_guard BEFORE UPDATE ON public.card_reconciliation_matches
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_card_reconciliation_matches_guard();
CREATE TRIGGER trg_card_reconciliation_matches_no_delete BEFORE DELETE ON public.card_reconciliation_matches
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_card_reconciliation_matches_no_delete();

-- RLS: arquivo e linha por empresa; casamento por empresa e unidade da venda (sem unidade = visível na empresa).
ALTER TABLE public.card_acquirer_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.card_acquirer_files FORCE ROW LEVEL SECURITY;
ALTER TABLE public.card_acquirer_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.card_acquirer_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE public.card_reconciliation_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.card_reconciliation_matches FORCE ROW LEVEL SECURITY;

CREATE POLICY card_acquirer_files_app_select ON public.card_acquirer_files FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY card_acquirer_files_app_insert ON public.card_acquirer_files FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY card_acquirer_files_migrator ON public.card_acquirer_files TO dz23_migrator USING (true) WITH CHECK (true);

CREATE POLICY card_acquirer_lines_app_select ON public.card_acquirer_lines FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY card_acquirer_lines_app_insert ON public.card_acquirer_lines FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY card_acquirer_lines_migrator ON public.card_acquirer_lines TO dz23_migrator USING (true) WITH CHECK (true);

CREATE POLICY card_reconciliation_matches_app_select ON public.card_reconciliation_matches FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY card_reconciliation_matches_app_insert ON public.card_reconciliation_matches FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY card_reconciliation_matches_app_update ON public.card_reconciliation_matches FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY card_reconciliation_matches_migrator ON public.card_reconciliation_matches TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.card_acquirer_files FROM PUBLIC;
REVOKE ALL ON TABLE public.card_acquirer_lines FROM PUBLIC;
REVOKE ALL ON TABLE public.card_reconciliation_matches FROM PUBLIC;
REVOKE ALL ON TABLE public.card_acquirer_files FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.card_acquirer_lines FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.card_reconciliation_matches FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.card_acquirer_files TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.card_acquirer_lines TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.card_reconciliation_matches TO dz23_app;
GRANT UPDATE (confirmed_at, confirmed_by, card_account_id, bank_account_id, expense_cents, fee_document_id, fee_settlement_id, transfer_id,
  undone_at, undone_by, undo_reason, version, updated_by) ON TABLE public.card_reconciliation_matches TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -----------------------------------------------
DO $f5d5_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_role text;
  v_privilege text;
  v_column text;
  v_name text;
  v_function pg_catalog.regprocedure;
  v_trigger text;
  v_bad bigint;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['public.card_acquirer_files', 'public.card_acquirer_lines', 'public.card_reconciliation_matches'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_RLS_MISSING:%', v_table;
    END IF;
    SELECT pg_catalog.count(*) INTO v_bad FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass;
    IF v_bad <> (CASE WHEN v_table = 'public.card_reconciliation_matches' THEN 4 ELSE 3 END) THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_POLICY_MISSING:%:%', v_table, v_bad;
    END IF;
    -- Um privilégio por chamada (lista separada por vírgula responde "algum deles", FIX-O9).
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_CARTOES_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_CARTOES_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')
       OR pg_catalog.has_table_privilege('dz23_app', v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_PRIVILEGE:%:dz23_app:acesso-minimo', v_table;
    END IF;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.card_acquirer_files', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.card_acquirer_lines', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_PRIVILEGE:dz23_app:update-em-tabela-so-insercao';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'business_unit_id', 'line_id', 'kind', 'installment_number', 'sale_id', 'payment_index',
    'card_transaction_id', 'rule', 'state', 'reasons', 'confidence', 'expected_gross_cents', 'difference_cents', 'contracted_fee_cents',
    'fee_difference_cents', 'legacy_rounding', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.card_reconciliation_matches', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_PRIVILEGE:dz23_app:card_reconciliation_matches.%', v_column;
    END IF;
  END LOOP;

  FOREACH v_trigger IN ARRAY ARRAY['card_acquirer_files:trg_card_acquirer_files_append_only', 'card_acquirer_lines:trg_card_acquirer_lines_append_only',
    'card_reconciliation_matches:trg_card_reconciliation_matches_scope', 'card_reconciliation_matches:trg_card_reconciliation_matches_guard',
    'card_reconciliation_matches:trg_card_reconciliation_matches_no_delete'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = ('public.' || pg_catalog.split_part(v_trigger, ':', 1))::pg_catalog.regclass
                      AND t.tgname = pg_catalog.split_part(v_trigger, ':', 2) AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_TRIGGER_MISSING:%', v_trigger;
    END IF;
  END LOOP;

  -- Funções de gatilho: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para ninguém.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.f5_card_recon_append_only()', 'dz23_private.f5_card_reconciliation_matches_guard()',
    'dz23_private.f5_card_reconciliation_matches_scope()', 'dz23_private.f5_card_reconciliation_matches_no_delete()']::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                    WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
                      AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = v_function
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_CARTOES_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
  -- O invólucro do detector: dono dz23_migrator, SECURITY INVOKER, imutável, search_path fixo, EXECUTE só para o dono e o app,
  -- e a mesma resposta da função da D4 nos casos de referência.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.f5_card_recon_contains_card_number(text)'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.provolatile = 'i' AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig) AND p.proacl IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner AND acl.grantee <> v_app))
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f5_card_recon_contains_card_number(text)', 'EXECUTE')
     OR dz23_private.f5_card_recon_contains_card_number('4111111111111111') IS NOT TRUE
     OR dz23_private.f5_card_recon_contains_card_number('4111 1111 1111 1111') IS NOT TRUE
     OR dz23_private.f5_card_recon_contains_card_number('13/12/2026 4111 1111 1111 1111') IS NOT TRUE
     OR dz23_private.f5_card_recon_contains_card_number('NSU000123456') IS NOT FALSE
     OR dz23_private.f5_card_recon_contains_card_number('EC-SINTETICO-01') IS NOT FALSE THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_FUNCTION_UNSAFE:%', 'dz23_private.f5_card_recon_contains_card_number(text)';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'card_reconciliation_matches_line_active_key')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'card_reconciliation_matches_parcel_active_key')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'card_acquirer_files_sha256_key' AND contype = 'u') THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_INDEX_MISSING';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5d5_check$;

SET LOCAL search_path TO DEFAULT;
