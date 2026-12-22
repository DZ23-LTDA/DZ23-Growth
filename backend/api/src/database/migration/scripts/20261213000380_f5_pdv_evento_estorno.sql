-- F5-D2 / R-F5-10 (decisão do coordenador, ADR-0008 §2.2–§2.4): todo dinheiro que sai do caixa fica na linha do tempo do
-- turno. Acrescenta o evento `estorno_venda` (dinheiro devolvido ao cancelar venda, lançado no turno ATUAL do terminal, nunca
-- no turno original já fechado) ao CHECK de public.pos_shift_events (tabela só-inserção da F5-D1, 20261213000300).
--
-- O evento exige: valor em centavos > 0 (amount_cents), o movimento de caixa `cancelamento` que tirou o dinheiro
-- (cash_movement_id), a venda no payload (`saleId`) e a chave de idempotência (uma por venda: cancelar de novo não duplica).
-- FIX-F5-O2: o evento também fica AMARRADO ao movimento certo pelo banco — FK composta (inquilino, empresa, turno do evento,
-- movimento, tipo "cancelamento") para public.pos_cash_movements (chave única pos_cash_movements_event_target_key), pela
-- coluna gerada cash_movement_type ('cancelamento' só no estorno_venda; nula nos outros tipos, que a FK não confere).
-- Estorno apontando sangria/venda/suprimento, ou movimento de OUTRO turno → 23503.
-- Nenhum dado, RLS, privilégio ou gatilho muda: as linhas que já existem continuam válidas (nenhuma tem o tipo novo).
-- Runbook: a chave única nova em pos_cash_movements trava a tabela (SHARE) enquanto o índice é montado — em base grande,
-- rodar numa janela sem caixa aberto (mesma regra da chave da 000300). A coluna gerada reescreve pos_shift_events (tabela
-- nova da F5). lock_timeout curto: falha rápido em vez de parar a API. Reversão: scripts/down/20261213000380_f5_pdv_evento_estorno.sql
-- (recusa se já houver evento estorno_venda gravado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5estorno_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.pos_shift_events') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_DEPENDENCY_MISSING:%', 'public.pos_shift_events'
      USING HINT = 'A migração 20261213000300 (F5-D1) precisa estar aplicada.';
  END IF;
END
$f5estorno_role$;

ALTER TABLE public.pos_shift_events DROP CONSTRAINT pos_shift_events_type_check;
ALTER TABLE public.pos_shift_events
  ADD CONSTRAINT pos_shift_events_type_check CHECK ((event_type = ANY (ARRAY['aberto'::text, 'suprimento'::text, 'sangria'::text, 'fechamento_iniciado'::text,
    'fechamento_cancelado'::text, 'fechamento'::text, 'fechamento_forcado'::text, 'reabertura'::text, 'divergencia_aceita'::text, 'venda_apos_fechamento'::text,
    'estorno_venda'::text])));

ALTER TABLE public.pos_shift_events DROP CONSTRAINT pos_shift_events_amount_check;
ALTER TABLE public.pos_shift_events
  ADD CONSTRAINT pos_shift_events_amount_check CHECK (((event_type = ANY (ARRAY['sangria'::text, 'suprimento'::text, 'estorno_venda'::text])) AND (amount_cents IS NOT NULL) AND (amount_cents > 0))
    OR ((event_type <> ALL (ARRAY['sangria'::text, 'suprimento'::text, 'estorno_venda'::text])) AND ((amount_cents IS NULL) OR (event_type = 'aberto'::text AND amount_cents >= 0))));

ALTER TABLE public.pos_shift_events
  ADD CONSTRAINT pos_shift_events_refund_check CHECK ((event_type <> 'estorno_venda'::text) OR ((cash_movement_id IS NOT NULL) AND (idempotency_key IS NOT NULL) AND (payload ? 'saleId'::text)
    AND (pg_catalog.jsonb_typeof(payload -> 'saleId') = 'string')));

ALTER TABLE public.pos_cash_movements
  ADD CONSTRAINT pos_cash_movements_event_target_key UNIQUE (tenant_id, company_id, register_id, id, type);
ALTER TABLE public.pos_shift_events
  ADD COLUMN cash_movement_type text GENERATED ALWAYS AS (CASE WHEN event_type = 'estorno_venda'::text THEN 'cancelamento'::text ELSE NULL::text END) STORED;
ALTER TABLE public.pos_shift_events
  ADD CONSTRAINT pos_shift_events_refund_movement_fkey FOREIGN KEY (tenant_id, company_id, register_id, cash_movement_id, cash_movement_type)
    REFERENCES public.pos_cash_movements (tenant_id, company_id, register_id, id, type) ON DELETE RESTRICT;
COMMENT ON COLUMN public.pos_shift_events.cash_movement_type IS
  'FIX-F5-O2: tipo de movimento exigido pela FK pos_shift_events_refund_movement_fkey (cancelamento no estorno_venda; nulo nos demais).';

COMMENT ON TABLE public.pos_shift_events IS
  'F5-D1 (ADR-0008 §2.4): histórico do turno, só-inserção. aberto, suprimento, sangria, fechamento_iniciado, fechamento_cancelado, fechamento (resumo por forma no payload), fechamento_forcado (aparelhos e pendências), reabertura (motivo, aprovador e o closing_seq que deixou de valer), divergencia_aceita, venda_apos_fechamento, estorno_venda (F5-D2/R-F5-10: dinheiro devolvido ao cancelar venda, no turno atual, com a venda, o movimento e a chave). idempotency_key + request_fingerprint: a mesma operação repetida devolve o mesmo evento.';

-- Conferência final (falha fechada): os três CHECKs com o tipo novo e a FK composta do estorno.
DO $f5estorno_check$
DECLARE
  v_name text;
  v_def text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['pos_shift_events_type_check', 'pos_shift_events_amount_check', 'pos_shift_events_refund_check'] LOOP
    SELECT pg_catalog.pg_get_constraintdef(constraint_row.oid) INTO v_def
      FROM pg_catalog.pg_constraint AS constraint_row
     WHERE constraint_row.conrelid = 'public.pos_shift_events'::regclass AND constraint_row.conname = v_name;
    IF v_def IS NULL OR pg_catalog.strpos(v_def, 'estorno_venda') = 0 THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_CHECK:%', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
                  WHERE constraint_row.conrelid = 'public.pos_shift_events'::regclass AND constraint_row.conname = 'pos_shift_events_refund_movement_fkey'
                    AND constraint_row.contype = 'f' AND constraint_row.confrelid = 'public.pos_cash_movements'::regclass
                    AND pg_catalog.array_length(constraint_row.conkey, 1) = 5) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_CHECK:%', 'pos_shift_events_refund_movement_fkey';
  END IF;
END
$f5estorno_check$;

SET LOCAL search_path TO DEFAULT;
