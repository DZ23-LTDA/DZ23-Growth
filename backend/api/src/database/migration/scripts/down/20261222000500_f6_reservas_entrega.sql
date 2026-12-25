-- Reversão de 20261222000500_f6_reservas_entrega.sql (F6-E1): tira a tabela report_delivery_reservations (com o índice, os
-- gatilhos e as políticas dela) — nada mais; a função de gatilho é da B1 e fica.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver QUALQUER
-- reserva gravada (é a prova de que o e-mail pode ter saído: sem ela, uma ocorrência poderia ser enviada de novo).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2 (o mesmo da A1, B1 e D2): marca a transação; a guarda do DO a seguir confere que continua na MESMA.
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6e1_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_RESERVAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_RESERVAS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261222000500_f6_reservas_entrega.sql  depois  COMMIT;';
  END IF;
  -- RLS forçado: a política report_delivery_reservations_migrator (USING true) deixa o migrador contar todas as empresas.
  SELECT pg_catalog.count(*) INTO v_count FROM public.report_delivery_reservations;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_RESERVAS_DOWN_COM_DADOS:report_delivery_reservations:%', v_count
      USING HINT = 'Há entregas reservadas; a reversão perderia a prova de que o e-mail pode ter saído.';
  END IF;

  DROP TABLE public.report_delivery_reservations;
END
$f6e1_down$;

SET LOCAL search_path TO DEFAULT;
