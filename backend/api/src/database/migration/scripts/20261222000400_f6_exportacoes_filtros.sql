-- F6-D2 (REQ-F6-016, REQ-F6-037, REQ-F6-046; ADR-0009 §2.8): os FILTROS do pedido de exportação. Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Número dado pelo coordenador à D2 (20261222000400).
--
-- Por quê: a B1 (20261221000200) guarda só o hash dos filtros em report_exports. O pedido em segundo plano é gerado depois
-- pelo worker:relatorios, que precisa dos filtros para reexecutar o relatório com o acesso de quem pediu. Sem a coluna, a
-- rotina não teria o que gerar.
--
-- O que muda (só acrescenta; nada é apagado nem reescrito):
--   1. report_exports.filters jsonb: filtros NORMALIZADOS do pedido (período já resolvido em datas fixas, granularidade e
--      os filtros próprios do relatório). Nulo é aceito (pedido antigo, sem filtros guardados: a rotina marca falhou). Regra
--      no banco: objeto JSON de até 8.192 bytes (o mesmo teto dos filtros das visões salvas, B1).
--   2. Privilégio: o dz23_app já tem SELECT e INSERT na tabela (valem para a coluna nova). UPDATE continua SÓ nas colunas de
--      estado da B1 — os filtros do pedido não mudam depois de gravados.
-- Nenhuma função nova: a lista de empresas do worker reaproveita dz23_private.finance_worker_company_zones() (F3, SECURITY
-- DEFINER, dono dz23_migrator, só para dz23_scheduler); cada rotina enxerga UMA empresa por vez (RLS da B1, ENABLE + FORCE).
-- Bloco final (falha fechada): coluna e restrição presentes, RLS ENABLE + FORCE, sem UPDATE/DELETE do dz23_app nos filtros,
-- nada para PUBLIC.
--
-- lock_timeout curto: ALTER TABLE ADD COLUMN sem valor padrão (só catálogo). Reversão manual:
-- scripts/down/20261222000400_f6_exportacoes_filtros.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6d2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.report_exports') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_DEPENDENCY_MISSING:%', 'public.report_exports'
      USING HINT = 'A migração 20261221000200_f6_relatorios.sql (F6-B1) precisa estar aplicada.';
  END IF;
END
$f6d2_role$;

ALTER TABLE public.report_exports ADD COLUMN filters jsonb;
ALTER TABLE public.report_exports ADD CONSTRAINT report_exports_filters_check CHECK (filters IS NULL OR (pg_catalog.jsonb_typeof(filters) = 'object'::text
  AND pg_catalog.octet_length((filters)::text) <= 8192));

COMMENT ON COLUMN public.report_exports.filters IS 'F6-D2: filtros normalizados do pedido (período em datas fixas); objeto até 8 kB; não muda depois de gravado (sem UPDATE do dz23_app). A trilha guarda filtros e hash, nunca linhas.';

DO $f6d2_check$
DECLARE
  v_problem text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = 'public.report_exports'::pg_catalog.regclass AND attname = 'filters' AND NOT attisdropped
                    AND atttypid = 'pg_catalog.jsonb'::pg_catalog.regtype) THEN
    v_problem := 'coluna filters ausente ou de outro tipo';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                     WHERE conrelid = 'public.report_exports'::pg_catalog.regclass AND conname = 'report_exports_filters_check' AND contype = 'c') THEN
    v_problem := 'restrição report_exports_filters_check ausente';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class
                     WHERE oid = 'public.report_exports'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
    v_problem := 'RLS ENABLE + FORCE desligado em report_exports';
  ELSIF pg_catalog.has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'UPDATE') THEN
    v_problem := 'dz23_app com UPDATE em report_exports.filters';
  ELSIF pg_catalog.has_table_privilege('dz23_app', 'public.report_exports', 'DELETE') THEN
    v_problem := 'dz23_app com DELETE em report_exports';
  ELSIF NOT pg_catalog.has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'SELECT') THEN
    v_problem := 'dz23_app sem INSERT ou SELECT em report_exports.filters';
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation, pg_catalog.aclexplode(relation.relacl) AS acl
                 WHERE relation.oid = 'public.report_exports'::pg_catalog.regclass AND acl.grantee = 0) THEN
    v_problem := 'privilégio para PUBLIC em report_exports';
  END IF;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_CHECK:%', v_problem;
  END IF;
END
$f6d2_check$;

SET LOCAL search_path TO DEFAULT;
