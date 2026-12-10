-- F3-FIX16: pagamento agendado no parceiro trava a parcela; cancelamento do pagamento agendado com trilha; estorno de
-- baixa conciliada recusado. Achados A1, M1 e M2 da revisão do branch da F3 (evidencias/F03/J3/revisao-branch.md).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem reescreve linha nenhuma.
--
-- Antes (A1/M1): a trava da 001750 (trg_fin_settlements_payment_batch_guard) só recusava a baixa MANUAL de parcela em
-- lote vivo. Com o pagamento já agendado no parceiro, o título podia ser cancelado, renegociado, ter o vencimento
-- mudado ou ser baixado pela conciliação (ou por outra origem) — e o parceiro pagava assim mesmo no dia marcado.
-- Também não havia como cancelar no DZ23 um item 'agendado' (a guarda do item só deixava cancelar antes do envio).
--
-- Agora:
--   1. "Dinheiro pode sair" = a parcela está num item de lote 'enviando', 'agendado' ou 'verificar', ou ainda
--      'pendente' num lote 'aprovado', 'enviado' ou 'interrompido'. Nesse caso o BANCO recusa (55000, HINT
--      DZ23_INSTALLMENT_IN_SCHEDULED_PAYMENT, DETAIL com o número do lote):
--        - baixa de qualquer origem (manual, conciliação, cobrança, PDV, migração, renegociação). A baixa do PRÓPRIO
--          lote (source 'lote') só entra com source_ref = id do parceiro desse item (o aviso do pagamento);
--        - parcela indo para 'cancelada' ou 'renegociada', e mudança de vencimento (o valor já não muda: 0300);
--        - título indo para 'cancelado' ou 'renegociado' (defesa extra: o serviço sempre passa pela parcela antes).
--      DETAIL: "Esta parcela está num pagamento agendado no lote nº X. Cancele o pagamento agendado antes." — ou, com o
--      item ainda pendente num lote só aprovado, "... no lote de pagamento nº X, já aprovado para pagar. Cancele o lote
--      antes." O app (translateFinanceLedgerError) devolve 409 INSTALLMENT_IN_SCHEDULED_PAYMENT com esse texto.
--      A guarda da 001750 (baixa manual em lote vivo antes da aprovação) continua igual; esta roda antes dela (gatilhos
--      BEFORE do mesmo evento rodam por nome: payment_agendado < payment_batch).
--   2. fin_payment_batch_items ganha a trilha do cancelamento (cancelled_at, cancelled_by, cancel_reason — as três
--      juntas, só com o item 'cancelado', motivo de 3 a 500 letras) e a guarda do item (fin_payment_batch_item_guard,
--      reescrita) passa a aceitar: 'agendado' → 'cancelado' (o serviço só faz depois de o parceiro confirmar o
--      cancelamento) e 'pendente' → 'cancelado' com o lote já enviado/interrompido — os dois SÓ com a trilha. A trilha
--      é gravada uma vez e não muda. O resto da guarda é o da 001400, sem mudança.
--   3. (M2) Estorno de baixa ligada a uma conciliação ativa (item em fin_reconciliation_items sem desfazer) é recusado:
--      55000, HINT DZ23_SETTLEMENT_RECONCILED, "Esta baixa está conciliada com o extrato. Desfaça a conciliação antes de
--      estornar." O desfazer da conciliação grava o "desfeito" ANTES de estornar (serviço), então passa. Usa a mesma
--      trava consultiva da guarda do item da conciliação (uma por baixa): ligar e estornar a mesma baixa ao mesmo tempo
--      não passam juntos.
--
-- Funções SECURITY INVOKER (rodam com o RLS e os privilégios de quem grava; o app lê lotes, itens e conciliações da
-- própria empresa), dono dz23_migrator, search_path fixo, sem EXECUTE para PUBLIC. O bloco final confere tudo (falha
-- fechada), inclusive o dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- Linhas já gravadas: nenhuma é lida nem alterada (as colunas novas nascem nulas; a CHECK vale para todas).
-- lock_timeout curto: ALTER TABLE e CREATE TRIGGER pegam trava em fin_payment_batch_items, fin_settlements,
-- fin_installments e fin_documents; com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203001902_f3_fix16_pagamento_agendado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix16_role$
DECLARE
  v_dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_dependency IN ARRAY ARRAY['public.fin_payment_batch_items', 'public.fin_payment_batches', 'public.fin_settlements', 'public.fin_installments',
                                      'public.fin_documents', 'public.fin_reconciliation_items', 'public.fin_reconciliations', 'public.fin_reconciliation_undos'] LOOP
    IF pg_catalog.to_regclass(v_dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F3_FIX16_DEPENDENCY_MISSING:%', v_dependency
        USING HINT = 'As migrações 001100 (conciliação), 001400 (lotes) e 001750 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.fin_payment_batch_item_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f3_settlement_payment_batch_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_DEPENDENCY_MISSING:%', 'fin_payment_batch_item_guard / f3_settlement_payment_batch_guard'
      USING HINT = 'As migrações 001400 e 001750 precisam estar aplicadas.';
  END IF;
END
$f3fix16_role$;

-- ------------------------------------------------------------------------------------------------
-- 2. Trilha do cancelamento do item (quem, quando, motivo).
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.fin_payment_batch_items
  ADD COLUMN cancelled_at timestamp with time zone,
  ADD COLUMN cancelled_by text,
  ADD COLUMN cancel_reason text;
ALTER TABLE public.fin_payment_batch_items ADD CONSTRAINT fin_payment_batch_items_cancel_trail_check CHECK (
  ((cancelled_at IS NULL) = (cancelled_by IS NULL)) AND ((cancelled_at IS NULL) = (cancel_reason IS NULL))
  AND ((cancelled_at IS NULL) OR (status = 'cancelado'::text))
  AND ((cancel_reason IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(cancel_reason)) BETWEEN 3 AND 500 AND pg_catalog.char_length(cancel_reason) <= 500))
  AND ((cancelled_by IS NULL) OR (pg_catalog.btrim(cancelled_by) <> '' AND pg_catalog.char_length(cancelled_by) <= 200))
);
GRANT UPDATE (cancelled_at, cancelled_by, cancel_reason) ON TABLE public.fin_payment_batch_items TO dz23_app;

