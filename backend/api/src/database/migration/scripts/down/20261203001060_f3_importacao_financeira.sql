-- Desfaz a 20261203001060_f3_importacao_financeira.sql (F3-C7). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001060_f3_importacao_financeira.sql  COMMIT;
-- Depois apague a linha 20261203001060_f3_importacao_financeira.sql de schema_migrations e volte o código
-- (imports: destinos finance-titles e bank-opening-balances).
--
-- Falha fechada se já existe lote com um dos destinos novos: a regra antiga não os aceita. Os títulos e
-- saldos que esses lotes gravaram ficam (são do financeiro, com trilha); para tirar os lotes, desfaça-os
-- pela tela antes (o lote desfeito continua no histórico) ou apague as linhas à mão com cuidado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c7_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.data_import_batches WHERE target IN ('finance-titles', 'bank-opening-balances')) THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_DOWN_HAS_BATCHES'
      USING HINT = 'Há lotes de títulos ou saldos importados: a regra antiga não os aceita.';
  END IF;
END
$f3c7_down_role$;

ALTER TABLE public.data_import_batches DROP CONSTRAINT data_import_batches_target_check;
ALTER TABLE public.data_import_batches ADD CONSTRAINT data_import_batches_target_check
  CHECK (target IN ('clientes', 'fornecedores', 'produtos', 'servicos'));

SET LOCAL search_path TO DEFAULT;
