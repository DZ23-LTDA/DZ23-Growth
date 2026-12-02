-- Desfaz a 20261202000600_f2_precos_vendedores_regras.sql (F2-C1). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator:
--   BEGIN; \i down/20261202000600_f2_precos_vendedores_regras.sql  COMMIT;
-- Depois apague a linha 20261202000600_f2_precos_vendedores_regras.sql de schema_migrations.
--
-- Só desfaz com as 4 tabelas VAZIAS (inclusive linhas marcadas como apagadas): com qualquer
-- dado, recusa (DZ23_PRICING_NOT_EMPTY) e nada muda — vendas e comissões já calculadas guardam o
-- id da lista, do vendedor e da regra. Apaga dos filhos para o pai; DROP TABLE leva junto
-- políticas e índices.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_precos_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_PRECOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.commission_rules) THEN
    RAISE EXCEPTION 'DZ23_PRICING_NOT_EMPTY:%', 'commission_rules';
  END IF;
  IF EXISTS (SELECT 1 FROM public.salespeople) THEN
    RAISE EXCEPTION 'DZ23_PRICING_NOT_EMPTY:%', 'salespeople';
  END IF;
  IF EXISTS (SELECT 1 FROM public.price_list_items) THEN
    RAISE EXCEPTION 'DZ23_PRICING_NOT_EMPTY:%', 'price_list_items';
  END IF;
  IF EXISTS (SELECT 1 FROM public.price_lists) THEN
    RAISE EXCEPTION 'DZ23_PRICING_NOT_EMPTY:%', 'price_lists';
  END IF;
END
$f2_precos_down$;

DROP TABLE public.commission_rules;
DROP TABLE public.salespeople;
DROP TABLE public.price_list_items;
DROP TABLE public.price_lists;

SET LOCAL search_path TO DEFAULT;
