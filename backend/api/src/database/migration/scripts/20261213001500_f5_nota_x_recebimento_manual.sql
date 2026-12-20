-- FIX-O10B (M-03 da revisão independente F5-J3): uma entrada de estoque e uma conta a pagar por compra real quando a
-- mercadoria foi recebida à mão (recebimento manual SEM nota) e a nota do mesmo fornecedor chega depois. Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado.
--
-- "Recebimento manual em aberto" de uma nota recebida = recebimento de compra de origem manual, CONFIRMADO, sem nota ligada,
-- do fornecedor cujo documento (CNPJ/CPF) é o emitente da nota, confirmado até 90 dias antes ou depois da emissão da nota (sem
-- data de emissão: de agora), que ninguém marcou como "outra compra" para esta nota, e a nota ainda sem entrada nenhuma
-- (purchase_xml_entries). O app confere a mesma regra (backend/api/src/purchases/payables/open-manual-receipts.ts) e responde
-- 409 em pt-BR com a lista e o caminho do vínculo; o banco é a rede de segurança:
--
-- 1. public.purchase_note_receipt_dismissals: "esta nota NÃO é deste recebimento manual" (é outra compra), por par nota ×
--    recebimento (UNIQUE), com o motivo (10 a 500 caracteres) e quem decidiu; só inserção (gatilho); RLS ENABLE + FORCE pela
--    empresa; dz23_app só SELECT e INSERT.
-- 2. dz23_private.purchase_note_open_manual_receipt_guard() (SECURITY INVOKER, search_path pg_catalog), em dois gatilhos:
--    - purchase_xml_entries BEFORE INSERT: a entrada por XML (kind entrada_xml) de uma nota com recebimento manual em aberto
--      é recusada (o estoque entraria duas vezes);
--    - fiscal_received_documents BEFORE UPDATE OF payable_document_id: a nota ganhar uma conta NOVA dela (origem
--      nota_recebida) enquanto há recebimento manual em aberto COM conta é recusado (duas contas para a mesma compra). Ligar à
--      nota a conta 'compra' do recebimento (o vínculo) e a nota que já tem entrada (vínculo/XML) passam.
--    Recusa: 23514 PURCHASE_NOTE_OPEN_MANUAL_RECEIPT com os recebimentos no DETAIL.
-- Dados existentes: os gatilhos só valem para gravações novas (nada é revalidado). Antes de travar, a migração CONTA os
-- casos históricos (nota que já entrou por XML ou já tem conta nota_recebida com recebimento manual em aberto do mesmo
-- fornecedor) e avisa (NOTICE) — eles pedem decisão de gente (ligar, devolver ou cancelar uma conta), não correção automática.
-- Reversão manual: scripts/down/20261213001500_f5_nota_x_recebimento_manual.sql (recusa com dado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = notice;
SELECT pg_catalog.set_config('search_path', '', true);

DO $o10b_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.purchase_receipts') IS NULL
     OR pg_catalog.to_regclass('public.purchase_xml_entries') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL
     OR pg_catalog.to_regclass('public.fin_documents') IS NULL
     OR pg_catalog.to_regclass('public.parties') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_DEPENDENCY_MISSING:%', 'recebimentos (F5-C2), entrada por XML (F5-C3), notas recebidas (F4), títulos (F3) e cadastro (F2)'
      USING HINT = 'As migrações até a 20261213001300 precisam estar aplicadas.';
  END IF;
END
$o10b_role$;

-- 0. Dados existentes: conta e avisa (não trava o que já está gravado) --------------------------------------------------
DO $o10b_existing$
DECLARE
  v_cases bigint;
BEGIN
  SELECT pg_catalog.count(DISTINCT d.id) INTO v_cases
    FROM public.fiscal_received_documents AS d
    JOIN public.parties AS p ON p.tenant_id = d.tenant_key AND p.company_id = d.company_key AND pg_catalog.upper(p.document_value) = pg_catalog.upper(d.issuer_cnpj)
    JOIN public.purchase_receipts AS r ON r.tenant_id = p.tenant_id AND r.company_id = p.company_id AND r.supplier_party_id = p.id
   WHERE r.source = 'manual' AND r.status = 'confirmado' AND r.received_fiscal_document_id IS NULL
     AND r.confirmed_at >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
     AND r.confirmed_at <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'
     AND (EXISTS (SELECT 1 FROM public.purchase_xml_entries AS e
                   WHERE e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.received_fiscal_document_id = d.id AND e.kind = 'entrada_xml')
          OR EXISTS (SELECT 1 FROM public.fin_documents AS f
                      WHERE f.tenant_id = d.tenant_key AND f.company_id = d.company_key AND f.id = d.payable_document_id AND f.origin = 'nota_recebida'));
  IF v_cases > 0 THEN
    RAISE NOTICE 'DZ23_F5_NOTA_X_RECEBIMENTO_CASOS_ANTIGOS:%', v_cases
      USING HINT = 'Notas que já entraram por XML (ou já viraram conta) com recebimento manual em aberto do mesmo fornecedor. Confira cada uma: ligue, devolva ou cancele a conta em duplicidade.';
  END IF;
END
$o10b_existing$;

-- 1. "É outra compra": nota × recebimento manual dispensado ----------------------------------------------------------------

CREATE TABLE public.purchase_note_receipt_dismissals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    received_fiscal_document_id uuid NOT NULL,
    received_tenant_id uuid GENERATED ALWAYS AS ((tenant_id)::uuid) STORED,
    received_company_id uuid GENERATED ALWAYS AS ((company_id)::uuid) STORED,
    receipt_id uuid NOT NULL,
    reason text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_note_receipt_dismissals_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_note_receipt_dismissals_pair_key UNIQUE (tenant_id, company_id, received_fiscal_document_id, receipt_id),
    CONSTRAINT purchase_note_receipt_dismissals_receipt_fkey FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id),
    CONSTRAINT purchase_note_receipt_dismissals_note_fkey FOREIGN KEY (received_tenant_id, received_company_id, received_fiscal_document_id)
      REFERENCES public.fiscal_received_documents(tenant_id, company_id, id),
    CONSTRAINT purchase_note_receipt_dismissals_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_note_receipt_dismissals_reason_check CHECK (pg_catalog.char_length(pg_catalog.btrim(reason)) BETWEEN 10 AND 500),
    CONSTRAINT purchase_note_receipt_dismissals_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.purchase_note_receipt_dismissals IS
  'FIX-O10B: a nota recebida NÃO é deste recebimento manual (é outra compra), decidido por quem aprova compras, com o motivo. Só inserção.';

