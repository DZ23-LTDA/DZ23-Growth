-- F3-FIX14: o título do razão não nasce nem troca para pessoa EXCLUÍDA, também quando o app grava direto no banco
-- (achado da F3-FIX13, evidencias/F03/FIX13/README.md, "ACHADO"). Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Não cria tabela, não muda privilégio e não altera nenhuma linha.
--
-- Antes: na F2 o título (workspace_records, resource 'finance') era conferido pelo gatilho
-- dz23_private.finance_party_alive (F2-FIX18/FIX19): pessoa excluída → 23503 PARTY_DELETED. No razão (F3) só o
-- serviço recusava (PostgresFinancePartyReader lê só pessoa com deleted_at nulo); a FK composta
-- fin_documents_party_fkey (tenant_id, company_id, party_id) → parties confere empresa e existência, não a exclusão.
-- Como dz23_app (INSERT em fin_documents e UPDATE em fin_documents.party_id), dava para gravar título com pessoa
-- excluída — e o rateio e as parcelas vinham juntos — ou trocar a pessoa de qualquer título (inclusive de venda ou
-- comissão: a guarda fin_document_guard não trava a pessoa) para uma excluída.
--
-- Agora: gatilho trg_fin_documents_party_alive (BEFORE INSERT OR UPDATE OF party_id em fin_documents) e
-- trg_fin_renegotiations_party_alive (BEFORE INSERT em fin_renegotiations, que é só-inserção e guarda a pessoa da
-- renegociação), com a função dz23_private.fin_party_alive():
--   - pessoa nova no título (INSERT, ou UPDATE que MUDA party_id) excluída nesta empresa: 23503 PARTY_DELETED, com
--     HINT DZ23_FINANCE_PARTY_DELETED e o mesmo DETAIL da F2. O repositório do razão (translateFinanceLedgerError)
--     traduz 23503 para FINANCE_REF_NOT_FOUND (422), o mesmo código que o serviço já devolve;
--   - party_id nulo (título sem pessoa) passa; UPDATE que não muda party_id passa (título ANTIGO com pessoa já
--     excluída continua editável em outras colunas, cancelável e baixável);
--   - a busca casa tenant_id, company_id e id da linha nova, com FOR KEY SHARE (como na F2): a guarda da exclusão de
--     pessoa (party_delete_guard) sobe a trava para FOR UPDATE e espera este título; se a exclusão veio antes, a
--     linha é relida depois do commit e vem excluída. Pessoa de outra empresa não é achada aqui: quem recusa é a FK
--     composta (23503 fin_documents_party_fkey), como antes;
--   - o migrador (dz23_migrator ou superusuário: manutenção, cópia do legado, LGPD) passa, como na F2.
-- fin_ledger_entries também tem party_id, mas é linha DERIVADA do título (baixa, estorno): recusar ali quebraria a
-- baixa do título antigo cuja pessoa já foi excluída. A pessoa da linha vem do título, que já é conferido aqui.
--
-- Títulos já gravados: nenhuma linha é lida nem alterada pela migração (não há VALIDATE nem varredura); o título
-- antigo com pessoa excluída continua como está.
--
-- A função é SECURITY INVOKER (roda com o RLS e os privilégios de quem grava; o app tem SELECT e UPDATE em
-- parties, o que o FOR KEY SHARE pede), dono dz23_migrator, search_path fixo e sem EXECUTE para PUBLIC. O bloco final
-- confere tudo (falha fechada), inclusive o dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TRIGGER pega trava em fin_documents e fin_renegotiations; com fila de bloqueio, falha
-- rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix14_role$
DECLARE
  v_dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_dependency IN ARRAY ARRAY['public.parties', 'public.fin_documents', 'public.fin_renegotiations'] LOOP
    IF pg_catalog.to_regclass(v_dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F3_FIX14_DEPENDENCY_MISSING:%', v_dependency
        USING HINT = 'A 20261203000300_f3_titulos_e_razao.sql precisa estar aplicada.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.fin_documents'::pg_catalog.regclass AND conname = 'fin_documents_party_fkey') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_DEPENDENCY_MISSING:%', 'fin_documents_party_fkey'
      USING HINT = 'A 20261203000300_f3_titulos_e_razao.sql precisa estar aplicada.';
  END IF;
END
$f3fix14_role$;

-- ------------------------------------------------------------------------------------------------
-- Título e renegociação do razão: pessoa nova não pode estar excluída.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.fin_party_alive() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $fin_party$
DECLARE
  v_deleted_at timestamp with time zone;
