-- Desfaz a 20261203001300_f3_pix_automatico.sql (F3-E6). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001300_f3_pix_automatico.sql  COMMIT;
-- Depois apague a linha 20261203001300_f3_pix_automatico.sql de schema_migrations e volte o código
-- (backend/api/src/payments/mandates, plugins/payments-mandates.ts, a linha 'pix_automatico' de
-- PAYMENT_METHODS em backend/shared/src/sales.ts e as ligações no app.ts e em finance-jobs.ts).
--
-- ATENÇÃO: apaga TODOS os mandatos e avisos do Pix Automático de todas as empresas (as recorrências
-- autorizadas continuam no PSP: cancele-as lá antes). Recusa (e nada muda) se algum contrato ou parcela
-- da venda já usa a forma 'pix_automatico' — troque a forma antes.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e6_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_contracts WHERE payment_method = 'pix_automatico')
     OR EXISTS (SELECT 1 FROM public.sales_document_installments WHERE method = 'pix_automatico') THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_DOWN_IN_USE'
      USING HINT = 'Há contrato ou parcela de venda com a forma pix_automatico: troque a forma antes de desfazer.';
  END IF;
END
$f3e6_down_role$;

DROP TABLE public.fin_pix_mandate_notices;
DROP TABLE public.fin_pix_mandates;
DROP FUNCTION dz23_private.find_mandate_owner(text, text);
DROP FUNCTION dz23_private.fin_pix_mandate_notices_append_only();
DROP FUNCTION dz23_private.fin_pix_mandate_guard();

ALTER TABLE public.sales_contracts DROP CONSTRAINT sales_contracts_payment_method_check;
ALTER TABLE public.sales_contracts ADD CONSTRAINT sales_contracts_payment_method_check CHECK (payment_method IN ('boleto', 'pix', 'cartao_credito', 'cartao_debito', 'dinheiro', 'transferencia', 'a_combinar', 'outro'));
ALTER TABLE public.sales_document_installments DROP CONSTRAINT sales_document_installments_method_check;
ALTER TABLE public.sales_document_installments ADD CONSTRAINT sales_document_installments_method_check CHECK (method IN ('boleto', 'pix', 'cartao_credito', 'cartao_debito', 'dinheiro', 'transferencia', 'a_combinar', 'outro'));

SET LOCAL search_path TO DEFAULT;