-- A guarda do item da 001400, com o cancelamento do pagamento agendado (e do pendente de lote já enviado) e a trilha.
CREATE OR REPLACE FUNCTION dz23_private.fin_payment_batch_item_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_batch_status text;
  v_direction text;
  v_installment_status text;
  v_trail boolean;
BEGIN
  SELECT b.status INTO v_batch_status FROM public.fin_payment_batches AS b
   WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id AND b.id = NEW.batch_id;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pendente' OR NOT NEW.active OR NEW.provider IS NOT NULL OR NEW.provider_payment_id IS NOT NULL
       OR NEW.attempted_at IS NOT NULL OR NEW.settlement_id IS NOT NULL OR NEW.failure_reason IS NOT NULL
       OR NEW.cancelled_at IS NOT NULL OR NEW.cancelled_by IS NOT NULL OR NEW.cancel_reason IS NOT NULL THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_ITEM_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEM_TRANSITION',
        DETAIL = 'O item nasce pendente e ativo, sem dados do parceiro.';
    END IF;
    IF v_batch_status IS NULL OR NOT (v_batch_status = ANY (ARRAY['rascunho', 'aguardando_aprovacao', 'aprovado'])) THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_ITEMS_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEMS_LOCKED',
        DETAIL = 'Itens só entram no lote antes do envio.';
    END IF;
    SELECT d.direction, i.status INTO v_direction, v_installment_status
      FROM public.fin_installments AS i
      JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.installment_id;
    IF v_direction IS DISTINCT FROM 'pagar' OR NOT (v_installment_status = ANY (ARRAY['aberta', 'parcial'])) THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE',
        DETAIL = 'Só parcela a pagar em aberto entra no lote.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.batch_id IS DISTINCT FROM OLD.batch_id OR NEW.line IS DISTINCT FROM OLD.line OR NEW.installment_id IS DISTINCT FROM OLD.installment_id
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents OR NEW.method IS DISTINCT FROM OLD.method OR NEW.target IS DISTINCT FROM OLD.target
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (NEW.active AND NOT OLD.active)
     OR (OLD.provider IS NOT NULL AND NEW.provider IS DISTINCT FROM OLD.provider)
     OR (OLD.provider_payment_id IS NOT NULL AND NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id)
     OR (OLD.settlement_id IS NOT NULL AND NEW.settlement_id IS DISTINCT FROM OLD.settlement_id)
     OR (OLD.cancelled_at IS NOT NULL AND (NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at OR NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by
                                          OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason)) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_ITEM_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PAYMENT_BATCH_ITEM_IMMUTABLE',
      DETAIL = 'O item não muda: parcela, valor, forma e alvo ficam; o id do parceiro, a baixa e a trilha do cancelamento são gravados uma vez.';
  END IF;

  -- F3-FIX16: trilha do cancelamento (quem, quando, motivo) — só no cancelamento do item, uma vez.
  v_trail := NEW.cancelled_at IS NOT NULL AND NEW.cancelled_by IS NOT NULL AND NEW.cancel_reason IS NOT NULL;
  IF OLD.cancelled_at IS NULL AND NEW.cancelled_at IS NOT NULL
     AND NOT (NEW.status = 'cancelado' AND OLD.status = ANY (ARRAY['pendente', 'agendado'])) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_ITEM_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEM_TRANSITION',
      DETAIL = 'A trilha do cancelamento só é gravada quando o item é cancelado.';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status OR NEW.attempted_at IS DISTINCT FROM OLD.attempted_at THEN
    IF NOT (
         (OLD.status = 'pendente' AND NEW.status = ANY (ARRAY['enviando', 'cancelado', 'falhou']))
      OR (OLD.status = 'enviando' AND NEW.status = ANY (ARRAY['enviando', 'agendado', 'pago', 'falhou', 'verificar']))
      OR (OLD.status = 'agendado' AND NEW.status = ANY (ARRAY['pago', 'falhou', 'verificar']))
      OR (OLD.status = 'agendado' AND NEW.status = 'cancelado' AND v_trail)
      OR (OLD.status = 'verificar' AND NEW.status = ANY (ARRAY['pago', 'falhou']))
    ) THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_ITEM_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEM_TRANSITION',
        DETAIL = pg_catalog.format('O item não passa de %s para %s.', OLD.status, NEW.status);
    END IF;
    -- Ao parceiro (enviando) só com o lote enviado — que só chega lá com as aprovações da alçada.
    IF NEW.status = 'enviando' AND NOT (v_batch_status = 'enviado') THEN
      RAISE EXCEPTION 'PAYMENT_BATCH_NOT_SENT' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_NOT_SENT',
        DETAIL = 'O item só vai ao parceiro com o lote aprovado e enviado.';
    END IF;
  END IF;
  IF NEW.status = 'cancelado' AND OLD.status IS DISTINCT FROM 'cancelado'
     AND NOT (v_batch_status = ANY (ARRAY['rascunho', 'aguardando_aprovacao', 'aprovado', 'recusado', 'cancelado']))
     AND NOT (v_trail AND v_batch_status = ANY (ARRAY['enviado', 'interrompido']) AND OLD.status = ANY (ARRAY['pendente', 'agendado'])) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_ITEMS_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEMS_LOCKED',
      DETAIL = 'Depois do envio, o item só é cancelado pelo "Cancelar pagamento agendado", com quem, quando e motivo.';
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_payment_batch_item_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_payment_batch_item_guard() FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- 1. Parcela com dinheiro que pode sair (pagamento agendado no parceiro ou lote já aprovado).
-- ------------------------------------------------------------------------------------------------

