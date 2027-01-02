-- Reversão de 20261228000100_r27_preco_e_tributos.sql (R27-A3): tira a composição de preço (tabelas, índices, gatilhos e funções) e as
-- colunas do modo de preço, e devolve as duas restrições antigas (total da venda e valores da nota). Nada mais.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver composição, escolha
-- diferente do padrão, tributo por fora numa venda ou total a pagar numa nota (o que o cliente pagou ficaria sem explicação).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação; a guarda do DO a seguir confere que continua na MESMA (padrão do FIX-F5-O2).
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27a3_down$
DECLARE
  v_pair text[];
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000100_r27_preco_e_tributos.sql  depois  COMMIT;';
  END IF;
  -- Ninguém grava entre a contagem e a remoção.
  LOCK TABLE public.sales_settings, public.price_lists, public.sales_contracts, public.sales_documents, public.fiscal_documents,
    public.fiscal_price_compositions, public.fiscal_price_composition_lines IN ACCESS EXCLUSIVE MODE;
  FOREACH v_pair SLICE 1 IN ARRAY ARRAY[
    ['fiscal_price_compositions', 'true'],
    ['sales_settings', $c$price_tax_mode <> 'inclui' OR commission_tax_base <> 'combinado'$c$],
    ['price_lists', 'price_tax_mode IS NOT NULL'],
    ['sales_contracts', $c$price_tax_mode <> 'inclui'$c$],
    ['sales_documents', $c$price_tax_mode <> 'inclui' OR taxes_on_top_cents <> 0$c$],
    ['fiscal_documents', 'payable_cents IS NOT NULL']] LOOP
    EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I WHERE %s', v_pair[1], v_pair[2]) INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_DOWN_COM_DADOS:%:%', v_pair[1], v_count
        USING HINT = 'Há conta de preço ou escolha gravada; a reversão perderia a separação entre receita e tributo.';
    END IF;
  END LOOP;

  DROP TRIGGER trg_sales_documents_taxes_on_top ON public.sales_documents;
  DROP TABLE public.fiscal_price_composition_lines;
  DROP TABLE public.fiscal_price_compositions;
  DROP FUNCTION dz23_private.sales_taxes_on_top_check();
  DROP FUNCTION dz23_private.price_composition_check();
  DROP FUNCTION dz23_private.price_composition_line_guard();
  DROP FUNCTION dz23_private.price_composition_stamp();

  ALTER TABLE public.fiscal_documents
    DROP CONSTRAINT fiscal_documents_money_check,
    DROP COLUMN payable_cents,
    ADD CONSTRAINT fiscal_documents_money_check CHECK (((document_cents IS NULL) OR (document_cents BETWEEN 0 AND 9007199254740991))
      AND ((withheld_cents IS NULL) OR (withheld_cents >= 0 AND (document_cents IS NULL OR withheld_cents <= document_cents)))
      AND ((expected_net_cents IS NULL) OR (expected_net_cents = document_cents - withheld_cents)));
  ALTER TABLE public.sales_documents
    DROP CONSTRAINT sales_documents_total_check,
    DROP CONSTRAINT sales_documents_price_tax_mode_check,
    DROP CONSTRAINT sales_documents_taxes_on_top_check,
    DROP COLUMN price_tax_mode,
    DROP COLUMN taxes_on_top_cents,
    ADD CONSTRAINT sales_documents_total_check CHECK ((total = (((items_total - discount) + freight) + other_costs)));
  ALTER TABLE public.sales_contracts
    DROP CONSTRAINT sales_contracts_price_tax_mode_check,
    DROP COLUMN price_tax_mode;
  ALTER TABLE public.price_lists
    DROP CONSTRAINT price_lists_price_tax_mode_check,
    DROP COLUMN price_tax_mode;
  ALTER TABLE public.sales_settings
    DROP CONSTRAINT sales_settings_price_tax_mode_check,
    DROP CONSTRAINT sales_settings_commission_tax_base_check,
    DROP COLUMN price_tax_mode,
    DROP COLUMN commission_tax_base;
END
$r27a3_down$;

SET LOCAL search_path TO DEFAULT;
