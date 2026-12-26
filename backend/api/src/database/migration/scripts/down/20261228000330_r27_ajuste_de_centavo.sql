-- Reversão de 20261228000330_r27_ajuste_de_centavo.sql (R-R27-B6-04): só a venda volta a aceitar centavos a menos que o combinado.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver orçamento ou pedido com o
-- ajuste (o total que o cliente viu deixaria de caber na regra).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação; a guarda do DO a seguir confere que continua na MESMA (padrão do FIX-F5-O2).
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27ajuste_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_AJUSTE_DE_CENTAVO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_AJUSTE_DE_CENTAVO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000330_r27_ajuste_de_centavo.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.sales_documents IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.sales_documents WHERE taxes_on_top_cents < 0 AND kind <> 'venda';
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_R27_AJUSTE_DE_CENTAVO_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há documento com ajuste de centavo que a regra antiga não aceita; a reversão recusaria o total que o cliente já viu.';
  END IF;

  ALTER TABLE public.sales_documents
    DROP CONSTRAINT sales_documents_taxes_on_top_check,
    ADD CONSTRAINT sales_documents_taxes_on_top_check CHECK (taxes_on_top_cents <= 99999999999999
      AND (taxes_on_top_cents >= 0 OR (taxes_on_top_cents >= -3000 AND kind = 'venda'::text AND origin <> 'pdv'::text)));
  COMMENT ON COLUMN public.sales_documents.taxes_on_top_cents IS 'R27-A3: total menos o combinado, em centavos (CBS, IBS, IPI e ICMS-ST cobrados por fora; na NFS-e com imposto dentro, até -3 por item).';
END
$r27ajuste_down$;

SET LOCAL search_path TO DEFAULT;