CREATE INDEX purchase_note_receipt_dismissals_receipt_idx ON public.purchase_note_receipt_dismissals USING btree (tenant_id, company_id, receipt_id);

CREATE FUNCTION dz23_private.purchase_note_receipt_dismissal_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  RAISE EXCEPTION 'PURCHASE_NOTE_RECEIPT_DISMISSAL_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_NOTE_RECEIPT_DISMISSAL_APPEND_ONLY',
    DETAIL = 'A decisão "é outra compra" é só de inserção.';
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_note_receipt_dismissal_append_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_note_receipt_dismissal_append_only() FROM PUBLIC;
CREATE TRIGGER trg_purchase_note_receipt_dismissals_append_only BEFORE UPDATE OR DELETE ON public.purchase_note_receipt_dismissals
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_note_receipt_dismissal_append_only();

ALTER TABLE public.purchase_note_receipt_dismissals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_note_receipt_dismissals FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_note_receipt_dismissals_app_select ON public.purchase_note_receipt_dismissals FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY purchase_note_receipt_dismissals_app_insert ON public.purchase_note_receipt_dismissals FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY purchase_note_receipt_dismissals_migrator ON public.purchase_note_receipt_dismissals TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.purchase_note_receipt_dismissals FROM PUBLIC;
REVOKE ALL ON TABLE public.purchase_note_receipt_dismissals FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.purchase_note_receipt_dismissals TO dz23_app;

-- 2. Guarda: nota com recebimento manual em aberto não entra de novo no estoque nem ganha outra conta ----------------------

CREATE FUNCTION dz23_private.purchase_note_open_manual_receipt_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_note uuid;
  v_tenant text;
  v_company text;
  v_payable_only boolean;
  v_ids text;