-- Baixa: só a do próprio lote, com o id do parceiro do item.
CREATE FUNCTION dz23_private.f3_settlement_scheduled_payment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_number integer;
  v_item_status text;
  v_batch_status text;
  v_provider_payment_id text;
BEGIN
  SELECT b.number, i.status, b.status, i.provider_payment_id INTO v_number, v_item_status, v_batch_status, v_provider_payment_id
    FROM public.fin_payment_batch_items AS i
    JOIN public.fin_payment_batches AS b ON b.tenant_id = i.tenant_id AND b.company_id = i.company_id AND b.id = i.batch_id
   WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.installment_id = NEW.installment_id
     AND (i.status = ANY (ARRAY['enviando', 'agendado', 'verificar'])
          OR (i.status = 'pendente' AND b.status = ANY (ARRAY['aprovado', 'enviado', 'interrompido'])))
   ORDER BY b.number
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF NEW.source = 'lote' AND v_provider_payment_id IS NOT NULL AND NEW.source_ref IS NOT DISTINCT FROM v_provider_payment_id THEN
    RETURN NEW; -- o aviso do pagamento deste item (markPaid).
  END IF;
  RAISE EXCEPTION 'INSTALLMENT_IN_SCHEDULED_PAYMENT' USING ERRCODE = '55000', HINT = 'DZ23_INSTALLMENT_IN_SCHEDULED_PAYMENT',
    DETAIL = CASE WHEN v_item_status = 'pendente' AND v_batch_status = 'aprovado'
      THEN pg_catalog.format('Esta parcela está no lote de pagamento nº %s, já aprovado para pagar. Cancele o lote antes.', v_number)
      ELSE pg_catalog.format('Esta parcela está num pagamento agendado no lote nº %s. Cancele o pagamento agendado antes.', v_number) END;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_settlement_scheduled_payment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_settlement_scheduled_payment_guard() FROM PUBLIC;

