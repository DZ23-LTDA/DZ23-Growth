-- Desfaz a 20261202002900_f2_lgpd_historico_etapas.sql (F2-FIX12). NÃO é aplicado pelo motor (o motor
-- só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202002900_f2_lgpd_historico_etapas.sql  COMMIT;
-- Depois apague a linha 20261202002900_f2_lgpd_historico_etapas.sql de schema_migrations.
--
-- Volta o gatilho só-inserção do histórico de etapas ao original (sem condição: nem o dono altera) e
-- remove a guarda e as duas funções. O motivo já trocado por "Motivo removido (LGPD)" NÃO volta (o texto
-- livre era dado pessoal apagado de propósito). Sem a função, a anonimização falha (o repositório a
-- chama): reverta junto o código da FIX12.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_lgpd_historico_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_lgpd_historico_down$;

DROP TRIGGER IF EXISTS trg_crm_stage_history_privacy_redaction ON public.crm_stage_history;
DROP TRIGGER IF EXISTS trg_crm_stage_history_append_only ON public.crm_stage_history;
CREATE TRIGGER trg_crm_stage_history_append_only BEFORE DELETE OR UPDATE ON public.crm_stage_history FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
DROP FUNCTION IF EXISTS dz23_private.crm_stage_history_redaction_guard();
DROP FUNCTION IF EXISTS dz23_private.privacy_redact_stage_history(text, text, uuid, text[]);

SET LOCAL search_path TO DEFAULT;
