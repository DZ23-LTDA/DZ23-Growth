-- Reversão manual de 20261213000870_f5_conciliacao_cartoes.sql (F5-D5). Rode como dz23_migrator, numa transação explícita.
-- Arquivo do adquirente, linha e casamento são registro de dinheiro: com QUALQUER linha gravada nas três tabelas, a reversão
-- RECUSA (DZ23_F5_CARTOES_DOWN_HAS_ROWS) em vez de apagar; trate (exporte) antes. Sem linhas: tira as tabelas, os gatilhos e
-- as funções que a ida criou (a função do detector da D4, dz23_private.f5_contains_card_number, é da 000450 e fica).
--
-- Padrão F5 (FIX-F5-O3, M2): a marca da transação, a guarda e TODAS as mudanças estão no MESMO bloco DO. Se a guarda recusa,
-- nada mais roda — em transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda
-- confere o papel ANTES da transação (quem não é migrador recebe a mensagem do papel).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5d5_down$
DECLARE
  v_table text;
  v_count bigint;
  v_total bigint := 0;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000870_f5_conciliacao_cartoes.sql  depois  COMMIT;';
  END IF;
  -- Conta como dono, sem RLS (o FORCE vale para o dono): NO FORCE só nesta transação (volta no fim se a guarda recusar).
  FOREACH v_table IN ARRAY ARRAY['public.card_reconciliation_matches', 'public.card_acquirer_lines', 'public.card_acquirer_files'] LOOP
    IF pg_catalog.to_regclass(v_table) IS NOT NULL THEN
      EXECUTE pg_catalog.format('ALTER TABLE %s NO FORCE ROW LEVEL SECURITY', v_table);
      EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM %s', v_table) INTO v_count;
      v_total := v_total + v_count;
      EXECUTE pg_catalog.format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', v_table);
    END IF;
  END LOOP;
  IF v_total > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_CARTOES_DOWN_HAS_ROWS:%', v_total
      USING HINT = 'Há arquivos do adquirente, linhas ou casamentos gravados; a reversão não apaga registro de dinheiro.';
  END IF;

  DROP TABLE IF EXISTS public.card_reconciliation_matches;
  DROP TABLE IF EXISTS public.card_acquirer_lines;
  DROP TABLE IF EXISTS public.card_acquirer_files;
  DROP FUNCTION IF EXISTS dz23_private.f5_card_reconciliation_matches_guard();
  DROP FUNCTION IF EXISTS dz23_private.f5_card_reconciliation_matches_scope();
  DROP FUNCTION IF EXISTS dz23_private.f5_card_reconciliation_matches_no_delete();
  DROP FUNCTION IF EXISTS dz23_private.f5_card_recon_append_only();
  -- Depois das tabelas, que a usam nos CHECKs.
  DROP FUNCTION IF EXISTS dz23_private.f5_card_recon_contains_card_number(text);
END
$f5d5_down$;

SET LOCAL search_path TO DEFAULT;
