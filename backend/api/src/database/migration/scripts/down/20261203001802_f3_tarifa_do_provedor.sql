-- Desfaz a 20261203001802_f3_tarifa_do_provedor.sql (F3-TARIFA): apaga o índice único da tarifa e a restrição da
-- referência, e volta fin_documents_origin_check ao texto da 20261203000300_f3_titulos_e_razao.sql (sem 'cobranca').
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação,
-- como dz23_migrator, no psql com cada comando na SUA linha (o \i consome a linha inteira; COMMIT na mesma linha não roda):
--   BEGIN;
--   \i down/20261203001802_f3_tarifa_do_provedor.sql
--   COMMIT;
-- Depois apague a linha 20261203001802_f3_tarifa_do_provedor.sql de schema_migrations.
-- RECUSA, sem mudar nada:
--   - DZ23_F3_TARIFA_DOWN_NOT_IN_TRANSACTION: rodado fora de uma transação explícita (cada comando sozinho deixaria o banco
--     pela metade);
--   - DZ23_F3_TARIFA_DOWN_HAS_ROWS: há título de origem 'cobranca' (tarifa do provedor). A restrição antiga não o aceita e
--     o título (com baixa e razão, só inserção) não se apaga.
-- A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off): "nenhum" não mente.
-- F3-FIX10: a mudança é um ÚNICO comando (DO) que confere a transação de novo: mesmo no psql em autocommit e sem
-- ON_ERROR_STOP (a recusa não para os comandos seguintes), nada muda.
-- ATENÇÃO: sem a 001802 o aviso de pagamento com líquido informado falha ao gravar a tarifa (origem recusada); o código
-- da F3-TARIFA precisa sair junto.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3tarifa_down_tx$
BEGIN
  -- Fora de BEGIN (cada comando na sua transação, ou o arquivo inteiro numa transação implícita de um comando só) o
  -- início da transação é o início do comando: recusa.
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_TARIFA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001802_f3_tarifa_do_provedor.sql  depois  COMMIT;';
  END IF;
END
$f3tarifa_down_tx$;

DO $f3tarifa_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_TARIFA_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_documents_provider_fee_key') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_TARIFA_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001802_f3_tarifa_do_provedor.sql não está aplicada.';
  END IF;
END
$f3tarifa_down_role$;

-- F3-FIX10 (auditoria lote 13, Qwen): tudo o que muda o banco vai num ÚNICO comando, que confere a transação de novo.
-- No psql em autocommit e sem ON_ERROR_STOP a recusa acima não para os comandos seguintes; antes eles rodavam sozinhos
-- (NO FORCE, DROP INDEX…) e o banco ficava pela metade. Um comando só é atômico: recusa → nada muda.
DO $f3tarifa_down_apply$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_TARIFA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001802_f3_tarifa_do_provedor.sql  depois  COMMIT;';
  END IF;

  LOCK TABLE public.fin_documents IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.fin_documents NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);

  IF EXISTS (SELECT 1 FROM public.fin_documents AS d WHERE d.origin = 'cobranca') THEN
    RAISE EXCEPTION 'DZ23_F3_TARIFA_DOWN_HAS_ROWS'
      USING HINT = 'Há título de origem "cobranca" (tarifa do provedor); a restrição antiga não o aceita e o razão é só inserção.';
  END IF;

  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.fin_documents FORCE ROW LEVEL SECURITY;

  DROP INDEX public.fin_documents_provider_fee_key;
  ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_provider_fee_ref_check;
  ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_origin_check;
  ALTER TABLE public.fin_documents ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (ARRAY['manual'::text, 'venda'::text, 'contrato'::text, 'pdv'::text, 'comissao'::text, 'conciliacao'::text, 'dda'::text, 'importacao'::text, 'migracao'::text, 'renegociacao'::text, 'recorrencia'::text, 'agente'::text]));
END
$f3tarifa_down_apply$;

SET LOCAL search_path TO DEFAULT;
