-- Desfaz a 20261213000700_f5_entrada_por_xml.sql (F5-C3). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213000700_f5_entrada_por_xml.sql  COMMIT;
-- Depois apague a linha 20261213000700_f5_entrada_por_xml.sql de schema_migrations e volte o código
-- (backend/api/src/purchases/xml-entry, plugins/purchases-xml-entry.ts, o fragmento route-inventory/f5-entrada-xml.ts, o
-- modo XML do recebimento em purchases/receipts, a importação F2-I2 pelo razão em fiscal-focus e as linhas de junção).
--
-- Recusa fora de transação explícita (DZ23_F5_ENTRADA_XML_DOWN_NOT_IN_TRANSACTION), antes de mudar qualquer coisa.
-- Recusa se houver entrada por XML ou vínculo da C4 gravado, vínculo salvo de fornecedor, recebimento de origem 'xml' ou
-- item com nItem do XML (DZ23_F5_ENTRADA_XML_DOWN_HAS_ROWS): sem a coluna e as tabelas, o recebimento de origem 'xml' e
-- os vínculos salvos perderiam o documento e a regra que os protege. As linhas 'importacao_produtos' (semeio e
-- importações F2-I2 feitas depois) são derivadas de fiscal_received_product_imports e saem com a tabela.
-- Sem dado de entrada por XML: apaga as 2 tabelas, as 4 funções de gatilho, o gatilho do item e o do recebimento, o índice
-- único e o CHECK da origem 'xml', volta o CHECK do produto da linha (quantidade × preço) e apaga a coluna xml_item_number.
-- Os movimentos do razão não são tocados.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2/FIX-F5-O3 (M2): marca a transação; a guarda e TODAS as mudanças estão no MESMO bloco DO (se a guarda
-- recusa, nada mais roda — em transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit). A
-- guarda confere o papel ANTES da transação.
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5c3_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000700_f5_entrada_por_xml.sql  depois  COMMIT;';
  END IF;

-- O migrador tem as políticas <tabela>_migrator (USING true) nas tabelas novas e nas do recebimento: a contagem vê todas
-- as empresas.
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.purchase_xml_entries AS entry WHERE entry.kind <> 'importacao_produtos')
       + (SELECT pg_catalog.count(*) FROM public.purchase_supplier_product_links)
       + (SELECT pg_catalog.count(*) FROM public.purchase_receipts AS receipt WHERE receipt.source = 'xml')
       + (SELECT pg_catalog.count(*) FROM public.purchase_receipt_lines AS line WHERE line.xml_item_number IS NOT NULL)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ENTRADA_XML_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há entrada por XML, vínculo salvo de fornecedor ou recebimento de origem xml gravado; o down apagaria o documento e a regra de uma entrada por nota. Exporte e trate antes.';
  END IF;
END;

DROP TRIGGER IF EXISTS trg_purchase_receipts_xml_entry_required ON public.purchase_receipts;
DROP TRIGGER IF EXISTS trg_purchase_receipt_lines_xml_guard ON public.purchase_receipt_lines;
DROP TABLE IF EXISTS public.purchase_xml_entries;
DROP TABLE IF EXISTS public.purchase_supplier_product_links;
DROP FUNCTION IF EXISTS dz23_private.purchase_xml_append_only();
DROP FUNCTION IF EXISTS dz23_private.purchase_receipt_line_xml_guard();
DROP FUNCTION IF EXISTS dz23_private.purchase_receipt_xml_entry_required();
DROP FUNCTION IF EXISTS dz23_private.purchase_xml_entry_guard();
DROP INDEX IF EXISTS public.purchase_receipts_fiscal_document_key;
ALTER TABLE public.purchase_receipts DROP CONSTRAINT IF EXISTS purchase_receipts_xml_source_check;
ALTER TABLE public.purchase_receipt_lines DROP CONSTRAINT IF EXISTS purchase_receipt_lines_product_check;
ALTER TABLE public.purchase_receipt_lines
  ADD CONSTRAINT purchase_receipt_lines_product_check CHECK (product_cents = (
      pg_catalog.floor(qty * (unit_price_cents)::numeric)
      + CASE
          WHEN qty * (unit_price_cents)::numeric - pg_catalog.floor(qty * (unit_price_cents)::numeric) > 0.5 THEN (1)::numeric
          WHEN qty * (unit_price_cents)::numeric - pg_catalog.floor(qty * (unit_price_cents)::numeric) = 0.5
            THEN pg_catalog.mod(pg_catalog.floor(qty * (unit_price_cents)::numeric), (2)::numeric)
          ELSE (0)::numeric
        END)::bigint);
ALTER TABLE public.purchase_receipt_lines DROP CONSTRAINT IF EXISTS purchase_receipt_lines_xml_item_check;
ALTER TABLE public.purchase_receipt_lines DROP COLUMN IF EXISTS xml_item_number;
END
$f5c3_down$;

SET LOCAL search_path TO DEFAULT;
