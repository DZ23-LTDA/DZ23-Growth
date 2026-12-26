-- R27-B6 (D3, PEND-142): cada comissão guarda de que base ela saiu: do preço combinado (padrão) ou do valor sem CBS e IBS. A escolha da
-- empresa (sales_settings.commission_tax_base) vale para as próximas vendas; a comissão já lançada não muda.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só acrescenta a coluna; o que já existe é "combinado", como foi
-- calculado. O app só insere a coluna, nunca atualiza (o UPDATE dele é por coluna, desde 20261202001200).
-- Reversão manual: scripts/down/20261228000310_r27_base_da_comissao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27d3_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_BASE_DA_COMISSAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.commission_entries') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'sales_settings_commission_tax_base_check') THEN
    RAISE EXCEPTION 'DZ23_R27_BASE_DA_COMISSAO_DEPENDENCY_MISSING';
  END IF;
END
$r27d3_role$;

ALTER TABLE public.commission_entries
    ADD COLUMN tax_base text DEFAULT 'combinado'::text NOT NULL,
    ADD CONSTRAINT commission_entries_tax_base_check CHECK (tax_base = ANY (ARRAY['combinado'::text, 'sem_cbs_ibs'::text]));
COMMENT ON COLUMN public.commission_entries.tax_base IS 'R27 (D3): de onde saiu a base: o preço combinado ou o valor sem CBS e IBS.';

DO $r27d3_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'commission_entries_tax_base_check' AND convalidated
                   AND conrelid = 'public.commission_entries'::pg_catalog.regclass)
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.commission_entries', 'tax_base', 'INSERT')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.commission_entries', 'tax_base', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_R27_BASE_DA_COMISSAO_CHECK';
  END IF;
END
$r27d3_check$;

SET LOCAL search_path TO DEFAULT;