BEGIN
  IF NEW.party_id IS NULL THEN
    RETURN NEW; -- título sem pessoa.
  END IF;
  -- Só pessoa NOVA: criação ou troca. Título antigo com pessoa já excluída segue editável nas outras colunas.
  IF TG_OP = 'UPDATE' AND OLD.party_id IS NOT DISTINCT FROM NEW.party_id THEN
    RETURN NEW;
  END IF;
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- FOR KEY SHARE: o guarda da exclusão de pessoa (party_delete_guard) sobe a trava para FOR UPDATE e espera este
  -- título; se a exclusão veio antes, a linha é relida depois do commit e vem excluída. Pessoa de outra empresa (ou de
  -- outro inquilino) não casa com (tenant_id, company_id): não é achada aqui e a FK composta recusa.
  SELECT p.deleted_at INTO v_deleted_at
    FROM public.parties p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.party_id
     FOR KEY SHARE;
  IF FOUND AND v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_DELETED',
      HINT = 'DZ23_FINANCE_PARTY_DELETED',
      DETAIL = 'A pessoa do título foi excluída: escolha outra pessoa.';
  END IF;
  RETURN NEW;
END;
$fin_party$;
ALTER FUNCTION dz23_private.fin_party_alive() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_party_alive() FROM PUBLIC;

-- Depois de trg_fin_documents_guard (gatilhos BEFORE do mesmo evento rodam por nome): a chave imutável é conferida antes.
CREATE TRIGGER trg_fin_documents_party_alive BEFORE INSERT OR UPDATE OF party_id ON public.fin_documents
  FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_party_alive();
-- A renegociação é só-inserção (trg_fin_renegotiations_append_only recusa UPDATE e DELETE).
CREATE TRIGGER trg_fin_renegotiations_party_alive BEFORE INSERT ON public.fin_renegotiations
  FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_party_alive();

-- ------------------------------------------------------------------------------------------------
-- Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f3fix14_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_app');
  v_function text;
BEGIN
  -- A função: SECURITY INVOKER, dono dz23_migrator, search_path fixo, com a recusa.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                  WHERE p.oid = 'dz23_private.fin_party_alive()'::pg_catalog.regprocedure
                    AND NOT p.prosecdef AND p.proowner = v_migrator
                    AND p.proconfig @> ARRAY['search_path=pg_catalog']
                    AND pg_catalog.strpos(p.prosrc, 'DZ23_FINANCE_PARTY_DELETED') > 0) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_FUNCTION_UNSAFE:%', 'dz23_private.fin_party_alive()';
  END IF;
  -- Ninguém além do dono executa (nem PUBLIC nem o app).
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid = 'dz23_private.fin_party_alive()'::pg_catalog.regprocedure
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee IN (0, v_app)))) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_FUNCTION_EXPOSED:%', 'dz23_private.fin_party_alive()';
  END IF;

  -- Os dois gatilhos ligados, nas tabelas, eventos e função certos.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                  WHERE t.tgrelid = 'public.fin_documents'::pg_catalog.regclass AND t.tgname = 'trg_fin_documents_party_alive'
                    AND t.tgfoid = 'dz23_private.fin_party_alive()'::pg_catalog.regprocedure AND t.tgenabled = 'O' AND NOT t.tgisinternal
                    AND pg_catalog.pg_get_triggerdef(t.oid) LIKE '%BEFORE INSERT OR UPDATE OF party_id ON public.fin_documents FOR EACH ROW%') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_TRIGGER_MISSING:%', 'trg_fin_documents_party_alive';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                  WHERE t.tgrelid = 'public.fin_renegotiations'::pg_catalog.regclass AND t.tgname = 'trg_fin_renegotiations_party_alive'
                    AND t.tgfoid = 'dz23_private.fin_party_alive()'::pg_catalog.regprocedure AND t.tgenabled = 'O' AND NOT t.tgisinternal
                    AND pg_catalog.pg_get_triggerdef(t.oid) LIKE '%BEFORE INSERT ON public.fin_renegotiations FOR EACH ROW%') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_TRIGGER_MISSING:%', 'trg_fin_renegotiations_party_alive';
  END IF;

  -- RLS forçado nas tabelas do gatilho e na que a função lê (a busca roda com o RLS de quem grava).
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c
              WHERE c.oid IN ('public.fin_documents'::pg_catalog.regclass, 'public.fin_renegotiations'::pg_catalog.regclass, 'public.parties'::pg_catalog.regclass)
                AND NOT (c.relrowsecurity AND c.relforcerowsecurity)) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_RLS_NOT_FORCED:%', 'fin_documents, fin_renegotiations ou parties';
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
    RAISE EXCEPTION 'DZ23_F3_FIX14_SECURITY_DEFINER_OWNER:%', v_function;
  END IF;
END
$f3fix14_check$;

SET LOCAL search_path TO DEFAULT;
