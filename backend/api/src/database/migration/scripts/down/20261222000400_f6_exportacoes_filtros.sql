-- Reversão de 20261222000400_f6_exportacoes_filtros.sql (F6-D2): tira a restrição e a coluna report_exports.filters que a up
-- acrescentou — nada mais (a tabela e o resto da B1 ficam).
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se algum pedido
-- tiver filtros gravados (reverter perderia os filtros de que a rotina precisa para gerar o arquivo).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2 (o mesmo da F6-A1 e da B1): marca a transação; a guarda do DO a seguir confere que continua na MESMA
-- transação (o psql sem BEGIN perde a marca e recusa). A guarda e as mudanças ficam no mesmo bloco DO.
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6d2_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261222000400_f6_exportacoes_filtros.sql  depois  COMMIT;';
  END IF;
  -- RLS forçado: a política report_exports_migrator (USING true) deixa o migrador contar todas as empresas.
  SELECT pg_catalog.count(*) INTO v_count FROM public.report_exports WHERE filters IS NOT NULL;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_DOWN_COM_DADOS:report_exports:%', v_count
      USING HINT = 'Há pedidos de exportação com filtros gravados; a reversão perderia o que a rotina precisa para gerar o arquivo.';
  END IF;

  ALTER TABLE public.report_exports DROP CONSTRAINT report_exports_filters_check;
  ALTER TABLE public.report_exports DROP COLUMN filters;
END
$f6d2_down$;

SET LOCAL search_path TO DEFAULT;
