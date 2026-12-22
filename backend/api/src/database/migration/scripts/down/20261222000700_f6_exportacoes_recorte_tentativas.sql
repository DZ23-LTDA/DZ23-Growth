-- Reversão de 20261222000700_f6_exportacoes_recorte_tentativas.sql (FIX-F6-W4): tira as duas restrições e as colunas
-- report_exports.access_scope e report_exports.attempts — nada mais.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se algum arquivo
-- PRONTO tiver recorte gravado (sem ele, quem perdeu acesso voltaria a baixar linhas que não vê).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2: marca a transação; a guarda do DO a seguir confere que continua na MESMA transação.
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6w4_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_RECORTE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_RECORTE_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261222000700_f6_exportacoes_recorte_tentativas.sql  depois  COMMIT;';
  END IF;
  -- RLS forçado: a política report_exports_migrator (USING true) deixa o migrador contar todas as empresas.
  SELECT pg_catalog.count(*) INTO v_count FROM public.report_exports WHERE status = 'pronto'::text AND access_scope IS NOT NULL;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_RECORTE_DOWN_COM_DADOS:report_exports:%', v_count
      USING HINT = 'Há arquivos prontos com o recorte de acesso gravado; espere vencerem (7 dias) antes de reverter.';
  END IF;

  ALTER TABLE public.report_exports DROP CONSTRAINT report_exports_attempts_check;
  ALTER TABLE public.report_exports DROP CONSTRAINT report_exports_access_scope_check;
  ALTER TABLE public.report_exports DROP COLUMN attempts;
  ALTER TABLE public.report_exports DROP COLUMN access_scope;
END
$f6w4_down$;

SET LOCAL search_path TO DEFAULT;