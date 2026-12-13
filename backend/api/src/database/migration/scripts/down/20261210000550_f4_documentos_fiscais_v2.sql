-- Desfaz a 20261210000550_f4_documentos_fiscais_v2.sql (F4-D4). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000550_f4_documentos_fiscais_v2.sql  COMMIT;
-- Depois apague a linha 20261210000550_f4_documentos_fiscais_v2.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/issuance, plugins/fiscal-documents.ts, scheduler/fiscal*.ts e o fragmento f4-documentos-fiscais).
--
-- RECUSA (DZ23_F4_DOCUMENTOS_FISCAIS_V2_DOWN_HAS_ROWS) enquanto houver documento v2, evento de documento ou registro de
-- chamada ao provedor de um modelo novo: é prova fiscal (e a up não a refaz). As linhas do caminho antigo ficam; as
-- colunas derivadas delas (estado canônico, prova e origem calculados pelo mapeamento) somem e a up as recalcula.
-- Só rode antes de qualquer migração que dependa destas colunas e tabela (G1, E*, F1 e seguintes).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4d4_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4d4_down_role$;

-- O migrador tem as políticas *_migrator (USING true): a contagem vê todas as empresas.
DO $f4d4_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_documents WHERE model_version = 2)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_document_events)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_audit_events WHERE NOT (type = ANY (ARRAY['nfe', 'nfce', 'nfse'])))
       + (SELECT pg_catalog.count(*) FROM public.fiscal_documents WHERE NOT (type = ANY (ARRAY['nfe', 'nfce', 'nfse'])))
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há notas v2, eventos ou registros de modelos novos; o down apagaria prova fiscal. Exporte e trate antes.';
  END IF;
END
$f4d4_down_data$;

DROP TABLE public.fiscal_document_events;
DROP FUNCTION dz23_private.f4_fiscal_document_event_stamp();

ALTER TABLE public.fiscal_audit_events DROP CONSTRAINT fiscal_audit_events_type_check;
ALTER TABLE public.fiscal_audit_events
    ADD CONSTRAINT fiscal_audit_events_type_check CHECK ((type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text])));

DROP TRIGGER trg_fiscal_documents_v2_guard ON public.fiscal_documents;

DROP INDEX public.fiscal_documents_one_live_per_origin;
DROP INDEX public.fiscal_documents_attempt_key;
DROP INDEX public.fiscal_documents_recheck_idx;
DROP INDEX public.fiscal_documents_v2_list_idx;
DROP INDEX public.fiscal_documents_origin_owner_idx;

ALTER TABLE public.fiscal_documents
    DROP CONSTRAINT fiscal_documents_referenced_fkey,
    DROP CONSTRAINT fiscal_documents_replaces_fkey,
    DROP CONSTRAINT fiscal_documents_calculation_fkey,
    DROP CONSTRAINT fiscal_documents_establishment_fkey,
    DROP CONSTRAINT fiscal_documents_recheck_check,
    DROP CONSTRAINT fiscal_documents_rejection_check,
    DROP CONSTRAINT fiscal_documents_preview_hash_check,
    DROP CONSTRAINT fiscal_documents_money_check,
    DROP CONSTRAINT fiscal_documents_authorized_proof_check,
    DROP CONSTRAINT fiscal_documents_proof_format_check,
    DROP CONSTRAINT fiscal_documents_attempt_check,
    DROP CONSTRAINT fiscal_documents_canonical_status_check,
    DROP CONSTRAINT fiscal_documents_origin_check,
    DROP CONSTRAINT fiscal_documents_origin_kind_check,
    DROP CONSTRAINT fiscal_documents_purpose_check,
    DROP CONSTRAINT fiscal_documents_environment_check,
    DROP CONSTRAINT fiscal_documents_environment_value_check,
    DROP CONSTRAINT fiscal_documents_v2_required_check,
    DROP CONSTRAINT fiscal_documents_model_version_check,
    DROP CONSTRAINT fiscal_documents_type_check,
    DROP CONSTRAINT fiscal_documents_tenant_company_id_key;

ALTER TABLE public.fiscal_documents
    DROP COLUMN last_checked_at,
    DROP COLUMN recheck_alert_at,
    DROP COLUMN check_count,
    DROP COLUMN next_check_at,
    DROP COLUMN pending_since,
    DROP COLUMN row_version,
    DROP COLUMN rejection_message,
    DROP COLUMN rejection_code,
    DROP COLUMN standing_approval_id,
    DROP COLUMN preview_hash,
    DROP COLUMN referenced_document_id,
    DROP COLUMN recipient_party_id,
    DROP COLUMN expected_net_cents,
    DROP COLUMN withheld_cents,
    DROP COLUMN document_cents,
    DROP COLUMN calculation_id,
    DROP COLUMN fact_date,
    DROP COLUMN authority_environment,
    DROP COLUMN authority_status_code,
    DROP COLUMN processed_at,
    DROP COLUMN authorized_at,
    DROP COLUMN protocol,
    DROP COLUMN verification_code,
    DROP COLUMN series,
    DROP COLUMN number,
    DROP COLUMN access_key,
    DROP COLUMN canonical_status,
    DROP COLUMN replaces_document_id,
    DROP COLUMN replaces_reference,
    DROP COLUMN attempt,
    DROP COLUMN origin_owner_id,
    DROP COLUMN origin_id,
    DROP COLUMN origin_kind,
    DROP COLUMN purpose,
    DROP COLUMN authority,
    DROP COLUMN environment,
    DROP COLUMN establishment_id,
    DROP COLUMN company_key,
    DROP COLUMN tenant_key,
    DROP COLUMN model_version;

ALTER TABLE public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_type_check CHECK ((type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text])));

DELETE FROM public.legacy_migration_reports WHERE migration = '20261210000550';

DROP FUNCTION dz23_private.f4_fiscal_document_guard();
DROP FUNCTION dz23_private.f4_fiscal_legacy_status(text, text, jsonb);
DROP FUNCTION dz23_private.f4_fiscal_document_has_proof(text, text, text, text, text, timestamp with time zone, text);
DROP FUNCTION dz23_private.f4_access_key_is_valid(text, text);

SET LOCAL search_path TO DEFAULT;
