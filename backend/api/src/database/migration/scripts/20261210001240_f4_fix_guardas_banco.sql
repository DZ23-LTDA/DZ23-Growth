-- F4-FIX-DS-D: guardas do banco achadas pela auditoria da F4 (A2, M16, M2 e os itens 7 e 10 do lote). Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado existente.
--
-- 1. A2 — `cancelada` só com a prova do EVENTO de cancelamento (fiscal_documents v2). O gatilho de guarda (000550,
--    recriado na 001210) é BEFORE e os dois caminhos legítimos — o pedido de cancelamento (fiscal/events/
--    cancellation.service.ts) e a reconsulta (fiscal/issuance/issuance.service.ts) — gravam o ESTADO antes do EVENTO, na
--    mesma transação. Por isso a prova é conferida por um gatilho de restrição ADIADO (DEFERRABLE INITIALLY DEFERRED, no
--    fim da transação): a nota que vira `cancelada` precisa de uma linha em fiscal_document_events do tipo `cancelamento`,
--    resultado `sucesso` ou `registrado`, `status_after` = `cancelada`, e `cancelled_at` preenchido. A prova é por modelo
--    (o mesmo catálogo de backend/shared/src/fiscal-document-models.ts e de fiscal/events/cancellation-proof.ts):
--      - NF-e, NFC-e, CT-e, CT-e OS, CT-e Simplificado e MDF-e: protocolo do evento com 15 dígitos;
--      - DC-e, NFCom e NFGas: protocolo do evento com 16 dígitos;
--      - NFS-e municipal e NFS-e Nacional: o evento não tem nProt de SEFAZ; vale o registro do evento com a data
--        (cancelled_at), protocolo livre opcional.
--    Só nota v2; a linha antiga (model_version 1) tem o estado calculado pelo mapeamento (000550) e não entra.
-- 2. M16 — veículo `terceiro` sem RNTRC do proprietário passava no CHECK (owner_rntrc ~ '...' com NULL dá NULL, e o CHECK
--    aceita NULL). CHECK novo transport_vehicles_owner_rntrc_required_check (o antigo fica). Entra NOT VALID e só é validado
--    se nenhuma linha gravada o fere; se alguma ferir, ela continua como está e a regra vale para toda gravação nova (aviso
--    com a quantidade; a tela pede o RNTRC na próxima edição).
-- 3. Item 7 — fiscal_documents.provider_connection_ref: a identidade da conexão/credencial do emissor usada no ENVIO
--    (`<id da conexão>:<32 hex>`, integration-connection.service.ts `integrationConnectionRef`; nunca o segredo). Gravada
--    na reserva e imutável depois (o gatilho de guarda trava toda coluna fora da lista do que muda). A reconsulta só tira
--    a nota da incerteza pelo "não encontrado"/"não saiu" do emissor quando consultou pela MESMA identidade.
-- 4. Item 10 — cancelar a cobrança do ciclo do contrato (sales_contract_billings) com nota fiscal VIVA da origem
--    `<contrato>:<cobrança>` é recusado com o mesmo erro da trava da venda (SALE_LOCKED_BY_FISCAL_DOCUMENT, 42501); trocar
--    a venda da cobrança também. O gatilho trava a venda da cobrança (FOR UPDATE) antes de conferir a nota: a emissão do
--    ciclo lê a mesma venda com FOR SHARE (origin-sources.ts) e relê a cobrança depois (contract-origin.reader.ts), então
--    uma espera a outra. SECURITY DEFINER (como o guarda da venda): a conferência não depende do escopo da sessão.
-- 5. M2 — regra de operação padrão "Venda ao consumidor" (NFC-e, CFOP 5.102, só operação interna): sem ela a venda de
--    balcão de uma empresa só com as regras padrão parava em "não há regra de operação de NFC-e". O CHECK da chave padrão
--    passa a aceitar `venda_consumidor`; backfill para toda empresa (o mesmo id determinístico e as mesmas regras do
--    backfill da 000500 e de DEFAULT_OPERATION_RULES), sem alíquota nem CST (o contador completa). Empresa que já tem
--    regra com o mesmo nome fica como está (ON CONFLICT DO NOTHING pela exclusão de nome).
--
-- Reversão manual: scripts/down/20261210001240_f4_fix_guardas_banco.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $fixdsd_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_documents', 'public.fiscal_document_events', 'public.transport_vehicles',
                                    'public.sales_contract_billings', 'public.sales_documents', 'public.fiscal_operation_rules',
                                    'public.companies', 'public.audit_trail'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210001230 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.deterministic_uuid(text, text[])') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_DEPENDENCY_MISSING:%', 'dz23_private.deterministic_uuid(text, text[])';
  END IF;
