-- FIX-O11A (REQ-F5-011, caminho INVERSO do M-03 da revisão independente F5-J3): uma conta a pagar por compra real quando a
-- conta da nota recebida foi lançada pela tela da F4 ANTES de a mercadoria ser recebida à mão (recebimento manual SEM nota).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado; não cria tabela.
--
-- "Nota com conta da F4 em aberto" de um recebimento manual = nota recebida cujo emitente é o documento (CNPJ/CPF) do
-- fornecedor do recebimento, que JÁ tem conta a pagar própria (fin_documents de origem nota_recebida, a da F4), ainda sem
-- entrada nenhuma (purchase_xml_entries: nem XML, nem vínculo com recebimento, nem importação), emitida até 90 dias antes ou
-- depois da confirmação do recebimento (sem data de emissão: de agora) e que ninguém marcou como "outra compra" para ESTE
-- recebimento (public.purchase_note_receipt_dismissals, da 20261213001500). É a MESMA regra da 20261213001500 lida do outro
-- lado. O app confere antes (backend/api/src/purchases/payables/open-manual-receipts.ts, `openNotesFor`, com a nota travada) e
-- responde 409 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE em pt-BR com a nota e o caminho do vínculo; o banco é a rede de segurança:
--
-- dz23_private.purchase_receipt_open_note_payable_guard() (SECURITY INVOKER, search_path pg_catalog, dono dz23_migrator, sem
-- PUBLIC) no gatilho purchase_receipts BEFORE UPDATE OF payable_document_id: o recebimento MANUAL, sem nota ligada, ganhar uma
-- conta NOVA dele (origem compra) enquanto o fornecedor tem nota com conta da F4 em aberto é recusado (seriam duas contas para a
-- mesma compra). Passam: o recebimento que passa a usar a conta da própria nota (origem nota_recebida — o "confirmar e ligar"),
-- o recebimento que liga à nota na mesma gravação (received_fiscal_document_id preenchido — o vínculo), o recebimento em modo
-- XML e a troca de uma conta já gravada (que outras guardas recusam).
-- Recusa: 23514 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE com as notas no DETAIL.
-- Permissões: nenhuma tabela nova e nenhum GRANT novo (a função roda com os direitos de quem grava, sob a RLS da empresa).
-- Dados existentes: o gatilho só vale para gravações novas (nada é revalidado). Antes de travar, a migração CONTA os casos
-- históricos (recebimento manual com conta compra, sem nota, e nota do mesmo fornecedor com conta da F4 em aberto) e avisa
-- (NOTICE) — eles pedem decisão de gente (ligar, ou cancelar uma das contas no Financeiro), não correção automática.
-- Ordem de reversão: o down/ desta sai ANTES dos da 20261213001500 (a decisão "outra compra" que a função lê) e da
-- 20261213000500 (a tabela do gatilho). Reversão manual: scripts/down/20261213001600_f5_conta_da_nota_x_recebimento_manual.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = notice;
SELECT pg_catalog.set_config('search_path', '', true);

DO $o11a_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.purchase_receipts') IS NULL
     OR pg_catalog.to_regclass('public.purchase_xml_entries') IS NULL
     OR pg_catalog.to_regclass('public.purchase_note_receipt_dismissals') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL
     OR pg_catalog.to_regclass('public.fin_documents') IS NULL
     OR pg_catalog.to_regclass('public.parties') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_DEPENDENCY_MISSING:%', 'recebimentos (F5-C2), entrada por XML (F5-C3), decisão "outra compra" (FIX-O10B), notas recebidas (F4), títulos (F3) e cadastro (F2)'
      USING HINT = 'As migrações até a 20261213001500 precisam estar aplicadas.';
  END IF;
END
$o11a_role$;

-- 0. Dados existentes: conta e avisa (não trava o que já está gravado) --------------------------------------------------
DO $o11a_existing$
DECLARE
  v_cases bigint;
