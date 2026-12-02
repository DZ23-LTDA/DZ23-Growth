-- F2-D3 (achado da auditoria): guarda de estado do contrato recorrente. Migração para a frente; roda
-- na transação do motor, como dz23_migrator. Não cria tabela, não apaga nem conserta dado e não
-- mexe em privilégio de tabela.
--
-- sales_contracts (F2-D1, 000800) nasceu só com o CHECK dos valores de status: qualquer UPDATE podia
-- levar um contrato encerrado de volta a ativo, ou um ativo a rascunho. Agora, como o
-- sales_document_guard da C2 (000700), um gatilho BEFORE UPDATE confere:
--
--   1. a transição de status pela MESMA tabela de CONTRACT_TRANSITIONS
--      (backend/api/src/recurring-contracts/contracts.types.ts; o teste estático confere):
--        rascunho → ativo          (ativar)
--        ativo    → suspenso       (suspender)
--        suspenso → ativo          (retomar)
--        ativo    → encerrado      (encerrar, ou o gerador D4 ao atingir o fim)
--        suspenso → encerrado      (encerrar suspenso)
--      Encerrado é final e nada volta a rascunho. Mesmo status não é transição (passa).
--      Fora da tabela: RAISE 'CONTRACT_TRANSITION_INVALID' (23514), que o repositório traduz.
--   2. a chave do contrato não muda (id, empresa, número, criação): 'CONTRACT_KEY_IMMUTABLE' (42501).
--      Para dz23_app o GRANT por coluna da 000800 já impede; o gatilho cobre também o migrador.
--
-- INSERT não passa pelo gatilho: a migração dos contratos antigos (E3) grava contratos já ativos ou
-- encerrados, e o CHECK de status da 000800 continua valendo.
--
-- SECURITY DEFINER com search_path fixo (como o guard da C2): a chamada interna da função de
-- transição roda como o dono e nada é lido de tabela. Sem EXECUTE público.
--
-- lock_timeout curto: CREATE TRIGGER pega SHARE ROW EXCLUSIVE em sales_contracts; com fila de
-- bloqueio, falha rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202001450_f2_contratos_guarda_de_estado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_contratos_guarda_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.sales_contracts') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_DEPENDENCY_MISSING:%', 'sales_contracts (20261202000800)';
  END IF;
END
$f2_contratos_guarda_role$;

-- Transições de estado permitidas (de → para). Mesma tabela de CONTRACT_TRANSITIONS.
CREATE FUNCTION dz23_private.sales_contract_transition_allowed(from_status text, to_status text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT (from_status, to_status) IN (VALUES
    ('rascunho', 'ativo'),
    ('ativo', 'suspenso'),
    ('suspenso', 'ativo'),
    ('ativo', 'encerrado'),
    ('suspenso', 'encerrado'))
$$;
REVOKE ALL ON FUNCTION dz23_private.sales_contract_transition_allowed(text, text) FROM PUBLIC;

-- Guarda do contrato: chave imutável e transição só pela tabela.
CREATE FUNCTION dz23_private.sales_contract_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'CONTRACT_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Id, empresa, número e dados de criação de um contrato não mudam.';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT dz23_private.sales_contract_transition_allowed(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'CONTRACT_TRANSITION_INVALID' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('contrato: %s → %s não é permitido.', OLD.status, NEW.status);
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_contract_guard() FROM PUBLIC;

CREATE TRIGGER trg_sales_contracts_guard BEFORE UPDATE ON public.sales_contracts FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_contract_guard();

-- Falha fechada: gatilho ligado e funções sem EXECUTE público.
DO $f2_contratos_guarda_check$
DECLARE
  guard_function pg_catalog.regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgrelid = 'public.sales_contracts'::pg_catalog.regclass
       AND t.tgname = 'trg_sales_contracts_guard'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_TRIGGER_MISSING';
  END IF;

  FOREACH guard_function IN ARRAY ARRAY[
    'dz23_private.sales_contract_transition_allowed(text, text)',
    'dz23_private.sales_contract_guard()'
  ]::pg_catalog.regprocedure[] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = guard_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_FUNCTION_PUBLIC:%', guard_function;
    END IF;
  END LOOP;
END
$f2_contratos_guarda_check$;

SET LOCAL search_path TO DEFAULT;
