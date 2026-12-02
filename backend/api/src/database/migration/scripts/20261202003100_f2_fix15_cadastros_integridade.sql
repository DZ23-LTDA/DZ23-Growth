-- F2-FIX15: integridade dos cadastros da F2 (backlog herdado, itens 25 e 29). Migração para a frente; roda
-- na transação do motor, como dz23_migrator. Só cria funções e gatilhos; não cria tabela, não mexe em
-- privilégio de tabela e não apaga dado.
--
-- 1. Pessoa em uso (item 25). A exclusão de pessoa é lógica (parties.deleted_at): a FK composta das
--    vendas, contratos e oportunidades não protege, porque a linha continua lá. Antes, a API conferia
--    "em uso" FORA da transação da exclusão — uma venda criada no meio passava e sobrava pessoa excluída
--    com venda nova. Agora, além da checagem da API dentro da transação (com a pessoa travada):
--    a) dz23_private.party_reference_alive (gatilho BEFORE INSERT OR UPDATE OF party_id em
--       sales_documents, sales_contracts e crm_opportunities): trava a pessoa FOR KEY SHARE (a mesma
--       trava da FK; não cria nova classe de impasse) e recusa apontar para pessoa excluída com
--       23503 e o nome da FK da tabela (<tabela>_party_fkey) — os repositórios já traduzem esse erro
--       para "Cliente não encontrado nesta empresa". Se a exclusão ainda não terminou, a trava espera
--       e a linha é relida depois do commit (READ COMMITTED): vê a pessoa já excluída e recusa.
--    b) dz23_private.party_delete_guard (gatilho BEFORE UPDATE OF deleted_at em parties, só na passagem
--       de viva para excluída): sobe a trava da linha para FOR UPDATE (espera quem está gravando venda
--       para a pessoa) e só então confere, com fotografia nova, se há venda, contrato ou oportunidade
--       NÃO excluídos apontando para ela. Havendo: PARTY_IN_USE (23503). Conta só referência viva (a
--       remoção dos dados de demonstração exclui primeiro as vendas e oportunidades de demonstração e
--       depois as pessoas, na mesma transação) e não vale para pessoa de DEMONSTRAÇÃO (is_demo): pela
--       regra da F2-I1, "remover a demonstração" tira o cliente de demonstração mesmo que um orçamento
--       real tenha sido feito para ele (o orçamento real fica). A exclusão pela API (tela) de uma pessoa
--       de demonstração continua conferida pela API dentro da transação, com a pessoa travada.
--    O migrador (dz23_migrator ou superusuário: manutenção e a cópia do legado da E3) passa nos dois.
--
-- 2. Ciclo de categoria (item 29). A regra antiga (catalog_categories_parent_check) só barra a
--    categoria ser pai de si mesma; A→B→A passava. dz23_private.catalog_category_cycle_guard (gatilho
--    BEFORE INSERT OR UPDATE OF parent_id em catalog_categories) pega uma trava de transação por
--    empresa (pg_advisory_xact_lock: duas mudanças de pai na mesma empresa ficam em fila, então duas
--    trocas cruzadas ao mesmo tempo não fecham o ciclo) e sobe pelos pais com CTE recursiva; se chegar
--    na própria categoria: CATEGORY_CYCLE (23514). Vale para todo papel (nunca há motivo para ciclo).
--
-- As três funções são SECURITY INVOKER (o RLS de quem grava continua valendo; CURRENT_USER é quem grava)
-- com search_path fixo e sem EXECUTE para PUBLIC. O bloco final confere tudo (falha fechada).
--
-- lock_timeout curto: CREATE TRIGGER pega trava forte nas tabelas; com fila de bloqueio, falha rápido
-- em vez de parar a API. Reversão manual: scripts/down/20261202003100_f2_fix15_cadastros_integridade.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix15_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX15_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.parties', 'public.sales_documents', 'public.sales_contracts',
    'public.crm_opportunities', 'public.catalog_categories'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_FIX15_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202003000 precisam estar aplicadas.';
    END IF;
  END LOOP;
END
$f2_fix15_role$;

-- ------------------------------------------------------------------------------------------------
-- 1a. Venda, contrato ou oportunidade não apontam para pessoa excluída.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.party_reference_alive() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $party_alive$
DECLARE
  v_deleted_at timestamp with time zone;
BEGIN
  IF NEW.party_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id THEN
    RETURN NEW;
  END IF;
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- FOR KEY SHARE: a mesma trava da FK. Exclusão em andamento (FOR UPDATE) faz esperar; depois do
  -- commit dela, a linha é relida e já vem excluída.
  SELECT p.deleted_at INTO v_deleted_at
    FROM public.parties p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.party_id
     FOR KEY SHARE;
  IF FOUND AND v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_DELETED',
      CONSTRAINT = TG_TABLE_NAME || '_party_fkey',
      DETAIL = 'A pessoa foi excluída: escolha outra pessoa.';
  END IF;
  -- Pessoa inexistente: a FK composta da tabela recusa (mesmo código, mesma tradução).
  RETURN NEW;
