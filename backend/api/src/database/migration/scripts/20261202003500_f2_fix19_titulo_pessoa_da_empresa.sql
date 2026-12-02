-- F2-FIX19: título do Financeiro só aponta para pessoa (viva) da MESMA empresa (parecer Codex da
-- FIX17/18, achado 1). Migração para a frente; roda na transação do motor, como dz23_migrator. Não cria
-- tabela e não apaga nem altera linha de negócio.
--
-- O título é workspace_records (resource 'finance') com a pessoa em data.partyId (sem coluna nem FK).
-- Na 20261202003400, dz23_private.finance_party_alive só recusava pessoa EXCLUÍDA: partyId de pessoa de
-- outra empresa (ou do inquilino errado), de pessoa inexistente ou fora do formato uuid passava, e o
-- comentário de lá dizia que "a API valida a pessoa" — a API não validava. Correção do comentário:
-- quem confere a pessoa do título é ESTE gatilho; a rota só traduz a recusa para 422.
--
-- Agora (mesma função, mesmo gatilho, mesmo dono):
--   - partyId preenchido (texto não vazio) que não é pessoa desta empresa: 23503 PARTY_NOT_FOUND
--     (a rota de registros traduz para 422 FINANCE_PARTY_NOT_FOUND);
--   - pessoa desta empresa excluída: 23503 PARTY_DELETED, como antes (422 FINANCE_PARTY_DELETED).
-- Código estável para a API (auditoria DeepSeek da FIX17/18): cada recusa leva HINT fixo
-- (DZ23_FINANCE_PARTY_NOT_FOUND / DZ23_FINANCE_PARTY_DELETED); a rota reconhece 23503 + HINT, não o texto
-- da mensagem (que pode mudar). O SQLSTATE continua 23503 (violação de referência).
-- A busca é por (tenant_id, company_id, id) com FOR KEY SHARE, como na 003400: pessoa da empresa B tem
-- outro company_id e não é achada (PARTY_NOT_FOUND); e o RLS de quem grava continua valendo (SECURITY
-- INVOKER).
--
-- Registros antigos (decisão FIX19): títulos gravados antes desta migração podem ter partyId fora do
-- formato uuid ou de pessoa que não existe nesta empresa. Eles NÃO são alterados nem bloqueados: a recusa
-- de "pessoa não encontrada" vale só no INSERT e no UPDATE que MUDA o partyId (ou que transforma o
-- registro em título). Editar outro campo, excluir e restaurar um título antigo assim continua possível.
-- A recusa de pessoa EXCLUÍDA segue como na 003400 (também ao restaurar).
-- partyId ausente, nulo ou texto vazio = título sem pessoa (não é conferido).
--
-- O migrador (dz23_migrator ou superusuário: manutenção e cópia do legado) passa, como na 003400.
-- O bloco final confere tudo (falha fechada): função SECURITY INVOKER com dono dz23_migrator, search_path
-- fixo e sem EXECUTE para PUBLIC/app; o gatilho ligado; e o dono (proowner) de TODA função SECURITY
-- DEFINER dos esquemas da aplicação (esta migração não cria nem recria nenhuma).
--
-- lock_timeout curto: CREATE OR REPLACE FUNCTION não troca o gatilho, mas a conferência lê o catálogo;
-- com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261202003500_f2_fix19_titulo_pessoa_da_empresa.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix19_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX19_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.workspace_records') IS NULL OR pg_catalog.to_regclass('public.parties') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.finance_party_alive()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_FIX19_DEPENDENCY_MISSING:%', 'workspace_records, parties ou finance_party_alive'
      USING HINT = 'A migração 20261202003400 precisa estar aplicada.';
  END IF;
END
$f2_fix19_role$;

-- ------------------------------------------------------------------------------------------------
-- Título do Financeiro: pessoa viva DESTA empresa.
-- ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.finance_party_alive() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $finance_party$
DECLARE
  v_party text := NEW.data ->> 'partyId';
  v_changed boolean;
  v_deleted_at timestamp with time zone;
