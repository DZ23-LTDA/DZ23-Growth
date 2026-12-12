-- F4-PEND-SRV (item 2, trilha fiscal da remoção do certificado A1): fiscal_audit_events.operation passa a aceitar
-- certificate_remove. A remoção (DELETE /api/fiscal/v2/certificates/:establishmentId) grava, NA MESMA TRANSAÇÃO, o registro
-- só-inserção da remoção, o evento fiscal da chamada ao emissor e a trilha; falha do emissor grava o evento com
-- outcome = 'failure' (sem remoção). Migração para a frente; roda na transação do motor, como dz23_migrator. Não cria
-- tabela, coluna nem função; não muda dado nem privilégio.
--
-- lock_timeout curto: trocar a CHECK pede trava rápida; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261210001380_f4_trilha_remocao_certificado.sql (recusa com evento de remoção gravado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_trilha_remocao_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_TRILHA_REMOCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_certificate_removals') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_TRILHA_REMOCAO_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261210001360_f4_emissao_automatica.sql (registro da remoção do certificado).';
  END IF;
END
$f4_trilha_remocao_role$;

ALTER TABLE public.fiscal_audit_events
  DROP CONSTRAINT fiscal_audit_events_operation_check;

ALTER TABLE public.fiscal_audit_events
  ADD CONSTRAINT fiscal_audit_events_operation_check CHECK ((operation = ANY (ARRAY['issue'::text, 'consult'::text, 'cancel'::text, 'certificate_upload'::text, 'import_received'::text, 'download_artifact'::text, 'certificate_remove'::text])));

SET LOCAL search_path TO DEFAULT;