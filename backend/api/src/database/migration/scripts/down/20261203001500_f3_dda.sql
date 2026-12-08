-- Desfaz a 20261203001500_f3_dda.sql (F3-D6). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001500_f3_dda.sql  COMMIT;
-- Depois apague a linha 20261203001500_f3_dda.sql de schema_migrations e volte o código
-- (backend/api/src/banking/dda, plugins/banking-dda.ts, o fragmento f3-dda, a ligação no app.ts e a linha
-- dda-sync do scheduler/finance-jobs.ts).
--
-- ATENÇÃO: apaga os boletos do DDA guardados de todas as empresas (a próxima sincronização traz de volta os
-- que o parceiro ainda listar, como 'novo'). Os títulos a pagar já lançados a partir do DDA FICAM no razão
-- (fin_documents com origin 'dda'); só some a ligação boleto → parcela e a linha digitável guardada aqui (a
-- linha também está nas observações do título). Com migração posterior dependendo desta tabela, o DROP
-- falha pelas FKs e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d6_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3d6_down_role$;

DROP TABLE IF EXISTS public.fin_dda_boletos;
DROP FUNCTION IF EXISTS dz23_private.fin_dda_boleto_guard();

SET LOCAL search_path TO DEFAULT;