-- Parcela: cancelar, renegociar e mudar o vencimento.
CREATE FUNCTION dz23_private.f3_installment_scheduled_payment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_number integer;
  v_item_status text;
  v_batch_status text;
BEGIN
  SELECT b.number, i.status, b.status INTO v_number, v_item_status, v_batch_status
    FROM public.fin_payment_batch_items AS i
    JOIN public.fin_payment_batches AS b ON b.tenant_id = i.tenant_id AND b.company_id = i.company_id AND b.id = i.batch_id
   WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.installment_id = NEW.id
     AND (i.status = ANY (ARRAY['enviando', 'agendado', 'verificar'])
          OR (i.status = 'pendente' AND b.status = ANY (ARRAY['aprovado', 'enviado', 'interrompido'])))
   ORDER BY b.number
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'INSTALLMENT_IN_SCHEDULED_PAYMENT' USING ERRCODE = '55000', HINT = 'DZ23_INSTALLMENT_IN_SCHEDULED_PAYMENT',
    DETAIL = CASE WHEN v_item_status = 'pendente' AND v_batch_status = 'aprovado'
      THEN pg_catalog.format('Esta parcela está no lote de pagamento nº %s, já aprovado para pagar. Cancele o lote antes.', v_number)
      ELSE pg_catalog.format('Esta parcela está num pagamento agendado no lote nº %s. Cancele o pagamento agendado antes.', v_number) END;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_installment_scheduled_payment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_installment_scheduled_payment_guard() FROM PUBLIC;

-- Título: cancelar ou renegociar com alguma parcela nessa situação (o serviço já para na parcela; isto vale para o SQL).
CREATE FUNCTION dz23_private.f3_document_scheduled_payment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_number integer;
  v_item_status text;
  v_batch_status text;
BEGIN
  SELECT b.number, i.status, b.status INTO v_number, v_item_status, v_batch_status
    FROM public.fin_installments AS inst
    JOIN public.fin_payment_batch_items AS i ON i.tenant_id = inst.tenant_id AND i.company_id = inst.company_id AND i.installment_id = inst.id
    JOIN public.fin_payment_batches AS b ON b.tenant_id = i.tenant_id AND b.company_id = i.company_id AND b.id = i.batch_id
   WHERE inst.tenant_id = NEW.tenant_id AND inst.company_id = NEW.company_id AND inst.document_id = NEW.id
     AND (i.status = ANY (ARRAY['enviando', 'agendado', 'verificar'])
          OR (i.status = 'pendente' AND b.status = ANY (ARRAY['aprovado', 'enviado', 'interrompido'])))
   ORDER BY b.number
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'INSTALLMENT_IN_SCHEDULED_PAYMENT' USING ERRCODE = '55000', HINT = 'DZ23_INSTALLMENT_IN_SCHEDULED_PAYMENT',
    DETAIL = CASE WHEN v_item_status = 'pendente' AND v_batch_status = 'aprovado'
      THEN pg_catalog.format('Esta parcela está no lote de pagamento nº %s, já aprovado para pagar. Cancele o lote antes.', v_number)
      ELSE pg_catalog.format('Esta parcela está num pagamento agendado no lote nº %s. Cancele o pagamento agendado antes.', v_number) END;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_document_scheduled_payment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_document_scheduled_payment_guard() FROM PUBLIC;

