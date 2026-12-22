-- FIX-O13A (R2-M-01 da revisão independente 2 da F5-J3, o caminho que sobrou do M-03): uma entrada no estoque e uma conta a
-- pagar por compra real quando a NOTA entrou pela entrada por XML enquanto o recebimento manual (sem nota) da mesma mercadoria
-- ainda estava EM CONFERÊNCIA — confirmar o recebimento depois daria a segunda entrada e a segunda conta da mesma compra.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado; não cria tabela.
--
-- "Nota que já entrou por XML" de um recebimento manual = nota recebida cujo emitente é o documento (CNPJ/CPF) do fornecedor do
-- recebimento, com entrada por XML (public.purchase_xml_entries, kind entrada_xml — a C3: estoque e conta da nota) feita DEPOIS de o
-- recebimento manual ser aberto (o recebimento de origem xml da entrada nasceu depois do created_at do manual: o manual estava em
-- rascunho ou em conferência, invisível para a guarda da entrada por XML da 20261213001500; recebimento manual aberto DEPOIS da
-- entrada é outra compra e não é segurado), emitida até 90 dias antes ou depois da confirmação do recebimento (sem data de emissão: de agora) e que ninguém marcou como "outra compra"
-- para ESTE recebimento (public.purchase_note_receipt_dismissals, da 20261213001500). Pedido: quando o recebimento E a entrada
-- por XML têm pedido, a conferência do pedido no confirm (o que passa do pedido recusa) decide e a nota não segura. É a MESMA
-- regra da 20261213001500 (R-O10B-1) lida do terceiro caminho. O app confere antes (backend/api/src/purchases/payables/
-- open-manual-receipts.ts, `enteredNotesFor`, com as notas do fornecedor travadas) e responde 409
-- PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED em pt-BR com a nota e as saídas; o banco é a rede de segurança:
--
-- dz23_private.purchase_receipt_note_entered_by_xml_guard() (SECURITY INVOKER, search_path pg_catalog, dono dz23_migrator, sem
-- PUBLIC) no gatilho purchase_receipts BEFORE UPDATE OF status: o recebimento MANUAL, sem nota ligada, passar a confirmado
-- enquanto o fornecedor tem nota que já entrou por XML (regra acima) é recusado. Passam: o recebimento de origem xml (é a
-- própria entrada), o que já tem nota ligada, a troca de situação que não é a confirmação e o par marcado como "outra compra".
-- Recusa: 23514 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED com as notas no DETAIL.
-- Permissões: nenhuma tabela nova e nenhum GRANT novo (a função roda com os direitos de quem grava, sob a RLS da empresa; o app
-- já lê as tabelas que ela consulta). RLS ENABLE + FORCE conferido nas tabelas que a regra lê.
-- Dados existentes: o gatilho só vale para gravações novas (nada é revalidado). Antes de travar, a migração CONTA os casos
-- históricos (recebimento manual confirmado, sem nota, aberto antes e confirmado depois da entrada por XML de nota do mesmo
-- fornecedor na janela) e avisa
-- (NOTICE) — eles pedem decisão de gente (devolução de compra de um dos dois, ou registrar que é outra compra), não correção
-- automática.
-- Ordem de reversão: o down/ desta sai ANTES dos da 20261213001500 (a decisão "outra compra" que a função lê), da
-- 20261213000700 (purchase_xml_entries) e da 20261213000500 (a tabela do gatilho). Reversão manual:
-- scripts/down/20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = notice;
SELECT pg_catalog.set_config('search_path', '', true);

DO $o13a_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.purchase_receipts') IS NULL
     OR pg_catalog.to_regclass('public.purchase_xml_entries') IS NULL
     OR pg_catalog.to_regclass('public.purchase_note_receipt_dismissals') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL
     OR pg_catalog.to_regclass('public.parties') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_DEPENDENCY_MISSING:%', 'recebimentos (F5-C2), entrada por XML (F5-C3), decisão "outra compra" (FIX-O10B), notas recebidas (F4) e cadastro (F2)'
      USING HINT = 'As migrações até a 20261213001600 precisam estar aplicadas.';
  END IF;
END
$o13a_role$;

-- 0. Dados existentes: conta e avisa (não trava o que já está gravado) --------------------------------------------------
DO $o13a_existing$
DECLARE
  v_cases bigint;
