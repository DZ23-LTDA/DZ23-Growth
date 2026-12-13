-- Desfaz a 20261210001390_f4_lgpd_fiscal.sql (F4-H5). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem
-- subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001390_f4_lgpd_fiscal.sql  COMMIT;
-- Depois apague a linha 20261210001390_f4_lgpd_fiscal.sql de schema_migrations e volte o código (privacy/subject-requests).
--
-- RECUSA (DZ23_F4_LGPD_FISCAL_DOWN_HAS_ROWS) depois de qualquer anonimização que mexeu no fiscal: envio ao cliente com o
-- marcador "removido (LGPD)" ou pendência da emissão automática com o rótulo do titular anonimizado. Voltar o gatilho antigo
-- com esses dados deixaria a trilha sem explicação. Sem chave para liberar: são dados da empresa.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_lgpd_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_LGPD_FISCAL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_lgpd_down_role$;

-- O migrador tem as políticas *_migrator (USING true): as contagens veem todas as empresas.
DO $f4_lgpd_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_deliveries WHERE recipient_mask = 'removido (LGPD)')
     OR EXISTS (SELECT 1 FROM public.fiscal_auto_issue_pendings
                 WHERE message LIKE '%Titular anonimizado LGPD-%' OR message LIKE '%documento removido (LGPD)%'
                    OR resolution LIKE '%Titular anonimizado LGPD-%' OR resolution LIKE '%documento removido (LGPD)%') THEN
    RAISE EXCEPTION 'DZ23_F4_LGPD_FISCAL_DOWN_HAS_ROWS'
      USING HINT = 'Já houve anonimização de titular com dado fiscal (envio ou pendência redigidos). Não desfaça esta migração.';
  END IF;
END
$f4_lgpd_down_data$;

DROP FUNCTION dz23_private.f4_anonymize_party_fiscal(text, text, uuid, text, text, text);

DROP TRIGGER trg_fiscal_deliveries_append_only ON public.fiscal_deliveries;
CREATE TRIGGER trg_fiscal_deliveries_append_only BEFORE UPDATE OR DELETE ON public.fiscal_deliveries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
DROP FUNCTION dz23_private.f4_fiscal_delivery_append_only();

-- O texto da 20261210001360 (sem a exceção da LGPD).
CREATE OR REPLACE FUNCTION dz23_private.f4_auto_issue_pending_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    IF NEW.status <> 'aberta' THEN
      RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_PENDING_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTO_ISSUE_PENDING_TRANSITION',
        DETAIL = 'Pendência nasce aberta.';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'aberta' OR NEW.status <> 'resolvida'
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.event_seq IS DISTINCT FROM OLD.event_seq
     OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
     OR NEW.message IS DISTINCT FROM OLD.message OR NEW.origin_kind IS DISTINCT FROM OLD.origin_kind OR NEW.origin_id IS DISTINCT FROM OLD.origin_id
     OR NEW.sales_document_id IS DISTINCT FROM OLD.sales_document_id OR NEW.fiscal_document_id IS DISTINCT FROM OLD.fiscal_document_id
     OR NEW.standing_approval_id IS DISTINCT FROM OLD.standing_approval_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_PENDING_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTO_ISSUE_PENDING_TRANSITION',
      DETAIL = 'A pendência só muda de aberta para resolvida, uma vez; o motivo e a origem não mudam.';
  END IF;
  NEW.resolved_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_auto_issue_pending_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_auto_issue_pending_guard() FROM PUBLIC;

COMMENT ON COLUMN public.fiscal_documents.provider_request IS
  'F4-E5: corpo da primeira transmissão ao emissor, CIFRADO (envelope AES-256-GCM; contém dado pessoal), só para o reenvio com a mesma referência. Imutável; apagado quando a nota sai da incerteza. Nunca sai em rota, log, trilha ou evento.';

SET LOCAL search_path TO DEFAULT;
