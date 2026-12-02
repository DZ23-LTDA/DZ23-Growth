-- Desfaz a 20261202003500_f2_fix19_titulo_pessoa_da_empresa.sql (F2-FIX19). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202003500_f2_fix19_titulo_pessoa_da_empresa.sql  COMMIT;
-- Depois apague a linha 20261202003500_f2_fix19_titulo_pessoa_da_empresa.sql de schema_migrations.
--
-- Volta: dz23_private.finance_party_alive com o corpo da 20261202003400 (só recusa pessoa EXCLUÍDA desta
-- empresa; partyId de outra empresa, inexistente ou fora do formato uuid volta a passar). O gatilho
-- trg_workspace_records_finance_party_alive fica (é da 003400). Nenhuma linha de negócio é alterada.
-- Reverta junto o código da FIX19 (tradução 422 FINANCE_PARTY_NOT_FOUND da rota de registros).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix19_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX19_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_fix19_down$;

-- Título do Financeiro como na 20261202003400.
CREATE OR REPLACE FUNCTION dz23_private.finance_party_alive() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $finance_party$
DECLARE
  v_party text := NEW.data ->> 'partyId';
  v_deleted_at timestamp with time zone;
BEGIN
  IF NEW.resource IS DISTINCT FROM 'finance' OR NEW.deleted_at IS NOT NULL
     OR v_party IS NULL OR v_party !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.resource IS NOT DISTINCT FROM NEW.resource AND OLD.deleted_at IS NULL
     AND (OLD.data ->> 'partyId') IS NOT DISTINCT FROM v_party THEN
    RETURN NEW;
  END IF;
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- FOR KEY SHARE: o guarda da exclusão de pessoa (party_delete_guard) sobe a trava para FOR UPDATE e
  -- espera este título; se a exclusão veio antes, a linha é relida depois do commit e vem excluída.
  SELECT p.deleted_at INTO v_deleted_at
    FROM public.parties p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = v_party::uuid
     FOR KEY SHARE;
  IF FOUND AND v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_DELETED',
      DETAIL = 'A pessoa do título foi excluída: escolha outra pessoa.';
  END IF;
  RETURN NEW;
END;
$finance_party$;
ALTER FUNCTION dz23_private.finance_party_alive() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.finance_party_alive() FROM PUBLIC;

SET LOCAL search_path TO DEFAULT;
