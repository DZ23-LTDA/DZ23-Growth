-- Reversão de 20261213000380_f5_pdv_evento_estorno.sql (F5-D2 / R-F5-10): volta os CHECKs de public.pos_shift_events ao
-- estado da F5-D1 (e tira a FK composta do estorno do FIX-F5-O2). RECUSA antes de mudar qualquer coisa se já houver evento `estorno_venda` gravado (o histórico do turno é
-- só-inserção: apagar o evento perderia a prova do dinheiro que saiu do caixa).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o psql sem
-- BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa transação
-- explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5estorno_down$
DECLARE
  v_count bigint;
BEGIN
  -- Junção F5 onda 2 (mesma regra do FIX-F5-O1 nos downs das ondas 0 e 1): fora de transação explícita uma falha no meio
  -- deixaria o banco pela metade; recusa ANTES de mudar qualquer coisa.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000380_f5_pdv_evento_estorno.sql  depois  COMMIT;';
  END IF;
  SELECT pg_catalog.count(*) INTO v_count FROM public.pos_shift_events WHERE event_type = 'estorno_venda';
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_DOWN_COM_EVENTOS:%', v_count
      USING HINT = 'Há estornos de venda gravados no histórico do turno; a reversão apagaria a prova do dinheiro que saiu do caixa.';
  END IF;

-- FIX-F5-O2: a FK composta do estorno, a coluna gerada dela e a chave única no movimento saem primeiro.
ALTER TABLE public.pos_shift_events DROP CONSTRAINT IF EXISTS pos_shift_events_refund_movement_fkey;
ALTER TABLE public.pos_shift_events DROP COLUMN IF EXISTS cash_movement_type;
ALTER TABLE public.pos_cash_movements DROP CONSTRAINT IF EXISTS pos_cash_movements_event_target_key;

ALTER TABLE public.pos_shift_events DROP CONSTRAINT IF EXISTS pos_shift_events_refund_check;

ALTER TABLE public.pos_shift_events DROP CONSTRAINT pos_shift_events_type_check;
ALTER TABLE public.pos_shift_events
  ADD CONSTRAINT pos_shift_events_type_check CHECK ((event_type = ANY (ARRAY['aberto'::text, 'suprimento'::text, 'sangria'::text, 'fechamento_iniciado'::text,
    'fechamento_cancelado'::text, 'fechamento'::text, 'fechamento_forcado'::text, 'reabertura'::text, 'divergencia_aceita'::text, 'venda_apos_fechamento'::text])));

ALTER TABLE public.pos_shift_events DROP CONSTRAINT pos_shift_events_amount_check;
ALTER TABLE public.pos_shift_events
  ADD CONSTRAINT pos_shift_events_amount_check CHECK (((event_type = ANY (ARRAY['sangria'::text, 'suprimento'::text])) AND (amount_cents IS NOT NULL) AND (amount_cents > 0))
    OR ((event_type <> ALL (ARRAY['sangria'::text, 'suprimento'::text])) AND ((amount_cents IS NULL) OR (event_type = 'aberto'::text AND amount_cents >= 0))));

COMMENT ON TABLE public.pos_shift_events IS
  'F5-D1 (ADR-0008 §2.4): histórico do turno, só-inserção. aberto, suprimento, sangria, fechamento_iniciado, fechamento_cancelado, fechamento (resumo por forma no payload), fechamento_forcado (aparelhos e pendências), reabertura (motivo, aprovador e o closing_seq que deixou de valer), divergencia_aceita, venda_apos_fechamento. idempotency_key + request_fingerprint: a mesma operação repetida devolve o mesmo evento.';
END
$f5estorno_down$;

SET LOCAL search_path TO DEFAULT;
