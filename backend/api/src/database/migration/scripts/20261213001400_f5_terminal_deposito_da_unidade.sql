-- FIX-O10A (M-01 da revisão independente da F5-J3): o depósito padrão do terminal do PDV é o depósito de onde a venda do
-- caixa baixa o estoque (venda online, venda offline e baixa de pendência usam pos_terminals.default_location_id). A FK
-- composta pos_terminals_default_location_fkey (20261213000300) só garante a MESMA EMPRESA: o terminal "Caixa Loja A"
-- (unidade A) aceitava o depósito da unidade B e a venda da unidade A baixava o saldo da B — contra a decisão 20 do plano
-- F5 ("PDV, OS e venda de Vendas escolhem o depósito pelo padrão da unidade") e o risco 1 (os três saldos fora de sincronia).
-- O serviço já recusa (TerminalService, 422 POS_TERMINAL_LOCATION_INVALID); esta migração faz o banco recusar de novo.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado. Sem tabela nova (sem
-- RLS nem GRANT a acrescentar); só funções de gatilho, SECURITY DEFINER, dono dz23_migrator, search_path pg_catalog, sem
-- EXECUTE para PUBLIC (o gatilho chama a função; ninguém a chama direto).
--
-- 0. Antes de travar: terminal que JÁ aponta para depósito de outra unidade (ou terminal sem unidade com depósito de uma
--    unidade, ou o contrário) faz a migração PARAR com a lista (código do terminal, empresa) — nada muda; quem opera escolhe
--    o depósito certo em Caixa → Terminais e roda de novo. A migração não troca o depósito em silêncio.
-- 1. pos_terminals: gatilho BEFORE INSERT OR UPDATE OF default_location_id, business_unit_id. O depósito escolhido precisa
--    ser da MESMA unidade do terminal (IS NOT DISTINCT FROM: terminal sem unidade só com depósito sem unidade) e, ao
--    escolher (inserir ou trocar), ativo. Depósito que não existe nesta empresa: o gatilho deixa passar e a FK composta
--    recusa como antes (23503 pos_terminals_default_location_fkey). A linha do depósito é lida com FOR SHARE: uma troca de
--    unidade do depósito ao mesmo tempo espera o terminal (e vice-versa) — sem corrida entre as duas pontas.
-- 2. inventory_locations: gatilho BEFORE UPDATE OF business_unit_id. Trocar a unidade de um depósito que é o padrão de um
--    terminal de outra unidade é recusado (a guarda da B1 já trava a unidade de depósito com movimento; esta cobre o
--    depósito ainda sem movimento que um terminal usa).
-- Recusas: SQLSTATE 23514 com HINT estável (DZ23_POS_TERMINAL_LOCATION_OTHER_UNIT, DZ23_POS_TERMINAL_LOCATION_INACTIVE,
-- DZ23_INVENTORY_LOCATION_TERMINAL_UNIT_LOCKED); o serviço do terminal traduz as duas primeiras para o 422 do domínio.
-- down/20261213001400_f5_terminal_deposito_da_unidade.sql desfaz (um único bloco DO).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

-- Papel: só dz23_migrator (ou superusuário) aplica; outro papel para aqui com mensagem clara (JUNCAO-O11, triagem O10 T1).
DO $o10a_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_TERMINAL_DEPOSITO_DA_UNIDADE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$o10a_role$;

-- 0. Dado existente -----------------------------------------------------------------------------------------------------
-- Trava as duas tabelas (só leitura concorrente) até o fim da transação: nada muda entre a conferência e os gatilhos.
LOCK TABLE public.pos_terminals, public.inventory_locations IN SHARE ROW EXCLUSIVE MODE;

DO $o10a_precheck$
DECLARE
  v_count bigint;
  v_sample text;
BEGIN
  SELECT pg_catalog.count(*),
         pg_catalog.string_agg(sample.code || ' (empresa ' || sample.company_id || ')', ', ' ORDER BY sample.company_id, sample.code)
           FILTER (WHERE sample.position <= 10)
    INTO v_count, v_sample
    FROM (SELECT terminal.code, terminal.company_id,
                 pg_catalog.row_number() OVER (ORDER BY terminal.tenant_id, terminal.company_id, terminal.code) AS position
            FROM public.pos_terminals AS terminal
            JOIN public.inventory_locations AS location
              ON location.tenant_id = terminal.tenant_id AND location.company_id = terminal.company_id AND location.id = terminal.default_location_id
           WHERE location.business_unit_id IS DISTINCT FROM terminal.business_unit_id) AS sample;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_TERMINAL_DEPOSITO_OUTRA_UNIDADE:%', v_count
      USING DETAIL = 'Terminais com depósito padrão de outra unidade (até 10): ' || v_sample,
            HINT = 'Em Caixa → Terminais, escolha para cada terminal um depósito da MESMA unidade (terminal sem unidade: depósito sem unidade) ou tire o depósito padrão; depois rode a migração de novo. Nada foi alterado.';
  END IF;
END
$o10a_precheck$;