-- Antes da guarda da 001750 (trg_fin_settlements_payment_batch_guard): os gatilhos BEFORE rodam por nome.
CREATE TRIGGER trg_fin_settlements_payment_agendado_guard BEFORE INSERT ON public.fin_settlements FOR EACH ROW
  WHEN ((NEW.kind = 'baixa'::text))
  EXECUTE FUNCTION dz23_private.f3_settlement_scheduled_payment_guard();
-- Depois de trg_fin_installments_guard (a chave e as transições de sempre são conferidas antes).
CREATE TRIGGER trg_fin_installments_scheduled_payment_guard BEFORE UPDATE OF status, due_date ON public.fin_installments FOR EACH ROW
  WHEN (((NEW.status IS DISTINCT FROM OLD.status) AND (NEW.status = ANY (ARRAY['cancelada'::text, 'renegociada'::text])))
        OR (NEW.due_date IS DISTINCT FROM OLD.due_date))
  EXECUTE FUNCTION dz23_private.f3_installment_scheduled_payment_guard();
CREATE TRIGGER trg_fin_documents_scheduled_payment_guard BEFORE UPDATE OF status ON public.fin_documents FOR EACH ROW
  WHEN (((NEW.status IS DISTINCT FROM OLD.status) AND (NEW.status = ANY (ARRAY['cancelado'::text, 'renegociado'::text]))))
  EXECUTE FUNCTION dz23_private.f3_document_scheduled_payment_guard();

-- ------------------------------------------------------------------------------------------------
-- 3. (M2) Estorno de baixa conciliada.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f3_settlement_reversal_reconciled_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.reversal_of IS NULL THEN
    RETURN NEW;
  END IF;
  -- A mesma trava da guarda do item da conciliação (001100): ligar a baixa e estorná-la não passam juntos.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('dz23:fin_reconciliation_settlement:' || NEW.tenant_id || ':' || NEW.company_id || ':' || NEW.reversal_of::text));
  IF EXISTS (
       SELECT 1
         FROM public.fin_reconciliation_items AS i
         JOIN public.fin_reconciliations AS r ON r.tenant_id = i.tenant_id AND r.company_id = i.company_id AND r.id = i.reconciliation_id
        WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.settlement_id = NEW.reversal_of
          AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u
                           WHERE u.tenant_id = r.tenant_id AND u.company_id = r.company_id AND u.reconciliation_id = r.id)) THEN
    RAISE EXCEPTION 'SETTLEMENT_RECONCILED' USING ERRCODE = '55000', HINT = 'DZ23_SETTLEMENT_RECONCILED',
      DETAIL = 'Esta baixa está conciliada com o extrato. Desfaça a conciliação antes de estornar.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_settlement_reversal_reconciled_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_settlement_reversal_reconciled_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_settlements_reversal_reconciled_guard BEFORE INSERT ON public.fin_settlements FOR EACH ROW
  WHEN ((NEW.kind = 'estorno'::text))
  EXECUTE FUNCTION dz23_private.f3_settlement_reversal_reconciled_guard();

-- ------------------------------------------------------------------------------------------------
-- Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f3fix16_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_app');
  v_function text;
  v_trigger record;
  v_column text;