END
$fixdsd_role$;

-- 1. A2: prova do evento de cancelamento, conferida no fim da transação ------------------------------------------------
-- Uma linha WHEN por modelo com motor (o teste estático compara com FISCAL_MODEL_INFO.protocolDigits).
CREATE FUNCTION dz23_private.f4_fiscal_document_cancel_proof() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $proof$
DECLARE
  v_pattern text;
BEGIN
  v_pattern := CASE NEW.type
    WHEN 'nfe' THEN '^[0-9]{15}$'
    WHEN 'nfce' THEN '^[0-9]{15}$'
    WHEN 'cte' THEN '^[0-9]{15}$'
    WHEN 'cteos' THEN '^[0-9]{15}$'
    WHEN 'cte_simplificado' THEN '^[0-9]{15}$'
    WHEN 'mdfe' THEN '^[0-9]{15}$'
    WHEN 'dce' THEN '^[0-9]{16}$'
    WHEN 'nfcom' THEN '^[0-9]{16}$'
    WHEN 'nfgas' THEN '^[0-9]{16}$'
    WHEN 'nfse' THEN NULL
    WHEN 'nfse_nacional' THEN NULL
    ELSE '^$'
  END;
  PERFORM 1 FROM public.fiscal_document_events AS e
   WHERE e.tenant_id = NEW.tenant_id AND e.company_id = NEW.company_id AND e.document_id = NEW.id
     AND e.kind = 'cancelamento' AND e.result = ANY (ARRAY['sucesso', 'registrado']) AND e.status_after = 'cancelada'
     AND (v_pattern IS NULL OR e.protocol ~ v_pattern)
   LIMIT 1;
  IF NOT FOUND OR NEW.cancelled_at IS NULL THEN
    RAISE EXCEPTION 'FISCAL_CANCEL_PROOF_MISSING' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_CANCEL_PROOF_MISSING',
      DETAIL = 'Nota só fica cancelada com o evento de cancelamento registrado pela autoridade (protocolo do evento do modelo; NFS-e: o registro com a data).';
  END IF;
  RETURN NULL;
END;
$proof$;
ALTER FUNCTION dz23_private.f4_fiscal_document_cancel_proof() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_document_cancel_proof() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER trg_fiscal_documents_v2_cancel_proof AFTER UPDATE OF canonical_status ON public.fiscal_documents
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.model_version = 2 AND NEW.canonical_status = 'cancelada' AND OLD.canonical_status IS DISTINCT FROM 'cancelada')
  EXECUTE FUNCTION dz23_private.f4_fiscal_document_cancel_proof();

-- 2. M16: veículo de terceiro com o RNTRC do proprietário ------------------------------------------------------------------
ALTER TABLE public.transport_vehicles
  ADD CONSTRAINT transport_vehicles_owner_rntrc_required_check CHECK ((ownership <> 'terceiro'::text) OR (owner_rntrc IS NOT NULL)) NOT VALID;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $fixdsd_vehicles$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.transport_vehicles WHERE ownership = 'terceiro' AND owner_rntrc IS NULL;
  IF v_rows = 0 THEN
    ALTER TABLE public.transport_vehicles VALIDATE CONSTRAINT transport_vehicles_owner_rntrc_required_check;
  ELSE
    RAISE WARNING 'DZ23_F4_FIX_DS_D_VEICULOS_SEM_RNTRC:%', v_rows
      USING HINT = 'Veículos de terceiro sem RNTRC do proprietário ficam como estão; a próxima gravação de cada um exige o RNTRC.';
  END IF;
END
$fixdsd_vehicles$;