BEGIN
  IF NEW.resource IS DISTINCT FROM 'finance' OR NEW.deleted_at IS NOT NULL
     OR v_party IS NULL OR pg_catalog.btrim(v_party) = '' THEN
    RETURN NEW;
  END IF;
  -- Pessoa nova no título: criação, troca do partyId ou registro que passa a ser título.
  v_changed := TG_OP = 'INSERT' OR OLD.resource IS DISTINCT FROM NEW.resource
    OR (OLD.data ->> 'partyId') IS DISTINCT FROM v_party;
  IF NOT v_changed AND OLD.deleted_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  IF v_party !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    IF v_changed THEN
      RAISE EXCEPTION USING
        ERRCODE = '23503',
        MESSAGE = 'PARTY_NOT_FOUND',
        HINT = 'DZ23_FINANCE_PARTY_NOT_FOUND',
        DETAIL = 'A pessoa do título não foi encontrada nesta empresa: escolha outra pessoa.';
    END IF;
    RETURN NEW; -- restauração de título antigo com partyId fora do formato (registro antigo).
  END IF;
  -- FOR KEY SHARE: o guarda da exclusão de pessoa (party_delete_guard) sobe a trava para FOR UPDATE e
  -- espera este título; se a exclusão veio antes, a linha é relida depois do commit e vem excluída.
  -- Pessoa de outra empresa (ou de outro inquilino) não casa com (tenant_id, company_id): não é achada.
  SELECT p.deleted_at INTO v_deleted_at
    FROM public.parties p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = v_party::uuid
     FOR KEY SHARE;
  IF NOT FOUND THEN
    IF v_changed THEN
      RAISE EXCEPTION USING
        ERRCODE = '23503',
        MESSAGE = 'PARTY_NOT_FOUND',
        HINT = 'DZ23_FINANCE_PARTY_NOT_FOUND',
        DETAIL = 'A pessoa do título não foi encontrada nesta empresa: escolha outra pessoa.';
    END IF;
    RETURN NEW; -- restauração de título antigo cuja pessoa não é desta empresa (registro antigo).
  END IF;
  IF v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_DELETED',
      HINT = 'DZ23_FINANCE_PARTY_DELETED',
      DETAIL = 'A pessoa do título foi excluída: escolha outra pessoa.';
  END IF;
  RETURN NEW;
END;
$finance_party$;
ALTER FUNCTION dz23_private.finance_party_alive() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.finance_party_alive() FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f2_fix19_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_app');
  v_function text;
BEGIN
  -- A função recriada: SECURITY INVOKER, dono dz23_migrator, search_path fixo, com as duas recusas.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                  WHERE p.oid = 'dz23_private.finance_party_alive()'::pg_catalog.regprocedure
                    AND NOT p.prosecdef AND p.proowner = v_migrator
                    AND p.proconfig @> ARRAY['search_path=pg_catalog']
                    AND pg_catalog.strpos(p.prosrc, 'DZ23_FINANCE_PARTY_NOT_FOUND') > 0
                    AND pg_catalog.strpos(p.prosrc, 'DZ23_FINANCE_PARTY_DELETED') > 0) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX19_FUNCTION_OWNER:%', 'dz23_private.finance_party_alive()';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid = 'dz23_private.finance_party_alive()'::pg_catalog.regprocedure
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee IN (0, v_app)))) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX19_FUNCTION_PUBLIC:%', 'dz23_private.finance_party_alive()';
  END IF;

  -- O gatilho da 003400 continua ligado, na tabela e com a função certas.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                  WHERE t.tgrelid = 'public.workspace_records'::pg_catalog.regclass
                    AND t.tgname = 'trg_workspace_records_finance_party_alive'
                    AND t.tgfoid = 'dz23_private.finance_party_alive()'::pg_catalog.regprocedure
                    AND t.tgenabled = 'O' AND NOT t.tgisinternal) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX19_TRIGGER_MISSING:%', 'trg_workspace_records_finance_party_alive';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_function
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_function IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F2_FIX19_SECURITY_DEFINER_OWNER:%', v_function;
  END IF;
END
$f2_fix19_check$;

SET LOCAL search_path TO DEFAULT;