BEGIN
  -- As funções: SECURITY INVOKER, dono dz23_migrator, search_path fixo, com a recusa; ninguém além do dono executa.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_payment_batch_item_guard()', 'dz23_private.f3_settlement_scheduled_payment_guard()',
                                    'dz23_private.f3_installment_scheduled_payment_guard()', 'dz23_private.f3_document_scheduled_payment_guard()',
                                    'dz23_private.f3_settlement_reversal_reconciled_guard()'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                    WHERE p.oid = v_function::pg_catalog.regprocedure
                      AND NOT p.prosecdef AND p.proowner = v_migrator
                      AND p.proconfig @> ARRAY['search_path=pg_catalog']) THEN
      RAISE EXCEPTION 'DZ23_F3_FIX16_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                WHERE p.oid = v_function::pg_catalog.regprocedure
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee IN (0, v_app)))) THEN
      RAISE EXCEPTION 'DZ23_F3_FIX16_FUNCTION_EXPOSED:%', v_function;
    END IF;
  END LOOP;
  IF pg_catalog.strpos((SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = 'dz23_private.f3_settlement_scheduled_payment_guard()'::pg_catalog.regprocedure),
                       'DZ23_INSTALLMENT_IN_SCHEDULED_PAYMENT') = 0
     OR pg_catalog.strpos((SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = 'dz23_private.f3_settlement_reversal_reconciled_guard()'::pg_catalog.regprocedure),
                          'DZ23_SETTLEMENT_RECONCILED') = 0
     OR pg_catalog.strpos((SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = 'dz23_private.fin_payment_batch_item_guard()'::pg_catalog.regprocedure),
                          'cancelled_at') = 0 THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_FUNCTION_UNSAFE:%', 'corpo sem a recusa';
  END IF;

  -- Os gatilhos ligados, nas tabelas, eventos e funções certos.
  FOR v_trigger IN SELECT * FROM (VALUES
      ('public.fin_settlements', 'trg_fin_settlements_payment_agendado_guard', 'dz23_private.f3_settlement_scheduled_payment_guard()', 'BEFORE INSERT ON public.fin_settlements FOR EACH ROW WHEN'),
      ('public.fin_installments', 'trg_fin_installments_scheduled_payment_guard', 'dz23_private.f3_installment_scheduled_payment_guard()', 'BEFORE UPDATE OF status, due_date ON public.fin_installments FOR EACH ROW WHEN'),
      ('public.fin_documents', 'trg_fin_documents_scheduled_payment_guard', 'dz23_private.f3_document_scheduled_payment_guard()', 'BEFORE UPDATE OF status ON public.fin_documents FOR EACH ROW WHEN'),
      ('public.fin_settlements', 'trg_fin_settlements_reversal_reconciled_guard', 'dz23_private.f3_settlement_reversal_reconciled_guard()', 'BEFORE INSERT ON public.fin_settlements FOR EACH ROW WHEN'),
      ('public.fin_payment_batch_items', 'trg_fin_payment_batch_items_guard', 'dz23_private.fin_payment_batch_item_guard()', 'BEFORE INSERT OR UPDATE ON public.fin_payment_batch_items FOR EACH ROW')
    ) AS t(rel, name, fn, def) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                    WHERE t.tgrelid = v_trigger.rel::pg_catalog.regclass AND t.tgname = v_trigger.name
                      AND t.tgfoid = v_trigger.fn::pg_catalog.regprocedure AND t.tgenabled = 'O' AND NOT t.tgisinternal
                      AND pg_catalog.pg_get_triggerdef(t.oid) LIKE '%' || v_trigger.def || '%') THEN
      RAISE EXCEPTION 'DZ23_F3_FIX16_TRIGGER_MISSING:%', v_trigger.name;
    END IF;
  END LOOP;

  -- A trilha: colunas, CHECK e UPDATE só nelas para o app (nada de DELETE).
  FOREACH v_column IN ARRAY ARRAY['cancelled_at', 'cancelled_by', 'cancel_reason'] LOOP
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_payment_batch_items', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_FIX16_PRIVILEGE_MISSING:fin_payment_batch_items.%', v_column;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.fin_payment_batch_items'::pg_catalog.regclass AND conname = 'fin_payment_batch_items_cancel_trail_check' AND convalidated) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_CONSTRAINT_MISSING:%', 'fin_payment_batch_items_cancel_trail_check';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.fin_payment_batch_items', 'DELETE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.fin_settlements', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_PRIVILEGE:%', 'DELETE';
  END IF;

  -- RLS forçado nas tabelas lidas pelas guardas (a busca roda com o RLS de quem grava).
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c
              WHERE c.oid IN ('public.fin_payment_batch_items'::pg_catalog.regclass, 'public.fin_payment_batches'::pg_catalog.regclass,
                              'public.fin_reconciliation_items'::pg_catalog.regclass, 'public.fin_reconciliations'::pg_catalog.regclass,
                              'public.fin_reconciliation_undos'::pg_catalog.regclass, 'public.fin_installments'::pg_catalog.regclass)
                AND NOT (c.relrowsecurity AND c.relforcerowsecurity)) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_RLS_NOT_FORCED:%', 'lotes, conciliação ou parcelas';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_function
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_function IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_SECURITY_DEFINER_OWNER:%', v_function;
  END IF;
END
$f3fix16_check$;

SET LOCAL search_path TO DEFAULT;
