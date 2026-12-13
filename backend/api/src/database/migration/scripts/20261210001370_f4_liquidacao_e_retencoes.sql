-- F4-H4 (REQ-F4-060, REQ-F4-061, REQ-F4-050; ADR-0006): contrato F3↔F4 — retenção na fonte e devolução como BAIXA SEM CAIXA
-- no financeiro, o vínculo nota × liquidação e o split payment só como contrato. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Não apaga nem muda dado existente (nenhuma linha tem as origens, fontes ou chaves novas).
--
-- 1. public.fin_documents: origens novas 'nota_fiscal' (crédito do cliente pela devolução) e 'nota_recebida' (conta a pagar da
--    nota recebida, F4-F3) no fim da lista (= FINANCE_ORIGINS do TypeScript); um crédito por nota de devolução (índice único
--    parcial fin_documents_fiscal_credit_key).
-- 2. public.fin_settlements: fontes novas 'retencao' e 'devolucao' (= SETTLEMENT_SOURCES); bank_account_id passa a aceitar
--    NULL SÓ nessas duas fontes (fin_settlements_cash_account_check) e, sem conta, sem multa, juros nem desconto
--    (fin_settlements_no_cash_amounts_check). dz23_private.fin_settlement_apply ganha a conferência do estorno com
--    IS DISTINCT FROM (conta nula) e a mesma fonte do original; o resto do corpo é o da 20261203000300.
-- 3. dz23_private.f4_finance_system_category(inquilino, empresa, chave) RETURNS uuid, SECURITY DEFINER: cria na primeira vez a
--    categoria de SISTEMA do contrato ('impostos_retidos' "Impostos retidos na fonte" e 'devolucoes_notas' "Devoluções de notas
--    fiscais", despesa, grupo deducoes; id dz23:f4:finance-system-category:v1), só para a empresa da TRANSAÇÃO
--    (dz23.tenant_id/dz23.company_id) e se a empresa existir no inquilino; nome já usado → "<nome> (sistema)". EXECUTE só dz23_app.
-- 4. public.fiscal_settlement_links: uma linha por (nota, título) — bruto, retido por tributo, líquido esperado, recebido,
--    desconto, diferença, estado (pendente | conferido | divergente) e motivo, retenção pendente, última baixa, split
--    (pendente_norma | nao_aplicavel; segregated_* e split_reference sempre NULL na v1) e a versão do contrato
--    ('fiscal-finance-contract:v1'). CHECKs: líquido = bruto − Σ retido; diferença = líquido − recebido; conferido ⇒ diferença 0 e
--    sem motivo; divergente ⇒ com motivo; pendente ⇒ sem motivo. RLS ENABLE + FORCE pela empresa; dz23_app: SELECT, INSERT e UPDATE
--    das colunas calculadas (é uma projeção recalculada pela F4); sem DELETE.
-- Bloco final (falha fechada): restrições, índices, RLS, políticas, privilégios e TODA função SECURITY DEFINER (dono, search_path,
-- ACL). lock_timeout curto (ALTER em fin_documents/fin_settlements pega trava por instantes).
-- Reversão manual: scripts/down/20261210001370_f4_liquidacao_e_retencoes.sql (recusa com dado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4h4_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fin_documents', 'public.fin_settlements', 'public.fin_categories', 'public.fiscal_documents',
                                    'public.fiscal_document_origins', 'public.accounting_event_cursors'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210001360 (emissão automática) precisam estar aplicadas.';
    END IF;
  END LOOP;
END
$f4h4_role$;

-- 1. Origens do título ---------------------------------------------------------------------------------------------------
ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_origin_check;
ALTER TABLE public.fin_documents
  ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (ARRAY['manual'::text, 'venda'::text, 'contrato'::text, 'pdv'::text, 'comissao'::text, 'conciliacao'::text, 'dda'::text, 'importacao'::text, 'migracao'::text, 'renegociacao'::text, 'recorrencia'::text, 'agente'::text, 'cobranca'::text, 'nota_fiscal'::text, 'nota_recebida'::text]));
ALTER TABLE public.fin_documents
  ADD CONSTRAINT fin_documents_fiscal_ref_check CHECK ((origin <> ALL (ARRAY['nota_fiscal'::text, 'nota_recebida'::text]))
    OR (origin_ref IS NOT NULL AND origin_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text));
CREATE UNIQUE INDEX fin_documents_fiscal_credit_key ON public.fin_documents USING btree (tenant_id, company_id, origin_ref) WHERE (origin = 'nota_fiscal'::text);

-- 2. Baixa sem caixa ------------------------------------------------------------------------------------------------------
ALTER TABLE public.fin_settlements DROP CONSTRAINT fin_settlements_source_check;
ALTER TABLE public.fin_settlements
  ADD CONSTRAINT fin_settlements_source_check CHECK (source = ANY (ARRAY['manual'::text, 'conciliacao'::text, 'cobranca'::text, 'pdv'::text, 'lote'::text, 'migracao'::text, 'renegociacao'::text, 'retencao'::text, 'devolucao'::text]));
ALTER TABLE public.fin_settlements ALTER COLUMN bank_account_id DROP NOT NULL;
ALTER TABLE public.fin_settlements
  ADD CONSTRAINT fin_settlements_cash_account_check CHECK ((source = ANY (ARRAY['retencao'::text, 'devolucao'::text])) = (bank_account_id IS NULL));
ALTER TABLE public.fin_settlements
  ADD CONSTRAINT fin_settlements_no_cash_amounts_check CHECK ((bank_account_id IS NOT NULL) OR (fine_cents = 0 AND interest_cents = 0 AND discount_cents = 0));

-- Baixa/estorno → pago e situação da parcela (corpo da 20261203000300; F4-H4: estorno confere a conta com IS DISTINCT FROM e a fonte).
CREATE OR REPLACE FUNCTION dz23_private.fin_settlement_apply() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $apply$
DECLARE
  v_status text;
  v_amount bigint;
  v_paid bigint;
  v_opening date;
  v_original public.fin_settlements%ROWTYPE;
BEGIN
  SELECT installment.status, installment.amount_cents INTO v_status, v_amount
    FROM public.fin_installments AS installment
   WHERE installment.tenant_id = NEW.tenant_id AND installment.company_id = NEW.company_id AND installment.id = NEW.installment_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCE_REF_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FINANCE_REF_NOT_FOUND', DETAIL = 'Parcela da baixa não existe nesta empresa.';
  END IF;

  IF NEW.kind = 'baixa' THEN
    IF v_status NOT IN ('aberta', 'parcial') THEN
      RAISE EXCEPTION 'INSTALLMENT_NOT_OPEN' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_NOT_OPEN',
        DETAIL = 'Só dá para baixar parcela aberta ou parcial.';
    END IF;
  ELSE
    SELECT original.* INTO v_original FROM public.fin_settlements AS original
     WHERE original.tenant_id = NEW.tenant_id AND original.company_id = NEW.company_id AND original.id = NEW.reversal_of;
    IF NOT FOUND OR v_original.kind <> 'baixa' OR v_original.installment_id <> NEW.installment_id
       OR v_original.bank_account_id IS DISTINCT FROM NEW.bank_account_id OR v_original.source <> NEW.source OR v_original.method <> NEW.method
       OR v_original.principal_cents <> NEW.principal_cents OR v_original.fine_cents <> NEW.fine_cents
       OR v_original.interest_cents <> NEW.interest_cents OR v_original.discount_cents <> NEW.discount_cents
       OR v_original.total_cents <> NEW.total_cents THEN
      RAISE EXCEPTION 'SETTLEMENT_REVERSAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_REVERSAL_MISMATCH',
        DETAIL = 'O estorno repete a baixa original: mesma parcela, conta, fonte, forma e valores.';
    END IF;
    IF v_status NOT IN ('aberta', 'parcial', 'paga') THEN
      RAISE EXCEPTION 'INSTALLMENT_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_STATUS_INVALID',
        DETAIL = 'Parcela cancelada ou renegociada não recebe estorno.';
    END IF;
  END IF;

  SELECT account.opening_date INTO v_opening FROM public.fin_bank_accounts AS account
   WHERE account.tenant_id = NEW.tenant_id AND account.company_id = NEW.company_id AND account.id = NEW.bank_account_id;
  IF FOUND AND NEW.paid_on < v_opening THEN
    RAISE EXCEPTION 'DZ23_FIN_BEFORE_OPENING' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_BEFORE_OPENING',
      DETAIL = 'A data da baixa é anterior à abertura da conta.';
  END IF;

  SELECT COALESCE(pg_catalog.sum(CASE WHEN settlement.kind = 'baixa' THEN settlement.principal_cents ELSE -settlement.principal_cents END), 0)
    INTO v_paid
    FROM public.fin_settlements AS settlement
   WHERE settlement.tenant_id = NEW.tenant_id AND settlement.company_id = NEW.company_id AND settlement.installment_id = NEW.installment_id;
  IF v_paid > v_amount THEN
    RAISE EXCEPTION 'SETTLEMENT_EXCEEDS_OPEN' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_EXCEEDS_OPEN',
      DETAIL = 'O valor baixado passa do aberto da parcela.';
  END IF;
  IF v_paid < 0 THEN
    RAISE EXCEPTION 'SETTLEMENT_REVERSAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_REVERSAL_MISMATCH',
      DETAIL = 'O estorno passaria o pago para menos de zero.';
  END IF;

  UPDATE public.fin_installments AS installment
     SET paid_cents = v_paid,
         status = CASE
           WHEN installment.status NOT IN ('aberta', 'parcial', 'paga') THEN installment.status
           WHEN v_paid = 0 THEN 'aberta'
           WHEN v_paid = installment.amount_cents THEN 'paga'
           ELSE 'parcial'
         END,
         updated_by = NEW.created_by
   WHERE installment.tenant_id = NEW.tenant_id AND installment.company_id = NEW.company_id AND installment.id = NEW.installment_id;
  RETURN NULL;
END;
$apply$;
ALTER FUNCTION dz23_private.fin_settlement_apply() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_settlement_apply() FROM PUBLIC;

-- 3. Categorias de sistema do contrato fiscal (sob demanda) ----------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_finance_system_category(p_tenant_id text, p_company_id text, p_key text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $category$
DECLARE
  v_id uuid;
  v_name text;
BEGIN
  -- Só a empresa da TRANSAÇÃO (as mesmas variáveis do RLS de quem chama) e só se ela existir no inquilino.
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_tenant_id = '' OR p_company_id = ''
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true)
     OR NOT EXISTS (SELECT 1 FROM public.companies AS company WHERE company.id::text = p_company_id AND company.tenant_id = p_tenant_id) THEN
    RAISE EXCEPTION 'FINANCE_SYSTEM_CATEGORY_SCOPE_MISMATCH' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_SYSTEM_CATEGORY_SCOPE_MISMATCH',
      DETAIL = 'A categoria de sistema só nasce para a empresa da transação.';
  END IF;
  v_name := CASE p_key WHEN 'impostos_retidos' THEN 'Impostos retidos na fonte' WHEN 'devolucoes_notas' THEN 'Devoluções de notas fiscais' END;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'FINANCE_SYSTEM_CATEGORY_UNKNOWN' USING ERRCODE = '22023', HINT = 'DZ23_FINANCE_SYSTEM_CATEGORY_UNKNOWN',
      DETAIL = 'Chave de categoria de sistema fora do contrato fiscal.';
  END IF;
  SELECT category.id INTO v_id FROM public.fin_categories AS category
   WHERE category.tenant_id = p_tenant_id AND category.company_id = p_company_id AND category.system_key = p_key;
  IF FOUND THEN
    RETURN v_id;
  END IF;
  PERFORM 1 FROM public.fin_categories AS category
   WHERE category.tenant_id = p_tenant_id AND category.company_id = p_company_id AND category.parent_id IS NULL
     AND pg_catalog.lower(pg_catalog.btrim(category.name)) = pg_catalog.lower(v_name);
  IF FOUND THEN
    v_name := v_name || ' (sistema)';
  END IF;
  INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, system_key, "position", created_by)
  VALUES (dz23_private.deterministic_uuid('dz23:f4:finance-system-category:v1', ARRAY[p_tenant_id, p_company_id, p_key]), p_tenant_id, p_company_id, v_name,
          'despesa', 'deducoes', p_key, 900, 'sistema:contrato-fiscal')
  ON CONFLICT DO NOTHING;
  SELECT category.id INTO v_id FROM public.fin_categories AS category
   WHERE category.tenant_id = p_tenant_id AND category.company_id = p_company_id AND category.system_key = p_key;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCE_SYSTEM_CATEGORY_MISSING' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_SYSTEM_CATEGORY_MISSING',
      DETAIL = 'Não foi possível criar a categoria de sistema do contrato fiscal.';
  END IF;
  RETURN v_id;
