-- FIX-F6-W4 (REQ-F6-016, REQ-F6-028, REQ-F6-037; ADR-0009 §2.6 e §2.8): o recorte de acesso e as tentativas do pedido de
-- exportação. Migração para a frente; roda na transação do motor, como dz23_migrator. Número dado pelo coordenador
-- (20261222000700).
--
-- Por quê:
--   1. O arquivo exportado é uma foto do que quem pediu via naquela hora (unidades, centros de custo, contas, "só os seus",
--      ver custo). O download só conferia o acesso ao relatório: quem perdeu uma unidade depois, ou quem autoriza sem ver a
--      unidade de quem pediu, baixava linhas que não vê. Sem o recorte guardado não há como comparar.
--   2. O pedido em segundo plano que falha sempre (ou que derruba o processo) voltava a cada 15 minutos para sempre, e a
--      pessoa via "gerando" sem fim. Sem contar as tentativas não há como parar.
--
-- O que muda (só acrescenta; nada é apagado nem reescrito):
--   report_exports.access_scope jsonb: o recorte com que o arquivo foi gerado (objeto até 64 kB; nulo enquanto não há arquivo e
--     nos arquivos de antes desta migração, que só o dono baixa — vencem em 7 dias). Só ids e nomes de recurso, nunca linhas.
--   report_exports.attempts integer: quantas vezes a rotina pegou o pedido (0 a 1000).
--   Privilégio: o dz23_app já tem SELECT e INSERT na tabela (valem para as colunas novas) e ganha UPDATE SÓ nas duas, que a
--     rotina grava ao pegar o pedido (attempts) e ao terminar o arquivo (access_scope).
-- Nenhuma função nova; RLS ENABLE + FORCE e as políticas da B1 (20261221000200) continuam. O bloco final confere tudo (falha
-- fechada).
--
-- lock_timeout curto: ADD COLUMN sem valor padrão ou com padrão constante não reescreve a tabela. Reversão manual:
-- scripts/down/20261222000700_f6_exportacoes_recorte_tentativas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6w4_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_RECORTE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.report_exports') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_RECORTE_DEPENDENCY_MISSING:%', 'public.report_exports'
      USING HINT = 'A migração 20261221000200_f6_relatorios.sql (F6-B1) precisa estar aplicada.';
  END IF;
END
$f6w4_role$;

ALTER TABLE public.report_exports ADD COLUMN access_scope jsonb;
ALTER TABLE public.report_exports ADD COLUMN attempts integer DEFAULT 0 NOT NULL;
ALTER TABLE public.report_exports ADD CONSTRAINT report_exports_access_scope_check CHECK (access_scope IS NULL OR (pg_catalog.jsonb_typeof(access_scope) = 'object'::text
  AND pg_catalog.octet_length((access_scope)::text) <= 65536));
ALTER TABLE public.report_exports ADD CONSTRAINT report_exports_attempts_check CHECK (attempts BETWEEN 0 AND 1000);

GRANT UPDATE (access_scope, attempts) ON TABLE public.report_exports TO dz23_app;

COMMENT ON COLUMN public.report_exports.access_scope IS 'FIX-F6-W4: recorte de acesso com que o arquivo foi gerado (ações de ver e aprovar, só os seus, unidades, centros de custo e contas). O download exige um acesso que o cubra; nulo = só o dono baixa.';
COMMENT ON COLUMN public.report_exports.attempts IS 'FIX-F6-W4: quantas vezes a rotina pegou o pedido; no teto do serviço ele vira falhou (REPORT_EXPORT_DESISTIU).';

DO $f6w4_check$
DECLARE
  v_problem text;
  v_column text;
BEGIN
  FOREACH v_column IN ARRAY ARRAY['access_scope', 'attempts'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                    WHERE attrelid = 'public.report_exports'::pg_catalog.regclass AND attname = v_column AND NOT attisdropped) THEN
      v_problem := 'coluna ' || v_column || ' ausente';
    ELSIF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                       WHERE conrelid = 'public.report_exports'::pg_catalog.regclass AND conname = 'report_exports_' || v_column || '_check' AND contype = 'c') THEN
      v_problem := 'restrição report_exports_' || v_column || '_check ausente';
    ELSIF NOT pg_catalog.has_column_privilege('dz23_app', 'public.report_exports', v_column, 'SELECT')
       OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.report_exports', v_column, 'INSERT')
       OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.report_exports', v_column, 'UPDATE') THEN
      v_problem := 'dz23_app sem SELECT, INSERT ou UPDATE em report_exports.' || v_column;
    END IF;
  END LOOP;
  IF v_problem IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class
                    WHERE oid = 'public.report_exports'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
      v_problem := 'RLS ENABLE + FORCE desligado em report_exports';
    ELSIF pg_catalog.has_table_privilege('dz23_app', 'public.report_exports', 'DELETE') THEN
      v_problem := 'dz23_app com DELETE em report_exports';
    ELSIF pg_catalog.has_column_privilege('dz23_app', 'public.report_exports', 'requested_by', 'UPDATE')
       OR pg_catalog.has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'UPDATE') THEN
      v_problem := 'dz23_app com UPDATE em quem pediu ou nos filtros';
    ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation, pg_catalog.aclexplode(relation.relacl) AS acl
                   WHERE relation.oid = 'public.report_exports'::pg_catalog.regclass AND acl.grantee = 0) THEN
      v_problem := 'privilégio para PUBLIC em report_exports';
    END IF;
  END IF;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F6_EXPORTACOES_RECORTE_CHECK:%', v_problem;
  END IF;
END
$f6w4_check$;

SET LOCAL search_path TO DEFAULT;