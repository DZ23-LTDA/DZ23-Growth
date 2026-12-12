-- Desfaz a 20261210000560_f4_certificados_e_segredos.sql (F4-D6). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000560_f4_certificados_e_segredos.sql  COMMIT;
-- Depois apague a linha 20261210000560_f4_certificados_e_segredos.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/certificates, plugins/fiscal-certificates.ts e o fragmento f4-certificados).
--
-- RECUSA (DZ23_F4_CERTIFICADOS_DOWN_HAS_ROWS) enquanto houver certificado, alerta ou segredo guardado: os metadados
-- e o CSC cifrado se perderiam e a up não os refaz. Os eventos 'fiscal_setup.certificate.*' e
-- 'fiscal_setup.nfce_csc.*' da audit_trail e as linhas de fiscal_audit_events ficam (são só-inserção).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4d6_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4d6_down_role$;

-- O migrador tem as políticas *_migrator (USING true): a contagem vê todas as empresas.
DO $f4d6_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_certificates)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_certificate_expiry_alerts)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_establishment_secrets)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há certificados, alertas ou CSC guardados; o down apagaria esse dado. Trate antes (o CSC teria de ser cadastrado de novo).';
  END IF;
END
$f4d6_down_data$;

DROP TABLE public.fiscal_certificate_expiry_alerts;
DROP TABLE public.fiscal_establishment_secrets;
DROP TABLE public.fiscal_certificates;
DROP FUNCTION dz23_private.fiscal_establishment_secrets_guard();
DROP FUNCTION dz23_private.f4_certificates_reject_mutation();

SET LOCAL search_path TO DEFAULT;