-- 1. Terminal: depósito padrão só da mesma unidade ----------------------------------------------------------------------
CREATE FUNCTION dz23_private.f5_pos_terminal_location_unit_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $terminal_location$
DECLARE
  v_unit uuid;
  v_active boolean;
BEGIN
  IF NEW.default_location_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.default_location_id IS NOT DISTINCT FROM OLD.default_location_id
     AND NEW.business_unit_id IS NOT DISTINCT FROM OLD.business_unit_id THEN
    RETURN NEW;
  END IF;
  SELECT location.business_unit_id, location.active INTO v_unit, v_active
    FROM public.inventory_locations AS location
   WHERE location.tenant_id = NEW.tenant_id AND location.company_id = NEW.company_id AND location.id = NEW.default_location_id
     FOR SHARE;
  IF NOT FOUND THEN
    -- Inexistente nesta empresa: a FK composta pos_terminals_default_location_fkey recusa (23503), como antes.
    RETURN NEW;
  END IF;
  IF v_unit IS DISTINCT FROM NEW.business_unit_id THEN
    RAISE EXCEPTION 'POS_TERMINAL_LOCATION_OTHER_UNIT' USING ERRCODE = '23514', HINT = 'DZ23_POS_TERMINAL_LOCATION_OTHER_UNIT',
      DETAIL = 'O depósito padrão do terminal precisa ser da mesma unidade do terminal (terminal sem unidade: depósito sem unidade): a venda do caixa baixa o estoque desse depósito.';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'POS_TERMINAL_LOCATION_INACTIVE' USING ERRCODE = '23514', HINT = 'DZ23_POS_TERMINAL_LOCATION_INACTIVE',
      DETAIL = 'O depósito escolhido como padrão do terminal está desativado.';
  END IF;
  RETURN NEW;
END;
$terminal_location$;
ALTER FUNCTION dz23_private.f5_pos_terminal_location_unit_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_terminal_location_unit_guard() FROM PUBLIC;

CREATE TRIGGER trg_pos_terminals_location_unit BEFORE INSERT OR UPDATE OF default_location_id, business_unit_id ON public.pos_terminals
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_terminal_location_unit_guard();

-- 2. Depósito: não troca de unidade enquanto for o padrão de terminal de outra unidade -----------------------------------
CREATE FUNCTION dz23_private.f5_inventory_location_terminal_unit_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $location_terminal$
BEGIN
  IF NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id AND EXISTS (
       SELECT 1 FROM public.pos_terminals AS terminal
        WHERE terminal.tenant_id = OLD.tenant_id AND terminal.company_id = OLD.company_id AND terminal.default_location_id = OLD.id
          AND terminal.business_unit_id IS DISTINCT FROM NEW.business_unit_id) THEN
    RAISE EXCEPTION 'INVENTORY_LOCATION_TERMINAL_UNIT_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_LOCATION_TERMINAL_UNIT_LOCKED',
      DETAIL = 'O depósito é o padrão de um terminal do PDV de outra unidade. Troque o depósito padrão do terminal em Caixa → Terminais antes de mudar a unidade do depósito.';
  END IF;
  RETURN NEW;
END;
$location_terminal$;
ALTER FUNCTION dz23_private.f5_inventory_location_terminal_unit_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_location_terminal_unit_guard() FROM PUBLIC;

CREATE TRIGGER trg_inventory_locations_terminal_unit BEFORE UPDATE OF business_unit_id ON public.inventory_locations
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_location_terminal_unit_guard();

-- 3. Conferência final: os dois gatilhos ligados; as duas funções com dono, search_path e ACL certos ----------------------
DO $o10a_verify$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN
    SELECT expected.trigger_name FROM (VALUES
        ('public.pos_terminals', 'trg_pos_terminals_location_unit'),
        ('public.inventory_locations', 'trg_inventory_locations_terminal_unit')
      ) AS expected(table_name, trigger_name)
     WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
                        WHERE trigger_row.tgrelid = pg_catalog.to_regclass(expected.table_name) AND trigger_row.tgname = expected.trigger_name
                          AND trigger_row.tgenabled = 'O')
  LOOP
    RAISE EXCEPTION 'DZ23_F5_TERMINAL_DEPOSITO_TRIGGER:%', v_name;
  END LOOP;
  FOR v_name IN
    SELECT proc.proname::text FROM pg_catalog.pg_proc AS proc
     WHERE proc.pronamespace = 'dz23_private'::pg_catalog.regnamespace
       AND proc.proname IN ('f5_pos_terminal_location_unit_guard', 'f5_inventory_location_terminal_unit_guard')
       AND (pg_catalog.pg_get_userbyid(proc.proowner) <> 'dz23_migrator' OR NOT proc.prosecdef
            OR proc.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[] OR proc.proacl IS NULL
            OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(proc.proacl) AS acl WHERE acl.grantee = 0))
  LOOP
    RAISE EXCEPTION 'DZ23_F5_TERMINAL_DEPOSITO_FUNCAO:%', v_name;
  END LOOP;
END
$o10a_verify$;

SET LOCAL search_path TO DEFAULT;
