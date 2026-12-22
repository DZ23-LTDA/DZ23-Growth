-- Reversão de 20261213000520_f5_alertas_validade.sql (F5-B3): apaga a tabela de alertas de vencimento de lote.
-- RECUSA antes de mudar qualquer coisa se já houver alerta gravado (só-inserção: apagar perderia o registro do aviso dado) e
-- se rodar fora de transação explícita (uma falha no meio deixaria o banco pela metade).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2 (junção da onda 3): marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA
-- MESMA transação: o psql sem BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o
-- arquivo numa transação explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5b3_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000520_f5_alertas_validade.sql  depois  COMMIT;';
  END IF;
  -- RLS forçado: a política inventory_lot_expiry_alerts_migrator (USING true) deixa o migrador contar todas as empresas.
  SELECT pg_catalog.count(*) INTO v_count FROM public.inventory_lot_expiry_alerts;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_DOWN_COM_ALERTAS:%', v_count
      USING HINT = 'Há alertas de validade gravados; a reversão apagaria o registro dos avisos dados.';
  END IF;

DROP TABLE public.inventory_lot_expiry_alerts;
END
$f5b3_down$;

SET LOCAL search_path TO DEFAULT;
