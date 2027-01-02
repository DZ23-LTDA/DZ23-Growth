-- R27 (R-R27-B6-04): com o imposto dentro do preço, a nota de serviço nem sempre tem uma conta que dê o preço combinado. Cobra-se o total exato
-- mais próximo, até 3 centavos a menos por item, no orçamento e no pedido também, e não só na venda.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só alarga a regra: toda linha já gravada continua valendo. A venda
-- do próprio caixa segue sem diferença: ela sai no preço da prateleira. Na venda confirmada, trg_sales_documents_taxes_on_top continua exigindo a conta.
-- Reversão manual: scripts/down/20261228000330_r27_ajuste_de_centavo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
DO $r27ajuste_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_AJUSTE_DE_CENTAVO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'sales_documents_taxes_on_top_check'
                   AND conrelid = pg_catalog.to_regclass('public.sales_documents')) THEN
    RAISE EXCEPTION 'DZ23_R27_AJUSTE_DE_CENTAVO_DEPENDENCY_MISSING';
  END IF;
END
$r27ajuste_role$;

ALTER TABLE public.sales_documents
    DROP CONSTRAINT sales_documents_taxes_on_top_check,
    ADD CONSTRAINT sales_documents_taxes_on_top_check CHECK (taxes_on_top_cents <= 99999999999999
      AND (taxes_on_top_cents >= 0 OR (taxes_on_top_cents >= -3000 AND origin <> 'pdv'::text)));
COMMENT ON COLUMN public.sales_documents.taxes_on_top_cents IS 'R27: total menos o combinado, em centavos. Positivo: CBS, IBS, IPI e ICMS-ST cobrados por fora. Negativo: ajuste de centavo do serviço com imposto dentro do preço, até 3 por item.';

DO $r27ajuste_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'sales_documents_taxes_on_top_check' AND convalidated
                   AND conrelid = 'public.sales_documents'::pg_catalog.regclass
                   AND pg_catalog.pg_get_constraintdef(oid) NOT LIKE '%kind%'
                   AND pg_catalog.pg_get_constraintdef(oid) LIKE '%origin%') THEN
    RAISE EXCEPTION 'DZ23_R27_AJUSTE_DE_CENTAVO_CHECK';
  END IF;
END
$r27ajuste_check$;

SET LOCAL search_path TO DEFAULT;
