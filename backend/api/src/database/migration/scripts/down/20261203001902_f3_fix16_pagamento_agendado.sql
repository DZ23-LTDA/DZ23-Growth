-- Desfaz a 20261203001902_f3_fix16_pagamento_agendado.sql (F3-FIX16): tira as guardas do pagamento agendado
-- (trg_fin_settlements_payment_agendado_guard, trg_fin_installments_scheduled_payment_guard,
-- trg_fin_documents_scheduled_payment_guard) e do estorno de baixa conciliada (trg_fin_settlements_reversal_reconciled_guard)
-- com as funções delas, volta a guarda do item do lote (dz23_private.fin_payment_batch_item_guard) ao corpo da 001400 e
-- tira a trilha do cancelamento do item (colunas cancelled_at, cancelled_by, cancel_reason e a CHECK).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator, no psql com cada comando na SUA linha (o \i consome a linha inteira; COMMIT na mesma linha não roda):
--   BEGIN;
--   \i down/20261203001902_f3_fix16_pagamento_agendado.sql
--   COMMIT;
-- Depois apague a linha 20261203001902_f3_fix16_pagamento_agendado.sql de schema_migrations e volte o código da FIX16
-- (cancelScheduledItem no serviço de lotes e a rota POST .../items/:line/cancel-scheduled, a conferência de baixa
-- conciliada no razão e a ordem do desfazer da conciliação).
-- RECUSA, sem mudar nada:
--   - DZ23_F3_FIX16_DOWN_NOT_IN_TRANSACTION: rodado fora de uma transação explícita;
--   - DZ23_F3_FIX16_DOWN_MIGRATION_ROLE: quem roda não é o migrador;
--   - DZ23_F3_FIX16_DOWN_DEPENDENCY_MISSING: a 001902 não está aplicada;
--   - DZ23_F3_FIX16_DOWN_HAS_ROWS: há item de lote com a trilha do cancelamento gravada (quem, quando, motivo): o down
--     apagaria essa trilha. Não se apaga trilha de dinheiro; corrija para a frente.
-- Toda a mudança é um ÚNICO comando (DO) que confere a transação de novo: mesmo no psql em autocommit e sem
-- ON_ERROR_STOP, nada muda.
-- ATENÇÃO: sem a 001902 o banco volta a aceitar cancelar, renegociar, mudar o vencimento e baixar (fora da baixa manual)
-- a parcela que está num pagamento agendado no parceiro — o dinheiro pode sair por título que não vale mais. Prefira
-- corrigir para a frente.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix16_down_tx$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001902_f3_fix16_pagamento_agendado.sql  depois  COMMIT;';
  END IF;
END
$f3fix16_down_tx$;

DO $f3fix16_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f3_settlement_scheduled_payment_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001902_f3_fix16_pagamento_agendado.sql não está aplicada.';
  END IF;
  PERFORM 1 FROM public.fin_payment_batch_items WHERE cancelled_at IS NOT NULL LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_DOWN_HAS_ROWS:item de lote com trilha do cancelamento'
      USING HINT = 'O down apagaria quem, quando e por que o pagamento agendado foi cancelado. Corrija para a frente.';
  END IF;
END
$f3fix16_down_role$;

DO $f3fix16_down_apply$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FIX16_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001902_f3_fix16_pagamento_agendado.sql  depois  COMMIT;';
  END IF;

  DROP TRIGGER trg_fin_settlements_payment_agendado_guard ON public.fin_settlements;
  DROP TRIGGER trg_fin_installments_scheduled_payment_guard ON public.fin_installments;
  DROP TRIGGER trg_fin_documents_scheduled_payment_guard ON public.fin_documents;
  DROP TRIGGER trg_fin_settlements_reversal_reconciled_guard ON public.fin_settlements;
  DROP FUNCTION dz23_private.f3_settlement_scheduled_payment_guard();
  DROP FUNCTION dz23_private.f3_installment_scheduled_payment_guard();
  DROP FUNCTION dz23_private.f3_document_scheduled_payment_guard();
  DROP FUNCTION dz23_private.f3_settlement_reversal_reconciled_guard();

  -- A guarda do item volta ao corpo da 001400 (sem a trilha). CREATE OR REPLACE mantém dono, ACL e gatilho.
  EXECUTE $f3fix16_down_body$
CREATE OR REPLACE FUNCTION dz23_private.fin_payment_batch_item_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_batch_status text;
  v_direction text;
  v_installment_status text;
BEGIN
  SELECT b.status INTO v_batch_status FROM public.fin_payment_batches AS b
   WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id AND b.id = NEW.batch_id;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pendente' OR NOT NEW.active OR NEW.provider IS NOT NULL OR NEW.provider_payment_id IS NOT NULL
       OR NEW.attempted_at IS NOT NULL OR NEW.settlement_id IS NOT NULL OR NEW.failure_reason IS NOT NULL THEN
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
     OR (OLD.settlement_id IS NOT NULL AND NEW.settlement_id IS DISTINCT FROM OLD.settlement_id) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_ITEM_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PAYMENT_BATCH_ITEM_IMMUTABLE',
      DETAIL = 'O item não muda: parcela, valor, forma e alvo ficam; o id do parceiro e a baixa são gravados uma vez.';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status OR NEW.attempted_at IS DISTINCT FROM OLD.attempted_at THEN
    IF NOT (
         (OLD.status = 'pendente' AND NEW.status = ANY (ARRAY['enviando', 'cancelado', 'falhou']))
      OR (OLD.status = 'enviando' AND NEW.status = ANY (ARRAY['enviando', 'agendado', 'pago', 'falhou', 'verificar']))
      OR (OLD.status = 'agendado' AND NEW.status = ANY (ARRAY['pago', 'falhou', 'verificar']))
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
     AND NOT (v_batch_status = ANY (ARRAY['rascunho', 'aguardando_aprovacao', 'aprovado', 'recusado', 'cancelado'])) THEN
    RAISE EXCEPTION 'PAYMENT_BATCH_ITEMS_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_PAYMENT_BATCH_ITEMS_LOCKED',
      DETAIL = 'Depois do envio o item não é cancelado aqui.';
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
$f3fix16_down_body$;
  ALTER FUNCTION dz23_private.fin_payment_batch_item_guard() OWNER TO dz23_migrator;
  REVOKE ALL ON FUNCTION dz23_private.fin_payment_batch_item_guard() FROM PUBLIC;

  REVOKE UPDATE (cancelled_at, cancelled_by, cancel_reason) ON TABLE public.fin_payment_batch_items FROM dz23_app;
  ALTER TABLE public.fin_payment_batch_items DROP CONSTRAINT fin_payment_batch_items_cancel_trail_check;
  ALTER TABLE public.fin_payment_batch_items DROP COLUMN cancelled_at, DROP COLUMN cancelled_by, DROP COLUMN cancel_reason;
END
$f3fix16_down_apply$;

SET LOCAL search_path TO DEFAULT;
