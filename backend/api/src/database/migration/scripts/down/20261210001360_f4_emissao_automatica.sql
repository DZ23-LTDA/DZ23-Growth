-- Desfaz a 20261210001360_f4_emissao_automatica.sql (F4-H2 e a remoção do certificado da I5). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001360_f4_emissao_automatica.sql  COMMIT;
-- Depois apague a linha 20261210001360_f4_emissao_automatica.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/origins/auto-issue.*, standing-approval.service.ts, plugins/fiscal-auto-issue.ts, a remoção do
-- certificado e os fragmentos f4-emissao-automatica e f4-regras-fiscais).
--
-- RECUSA (DZ23_F4_EMISSAO_AUTOMATICA_DOWN_HAS_ROWS) enquanto houver QUALQUER linha nas 5 tabelas: autorização permanente do
-- dono, revogação, configuração, pendência ou remoção de certificado são prova do que foi autorizado e feito; o down apagaria
-- esse histórico. O cursor `fiscal` de accounting_event_cursors (da F3) não é tocado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4h2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4h2_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4h2_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_standing_approvals)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_standing_approval_revocations)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_auto_issue_settings)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_auto_issue_pendings)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_certificate_removals)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há autorização, configuração, pendência ou remoção de certificado gravada; o down apagaria o histórico. Nada foi desfeito.';
  END IF;
END
$f4h2_down_data$;

DROP TABLE public.fiscal_auto_issue_pendings;
DROP TABLE public.fiscal_auto_issue_settings;
DROP TABLE public.fiscal_standing_approval_revocations;
DROP TABLE public.fiscal_standing_approvals;
DROP TABLE public.fiscal_certificate_removals;
DROP FUNCTION dz23_private.f4_standing_approval_stamp();
DROP FUNCTION dz23_private.f4_auto_issue_settings_guard();
DROP FUNCTION dz23_private.f4_auto_issue_pending_guard();
DROP FUNCTION dz23_private.f4_certificate_removal_stamp();

SET LOCAL search_path TO DEFAULT;
