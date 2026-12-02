-- Desfaz a 20261202003200_f2_fix16_vendas_lgpd_demo_legado.sql (F2-FIX16). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202003200_f2_fix16_vendas_lgpd_demo_legado.sql  COMMIT;
-- Depois apague a linha 20261202003200_f2_fix16_vendas_lgpd_demo_legado.sql de schema_migrations.
--
-- Volta: o guarda do documento de venda como na FIX13 (vendedor livre em documento travado, sem a exceção
-- da demonstração), o guarda do link do orçamento sem a exceção da LGPD, remove a função
-- privacy_redact_quote_links e a tabela do relatório do legado (o relatório some: guarde antes com
-- SELECT * FROM public.legacy_migration_reports). O que a anonimização já limpou (links revogados, nome e
-- comentário da decisão, e-mail mascarado, motivo dos eventos) NÃO volta; a cópia do legado que esta
-- migração refez também fica (é idempotente). Reverta junto o código da FIX16 (a anonimização chama a
-- função; a remoção da demonstração liga dz23.demo_removal; a rota do relatório lê a tabela).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix16_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_fix16_down$;

DROP TABLE IF EXISTS public.legacy_migration_reports;
DROP FUNCTION IF EXISTS dz23_private.privacy_redact_quote_links(text, text, uuid);

CREATE OR REPLACE FUNCTION dz23_private.quote_share_link_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.document_id IS DISTINCT FROM OLD.document_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'QUOTE_LINK_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Documento, hash do token, validade e dados de criação de um link não mudam.';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'QUOTE_LINK_REVOKED_FINAL' USING ERRCODE = '42501',
      DETAIL = 'Link revogado continua revogado.';
  END IF;
  IF OLD.viewed_at IS NOT NULL AND NEW.viewed_at IS DISTINCT FROM OLD.viewed_at THEN
    RAISE EXCEPTION 'QUOTE_LINK_VIEW_FINAL' USING ERRCODE = '42501',
      DETAIL = 'A primeira visualização é gravada uma vez só.';
  END IF;
  IF OLD.decided_at IS NOT NULL
     AND (NEW.decided_at IS DISTINCT FROM OLD.decided_at
          OR NEW.decision IS DISTINCT FROM OLD.decision
          OR NEW.decision_name IS DISTINCT FROM OLD.decision_name
          OR NEW.decision_comment IS DISTINCT FROM OLD.decision_comment
          OR NEW.decision_ip_hash IS DISTINCT FROM OLD.decision_ip_hash) THEN
    RAISE EXCEPTION 'QUOTE_LINK_DECISION_FINAL' USING ERRCODE = '42501',
      DETAIL = 'A decisão do cliente pelo link é final.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.quote_share_link_guard() FROM PUBLIC;

CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_free text[] := ARRAY['status', 'notes', 'internal_notes', 'salesperson_id', 'updated_at', 'updated_by', 'search_text'];
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.source_document_id IS DISTINCT FROM OLD.source_document_id
     OR NEW.is_demo IS DISTINCT FROM OLD.is_demo
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'SALES_DOCUMENT_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Id, empresa, tipo, número, origem e dados de criação de um documento de venda não mudam.';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT dz23_private.sales_transition_allowed(OLD.kind, OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'SALES_TRANSITION_INVALID' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('%s: %s → %s não é permitido.', OLD.kind, OLD.status, NEW.status);
  END IF;
  IF NOT dz23_private.sales_document_editable(OLD.kind, OLD.status) THEN
    IF NEW.fiscal_notes IS DISTINCT FROM OLD.fiscal_notes
       AND pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'
       AND EXISTS (SELECT 1 FROM public.parties p
                    WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.party_id
                      AND p.anonymized_at IS NOT NULL) THEN
      v_free := v_free || ARRAY['fiscal_notes'];
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_free) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_free) THEN
      RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
        DETAIL = 'Documento travado: só mudam estado, observações e vendedor.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;

SET LOCAL search_path TO DEFAULT;