END;
$party_alive$;
REVOKE ALL ON FUNCTION dz23_private.party_reference_alive() FROM PUBLIC;

CREATE TRIGGER trg_sales_documents_party_alive BEFORE INSERT OR UPDATE OF party_id ON public.sales_documents
  FOR EACH ROW EXECUTE FUNCTION dz23_private.party_reference_alive();
CREATE TRIGGER trg_sales_contracts_party_alive BEFORE INSERT OR UPDATE OF party_id ON public.sales_contracts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.party_reference_alive();
CREATE TRIGGER trg_crm_opportunities_party_alive BEFORE INSERT OR UPDATE OF party_id ON public.crm_opportunities
  FOR EACH ROW EXECUTE FUNCTION dz23_private.party_reference_alive();

-- ------------------------------------------------------------------------------------------------
-- 1b. Pessoa com venda, contrato ou oportunidade viva não é excluída.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.party_delete_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $party_delete$
BEGIN
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- O UPDATE já trava a linha sem conflitar com a trava da FK; aqui ela sobe para FOR UPDATE e espera
  -- quem está gravando uma venda para esta pessoa. A conferência abaixo roda com fotografia nova.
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
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_IN_USE',
      DETAIL = 'A pessoa tem venda, contrato ou oportunidade: inative em vez de excluir.';
  END IF;
  RETURN NEW;
END;
$party_delete$;
REVOKE ALL ON FUNCTION dz23_private.party_delete_guard() FROM PUBLIC;

CREATE TRIGGER trg_parties_delete_guard BEFORE UPDATE OF deleted_at ON public.parties
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NOT OLD.is_demo)
  EXECUTE FUNCTION dz23_private.party_delete_guard();

-- ------------------------------------------------------------------------------------------------
-- 2. Categoria sem ciclo (A→B→A, A→B→C→A...).
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.catalog_category_cycle_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $category_cycle$
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN
    RETURN NEW;
  END IF;
  -- Uma mudança de pai por vez na empresa: duas trocas cruzadas concorrentes não fecham o ciclo.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('dz23.catalog_categories.parent:' || NEW.tenant_id || ':' || NEW.company_id, 0));
  IF NEW.parent_id = NEW.id OR EXISTS (
    WITH RECURSIVE ancestors(id, depth) AS (
      SELECT c.parent_id, 1
        FROM public.catalog_categories c
       WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND c.id = NEW.parent_id
      UNION
      SELECT c.parent_id, a.depth + 1
        FROM public.catalog_categories c
        JOIN ancestors a ON c.id = a.id
       WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND a.depth < 10000
    )
    SELECT 1 FROM ancestors WHERE ancestors.id = NEW.id
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'CATEGORY_CYCLE',
      DETAIL = 'A categoria-pai escolhida fica dentro desta categoria: formaria um ciclo.';
  END IF;
  RETURN NEW;
END;
$category_cycle$;
REVOKE ALL ON FUNCTION dz23_private.catalog_category_cycle_guard() FROM PUBLIC;

CREATE TRIGGER trg_catalog_categories_cycle_guard BEFORE INSERT OR UPDATE OF parent_id ON public.catalog_categories
  FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_category_cycle_guard();

-- Dono dz23_migrator mesmo se a migração rodou como superusuário (padrão da FIX13).
ALTER FUNCTION dz23_private.party_reference_alive() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.party_delete_guard() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.catalog_category_cycle_guard() OWNER TO dz23_migrator;

-- ------------------------------------------------------------------------------------------------
-- Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f2_fix15_check$
DECLARE
  v_migrator oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator');
  v_function pg_catalog.regprocedure;
  v_trigger record;
BEGIN
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.party_reference_alive()',
    'dz23_private.party_delete_guard()',
    'dz23_private.catalog_category_cycle_guard()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = v_function AND NOT p.prosecdef AND p.proowner = v_migrator
         AND p.proconfig @> ARRAY['search_path=pg_catalog']
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX15_FUNCTION:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX15_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
  FOR v_trigger IN
    SELECT * FROM (VALUES
      ('public.sales_documents', 'trg_sales_documents_party_alive', 'dz23_private.party_reference_alive()'),
      ('public.sales_contracts', 'trg_sales_contracts_party_alive', 'dz23_private.party_reference_alive()'),
      ('public.crm_opportunities', 'trg_crm_opportunities_party_alive', 'dz23_private.party_reference_alive()'),
      ('public.parties', 'trg_parties_delete_guard', 'dz23_private.party_delete_guard()'),
      ('public.catalog_categories', 'trg_catalog_categories_cycle_guard', 'dz23_private.catalog_category_cycle_guard()')
    ) AS expected(relation, trigger_name, function_signature)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t
       WHERE t.tgrelid = v_trigger.relation::pg_catalog.regclass AND t.tgname = v_trigger.trigger_name
         AND t.tgfoid = v_trigger.function_signature::pg_catalog.regprocedure AND t.tgenabled = 'O' AND NOT t.tgisinternal
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX15_TRIGGER_MISSING:%', v_trigger.trigger_name;
    END IF;
  END LOOP;
END
$f2_fix15_check$;

SET LOCAL search_path TO DEFAULT;
