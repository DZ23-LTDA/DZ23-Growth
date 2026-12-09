-- Desfaz a 20261203001798_f3_arred_baixa_de_encargos.sql (F3-ARRED): volta fin_settlements_amounts_check ao texto da
-- 20261203000300_f3_titulos_e_razao.sql (principal_cents BETWEEN 1 AND 9007199254740991).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação,
-- como dz23_migrator:
--   BEGIN; \i down/20261203001798_f3_arred_baixa_de_encargos.sql  COMMIT;
-- Depois apague a linha 20261203001798_f3_arred_baixa_de_encargos.sql de schema_migrations.
-- RECUSA (DZ23_F3_ARRED_DOWN_HAS_ROWS) se houver baixa ou estorno com principal 0 (baixa só de encargos): a restrição
-- antiga não aceitaria essas linhas, e apagar baixa do razão (só inserção) não é opção. Não apaga nem muda dado.
-- ATENÇÃO: sem a 001798, o pagamento a menor que não cobre os encargos volta a falhar na baixa (o serviço manda
-- principal 0); o código da F3-ARRED precisa sair junto.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3arred_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_ARRED_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_settlements') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_ARRED_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203000300_f3_titulos_e_razao.sql precisa estar aplicada.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fin_settlements AS s WHERE s.principal_cents = 0) THEN
    RAISE EXCEPTION 'DZ23_F3_ARRED_DOWN_HAS_ROWS'
      USING HINT = 'Há baixa só de encargos (principal 0). A restrição antiga não aceita essas linhas; o down não roda.';
  END IF;
END
$f3arred_down$;

ALTER TABLE public.fin_settlements DROP CONSTRAINT fin_settlements_amounts_check;
ALTER TABLE public.fin_settlements ADD CONSTRAINT fin_settlements_amounts_check CHECK (principal_cents BETWEEN 1 AND 9007199254740991 AND fine_cents BETWEEN 0 AND 9007199254740991 AND interest_cents BETWEEN 0 AND 9007199254740991 AND discount_cents BETWEEN 0 AND 9007199254740991 AND total_cents BETWEEN 0 AND 9007199254740991);

SET LOCAL search_path TO DEFAULT;
