-- Desfaz a 20261203000600_f3_cobrancas.sql (F3-E1). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000600_f3_cobrancas.sql  COMMIT;
-- Depois apague a linha 20261203000600_f3_cobrancas.sql de schema_migrations e volte o código
-- (backend/api/src/payments/charges, payments/payment-router.ts, plugins/payments-charges.ts,
-- plugins/public-charges.ts e a ligação no app.ts).
--
-- ATENÇÃO: apaga TODAS as cobranças de todas as empresas (as cobranças ativas continuam no provedor:
-- cancele-as lá antes). Só rode antes de qualquer migração que dependa desta tabela (E5 em diante);
-- com elas aplicadas, o DROP falha pelas FKs e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3e1_down_role$;

DROP TABLE public.fin_charges;
DROP FUNCTION dz23_private.fin_charge_public_scope(text);
DROP FUNCTION dz23_private.fin_charge_guard();

SET LOCAL search_path TO DEFAULT;