-- 3. Item 7: identidade da conexão do envio ----------------------------------------------------------------------------------
ALTER TABLE public.fiscal_documents ADD COLUMN provider_connection_ref text;
ALTER TABLE public.fiscal_documents
  ADD CONSTRAINT fiscal_documents_provider_connection_ref_check
  CHECK ((provider_connection_ref IS NULL) OR (provider_connection_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{32}$'::text));
COMMENT ON COLUMN public.fiscal_documents.provider_connection_ref IS
  'F4-FIX-DS-D: identidade da conexão/credencial do emissor usada no envio (<id da conexão>:<SHA-256 do envelope cifrado e da URL, 32 hex>); nunca o segredo. NULL = nota anterior à coluna.';

-- 4. Item 10: cobrança do ciclo com nota viva não é cancelada ------------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_contract_billing_fiscal_lock() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $lock$
BEGIN
  IF (NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.sales_document_id IS NOT DISTINCT FROM OLD.sales_document_id)
     OR OLD.tenant_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR OLD.company_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NEW;
  END IF;
  -- A emissão do ciclo trava a venda da cobrança (FOR SHARE): o cancelamento espera ela terminar e então vê a nota.
  IF OLD.sales_document_id IS NOT NULL THEN
    PERFORM 1 FROM public.sales_documents AS s
     WHERE s.tenant_id = OLD.tenant_id AND s.company_id = OLD.company_id AND s.id = OLD.sales_document_id
       FOR UPDATE;
  END IF;
  PERFORM 1 FROM public.fiscal_documents AS d
   WHERE d.tenant_id = OLD.tenant_id::uuid AND d.company_id = OLD.company_id::uuid AND d.model_version = 2
     AND d.origin_kind = 'contrato_ciclo' AND d.origin_id = (OLD.contract_id::text || ':' || OLD.id::text)
     AND d.canonical_status = ANY (ARRAY['rascunho'::text, 'enviando'::text, 'processando'::text, 'autorizada'::text,
                                         'cancelamento_pendente'::text, 'situacao_incerta'::text, 'em_contingencia'::text])
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'SALE_LOCKED_BY_FISCAL_DOCUMENT' USING ERRCODE = '42501',
      DETAIL = 'A cobrança do contrato tem nota fiscal em andamento ou autorizada: cancele a nota antes de cancelar a cobrança.';
  END IF;
  RETURN NEW;
END;
$lock$;
REVOKE ALL ON FUNCTION dz23_private.f4_contract_billing_fiscal_lock() FROM PUBLIC;
ALTER FUNCTION dz23_private.f4_contract_billing_fiscal_lock() OWNER TO dz23_migrator;

CREATE TRIGGER trg_sales_contract_billings_fiscal_lock BEFORE UPDATE ON public.sales_contract_billings
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_contract_billing_fiscal_lock();

-- 5. M2: regra padrão "Venda ao consumidor" (NFC-e) ----------------------------------------------------------------------------
ALTER TABLE public.fiscal_operation_rules DROP CONSTRAINT fiscal_operation_rules_default_key_check;
ALTER TABLE public.fiscal_operation_rules
    ADD CONSTRAINT fiscal_operation_rules_default_key_check CHECK ((default_key IS NULL) OR (default_key = ANY (ARRAY['venda_mercadoria'::text, 'venda_producao_propria'::text, 'prestacao_servico'::text, 'devolucao_venda'::text, 'remessa'::text, 'prestacao_transporte'::text, 'servico_comunicacao'::text, 'fornecimento_gas'::text, 'venda_consumidor'::text])));

DO $fixdsd_rules$
DECLARE
  c_actor constant text := 'system:migracao-f4-fix-ds-d';
  c_migration constant text := '20261210001240';
  c_valid_from constant date := DATE '2026-01-01';
  -- Mesmas regras padrão de operation-rule.service.ts (DEFAULT_OPERATION_RULES): sem alíquota, sem CST.
  c_empty_taxes constant jsonb := '{"icms": {"cst": null, "csosn": null, "ratePpm": null, "baseReductionPpm": 0, "cBenef": null},
    "ipi": {"cst": null, "useTipi": false}, "pisCofins": {"cst": null},
    "iss": {"lc116": null, "ratePpm": null, "retained": null, "municipalTaxCode": null},
    "ibsCbs": {"cstIbsCbs": null, "cclasstrib": null}}'::jsonb;
  r record;
  v_id uuid;
  v_count integer;
BEGIN
  FOR r IN
    SELECT company.tenant_id, company.id::text AS company_id
      FROM public.companies AS company
     ORDER BY company.tenant_id, company.id
  LOOP
    v_id := dz23_private.deterministic_uuid('dz23:f4:operation-rule-default:v1', ARRAY[r.tenant_id, r.company_id, 'venda_consumidor']);
    PERFORM 1 FROM public.fiscal_operation_rules AS rule
      WHERE rule.tenant_id = r.tenant_id AND rule.company_id = r.company_id AND rule.rule_id = v_id
      LIMIT 1;
    IF FOUND THEN
      CONTINUE;
    END IF;
    INSERT INTO public.fiscal_operation_rules (tenant_id, company_id, rule_id, version, default_key, name, document_type, purpose, cfop_internal,
        cfop_interstate, cfop_export, taxes, valid_from, valid_to, validated_by, created_by)
    VALUES (r.tenant_id, r.company_id, v_id, 1, 'venda_consumidor', 'Venda ao consumidor', 'nfce', 'normal', '5102', NULL, NULL,
        c_empty_taxes, c_valid_from, NULL, NULL, c_actor)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count > 0 THEN
      INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
      VALUES (r.tenant_id, r.company_id, c_actor, 'system', 'fiscal_rule.operation_rule.backfill', 'fiscal_operation_rules', v_id::text,
              'Regra de operação padrão "Venda ao consumidor" (NFC-e) criada, sem alíquota: o contador completa CST e alíquotas.',
              pg_catalog.jsonb_build_object('after', pg_catalog.jsonb_build_object('key', 'venda_consumidor', 'documentType', 'nfce', 'cfopInternal', '5102'),
                'migration', c_migration));
    END IF;
  END LOOP;
END
$fixdsd_rules$;

-- Falha fechada: gatilhos ligados, funções do migrador fora do PUBLIC, regras e coluna no lugar ----------------------------
DO $fixdsd_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND ((t.tgrelid = 'public.fiscal_documents'::pg_catalog.regclass AND t.tgname = 'trg_fiscal_documents_v2_cancel_proof'
               AND t.tgdeferrable AND t.tginitdeferred
               AND t.tgfoid = 'dz23_private.f4_fiscal_document_cancel_proof()'::pg_catalog.regprocedure)
           OR (t.tgrelid = 'public.sales_contract_billings'::pg_catalog.regclass AND t.tgname = 'trg_sales_contract_billings_fiscal_lock'
               AND t.tgfoid = 'dz23_private.f4_contract_billing_fiscal_lock()'::pg_catalog.regprocedure))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_CHECK:gatilhos';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
       WHERE p.oid IN ('dz23_private.f4_fiscal_document_cancel_proof()'::pg_catalog.regprocedure,
                       'dz23_private.f4_contract_billing_fiscal_lock()'::pg_catalog.regprocedure)
         AND p.proowner = v_migrator AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
         AND NOT pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_CHECK:funcoes';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
       WHERE p.oid = 'dz23_private.f4_contract_billing_fiscal_lock()'::pg_catalog.regprocedure AND p.prosecdef) <> 1
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
          WHERE p.oid = 'dz23_private.f4_fiscal_document_cancel_proof()'::pg_catalog.regprocedure AND p.prosecdef) <> 0 THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_CHECK:security_definer';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
       WHERE (c.conrelid = 'public.transport_vehicles'::pg_catalog.regclass AND c.conname = 'transport_vehicles_owner_rntrc_required_check')
          OR (c.conrelid = 'public.fiscal_documents'::pg_catalog.regclass AND c.conname = 'fiscal_documents_provider_connection_ref_check')
          OR (c.conrelid = 'public.fiscal_operation_rules'::pg_catalog.regclass AND c.conname = 'fiscal_operation_rules_default_key_check'
              AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(c.oid), 'venda_consumidor') > 0)) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_CHECK:restricoes';
  END IF;
END
$fixdsd_check$;

SET LOCAL search_path TO DEFAULT;