BEGIN
  SELECT pg_catalog.count(DISTINCT r.id) INTO v_cases
    FROM public.purchase_receipts AS r
    JOIN public.parties AS p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id AND p.id = r.supplier_party_id
    JOIN public.fiscal_received_documents AS d
      ON d.tenant_key = p.tenant_id AND d.company_key = p.company_id AND pg_catalog.upper(d.issuer_cnpj) = pg_catalog.upper(p.document_value)
    JOIN public.purchase_xml_entries AS e
      ON e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.received_fiscal_document_id = d.id AND e.kind = 'entrada_xml'
    JOIN public.purchase_receipts AS xr ON xr.tenant_id = e.tenant_id AND xr.company_id = e.company_id AND xr.id = e.receipt_id
   WHERE r.source = 'manual' AND r.status = 'confirmado' AND r.received_fiscal_document_id IS NULL
     AND (r.purchase_order_id IS NULL OR e.purchase_order_id IS NULL)
     AND xr.created_at > r.created_at AND xr.created_at <= r.confirmed_at
     AND r.confirmed_at >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
     AND r.confirmed_at <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'
     AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                      WHERE x.tenant_id = r.tenant_id AND x.company_id = r.company_id AND x.received_fiscal_document_id = d.id AND x.receipt_id = r.id);
  IF v_cases > 0 THEN
    RAISE NOTICE 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_CASOS_ANTIGOS:%', v_cases
      USING HINT = 'Recebimentos manuais confirmados DEPOIS de a nota do mesmo fornecedor entrar por XML (estoque e conta podem estar em dobro). Confira cada um: devolução de compra de um dos dois ou registre que é outra compra.';
  END IF;
END
$o13a_existing$;

-- 1. Guarda: recebimento manual não confirma enquanto a nota do fornecedor já entrou por XML ---------------------------------

CREATE FUNCTION dz23_private.purchase_receipt_note_entered_by_xml_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_ids text;
BEGIN
  IF CURRENT_USER = 'dz23_migrator' THEN
    RETURN NEW;
  END IF;
  IF NEW.source <> 'manual' OR NEW.received_fiscal_document_id IS NOT NULL OR NEW.status <> 'confirmado' OR OLD.status = 'confirmado' THEN
    RETURN NEW;
  END IF;
  SELECT pg_catalog.string_agg(d.id::text, ', ' ORDER BY d.id) INTO v_ids
    FROM public.parties AS p
    JOIN public.fiscal_received_documents AS d
      ON d.tenant_key = p.tenant_id AND d.company_key = p.company_id AND pg_catalog.upper(d.issuer_cnpj) = pg_catalog.upper(p.document_value)
    JOIN public.purchase_xml_entries AS e
      ON e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.received_fiscal_document_id = d.id AND e.kind = 'entrada_xml'
    JOIN public.purchase_receipts AS xr ON xr.tenant_id = e.tenant_id AND xr.company_id = e.company_id AND xr.id = e.receipt_id
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.supplier_party_id
     AND (NEW.purchase_order_id IS NULL OR e.purchase_order_id IS NULL)
     AND xr.created_at > NEW.created_at
     AND COALESCE(NEW.confirmed_at, pg_catalog.now()) >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
     AND COALESCE(NEW.confirmed_at, pg_catalog.now()) <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'
     AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                      WHERE x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id AND x.received_fiscal_document_id = d.id AND x.receipt_id = NEW.id);
  IF v_ids IS NOT NULL THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED',
      DETAIL = 'Há nota recebida do mesmo fornecedor que já entrou no estoque pela entrada por XML (' || v_ids || '): cancele este recebimento ou registre que é outra compra.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_receipt_note_entered_by_xml_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_note_entered_by_xml_guard() FROM PUBLIC;

-- Nome com _a_: dispara ANTES das outras guardas da tabela (ordem alfabética), com a mensagem própria.
CREATE TRIGGER trg_purchase_receipts_a_note_entered_by_xml BEFORE UPDATE OF status ON public.purchase_receipts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_receipt_note_entered_by_xml_guard();

-- 2. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------------
DO $o13a_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_function text := 'dz23_private.purchase_receipt_note_entered_by_xml_guard()';
  v_table text;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.purchase_receipts'::pg_catalog.regclass
         AND t.tgname = 'trg_purchase_receipts_a_note_entered_by_xml') <> 1 THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_FUNCTION_UNSAFE:%', v_function;
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = v_function::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_FUNCTION_PUBLIC:%', v_function;
  END IF;
  -- As tabelas que a regra lê continuam com RLS ENABLE + FORCE (a função roda com os direitos de quem grava).
  FOREACH v_table IN ARRAY ARRAY['public.purchase_receipts', 'public.purchase_xml_entries', 'public.purchase_note_receipt_dismissals'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_RLS_MISSING:%', v_table;
    END IF;
  END LOOP;
END
$o13a_check$;

SET LOCAL search_path TO DEFAULT;