END;
$category$;
ALTER FUNCTION dz23_private.f4_finance_system_category(text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_finance_system_category(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_finance_system_category(text, text, text) TO dz23_app;

-- 4. Vínculo nota × liquidação ---------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_settlement_links (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    fiscal_document_id uuid NOT NULL,
    fin_document_id uuid,
    gross_cents bigint NOT NULL,
    withheld_iss_cents bigint DEFAULT 0 NOT NULL,
    withheld_irrf_cents bigint DEFAULT 0 NOT NULL,
    withheld_pis_retido_cents bigint DEFAULT 0 NOT NULL,
    withheld_cofins_retido_cents bigint DEFAULT 0 NOT NULL,
    withheld_csll_cents bigint DEFAULT 0 NOT NULL,
    withheld_inss_cents bigint DEFAULT 0 NOT NULL,
    expected_net_cents bigint NOT NULL,
    settled_cents bigint DEFAULT 0 NOT NULL,
    discount_cents bigint DEFAULT 0 NOT NULL,
    difference_cents bigint NOT NULL,
    state text NOT NULL,
    reason text,
    withholding_pending boolean DEFAULT false NOT NULL,
    last_settlement_id uuid,
    settled_on date,
    split_status text DEFAULT 'pendente_norma'::text NOT NULL,
    segregated_ibs_cents bigint,
    segregated_cbs_cents bigint,
    split_reference text,
    contract_version text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fiscal_settlement_links_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_settlement_links_pair_key UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, fiscal_document_id, fin_document_id),
    CONSTRAINT fiscal_settlement_links_fiscal_document_fkey FOREIGN KEY (tenant_id, company_id, fiscal_document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_settlement_links_fin_document_fkey FOREIGN KEY (tenant_key, company_key, fin_document_id) REFERENCES public.fin_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_settlement_links_settlement_fkey FOREIGN KEY (tenant_key, company_key, last_settlement_id) REFERENCES public.fin_settlements (tenant_id, company_id, id),
    CONSTRAINT fiscal_settlement_links_cents_check CHECK (gross_cents BETWEEN 0 AND 9007199254740991
      AND withheld_iss_cents BETWEEN 0 AND 9007199254740991 AND withheld_irrf_cents BETWEEN 0 AND 9007199254740991
      AND withheld_pis_retido_cents BETWEEN 0 AND 9007199254740991 AND withheld_cofins_retido_cents BETWEEN 0 AND 9007199254740991
      AND withheld_csll_cents BETWEEN 0 AND 9007199254740991 AND withheld_inss_cents BETWEEN 0 AND 9007199254740991
      AND settled_cents BETWEEN 0 AND 9007199254740991 AND discount_cents BETWEEN 0 AND 9007199254740991
      AND expected_net_cents BETWEEN -9007199254740991 AND 9007199254740991 AND difference_cents BETWEEN -9007199254740991 AND 9007199254740991),
    CONSTRAINT fiscal_settlement_links_expected_check CHECK (expected_net_cents = gross_cents - (withheld_iss_cents + withheld_irrf_cents + withheld_pis_retido_cents
      + withheld_cofins_retido_cents + withheld_csll_cents + withheld_inss_cents)),
    CONSTRAINT fiscal_settlement_links_difference_check CHECK (difference_cents = expected_net_cents - settled_cents),
    CONSTRAINT fiscal_settlement_links_state_check CHECK (state = ANY (ARRAY['pendente'::text, 'conferido'::text, 'divergente'::text])),
    CONSTRAINT fiscal_settlement_links_reason_check CHECK ((reason IS NULL) OR (reason = ANY (ARRAY['desconto_concedido'::text, 'pago_a_mais'::text, 'nota_cancelada'::text,
      'retencao_pendente'::text, 'titulo_renegociado'::text, 'titulo_cancelado'::text, 'nota_devolvida'::text]))),
    CONSTRAINT fiscal_settlement_links_state_reason_check CHECK (((state = 'conferido'::text) AND (difference_cents = 0) AND (reason IS NULL))
      OR ((state = 'pendente'::text) AND (reason IS NULL)) OR ((state = 'divergente'::text) AND (reason IS NOT NULL))),
    CONSTRAINT fiscal_settlement_links_pending_check CHECK ((NOT withholding_pending) OR (state = 'divergente'::text)),
    CONSTRAINT fiscal_settlement_links_split_status_check CHECK (split_status = ANY (ARRAY['nao_aplicavel'::text, 'pendente_norma'::text])),
    -- ADR-0006 §2.5: reservados na v1 (tirar este CHECK exige fiscal-finance-contract:v2).
    CONSTRAINT fiscal_settlement_links_split_reserved_check CHECK ((segregated_ibs_cents IS NULL) AND (segregated_cbs_cents IS NULL) AND (split_reference IS NULL)),
    CONSTRAINT fiscal_settlement_links_contract_check CHECK (contract_version = 'fiscal-finance-contract:v1'::text),
    CONSTRAINT fiscal_settlement_links_actor_check CHECK ((pg_catalog.char_length(pg_catalog.btrim(created_by)) BETWEEN 1 AND 200)
      AND ((updated_by IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(updated_by)) BETWEEN 1 AND 200)))
);

COMMENT ON TABLE public.fiscal_settlement_links IS
  'F4-H4 (ADR-0006 §2.3): vínculo nota × título da F3 (conferência da liquidação). Projeção recalculada pela F4 a cada fato da nota e pelo cursor fiscal-liquidacao; differenceCents = líquido esperado − recebido; split só como contrato (pendente_norma).';

CREATE INDEX fiscal_settlement_links_fin_document_idx ON public.fiscal_settlement_links USING btree (tenant_id, company_id, fin_document_id) WHERE (fin_document_id IS NOT NULL);
CREATE INDEX fiscal_settlement_links_state_idx ON public.fiscal_settlement_links USING btree (tenant_id, company_id, state) WHERE (state <> 'conferido'::text);

ALTER TABLE public.fiscal_settlement_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_settlement_links FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_settlement_links_app_select ON public.fiscal_settlement_links FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_settlement_links_app_insert ON public.fiscal_settlement_links FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_settlement_links_app_update ON public.fiscal_settlement_links FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_settlement_links_migrator ON public.fiscal_settlement_links TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_settlement_links FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_settlement_links FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_settlement_links TO dz23_app;
GRANT UPDATE (gross_cents, withheld_iss_cents, withheld_irrf_cents, withheld_pis_retido_cents, withheld_cofins_retido_cents, withheld_csll_cents, withheld_inss_cents,
  expected_net_cents, settled_cents, discount_cents, difference_cents, state, reason, withholding_pending, last_settlement_id, settled_on, split_status, contract_version,
  updated_at, updated_by) ON TABLE public.fiscal_settlement_links TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------------
DO $f4h4_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_def text;
  v_role text;
  v_name text;
  v_function text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_def FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.fin_documents'::pg_catalog.regclass AND c.conname = 'fin_documents_origin_check' AND c.convalidated;
  IF v_def IS NULL OR pg_catalog.strpos(v_def, '''nota_fiscal''::text') = 0 OR pg_catalog.strpos(v_def, '''nota_recebida''::text') = 0
     OR pg_catalog.strpos(v_def, '''cobranca''::text') = 0 THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_CHECK:origin:%', COALESCE(v_def, 'ausente');
  END IF;
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_def FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.fin_settlements'::pg_catalog.regclass AND c.conname = 'fin_settlements_source_check' AND c.convalidated;
  IF v_def IS NULL OR pg_catalog.strpos(v_def, '''retencao''::text') = 0 OR pg_catalog.strpos(v_def, '''devolucao''::text') = 0 THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_CHECK:source:%', COALESCE(v_def, 'ausente');
  END IF;
  FOREACH v_name IN ARRAY ARRAY['fin_settlements_cash_account_check', 'fin_settlements_no_cash_amounts_check'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                    WHERE c.conrelid = 'public.fin_settlements'::pg_catalog.regclass AND c.conname = v_name AND c.contype = 'c' AND c.convalidated) THEN
      RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_CHECK:%', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i WHERE i.indexrelid = pg_catalog.to_regclass('public.fin_documents_fiscal_credit_key') AND i.indisunique AND i.indisvalid) THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_CHECK:fin_documents_fiscal_credit_key';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.fiscal_settlement_links'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_settlement_links'::pg_catalog.regclass) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_settlement_links', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_settlement_links', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_settlement_links', 'SELECT,INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_settlement_links', 'state', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_PRIVILEGE:dz23_app';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'fiscal_document_id', 'fin_document_id', 'created_at', 'created_by',
                                'segregated_ibs_cents', 'segregated_cbs_cents', 'split_reference'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_settlement_links', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_PRIVILEGE:dz23_app:update:%', v_name;
    END IF;
  END LOOP;

  -- Funções desta migração: dono dz23_migrator, search_path fixo; a da categoria só com EXECUTE para dz23_app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_settlement_apply()', 'dz23_private.f4_finance_system_category(text,text,text)'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
       OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function::pg_catalog.regprocedure
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl
                                           WHERE acl.grantee <> p.proowner
                                             AND NOT (v_function = 'dz23_private.f4_finance_system_category(text,text,text)'
                                                      AND acl.grantee = (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app')
                                                      AND acl.privilege_type = 'EXECUTE')))) THEN
      RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_FUNCTION_UNSAFE:%', v_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f4_finance_system_category(text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_PRIVILEGE:dz23_app:execute';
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
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4h4_check$;

SET LOCAL search_path TO DEFAULT;
