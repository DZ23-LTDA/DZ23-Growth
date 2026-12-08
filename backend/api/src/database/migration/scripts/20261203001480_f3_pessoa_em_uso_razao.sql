-- F3-C4: "pessoa em uso" pelo RAZÃO. A guarda do banco da exclusão de pessoa
-- (dz23_private.party_delete_guard, gatilho trg_parties_delete_guard da F2-FIX15/FIX17) olhava o título do
-- Financeiro ANTIGO (workspace_records, resource 'finance', data.partyId). Desde a C3 o título mora no razão
-- (fin_documents.party_id, com a cópia de todo título antigo válido) e desde a C4 nenhum leitor do backend lê o
-- JSON antigo; a API (DrizzlePartiesRepository.isReferenced) já confere fin_documents.party_id. Esta migração
-- troca o ramo do JSON antigo pelo razão na guarda do banco, para as duas conferências dizerem o mesmo:
--   - pessoa com QUALQUER título do razão (a receber ou a pagar, em qualquer situação: o título cancelado ou
--     pago continua apontando a pessoa — guarda fiscal e trilha) está em uso: PARTY_IN_USE (23503);
--   - título de demonstração (legacy_source = 'demo') não prende a pessoa (a demonstração não cria título
--     hoje; fica a regra para quando criar);
--   - o registro antigo do JSON não conta mais (o que era válido foi copiado; o que não migrou está no
--     relatório do que não migrou e não é título).
-- Venda, contrato e oportunidade vivos continuam como antes. Função SECURITY INVOKER (roda com o RLS de quem
-- grava), dono dz23_migrator, search_path fixo, sem EXECUTE para PUBLIC. Não cria tabela nem muda privilégio.
--
-- Reversão manual: scripts/down/20261203001480_f3_pessoa_em_uso_razao.sql (volta a versão da F2-FIX17).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c4_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.parties', 'public.sales_documents', 'public.sales_contracts', 'public.crm_opportunities', 'public.fin_documents'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261203001000 (C3) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.party_delete_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_DEPENDENCY_MISSING:%', 'dz23_private.party_delete_guard() (F2-FIX15/FIX17)';
  END IF;
END
$f3c4_role$;

-- ------------------------------------------------------------------------------------------------
-- 1. Guarda da exclusão de pessoa: título do razão no lugar do JSON antigo.
-- ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.party_delete_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $party_delete$
BEGIN
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- O UPDATE já trava a linha sem conflitar com a trava da FK; aqui ela sobe para FOR UPDATE e espera
  -- quem está gravando uma venda (ou um título) para esta pessoa. A conferência abaixo roda com fotografia nova.
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.id
     FOR UPDATE;
  -- (Conferência em tempo de execução, com o RLS de quem grava — não é trava de migração.)
  PERFORM 1 FROM public.sales_documents d
    WHERE d.tenant_id = OLD.tenant_id AND d.company_id = OLD.company_id AND d.party_id = OLD.id AND d.deleted_at IS NULL
  UNION ALL
  SELECT 1 FROM public.sales_contracts c
    WHERE c.tenant_id = OLD.tenant_id AND c.company_id = OLD.company_id AND c.party_id = OLD.id AND c.deleted_at IS NULL
  UNION ALL
  SELECT 1 FROM public.crm_opportunities o
    WHERE o.tenant_id = OLD.tenant_id AND o.company_id = OLD.company_id AND o.party_id = OLD.id AND o.deleted_at IS NULL
  UNION ALL
  -- F3-C4: título do razão (a receber ou a pagar, qualquer situação), menos o de demonstração.
  SELECT 1 FROM public.fin_documents f
    WHERE f.tenant_id = OLD.tenant_id AND f.company_id = OLD.company_id AND f.party_id = OLD.id
      AND f.legacy_source IS DISTINCT FROM 'demo'
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_IN_USE',
      DETAIL = 'A pessoa tem venda, contrato, oportunidade ou título no Financeiro: inative em vez de excluir.';
  END IF;
  RETURN NEW;
END;
$party_delete$;
REVOKE ALL ON FUNCTION dz23_private.party_delete_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.party_delete_guard() OWNER TO dz23_migrator;

-- ------------------------------------------------------------------------------------------------
-- Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f3c4_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_app');
  v_name text;
BEGIN
  -- A guarda: SECURITY INVOKER, dono dz23_migrator, search_path fixo, lê o razão e não lê mais o JSON antigo.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                  WHERE p.oid = 'dz23_private.party_delete_guard()'::pg_catalog.regprocedure
                    AND NOT p.prosecdef AND p.proowner = v_migrator
                    AND p.proconfig @> ARRAY['search_path=pg_catalog']
                    AND pg_catalog.strpos(p.prosrc, 'public.fin_documents') > 0
                    AND pg_catalog.strpos(p.prosrc, 'public.workspace_records') = 0
                    AND pg_catalog.strpos(p.prosrc, 'PARTY_IN_USE') > 0) THEN
    RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_FUNCTION_UNSAFE:%', 'dz23_private.party_delete_guard()';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid = 'dz23_private.party_delete_guard()'::pg_catalog.regprocedure
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee IN (0, v_app)))) THEN
    RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_FUNCTION_EXPOSED:%', 'dz23_private.party_delete_guard()';
  END IF;
  -- O gatilho continua ligado na exclusão lógica da pessoa.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.parties'::pg_catalog.regclass AND t.tgname = 'trg_parties_delete_guard'
       AND t.tgfoid = 'dz23_private.party_delete_guard()'::pg_catalog.regprocedure AND t.tgenabled = 'O' AND NOT t.tgisinternal
  ) THEN
    RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_TRIGGER_MISSING:%', 'trg_parties_delete_guard';
  END IF;
  -- RLS forçado na tabela que a guarda passa a ler (o app só enxerga o título da própria empresa).
  PERFORM 1 FROM pg_catalog.pg_class AS c
   WHERE c.oid = 'public.fin_documents'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_RLS_MISSING:%', 'fin_documents';
  END IF;
  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PESSOA_EM_USO_RAZAO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3c4_check$;

SET LOCAL search_path TO DEFAULT;