BEGIN
  SELECT pg_catalog.count(DISTINCT r.id) INTO v_cases
    FROM public.purchase_receipts AS r
    JOIN public.fin_documents AS c ON c.tenant_id = r.tenant_id AND c.company_id = r.company_id AND c.id = r.payable_document_id AND c.origin = 'compra'
    JOIN public.parties AS p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id AND p.id = r.supplier_party_id
    JOIN public.fiscal_received_documents AS d
      ON d.tenant_key = p.tenant_id AND d.company_key = p.company_id AND pg_catalog.upper(d.issuer_cnpj) = pg_catalog.upper(p.document_value)
    JOIN public.fin_documents AS f ON f.tenant_id = d.tenant_key AND f.company_id = d.company_key AND f.id = d.payable_document_id AND f.origin = 'nota_recebida'
   WHERE r.source = 'manual' AND r.status = 'confirmado' AND r.received_fiscal_document_id IS NULL
     AND r.confirmed_at >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
     AND r.confirmed_at <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'
     AND NOT EXISTS (SELECT 1 FROM public.purchase_xml_entries AS e
                      WHERE e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.received_fiscal_document_id = d.id)
     AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                      WHERE x.tenant_id = r.tenant_id AND x.company_id = r.company_id AND x.received_fiscal_document_id = d.id AND x.receipt_id = r.id);
  IF v_cases > 0 THEN
    RAISE NOTICE 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_CASOS_ANTIGOS:%', v_cases
      USING HINT = 'Recebimentos manuais com conta própria e nota do mesmo fornecedor que já virou conta pela F4 sem recebimento ligado. Confira cada um: ligue (o vínculo recusa contas diferentes até uma ser cancelada no Financeiro) ou registre que é outra compra.';
  END IF;
END
$o11a_existing$;

-- 1. Guarda: recebimento manual não ganha conta nova enquanto a nota do fornecedor já é conta da F4 ------------------------

CREATE FUNCTION dz23_private.purchase_receipt_open_note_payable_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_ids text;
BEGIN
  IF CURRENT_USER = 'dz23_migrator' THEN
    RETURN NEW;
  END IF;
  IF NEW.source <> 'manual' OR NEW.received_fiscal_document_id IS NOT NULL OR OLD.payable_document_id IS NOT NULL OR NEW.payable_document_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- Só a conta NOVA do próprio recebimento; a conta da nota (origem nota_recebida) é o "confirmar e ligar" (passa).
  PERFORM 1 FROM public.fin_documents AS c
   WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND c.id = NEW.payable_document_id AND c.origin = 'compra';
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  SELECT pg_catalog.string_agg(d.id::text, ', ' ORDER BY d.id) INTO v_ids
    FROM public.parties AS p
    JOIN public.fiscal_received_documents AS d
      ON d.tenant_key = p.tenant_id AND d.company_key = p.company_id AND pg_catalog.upper(d.issuer_cnpj) = pg_catalog.upper(p.document_value)
    JOIN public.fin_documents AS f ON f.tenant_id = d.tenant_key AND f.company_id = d.company_key AND f.id = d.payable_document_id AND f.origin = 'nota_recebida'
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.supplier_party_id
     AND COALESCE(NEW.confirmed_at, pg_catalog.now()) >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
     AND COALESCE(NEW.confirmed_at, pg_catalog.now()) <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'
     AND NOT EXISTS (SELECT 1 FROM public.purchase_xml_entries AS e
                      WHERE e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.received_fiscal_document_id = d.id)
     AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                      WHERE x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id AND x.received_fiscal_document_id = d.id AND x.receipt_id = NEW.id);
  IF v_ids IS NOT NULL THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE',
      DETAIL = 'Há nota recebida do mesmo fornecedor que já virou conta a pagar pela F4 e não tem recebimento ligado (' || v_ids || '): ligue o recebimento à nota ou registre que é outra compra.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_receipt_open_note_payable_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_open_note_payable_guard() FROM PUBLIC;

-- Nome com _a_: dispara ANTES das outras guardas da tabela (ordem alfabética), com a mensagem própria.
CREATE TRIGGER trg_purchase_receipts_a_open_note_payable BEFORE UPDATE OF payable_document_id ON public.purchase_receipts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_receipt_open_note_payable_guard();

-- 2. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------------
DO $o11a_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_function text := 'dz23_private.purchase_receipt_open_note_payable_guard()';
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.purchase_receipts'::pg_catalog.regclass
         AND t.tgname = 'trg_purchase_receipts_a_open_note_payable') <> 1 THEN
    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_FUNCTION_UNSAFE:%', v_function;
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = v_function::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_FUNCTION_PUBLIC:%', v_function;
  END IF;
  -- A tabela das decisões continua com RLS ENABLE + FORCE (a função depende dela para o "outra compra").
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.purchase_note_receipt_dismissals'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_RLS_MISSING';
  END IF;
END
$o11a_check$;

SET LOCAL search_path TO DEFAULT;
