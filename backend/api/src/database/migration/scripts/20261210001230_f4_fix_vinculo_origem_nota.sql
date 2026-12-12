-- F4-FIX-DS-C (C-01, REQ-F4-001…004): a venda com nota fiscal VIVA não é cancelada nem muda a regra de operação — também
-- quando a nota saiu do CICLO DO CONTRATO ou da VENDA DO PDV e o vínculo (fiscal_document_origins) ainda não foi gravado.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado.
--
-- O defeito: a nota do ciclo grava origin_id = '<contrato>:<ciclo>' e a do PDV, origin_id = id da venda do caixa; nenhum
-- dos dois é o id da venda. O guarda da 20261210000850 só achava essas notas pelo vínculo, gravado DEPOIS, em outra
-- transação, com falha só registrada em log: nesse intervalo (ou para sempre, se o vínculo falhasse) a venda podia ser
-- cancelada com a nota viva.
--
-- dz23_private.sales_document_guard() recriado (mesma assinatura, SECURITY DEFINER, dono dz23_migrator, search_path fixo)
-- igual ao da 20261210000850 com DUAS mudanças:
--   a) a nota viva é achada TAMBÉM pela origem, sem depender do vínculo:
--        - ciclo do contrato: a cobrança da competência (sales_contract_billings) aponta a venda; a nota é a da origem
--          '<contrato>:<cobrança>' (contract-origin.reader.ts);
--        - venda do PDV: a venda espelho (origem 'pdv') guarda a venda do caixa em {"pdvSaleId": ...} nas observações
--          internas (pos-commission.bridge.ts, F2-F1); a nota é a da origem 'pdv' com esse id;
--   b) a marca {"pdvSaleId": ...} da venda espelho do PDV não muda nem sai (SALE_POS_MARKER_IMMUTABLE): é por ela que a
--      venda acha a NFC-e e que o cancelamento pela tela de vendas é mandado ao caixa (SALE_FROM_POS).
--
-- lock_timeout curto: CREATE OR REPLACE FUNCTION pega trava na função; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261210001230_f4_fix_vinculo_origem_nota.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fixc_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.sales_documents', 'public.fiscal_documents', 'public.fiscal_document_origins',
                                    'public.sales_contract_billings'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000850 (vínculo nota ↔ origem) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.sales_document_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.sales_document_editable(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.sales_transition_allowed(text, text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_DEPENDENCY_MISSING:%', 'funções do documento de venda (000700/003400/F3/F4-H1)';
  END IF;
END
$f4fixc_role$;

CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_free text[] := ARRAY['status', 'notes', 'internal_notes', 'updated_at', 'updated_by', 'search_text'];
  v_pos_ref text;
  v_new_pos_ref text;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.source_document_id IS DISTINCT FROM OLD.source_document_id
     OR NEW.is_demo IS DISTINCT FROM OLD.is_demo
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'SALES_DOCUMENT_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Id, empresa, tipo, número, origem e dados de criação de um documento de venda não mudam.';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT dz23_private.sales_transition_allowed(OLD.kind, OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'SALES_TRANSITION_INVALID' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('%s: %s → %s não é permitido.', OLD.kind, OLD.status, NEW.status);
  END IF;
  -- F4-FIX-DS-C: a venda espelho do PDV guarda de qual venda do caixa veio ({"pdvSaleId": ...}); a marca não muda nem sai.
  IF OLD.origin = 'pdv' THEN
    BEGIN
      v_pos_ref := pg_catalog.lower(pg_catalog.jsonb_extract_path_text(OLD.internal_notes::jsonb, 'pdvSaleId'));
    EXCEPTION WHEN invalid_text_representation THEN
      v_pos_ref := NULL;
    END;
    IF v_pos_ref IS NOT NULL AND NEW.internal_notes IS DISTINCT FROM OLD.internal_notes THEN
      BEGIN
        v_new_pos_ref := pg_catalog.lower(pg_catalog.jsonb_extract_path_text(NEW.internal_notes::jsonb, 'pdvSaleId'));
      EXCEPTION WHEN invalid_text_representation THEN
        v_new_pos_ref := NULL;
      END;
      IF v_new_pos_ref IS DISTINCT FROM v_pos_ref THEN
        RAISE EXCEPTION 'SALE_POS_MARKER_IMMUTABLE' USING ERRCODE = '42501',
          DETAIL = 'A venda veio do PDV: a ligação com a venda do caixa (observações internas) não muda.';
      END IF;
    END IF;
  END IF;
  -- F4-H1 + F4-FIX-DS-C: venda com nota fiscal viva não muda de situação nem de regra de operação (cancele a nota antes).
  -- A nota é achada pela origem (venda; ciclo do contrato pela cobrança; venda do PDV pela marca) ou pelo vínculo. A
  -- tabela de notas guarda a empresa em uuid; a venda, em texto (escopo que não é uuid não tem nota).
  IF OLD.kind = 'venda'
     AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.fiscal_operation_rule_id IS DISTINCT FROM OLD.fiscal_operation_rule_id)
     AND OLD.tenant_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     AND OLD.company_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     AND EXISTS (
       SELECT 1 FROM public.fiscal_documents AS d
        WHERE d.tenant_id = OLD.tenant_id::uuid AND d.company_id = OLD.company_id::uuid AND d.model_version = 2
          AND d.canonical_status = ANY (ARRAY['rascunho'::text, 'enviando'::text, 'processando'::text, 'autorizada'::text,
                                              'cancelamento_pendente'::text, 'situacao_incerta'::text, 'em_contingencia'::text])
          AND ((d.origin_kind = 'venda' AND d.origin_id = OLD.id::text)
               OR (d.origin_kind = 'contrato_ciclo'
                   AND d.origin_id IN (SELECT (b.contract_id::text || ':' || b.id::text) FROM public.sales_contract_billings AS b
                                        WHERE b.tenant_id = OLD.tenant_id AND b.company_id = OLD.company_id
                                          AND b.sales_document_id = OLD.id))
               OR (d.origin_kind = 'pdv' AND v_pos_ref IS NOT NULL AND d.origin_id = v_pos_ref)
               OR EXISTS (SELECT 1 FROM public.fiscal_document_origins AS o
                           WHERE o.tenant_id = d.tenant_id AND o.company_id = d.company_id AND o.fiscal_document_id = d.id
                             AND o.sales_document_id = OLD.id))) THEN
    RAISE EXCEPTION 'SALE_LOCKED_BY_FISCAL_DOCUMENT' USING ERRCODE = '42501',
      DETAIL = 'A venda tem nota fiscal em andamento ou autorizada: cancele a nota antes de alterar ou cancelar a venda.';
  END IF;
  IF NOT dz23_private.sales_document_editable(OLD.kind, OLD.status) THEN
    -- F2-FIX16: o vendedor só pode ser LIGADO numa venda que ficou sem nenhum (PDV); trocar ou tirar, não.
    -- F2-FIX18: só em VENDA CONFIRMADA (como o app, sales-prepare attachingSalesperson); orçamento
    -- convertido/recusado, pedido faturado/cancelado e venda cancelada continuam travados.
    IF OLD.kind = 'venda' AND OLD.status = 'confirmada'
       AND OLD.salesperson_id IS NULL AND NEW.salesperson_id IS NOT NULL THEN
      v_free := v_free || ARRAY['salesperson_id'];
    END IF;
    -- F3-H3: o dono (owner_id) da VENDA CONFIRMADA pode mudar (carteira passada a outro vendedor; o app
    -- exige sales.approve e repassa os títulos em aberto). Junto com mudança de situação, não.
    IF OLD.kind = 'venda' AND OLD.status = 'confirmada' AND NEW.status = OLD.status
       AND NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
      v_free := v_free || ARRAY['owner_id'];
    END IF;
    -- F4-H1: a regra de operação (natureza de operação) da VENDA CONFIRMADA pode ser escolhida para a nota.
    IF OLD.kind = 'venda' AND OLD.status = 'confirmada' AND NEW.status = OLD.status THEN
      v_free := v_free || ARRAY['fiscal_operation_rule_id'];
    END IF;
    -- F2-FIX13: a anonimização do titular (LGPD) também reescreve as observações fiscais do documento
    -- travado — só com a chave local da transação ligada e só de pessoa (desta empresa) já anonimizada.
    IF NEW.fiscal_notes IS DISTINCT FROM OLD.fiscal_notes
       AND pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'
       AND EXISTS (SELECT 1 FROM public.parties p
                    WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.party_id
                      AND p.anonymized_at IS NOT NULL) THEN
      v_free := v_free || ARRAY['fiscal_notes'];
    END IF;
    -- F2-FIX16: remoção lógica de documento de DEMONSTRAÇÃO travado (convertido/recusado/decidido), só
    -- com a chave local da transação ligada pelo repositório da demonstração; nunca de documento real.
    IF OLD.is_demo AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
       AND pg_catalog.current_setting('dz23.demo_removal', true) = 'on' THEN
      v_free := v_free || ARRAY['deleted_at'];
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_free) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_free) THEN
      RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
        DETAIL = 'Documento travado: só mudam estado e observações.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;

-- Conferência final: falha (e desfaz tudo) se o guarda não ficou como deveria. ---------------------------------------------
DO $f4fixc_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND pg_catalog.strpos(p.prosrc, 'SALE_LOCKED_BY_FISCAL_DOCUMENT') > 0 AND pg_catalog.strpos(p.prosrc, 'sales_contract_billings') > 0
       AND pg_catalog.strpos(p.prosrc, 'pdvSaleId') > 0 AND pg_catalog.strpos(p.prosrc, 'SALE_POS_MARKER_IMMUTABLE') > 0) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_GUARD_UNSAFE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
              WHERE p.oid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_GUARD_UNSAFE:acl';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.sales_documents'::pg_catalog.regclass AND t.tgname = 'trg_sales_documents_guard' AND t.tgenabled <> 'D'
                    AND t.tgfoid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_VINCULO_ORIGEM_NOTA_GUARD_TRIGGER';
  END IF;
END
$f4fixc_check$;

SET LOCAL search_path TO DEFAULT;
