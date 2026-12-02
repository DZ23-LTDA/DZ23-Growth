-- Desfaz a 20261202002600_f2_corte_recursos_legados.sql (F2-I3). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202002600_f2_corte_recursos_legados.sql  COMMIT;
-- Depois apague a linha 20261202002600_f2_corte_recursos_legados.sql de schema_migrations.
--
-- Tira o gatilho que recusa gravação dos recursos movidos (os dados antigos nunca saíram de
-- workspace_records e voltam a aceitar gravação) e a tabela de saldo por item do catálogo.
--
-- Recusa (DZ23_F2_CORTE_LEGADOS_DOWN_ESTOQUE_MUDOU) e nada muda se algum saldo mudou depois do corte
-- — saldo que não bate com o data.stock do produto antigo de mesmo id, ou saldo de item que só existe
-- no catálogo novo: apagar a tabela perderia estoque. Nesse caso, ajuste o legado à mão (com o
-- movimento que o gatilho trg_product_stock_ledger exige) antes de desfazer.
--
-- Não desfaz a última sincronização (a reversão da cópia é a do down da 20261202001800) nem apaga o
-- "Consumidor final" criado para orçamento/contrato sem cliente (pode estar em uso por vendas do PDV).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_corte_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.inventory_item_stock s
     WHERE NOT EXISTS (
       SELECT 1 FROM public.workspace_records w
        WHERE w.tenant_id = s.tenant_id AND w.company_id = s.company_id AND w.id = s.product_id
          AND w.resource = 'products' AND w.deleted_at IS NULL
          AND pg_catalog.round(COALESCE(dz23_private.f2_e3_decimal(w.data -> 'stock'), 0), 3) = s.stock)
       AND s.stock <> 0
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_DOWN_ESTOQUE_MUDOU'
      USING HINT = 'Há saldo no catálogo diferente do produto antigo: leve o saldo ao legado antes de desfazer.';
  END IF;
END
$f2_corte_down$;

DROP TRIGGER IF EXISTS trg_workspace_records_moved_resources ON public.workspace_records;
DROP FUNCTION IF EXISTS dz23_private.refuse_moved_workspace_resource();

DROP TABLE IF EXISTS public.inventory_item_stock;
DROP FUNCTION IF EXISTS dz23_private.enforce_inventory_item_stock_ledger();

SET LOCAL search_path TO DEFAULT;
