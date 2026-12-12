-- Desfaz a 20261210001330_f4_fix_auditoria_o6.sql (F4-FIX-CODEX-O6, C9). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001330_f4_fix_auditoria_o6.sql  COMMIT;
-- Depois apague a linha 20261210001330_f4_fix_auditoria_o6.sql de schema_migrations e volte o código (fiscal/issuance).
--
-- RECUSA (DZ23_F4_FIX_AUDITORIA_O6_DOWN_HAS_ROWS) enquanto houver obrigação de devolver cota gravada: apagar a tabela perderia
-- devoluções ainda devidas (ou o registro das já feitas).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $fixo6_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$fixo6_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $fixo6_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_quota_refunds) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_DOWN_HAS_ROWS'
      USING HINT = 'Há obrigação de devolver cota de notas gravada. Não desfaça esta migração.';
  END IF;
END
$fixo6_down_data$;

DROP TABLE public.fiscal_quota_refunds;

SET LOCAL search_path TO DEFAULT;