BEGIN
  IF CURRENT_USER = 'dz23_migrator' THEN
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'purchase_xml_entries' THEN
    IF NEW.kind <> 'entrada_xml' OR NEW.received_fiscal_document_id IS NULL THEN
      RETURN NEW;
    END IF;
    v_note := NEW.received_fiscal_document_id;
    v_tenant := NEW.tenant_id;
    v_company := NEW.company_id;
    v_payable_only := false;
  ELSE
    IF OLD.payable_document_id IS NOT NULL OR NEW.payable_document_id IS NULL THEN
      RETURN NEW;
    END IF;
    -- Só a conta NOVA da própria nota; a conta 'compra' do recebimento ligada à nota é o vínculo (passa).
    PERFORM 1 FROM public.fin_documents AS f
     WHERE f.tenant_id = NEW.tenant_id::text AND f.company_id = NEW.company_id::text AND f.id = NEW.payable_document_id AND f.origin = 'nota_recebida';
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
    v_note := NEW.id;
    -- tenant_key/company_key são geradas: num gatilho BEFORE ainda não estão calculadas em NEW.
    v_tenant := NEW.tenant_id::text;
    v_company := NEW.company_id::text;
    v_payable_only := true;
  END IF;
  -- Nota que já tem entrada (vínculo com recebimento, XML ou importação) não tem recebimento em aberto.
  PERFORM 1 FROM public.purchase_xml_entries AS e WHERE e.tenant_id = v_tenant AND e.company_id = v_company AND e.received_fiscal_document_id = v_note;
  IF FOUND THEN
    RETURN NEW;
  END IF;
  SELECT pg_catalog.string_agg(r.id::text, ', ' ORDER BY r.confirmed_at, r.id) INTO v_ids
    FROM public.fiscal_received_documents AS d
    JOIN public.parties AS p ON p.tenant_id = d.tenant_key AND p.company_id = d.company_key AND pg_catalog.upper(p.document_value) = pg_catalog.upper(d.issuer_cnpj)
    JOIN public.purchase_receipts AS r ON r.tenant_id = p.tenant_id AND r.company_id = p.company_id AND r.supplier_party_id = p.id
   WHERE d.tenant_key = v_tenant AND d.company_key = v_company AND d.id = v_note
     AND r.source = 'manual' AND r.status = 'confirmado' AND r.received_fiscal_document_id IS NULL
     AND r.confirmed_at >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
     AND r.confirmed_at <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'
     AND (NOT v_payable_only OR r.payable_document_id IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                      WHERE x.tenant_id = r.tenant_id AND x.company_id = r.company_id AND x.received_fiscal_document_id = d.id AND x.receipt_id = r.id);
  IF v_ids IS NOT NULL THEN
    RAISE EXCEPTION 'PURCHASE_NOTE_OPEN_MANUAL_RECEIPT' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_NOTE_OPEN_MANUAL_RECEIPT',
      DETAIL = 'Há recebimento manual em aberto do mesmo fornecedor (' || v_ids || '): ligue a nota ao recebimento ou registre que é outra compra.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_note_open_manual_receipt_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_note_open_manual_receipt_guard() FROM PUBLIC;

-- Nome com _a_: dispara ANTES das outras guardas da tabela (ordem alfabética), com a mensagem própria.
CREATE TRIGGER trg_purchase_xml_entries_a_open_manual_receipt BEFORE INSERT ON public.purchase_xml_entries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_note_open_manual_receipt_guard();
CREATE TRIGGER trg_fiscal_received_documents_a_open_manual_receipt BEFORE UPDATE OF payable_document_id ON public.fiscal_received_documents
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_note_open_manual_receipt_guard();

-- 3. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------------
DO $o10b_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_privilege text;
  v_function text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.purchase_note_receipt_dismissals'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.purchase_note_receipt_dismissals'::pg_catalog.regclass) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.purchase_note_receipt_dismissals', v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_PRIVILEGE:%:%', v_role, v_privilege;
      END IF;
    END LOOP;
    IF v_role <> 'dz23_app' THEN
      FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
        IF pg_catalog.has_any_column_privilege(v_role, 'public.purchase_note_receipt_dismissals', v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_PRIVILEGE:%:%', v_role, v_privilege;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.purchase_note_receipt_dismissals', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.purchase_note_receipt_dismissals', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_PRIVILEGE:dz23_app:faltando';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.purchase_note_receipt_dismissals'::pg_catalog.regclass, 'trg_purchase_note_receipt_dismissals_append_only'),
           ('public.purchase_xml_entries'::pg_catalog.regclass, 'trg_purchase_xml_entries_a_open_manual_receipt'),
           ('public.fiscal_received_documents'::pg_catalog.regclass, 'trg_fiscal_received_documents_a_open_manual_receipt'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_TRIGGER_MISSING';
  END IF;
  FOREACH v_function IN ARRAY ARRAY['dz23_private.purchase_note_receipt_dismissal_append_only()', 'dz23_private.purchase_note_open_manual_receipt_guard()'] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
END
$o10b_check$;

SET LOCAL search_path TO DEFAULT;
