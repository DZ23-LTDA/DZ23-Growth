-- Reversão de 20261221000200_f6_relatorios.sql (F6-B1): tira as 8 tabelas report_* e as 2 funções de gatilho que a up
-- criou — nada mais (nenhuma tabela, função ou dado de outra migração).
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita (uma falha no meio
-- deixaria o banco pela metade); e se houver QUALQUER linha numa tabela report_* (definições, visões, exportações,
-- agendamentos e o histórico só-inserção de versões, destinatários, eventos e entregas: reverter perderia o registro).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2 (o mesmo da F6-A1): marca a transação (sem relógio). A guarda do DO a seguir confere que continua
-- NA MESMA transação: o psql sem BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer
-- coisa; o arquivo numa transação explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa. A guarda
-- e TODAS as mudanças estão no MESMO bloco DO (FIX-F5-O3, M2).
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6b1_down$
DECLARE
  v_table text;
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_RELATORIOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_RELATORIOS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261221000200_f6_relatorios.sql  depois  COMMIT;';
  END IF;
  -- RLS forçado: as políticas <tabela>_migrator (USING true) deixam o migrador contar todas as empresas.
  FOREACH v_table IN ARRAY ARRAY['report_deliveries', 'report_schedule_events', 'report_schedule_recipients', 'report_schedules', 'report_exports',
                                 'report_saved_views', 'report_definition_versions', 'report_definitions'] LOOP
    EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I', v_table) INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F6_RELATORIOS_DOWN_COM_DADOS:%:%', v_table, v_count
        USING HINT = 'Há linhas gravadas nas tabelas dos relatórios; a reversão perderia definições, visões, exportações, agendamentos ou o histórico.';
    END IF;
  END LOOP;

  -- Filhas antes das mães (as chaves estrangeiras compostas apontam só para tabelas desta migração).
  DROP TABLE public.report_deliveries;
  DROP TABLE public.report_schedule_events;
  DROP TABLE public.report_schedule_recipients;
  DROP TABLE public.report_schedules;
  DROP TABLE public.report_exports;
  DROP TABLE public.report_saved_views;
  DROP TABLE public.report_definition_versions;
  DROP TABLE public.report_definitions;
  DROP FUNCTION dz23_private.report_schedule_recipients_limit();
  DROP FUNCTION dz23_private.report_reject_mutation();
END
$f6b1_down$;

SET LOCAL search_path TO DEFAULT;
