-- F5-D1 (ADR-0008 §2.1, §2.3, §2.4, §2.5 e §8): PDV em centavos, terminais e eventos do turno. Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Não apaga dado: as colunas antigas em reais ficam (só a L1 passa a
-- recusar escrita nelas, depois da varredura; a remoção física é de uma fase posterior).
--
-- 1. public.pos_terminals: o ponto físico de venda ("Caixa 1", "Caixa 2"), da unidade de negócio (ou de nenhuma, em
--    empresa sem unidade), com o estabelecimento fiscal (ADR-0005) e o depósito padrão de saída (decisão 20; a FK para
--    o depósito da mesma empresa, pos_terminals_default_location_fkey, entrou na junção da onda 1 sobre a
--    public.inventory_locations da B1, migração 20261213000200). Código
--    único por empresa; os códigos 'CAIXA-1' e 'CAIXA-1-<código da unidade>' são reservados ao "Caixa 1" do caminho
--    antigo (is_legacy_default), um por unidade e um sem unidade.
-- 2. public.pos_cash_registers passa a ser o TURNO (COMMENT): terminal_id (backfill pelo "Caixa 1" da unidade), as
--    colunas em centavos, version, o estado 'fechando' no CHECK e o índice "um turno aberto ou em fechamento por
--    terminal". Saem os índices "um caixa aberto por unidade/empresa"; o gatilho trg_pos_cash_registers_terminal preenche
--    o terminal nulo do caminho antigo (openRegister) com o "Caixa 1" da unidade da linha — e o cria se a unidade ainda
--    não tem —, então o índice por terminal também vale para o caminho antigo: no máximo um turno aberto por
--    unidade/empresa enquanto só ele existir. A L1 torna terminal_id NOT NULL e remove o gatilho.
-- 3. Dinheiro em centavos (expand): pos_cash_registers.{initial,expected,informed}_amount_cents e difference_cents,
--    pos_cash_movements.amount_cents, pos_sales.{discount,subtotal,total}_cents, pos_sale_items.{unit_price,discount}_cents,
--    pos_sale_payments.amount_cents e pos_finance_ledger_entries.amount_cents, bigint com o CHECK da coluna antiga.
--    Backfill exato (coluna * 100)::bigint; qualquer linha com fração de centavo PARA a migração (DZ23_F5_PDV_FRACAO_DE_CENTAVO
--    com a tabela, a coluna e a contagem). Convivência até a L1: gatilho trg_<tabela>_money_sync (só a antiga escrita →
--    calcula a nova; só a nova → calcula a antiga; as duas e diferentes → POS_MONEY_COLUMNS_DIVERGENT). O padrão 0 de
--    pos_sale_items.discount passa para o gatilho (com padrão no banco, escrever só a coluna nova daria divergência).
-- 4. Troco: pos_sales.change_cents (NOT NULL DEFAULT 0, >= 0). Backfill (ADR-0008 §2.3, FIX-F5-O1):
--    min(max(0, Σ pagamentos − total), Σ dinheiro recebido) — troco nunca passa do dinheiro que entrou; a venda em que o
--    teto cortou vai para os avisos do relatório ("troco inferido limitado"). Turnos já fechados NÃO são recalculados.
-- 5. public.pos_settings (uma linha por empresa): venda offline nasce desligada, fechamento cego, etiqueta de balança e
--    taxa contratada por bandeira/forma.
-- 6. public.pos_shift_events e public.pos_shift_closing_lines, SÓ-INSERÇÃO (gatilho que recusa UPDATE/DELETE, até do
--    dono; o app só tem SELECT e INSERT): tipos de evento da ADR-0008 §2.4; fechamentos numerados por closing_seq. Cada
--    evento aceita idempotency_key + request_fingerprint (índice único por empresa), que a D2 usa para abrir, sangria,
--    suprimento, iniciar/cancelar fechamento, fechar, reabrir, forçar e aceitar divergência (a D2 não tem migração).
-- 7. Relatório em public.legacy_migration_reports (migration '20261213000300'), por empresa com PDV: terminais "Caixa 1"
--    criados, turnos ligados, linhas convertidas, vendas que ganharam troco inferido e as com troco inferido limitado.
-- 8. FIX-F5-O1: evento do turno → movimento de caixa por FK composta; turno não abre em terminal desativado; o "Caixa 1"
--    do caminho antigo não é desativado enquanto o caminho antigo existir.
--
-- RLS: as tabelas antigas do PDV têm FORCE ROW LEVEL SECURITY e políticas sem papel (valem para o dono também); o
-- backfill e as conferências desligam o FORCE só dentro desta transação e o religam antes do fim (o bloco final confere).
-- Tamanho: os UPDATE do backfill e os índices novos em pos_cash_registers rodam nesta transação (sem CONCURRENTLY): as
-- tabelas do PDV não têm produção ainda (tudo local, GOAL §33); em base grande, rodar fora do horário de caixa (runbook).
-- RUNBOOK (FIX-F5-O2) — chave única pos_cash_movements_tenant_company_id_key (seção 8): ADD CONSTRAINT … UNIQUE monta o
-- índice com a tabela travada para escrita (SHARE) do começo ao fim da montagem; o lock_timeout de 5 s só limita a ESPERA
-- pela trava, não o tempo segurando-a. Ordem de grandeza (índice btree de 3 colunas, disco SSD): ~1–3 s por milhão de
-- movimentos; com dezenas de milhões, minutos — e nesse tempo nenhuma venda, sangria, suprimento ou cancelamento grava
-- (esperam ou estouram o statement_timeout da API). Por isso esta migração EXIGE janela sem caixa aberto em base com
-- volume (todos os turnos fechados e o PDV parado). Alternativa para base muito grande: CREATE UNIQUE INDEX CONCURRENTLY
-- numa migração própria fora de transação e, aqui, ADD CONSTRAINT … UNIQUE USING INDEX (troca a montagem por segundos de
-- trava). A chave event_target da 000380 segue a mesma regra.
-- lock_timeout curto: falha rápido em vez de parar a API. Reversão manual: scripts/down/20261213000300_f5_pdv_centavos_terminais.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5d1_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.pos_cash_registers', 'public.pos_cash_movements', 'public.pos_sales', 'public.pos_sale_items',
    'public.pos_sale_payments', 'public.pos_finance_ledger_entries', 'public.business_units', 'public.company_establishments',
    'public.legacy_migration_reports', 'public.inventory_locations'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261213000200 (depósitos da F5-B1) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes
                  WHERE schemaname = 'public' AND indexname = 'uq_pos_cash_registers_one_open_per_unit')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes
                     WHERE schemaname = 'public' AND indexname = 'uq_pos_cash_registers_one_open_per_company_legacy') THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_DEPENDENCY_MISSING:%', 'índices "um caixa aberto por unidade/empresa" da linha de base';
  END IF;
END
$f5d1_role$;

-- O backfill precisa ver todas as empresas: FORCE desligado só nesta transação (religado e conferido no fim).
ALTER TABLE public.pos_cash_registers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_cash_movements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sales NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_items NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_payments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY;

-- 0. Conferências antes de mudar qualquer coisa (falha fechada, com a tabela e a contagem). ------------------------
DO $f5d1_precheck$
DECLARE
  v_target text[];
  v_count bigint;
BEGIN
  -- Fração de centavo em qualquer coluna de dinheiro (não deve haver: numeric(12,2)).
  FOREACH v_target SLICE 1 IN ARRAY ARRAY[
    ARRAY['pos_cash_registers', 'initial_amount'], ARRAY['pos_cash_registers', 'expected_amount'],
    ARRAY['pos_cash_registers', 'informed_amount'], ARRAY['pos_cash_registers', 'difference'],
    ARRAY['pos_cash_movements', 'amount'], ARRAY['pos_sales', 'discount'], ARRAY['pos_sales', 'subtotal'], ARRAY['pos_sales', 'total'],
    ARRAY['pos_sale_items', 'unit_price'], ARRAY['pos_sale_items', 'discount'], ARRAY['pos_sale_payments', 'amount'],
    ARRAY['pos_finance_ledger_entries', 'amount']] LOOP
    EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I WHERE %I IS NOT NULL AND %I * 100 <> pg_catalog.trunc(%I * 100)',
                              v_target[1], v_target[2], v_target[2], v_target[2])
      INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_FRACAO_DE_CENTAVO:%.%:%', v_target[1], v_target[2], v_count
        USING HINT = 'Há valor com fração de centavo; corrija essas linhas (com o contador) antes de converter o PDV para centavos.';
    END IF;
  END LOOP;

  -- Turno de unidade que não existe mais: o "Caixa 1" da unidade não teria a quem pertencer.
  SELECT pg_catalog.count(*) INTO v_count
    FROM public.pos_cash_registers AS register
   WHERE register.business_unit_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.business_units AS unit
                      WHERE unit.tenant_id = register.tenant_id AND unit.company_id = register.company_id AND unit.id = register.business_unit_id);
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_UNIDADE_INEXISTENTE:%', v_count
      USING HINT = 'Há turnos do PDV ligados a uma unidade de negócio que não existe na empresa; trate esses turnos antes.';
  END IF;

  -- Dois turnos abertos que cairiam no mesmo "Caixa 1" (o índice antigo só olhava closed_at IS NULL).
  SELECT pg_catalog.count(*) INTO v_count
    FROM (SELECT register.tenant_id, register.company_id, register.business_unit_id
            FROM public.pos_cash_registers AS register
           WHERE register.status = 'aberto' AND register.deleted_at IS NULL
           GROUP BY register.tenant_id, register.company_id, register.business_unit_id
          HAVING pg_catalog.count(*) > 1) AS duplicated;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_DOIS_TURNOS_ABERTOS:%', v_count
      USING HINT = 'Há unidade (ou empresa sem unidade) com dois turnos abertos; feche um deles antes de migrar.';
  END IF;
END
$f5d1_precheck$;

-- 1. Terminais -------------------------------------------------------------------------------------------------------
CREATE TABLE public.pos_terminals (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    establishment_id uuid,
    name text NOT NULL,
    code text NOT NULL,
    default_location_id uuid,
    active boolean DEFAULT true NOT NULL,
    is_legacy_default boolean DEFAULT false NOT NULL,
    create_request_sha256 text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT pos_terminals_pkey PRIMARY KEY (id),
    CONSTRAINT pos_terminals_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT pos_terminals_code_key UNIQUE (tenant_id, company_id, code),
    CONSTRAINT pos_terminals_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT pos_terminals_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 80),
    CONSTRAINT pos_terminals_code_check CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'::text),
    CONSTRAINT pos_terminals_legacy_code_check CHECK (is_legacy_default = (code ~ '^CAIXA-1(-|$)'::text)),
    CONSTRAINT pos_terminals_request_hash_check CHECK ((create_request_sha256 IS NULL) OR (create_request_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT pos_terminals_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT pos_terminals_business_unit_fkey FOREIGN KEY (tenant_id, company_id, business_unit_id)
      REFERENCES public.business_units (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT pos_terminals_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id) ON DELETE RESTRICT,
    -- Junção F5 onda 1: depósito padrão da MESMA empresa (FK composta; a 20261213000200 da B1 vem antes pela numeração).
    CONSTRAINT pos_terminals_default_location_fkey FOREIGN KEY (tenant_id, company_id, default_location_id)
      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.pos_terminals IS
  'F5-D1 (ADR-0008 §2.1): terminal do PDV ("Caixa 1", "Caixa 2") — ponto físico de venda da unidade de negócio, com estabelecimento fiscal e depósito padrão. Configurar exige pos.approve. Nunca apagado: desativado.';
COMMENT ON COLUMN public.pos_terminals.is_legacy_default IS
  'Caixa 1 do caminho antigo (um por unidade e um sem unidade): o gatilho trg_pos_cash_registers_terminal liga a ele o turno aberto sem terminal. Só ele usa os códigos CAIXA-1 e CAIXA-1-<unidade>.';

CREATE UNIQUE INDEX pos_terminals_legacy_unit_key ON public.pos_terminals USING btree (tenant_id, company_id, business_unit_id)
  WHERE (is_legacy_default AND (business_unit_id IS NOT NULL));
CREATE UNIQUE INDEX pos_terminals_legacy_company_key ON public.pos_terminals USING btree (tenant_id, company_id)
  WHERE (is_legacy_default AND (business_unit_id IS NULL));
CREATE INDEX pos_terminals_scope_unit_idx ON public.pos_terminals USING btree (tenant_id, company_id, business_unit_id, code, id);

-- Id, empresa, unidade, código e criação não mudam (nem pelo dono da tabela); updated_at pelo banco.
CREATE FUNCTION dz23_private.f5_pos_terminals_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id
     OR NEW.code IS DISTINCT FROM OLD.code
     OR NEW.is_legacy_default IS DISTINCT FROM OLD.is_legacy_default
     OR NEW.create_request_sha256 IS DISTINCT FROM OLD.create_request_sha256
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'POS_TERMINAL_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_TERMINAL_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, unidade, código e dados de criação de um terminal não mudam.';
  END IF;
  -- FIX-F5-O1: o "Caixa 1" do caminho antigo não é desativado enquanto o caminho antigo (openRegister sem terminal)
  -- existir — o gatilho trg_pos_cash_registers_terminal o usa. A L1 tira o caminho antigo e esta regra.
  IF OLD.is_legacy_default AND OLD.active AND NOT NEW.active THEN
    RAISE EXCEPTION 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN' USING ERRCODE = '23514', HINT = 'DZ23_POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN',
      DETAIL = 'O Caixa 1 do caminho antigo não pode ser desativado enquanto o PDV antigo estiver em uso. Desative outro terminal ou aguarde o fim do caminho antigo.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f5_pos_terminals_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_terminals_guard() FROM PUBLIC;

CREATE TRIGGER trg_pos_terminals_guard BEFORE UPDATE ON public.pos_terminals FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_terminals_guard();

ALTER TABLE public.pos_terminals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_terminals FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_terminals_app_select ON public.pos_terminals FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_terminals_app_insert ON public.pos_terminals FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_terminals_app_update ON public.pos_terminals FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_terminals_migrator ON public.pos_terminals TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT
-- mínimo. Sem DELETE (desativa-se); UPDATE só nas colunas editáveis.
REVOKE ALL ON TABLE public.pos_terminals FROM PUBLIC;
REVOKE ALL ON TABLE public.pos_terminals FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.pos_terminals TO dz23_app;
GRANT UPDATE (name, establishment_id, default_location_id, active, updated_by) ON TABLE public.pos_terminals TO dz23_app;

-- "Caixa 1" de toda unidade (e da empresa sem unidade) que tem turno no histórico. Id determinístico (md5 de
-- inquilino + empresa + unidade, o mesmo que o gatilho usa): repetir não duplica.
INSERT INTO public.pos_terminals AS terminal (id, tenant_id, company_id, business_unit_id, establishment_id, name, code, is_legacy_default,
    created_by, updated_by)
SELECT pg_catalog.md5('dz23:f5:pos-terminal-caixa-1:v1|' || scope.tenant_id || '|' || scope.company_id || '|' || COALESCE(scope.business_unit_id::text, ''))::uuid,
       scope.tenant_id, scope.company_id, scope.business_unit_id,
       (SELECT establishment.id FROM public.company_establishments AS establishment
         WHERE establishment.tenant_id = scope.tenant_id AND establishment.company_id = scope.company_id AND establishment.is_head_office),
       'Caixa 1',
       CASE WHEN scope.business_unit_id IS NULL THEN 'CAIXA-1' ELSE 'CAIXA-1-' || unit.code END,
       true, 'system:migracao-f5-d1', 'system:migracao-f5-d1'
  FROM (SELECT DISTINCT register.tenant_id, register.company_id, register.business_unit_id
          FROM public.pos_cash_registers AS register) AS scope
  LEFT JOIN public.business_units AS unit
    ON unit.tenant_id = scope.tenant_id AND unit.company_id = scope.company_id AND unit.id = scope.business_unit_id
 ORDER BY scope.tenant_id, scope.company_id, scope.business_unit_id NULLS FIRST
ON CONFLICT (id) DO NOTHING;

-- 2. Turno -----------------------------------------------------------------------------------------------------------
COMMENT ON TABLE public.pos_cash_registers IS
  'F5-D1 (ADR-0008 §2.1): cada linha é um TURNO do PDV — um operador (created_by; operator só para exibição), um terminal, um período. Um turno aberto ou em fechamento por terminal. As colunas-resumo (*_amount_cents, difference_cents, closed_at) espelham o fechamento vigente; o histórico fica em pos_shift_events e pos_shift_closing_lines.';

ALTER TABLE public.pos_cash_registers
  ADD COLUMN terminal_id uuid,
  ADD COLUMN initial_amount_cents bigint,
  ADD COLUMN expected_amount_cents bigint,
  ADD COLUMN informed_amount_cents bigint,
  ADD COLUMN difference_cents bigint,
  ADD COLUMN version integer DEFAULT 1 NOT NULL;

ALTER TABLE public.pos_cash_registers DROP CONSTRAINT pos_cash_registers_status_check;
ALTER TABLE public.pos_cash_registers
  ADD CONSTRAINT pos_cash_registers_status_check CHECK ((status = ANY (ARRAY['aberto'::text, 'fechando'::text, 'fechado'::text, 'divergente'::text])));
ALTER TABLE public.pos_cash_registers ADD CONSTRAINT pos_cash_registers_version_check CHECK ((version >= 1));
ALTER TABLE public.pos_cash_registers ADD CONSTRAINT pos_cash_registers_tenant_company_id_key UNIQUE (tenant_id, company_id, id);

UPDATE public.pos_cash_registers AS register
   SET initial_amount_cents = (register.initial_amount * 100)::bigint,
       expected_amount_cents = (register.expected_amount * 100)::bigint,
       informed_amount_cents = (register.informed_amount * 100)::bigint,
       difference_cents = (register.difference * 100)::bigint,
       terminal_id = pg_catalog.md5('dz23:f5:pos-terminal-caixa-1:v1|' || register.tenant_id || '|' || register.company_id || '|'
                                    || COALESCE(register.business_unit_id::text, ''))::uuid;

ALTER TABLE public.pos_cash_registers ALTER COLUMN initial_amount_cents SET NOT NULL;
ALTER TABLE public.pos_cash_registers ADD CONSTRAINT pos_cash_registers_initial_amount_cents_check CHECK ((initial_amount_cents >= 0));
ALTER TABLE public.pos_cash_registers
  ADD CONSTRAINT pos_cash_registers_terminal_fkey FOREIGN KEY (tenant_id, company_id, terminal_id)
    REFERENCES public.pos_terminals (tenant_id, company_id, id) ON DELETE RESTRICT;

DROP INDEX public.uq_pos_cash_registers_one_open_per_unit;
DROP INDEX public.uq_pos_cash_registers_one_open_per_company_legacy;
CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_terminal ON public.pos_cash_registers USING btree (tenant_id, company_id, terminal_id)
  WHERE ((status = ANY (ARRAY['aberto'::text, 'fechando'::text])) AND (deleted_at IS NULL));
CREATE INDEX idx_pos_cash_registers_terminal_opened ON public.pos_cash_registers USING btree (tenant_id, company_id, terminal_id, opened_at DESC, id DESC);

-- 3. Dinheiro em centavos: colunas, backfill exato, NOT NULL e CHECK da coluna antiga ---------------------------------
ALTER TABLE public.pos_cash_movements ADD COLUMN amount_cents bigint;
ALTER TABLE public.pos_sales
  ADD COLUMN discount_cents bigint,
  ADD COLUMN subtotal_cents bigint,
  ADD COLUMN total_cents bigint,
  ADD COLUMN change_cents bigint DEFAULT 0 NOT NULL;
ALTER TABLE public.pos_sale_items
  ADD COLUMN unit_price_cents bigint,
  ADD COLUMN discount_cents bigint;
ALTER TABLE public.pos_sale_payments ADD COLUMN amount_cents bigint;
ALTER TABLE public.pos_finance_ledger_entries ADD COLUMN amount_cents bigint;

UPDATE public.pos_cash_movements AS movement SET amount_cents = (movement.amount * 100)::bigint;
UPDATE public.pos_sales AS sale
   SET discount_cents = (sale.discount * 100)::bigint,
       subtotal_cents = (sale.subtotal * 100)::bigint,
       total_cents = (sale.total * 100)::bigint;
UPDATE public.pos_sale_items AS item
   SET unit_price_cents = (item.unit_price * 100)::bigint,
       discount_cents = (item.discount * 100)::bigint;
UPDATE public.pos_sale_payments AS payment SET amount_cents = (payment.amount * 100)::bigint;
UPDATE public.pos_finance_ledger_entries AS entry SET amount_cents = (entry.amount * 100)::bigint;

ALTER TABLE public.pos_cash_movements ALTER COLUMN amount_cents SET NOT NULL;
ALTER TABLE public.pos_cash_movements ADD CONSTRAINT pos_cash_movements_amount_cents_check CHECK ((amount_cents > 0));
ALTER TABLE public.pos_sales ALTER COLUMN discount_cents SET NOT NULL;
ALTER TABLE public.pos_sales ALTER COLUMN subtotal_cents SET NOT NULL;
ALTER TABLE public.pos_sales ALTER COLUMN total_cents SET NOT NULL;
ALTER TABLE public.pos_sales ADD CONSTRAINT pos_sales_discount_cents_check CHECK ((discount_cents >= 0));
ALTER TABLE public.pos_sales ADD CONSTRAINT pos_sales_subtotal_cents_check CHECK ((subtotal_cents >= 0));
ALTER TABLE public.pos_sales ADD CONSTRAINT pos_sales_total_cents_check CHECK ((total_cents >= 0));
ALTER TABLE public.pos_sales ADD CONSTRAINT pos_sales_change_cents_check CHECK ((change_cents >= 0));
ALTER TABLE public.pos_sale_items ALTER COLUMN unit_price_cents SET NOT NULL;
ALTER TABLE public.pos_sale_items ALTER COLUMN discount_cents SET NOT NULL;
ALTER TABLE public.pos_sale_items ADD CONSTRAINT pos_sale_items_unit_price_cents_check CHECK ((unit_price_cents >= 0));
ALTER TABLE public.pos_sale_items ADD CONSTRAINT pos_sale_items_discount_cents_check CHECK ((discount_cents >= 0));
ALTER TABLE public.pos_sale_items ALTER COLUMN discount DROP DEFAULT;
ALTER TABLE public.pos_sale_payments ALTER COLUMN amount_cents SET NOT NULL;
ALTER TABLE public.pos_sale_payments ADD CONSTRAINT pos_sale_payments_amount_cents_check CHECK ((amount_cents > 0));
ALTER TABLE public.pos_finance_ledger_entries ALTER COLUMN amount_cents SET NOT NULL;
ALTER TABLE public.pos_finance_ledger_entries ADD CONSTRAINT pos_finance_ledger_entries_amount_cents_check CHECK ((amount_cents <> 0));

-- 4. Troco inferido das vendas antigas (ADR-0008 §2.3, FIX-F5-O1): min(max(0, Σ pagamentos − total), Σ dinheiro
--    recebido). Troco só sai do dinheiro: o excesso pago em Pix ou cartão não vira troco; a venda em que esse teto cortou
--    entra no relatório como "troco inferido limitado". Vale para toda venda, cancelada também (o troco foi devolvido no
--    momento da venda; o cancelamento é outro fato).
UPDATE public.pos_sales AS sale
   SET change_cents = LEAST(paid.paid_cents - sale.total_cents, paid.cash_cents)
  FROM (SELECT payment.sale_id, pg_catalog.sum(payment.amount_cents)::bigint AS paid_cents,
               COALESCE(pg_catalog.sum(payment.amount_cents) FILTER (WHERE payment.method = 'dinheiro'), 0)::bigint AS cash_cents
          FROM public.pos_sale_payments AS payment
         GROUP BY payment.sale_id) AS paid
 WHERE paid.sale_id = sale.id
   AND paid.cash_cents > 0
   AND paid.paid_cents > sale.total_cents;

-- Vendas em que o teto cortou (excesso > dinheiro recebido): vão para os avisos do relatório (item 9). Tabela temporária
-- desta transação, apagada logo depois do relatório.
CREATE TEMPORARY TABLE pg_temp.f5d1_limited_change ON COMMIT DROP AS
SELECT sale.tenant_id, sale.company_id, sale.id::text AS sale_id, paid.paid_cents - sale.total_cents AS excess_cents, paid.cash_cents,
       sale.change_cents
  FROM public.pos_sales AS sale
  JOIN (SELECT payment.sale_id, pg_catalog.sum(payment.amount_cents)::bigint AS paid_cents,
               COALESCE(pg_catalog.sum(payment.amount_cents) FILTER (WHERE payment.method = 'dinheiro'), 0)::bigint AS cash_cents
          FROM public.pos_sale_payments AS payment
         GROUP BY payment.sale_id) AS paid ON paid.sale_id = sale.id
 WHERE paid.cash_cents > 0
   AND paid.paid_cents - sale.total_cents > paid.cash_cents;

-- 5. Convivência reais ↔ centavos até a L1 -----------------------------------------------------------------------------
-- Argumentos: as colunas em reais (a nova é <coluna>_cents); 'coluna=valor' = padrão quando nenhuma das duas vem.
-- INSERT: só a antiga → calcula a nova; só a nova → calcula a antiga; as duas → precisam bater.
-- UPDATE: "escrita" = valor diferente do OLD; mesma regra.
CREATE FUNCTION dz23_private.f5_pos_money_columns_sync() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $sync$
DECLARE
  v_new jsonb := pg_catalog.to_jsonb(NEW);
  v_old jsonb;
  v_patch jsonb := '{}'::jsonb;
  v_argument text;
  v_column text;
  v_cents_column text;
  v_default numeric;
  v_reais numeric;
  v_cents numeric;
  v_reais_written boolean;
  v_cents_written boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_old := pg_catalog.to_jsonb(OLD);
  END IF;
  FOREACH v_argument IN ARRAY TG_ARGV LOOP
    v_column := pg_catalog.split_part(v_argument, '=', 1);
    v_default := NULLIF(pg_catalog.split_part(v_argument, '=', 2), '')::numeric;
    v_cents_column := v_column || '_cents';
    v_reais := (v_new ->> v_column)::numeric;
    v_cents := (v_new ->> v_cents_column)::numeric;
    IF TG_OP = 'INSERT' THEN
      IF v_reais IS NULL AND v_cents IS NULL AND v_default IS NOT NULL THEN
        v_reais := v_default;
        v_patch := v_patch || pg_catalog.jsonb_build_object(v_column, v_default);
      END IF;
      v_reais_written := v_reais IS NOT NULL;
      v_cents_written := v_cents IS NOT NULL;
    ELSE
      v_reais_written := v_reais IS DISTINCT FROM (v_old ->> v_column)::numeric;
      v_cents_written := v_cents IS DISTINCT FROM (v_old ->> v_cents_column)::numeric;
    END IF;

    IF v_reais_written AND v_cents_written THEN
      IF (v_reais * 100) IS DISTINCT FROM v_cents THEN
        RAISE EXCEPTION 'POS_MONEY_COLUMNS_DIVERGENT' USING ERRCODE = '23514', HINT = 'DZ23_POS_MONEY_COLUMNS_DIVERGENT',
          DETAIL = pg_catalog.format('%s.%s: %s reais e %s centavos não são o mesmo valor. Grave só uma das colunas (a outra é calculada).',
                                     TG_TABLE_NAME, v_column, COALESCE(v_reais::text, 'vazio'), COALESCE(v_cents::text, 'vazio'));
      END IF;
    ELSIF v_reais_written THEN
      IF v_reais IS NOT NULL AND v_reais * 100 <> pg_catalog.trunc(v_reais * 100) THEN
        RAISE EXCEPTION 'POS_MONEY_FRACTION_OF_CENT' USING ERRCODE = '22003', HINT = 'DZ23_POS_MONEY_FRACTION_OF_CENT',
          DETAIL = pg_catalog.format('%s.%s: %s tem fração de centavo.', TG_TABLE_NAME, v_column, v_reais::text);
      END IF;
      v_patch := v_patch || pg_catalog.jsonb_build_object(v_cents_column, (v_reais * 100)::bigint);
    ELSIF v_cents_written THEN
      v_patch := v_patch || pg_catalog.jsonb_build_object(v_column, (v_cents / 100)::numeric(12, 2));
    END IF;
  END LOOP;
  IF v_patch <> '{}'::jsonb THEN
    NEW := pg_catalog.jsonb_populate_record(NEW, v_patch);
  END IF;
  RETURN NEW;
END;
$sync$;
ALTER FUNCTION dz23_private.f5_pos_money_columns_sync() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_money_columns_sync() FROM PUBLIC;

CREATE TRIGGER trg_pos_cash_registers_money_sync BEFORE INSERT OR UPDATE ON public.pos_cash_registers
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('initial_amount', 'expected_amount', 'informed_amount', 'difference');
CREATE TRIGGER trg_pos_cash_movements_money_sync BEFORE INSERT OR UPDATE ON public.pos_cash_movements
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('amount');
CREATE TRIGGER trg_pos_sales_money_sync BEFORE INSERT OR UPDATE ON public.pos_sales
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('discount', 'subtotal', 'total');
CREATE TRIGGER trg_pos_sale_items_money_sync BEFORE INSERT OR UPDATE ON public.pos_sale_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('unit_price', 'discount=0');
CREATE TRIGGER trg_pos_sale_payments_money_sync BEFORE INSERT OR UPDATE ON public.pos_sale_payments
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('amount');
CREATE TRIGGER trg_pos_finance_ledger_entries_money_sync BEFORE INSERT OR UPDATE ON public.pos_finance_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('amount');

-- 6. Terminal do turno: o caminho antigo (sem terminal) ganha o "Caixa 1" da unidade; terminal sempre da unidade do turno.
-- SECURITY INVOKER: roda com o papel de quem grava o turno (dz23_app, RLS da empresa e da unidade da sessão).
CREATE FUNCTION dz23_private.f5_pos_register_terminal() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $terminal$
DECLARE
  v_terminal_id uuid;
  v_terminal_unit uuid;
  v_terminal_active boolean;
  v_unit_code text;
  v_establishment_id uuid;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.terminal_id IS NULL THEN
    SELECT terminal.id INTO v_terminal_id
      FROM public.pos_terminals AS terminal
     WHERE terminal.tenant_id = NEW.tenant_id AND terminal.company_id = NEW.company_id AND terminal.is_legacy_default
       AND terminal.business_unit_id IS NOT DISTINCT FROM NEW.business_unit_id;
    IF v_terminal_id IS NULL THEN
      IF NEW.business_unit_id IS NOT NULL THEN
        SELECT unit.code INTO v_unit_code
          FROM public.business_units AS unit
         WHERE unit.tenant_id = NEW.tenant_id AND unit.company_id = NEW.company_id AND unit.id = NEW.business_unit_id;
        IF v_unit_code IS NULL THEN
          -- Unidade invisível (outra empresa, fora da sessão) ou inexistente: recusa como a RLS recusaria (falha fechada, 42501).
          RAISE EXCEPTION 'POS_TERMINAL_BUSINESS_UNIT_NOT_FOUND' USING ERRCODE = '42501', HINT = 'DZ23_POS_TERMINAL_BUSINESS_UNIT_NOT_FOUND',
            DETAIL = 'A unidade de negócio do turno não existe nesta empresa ou está fora do seu acesso.';
        END IF;
      END IF;
      SELECT establishment.id INTO v_establishment_id
        FROM public.company_establishments AS establishment
       WHERE establishment.tenant_id = NEW.tenant_id AND establishment.company_id = NEW.company_id AND establishment.is_head_office;
      INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, establishment_id, name, code, is_legacy_default, created_by, updated_by)
      VALUES (pg_catalog.md5('dz23:f5:pos-terminal-caixa-1:v1|' || NEW.tenant_id || '|' || NEW.company_id || '|' || COALESCE(NEW.business_unit_id::text, ''))::uuid,
              NEW.tenant_id, NEW.company_id, NEW.business_unit_id, v_establishment_id, 'Caixa 1',
              CASE WHEN NEW.business_unit_id IS NULL THEN 'CAIXA-1' ELSE 'CAIXA-1-' || v_unit_code END,
              true, 'system:pdv-caixa-1', 'system:pdv-caixa-1')
      -- Alvo: o id determinístico (a chave primária é o primeiro índice conferido; a corrida com outra transação que
      -- cria o mesmo "Caixa 1" cai aqui e é resolvida pela nova leitura abaixo).
      ON CONFLICT (id) DO NOTHING;
      -- Nova leitura (outro instante): vê o "Caixa 1" que uma transação concorrente acabou de criar.
      SELECT terminal.id INTO v_terminal_id
        FROM public.pos_terminals AS terminal
       WHERE terminal.tenant_id = NEW.tenant_id AND terminal.company_id = NEW.company_id AND terminal.is_legacy_default
         AND terminal.business_unit_id IS NOT DISTINCT FROM NEW.business_unit_id;
      IF v_terminal_id IS NULL THEN
        RAISE EXCEPTION 'POS_DEFAULT_TERMINAL_UNAVAILABLE' USING ERRCODE = '23505', HINT = 'DZ23_POS_DEFAULT_TERMINAL_UNAVAILABLE',
          DETAIL = 'Não foi possível usar o Caixa 1 desta unidade. Abra o turno escolhendo um terminal.';
      END IF;
    END IF;
    NEW.terminal_id := v_terminal_id;
  END IF;

  IF NEW.terminal_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id) THEN
    SELECT terminal.business_unit_id, terminal.active INTO v_terminal_unit, v_terminal_active
      FROM public.pos_terminals AS terminal
     WHERE terminal.tenant_id = NEW.tenant_id AND terminal.company_id = NEW.company_id AND terminal.id = NEW.terminal_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'POS_TERMINAL_NOT_FOUND' USING ERRCODE = '42501', HINT = 'DZ23_POS_TERMINAL_NOT_FOUND',
        DETAIL = 'O terminal do turno não existe nesta empresa (ou é de uma unidade fora do seu acesso).';
    END IF;
    -- FIX-F5-O1: turno não abre (nem muda) para terminal desativado — nem pelo "Caixa 1" do caminho antigo. Reativar o
    -- terminal é com quem tem pos.approve (PATCH do terminal); aqui só se recusa, com o motivo.
    IF NOT v_terminal_active THEN
      RAISE EXCEPTION 'POS_TERMINAL_INACTIVE' USING ERRCODE = '23514', HINT = 'DZ23_POS_TERMINAL_INACTIVE',
        DETAIL = 'O terminal está desativado. Peça a quem configura o PDV para reativá-lo ou abra o turno em outro terminal.';
    END IF;
    IF v_terminal_unit IS DISTINCT FROM NEW.business_unit_id THEN
      RAISE EXCEPTION 'POS_TERMINAL_BUSINESS_UNIT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_POS_TERMINAL_BUSINESS_UNIT_MISMATCH',
        DETAIL = 'O turno precisa ser da mesma unidade de negócio do terminal.';
    END IF;
  END IF;
  RETURN NEW;
END;
$terminal$;
ALTER FUNCTION dz23_private.f5_pos_register_terminal() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_register_terminal() FROM PUBLIC;

CREATE TRIGGER trg_pos_cash_registers_terminal BEFORE INSERT OR UPDATE OF terminal_id, business_unit_id ON public.pos_cash_registers
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_register_terminal();

-- 7. Configurações do PDV (uma linha por empresa) ---------------------------------------------------------------------
CREATE TABLE public.pos_settings (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    offline_sales_enabled boolean DEFAULT false NOT NULL,
    blind_closing boolean DEFAULT false NOT NULL,
    scale_label_format text,
    card_fee_ppm jsonb,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT pos_settings_pkey PRIMARY KEY (id),
    CONSTRAINT pos_settings_company_key UNIQUE (tenant_id, company_id),
    CONSTRAINT pos_settings_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT pos_settings_scale_label_format_check CHECK ((scale_label_format IS NULL) OR (pg_catalog.btrim(scale_label_format) <> '' AND pg_catalog.char_length(scale_label_format) <= 60)),
    CONSTRAINT pos_settings_card_fee_ppm_check CHECK ((card_fee_ppm IS NULL) OR (pg_catalog.jsonb_typeof(card_fee_ppm) = 'object')),
    CONSTRAINT pos_settings_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))
);

COMMENT ON TABLE public.pos_settings IS
  'F5-D1 (ADR-0008 §2.2, §2.7): configurações do PDV por empresa. Venda offline nasce desligada (decisão 11, PEND-81); fechamento cego; etiqueta de balança (PEND-86); taxa contratada por bandeira/forma em partes por milhão (D5). Escrita só com pos.approve.';

CREATE FUNCTION dz23_private.f5_pos_settings_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'POS_SETTINGS_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_SETTINGS_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa e dados de criação das configurações do PDV não mudam.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f5_pos_settings_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_settings_guard() FROM PUBLIC;

CREATE TRIGGER trg_pos_settings_guard BEFORE UPDATE ON public.pos_settings FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_settings_guard();

ALTER TABLE public.pos_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_settings_app_select ON public.pos_settings FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_settings_app_insert ON public.pos_settings FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_settings_app_update ON public.pos_settings FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_settings_migrator ON public.pos_settings TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.pos_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.pos_settings FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.pos_settings TO dz23_app;
GRANT UPDATE (offline_sales_enabled, blind_closing, scale_label_format, card_fee_ppm, updated_by) ON TABLE public.pos_settings TO dz23_app;

-- 8. Eventos e fechamentos do turno (só-inserção) ----------------------------------------------------------------------
-- FIX-F5-O1: a FK do evento para o movimento de caixa é composta (inquilino, empresa, id), como as outras; a chave única
-- que ela exige no pos_cash_movements (tabela do PDV antigo) nasce aqui (o id já é único: não recusa linha existente).
ALTER TABLE public.pos_cash_movements ADD CONSTRAINT pos_cash_movements_tenant_company_id_key UNIQUE (tenant_id, company_id, id);

CREATE TABLE public.pos_shift_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    register_id uuid NOT NULL,
    event_type text NOT NULL,
    closing_seq integer,
    amount_cents bigint,
    cash_movement_id uuid,
    reason text,
    approved_by text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    idempotency_key text,
    request_fingerprint text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT pos_shift_events_pkey PRIMARY KEY (id),
    CONSTRAINT pos_shift_events_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT pos_shift_events_type_check CHECK ((event_type = ANY (ARRAY['aberto'::text, 'suprimento'::text, 'sangria'::text, 'fechamento_iniciado'::text,
      'fechamento_cancelado'::text, 'fechamento'::text, 'fechamento_forcado'::text, 'reabertura'::text, 'divergencia_aceita'::text, 'venda_apos_fechamento'::text]))),
    CONSTRAINT pos_shift_events_closing_seq_check CHECK ((closing_seq IS NULL) OR (closing_seq >= 1)),
    CONSTRAINT pos_shift_events_closing_seq_required_check CHECK ((event_type <> ALL (ARRAY['fechamento'::text, 'fechamento_forcado'::text, 'reabertura'::text,
      'divergencia_aceita'::text])) OR (closing_seq IS NOT NULL)),
    CONSTRAINT pos_shift_events_amount_check CHECK (((event_type = ANY (ARRAY['sangria'::text, 'suprimento'::text])) AND (amount_cents IS NOT NULL) AND (amount_cents > 0))
      OR ((event_type <> ALL (ARRAY['sangria'::text, 'suprimento'::text])) AND ((amount_cents IS NULL) OR (event_type = 'aberto'::text AND amount_cents >= 0)))),
    CONSTRAINT pos_shift_events_reason_check CHECK ((reason IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(reason)) BETWEEN 10 AND 500)),
    CONSTRAINT pos_shift_events_approval_check CHECK ((event_type <> ALL (ARRAY['reabertura'::text, 'fechamento_forcado'::text, 'divergencia_aceita'::text]))
      OR ((reason IS NOT NULL) AND (approved_by IS NOT NULL) AND (pg_catalog.btrim(approved_by) <> ''))),
    CONSTRAINT pos_shift_events_payload_check CHECK ((pg_catalog.jsonb_typeof(payload) = 'object')),
    CONSTRAINT pos_shift_events_idempotency_check CHECK (((idempotency_key IS NULL) AND (request_fingerprint IS NULL))
      OR ((pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128) AND (request_fingerprint ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT pos_shift_events_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT pos_shift_events_register_fkey FOREIGN KEY (tenant_id, company_id, register_id)
      REFERENCES public.pos_cash_registers (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT pos_shift_events_cash_movement_fkey FOREIGN KEY (tenant_id, company_id, cash_movement_id)
      REFERENCES public.pos_cash_movements (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.pos_shift_events IS
  'F5-D1 (ADR-0008 §2.4): histórico do turno, só-inserção. aberto, suprimento, sangria, fechamento_iniciado, fechamento_cancelado, fechamento (resumo por forma no payload), fechamento_forcado (aparelhos e pendências), reabertura (motivo, aprovador e o closing_seq que deixou de valer), divergencia_aceita, venda_apos_fechamento. idempotency_key + request_fingerprint: a mesma operação repetida devolve o mesmo evento.';

CREATE UNIQUE INDEX pos_shift_events_idempotency_key ON public.pos_shift_events USING btree (tenant_id, company_id, idempotency_key)
  WHERE (idempotency_key IS NOT NULL);
CREATE INDEX pos_shift_events_register_idx ON public.pos_shift_events USING btree (tenant_id, company_id, register_id, created_at, id);

CREATE TABLE public.pos_shift_closing_lines (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    register_id uuid NOT NULL,
    closing_seq integer NOT NULL,
    method text NOT NULL,
    expected_cents bigint NOT NULL,
    informed_cents bigint NOT NULL,
    difference_cents bigint NOT NULL,
    justification text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT pos_shift_closing_lines_pkey PRIMARY KEY (id),
    CONSTRAINT pos_shift_closing_lines_seq_method_key UNIQUE (tenant_id, company_id, register_id, closing_seq, method),
    CONSTRAINT pos_shift_closing_lines_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT pos_shift_closing_lines_closing_seq_check CHECK ((closing_seq >= 1)),
    CONSTRAINT pos_shift_closing_lines_method_check CHECK ((method = ANY (ARRAY['dinheiro'::text, 'pix'::text, 'debito'::text, 'credito'::text, 'vale'::text,
      'voucher'::text, 'fiado'::text, 'crediario'::text, 'link'::text]))),
    CONSTRAINT pos_shift_closing_lines_informed_check CHECK ((informed_cents >= 0)),
    CONSTRAINT pos_shift_closing_lines_difference_check CHECK ((difference_cents = (informed_cents - expected_cents))),
    CONSTRAINT pos_shift_closing_lines_justification_check CHECK ((justification IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(justification)) BETWEEN 10 AND 500)),
    CONSTRAINT pos_shift_closing_lines_justification_required_check CHECK ((difference_cents = 0) OR (justification IS NOT NULL)),
    CONSTRAINT pos_shift_closing_lines_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT pos_shift_closing_lines_register_fkey FOREIGN KEY (tenant_id, company_id, register_id)
      REFERENCES public.pos_cash_registers (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.pos_shift_closing_lines IS
  'F5-D1 (ADR-0008 §2.3, §2.4): fechamentos do turno por forma de pagamento, só-inserção, numerados por closing_seq (1, 2, 3… por turno). Reabrir não toca nestas linhas; fechar de novo grava closing_seq + 1. Diferença diferente de zero exige justificativa (10 a 500 caracteres).';

CREATE INDEX pos_shift_closing_lines_register_idx ON public.pos_shift_closing_lines USING btree (tenant_id, company_id, register_id, closing_seq, method, id);

-- A unidade do evento/linha é SEMPRE a do turno (quem grava não escolhe); turno invisível ou inexistente → recusa.
CREATE FUNCTION dz23_private.f5_pos_shift_child_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $scope$
DECLARE
  v_unit uuid;
BEGIN
  SELECT register.business_unit_id INTO v_unit
    FROM public.pos_cash_registers AS register
   WHERE register.tenant_id = NEW.tenant_id AND register.company_id = NEW.company_id AND register.id = NEW.register_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'POS_SHIFT_NOT_FOUND' USING ERRCODE = '42501', HINT = 'DZ23_POS_SHIFT_NOT_FOUND',
      DETAIL = 'O turno não existe nesta empresa (ou é de uma unidade fora do seu acesso).';
  END IF;
  NEW.business_unit_id := v_unit;
  RETURN NEW;
END;
$scope$;
ALTER FUNCTION dz23_private.f5_pos_shift_child_scope() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_shift_child_scope() FROM PUBLIC;

-- Só-inserção: recusa UPDATE e DELETE de qualquer papel, inclusive do dono da tabela.
CREATE FUNCTION dz23_private.f5_pos_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'POS_HISTORY_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_POS_HISTORY_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s é histórico do turno: só aceita inserção (nada é alterado nem apagado).', TG_TABLE_NAME);
END;
$reject$;
ALTER FUNCTION dz23_private.f5_pos_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_reject_mutation() FROM PUBLIC;

CREATE TRIGGER trg_pos_shift_events_scope BEFORE INSERT ON public.pos_shift_events
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_shift_child_scope();
CREATE TRIGGER trg_pos_shift_events_append_only BEFORE UPDATE OR DELETE ON public.pos_shift_events
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_reject_mutation();
CREATE TRIGGER trg_pos_shift_closing_lines_scope BEFORE INSERT ON public.pos_shift_closing_lines
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_shift_child_scope();
CREATE TRIGGER trg_pos_shift_closing_lines_append_only BEFORE UPDATE OR DELETE ON public.pos_shift_closing_lines
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_reject_mutation();

ALTER TABLE public.pos_shift_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_shift_events FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_shift_events_app_select ON public.pos_shift_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_shift_events_app_insert ON public.pos_shift_events FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_shift_events_migrator ON public.pos_shift_events TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.pos_shift_closing_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_shift_closing_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_shift_closing_lines_app_select ON public.pos_shift_closing_lines FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_shift_closing_lines_app_insert ON public.pos_shift_closing_lines FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_shift_closing_lines_migrator ON public.pos_shift_closing_lines TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.pos_shift_events FROM PUBLIC;
REVOKE ALL ON TABLE public.pos_shift_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.pos_shift_events TO dz23_app;
REVOKE ALL ON TABLE public.pos_shift_closing_lines FROM PUBLIC;
REVOKE ALL ON TABLE public.pos_shift_closing_lines FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.pos_shift_closing_lines TO dz23_app;

-- 9. Relatório da migração por empresa com PDV ------------------------------------------------------------------------
INSERT INTO public.legacy_migration_reports AS report (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings, created_by, updated_by)
SELECT company.tenant_id, company.company_id, '20261213000300',
       pg_catalog.jsonb_build_object(
         'terminaisCaixa1', (SELECT pg_catalog.count(*) FROM public.pos_terminals AS terminal
                              WHERE terminal.tenant_id = company.tenant_id AND terminal.company_id = company.company_id AND terminal.is_legacy_default),
         'turnosLigados', (SELECT pg_catalog.count(*) FROM public.pos_cash_registers AS register
                            WHERE register.tenant_id = company.tenant_id AND register.company_id = company.company_id AND register.terminal_id IS NOT NULL),
         'vendasConvertidas', (SELECT pg_catalog.count(*) FROM public.pos_sales AS sale
                                WHERE sale.tenant_id = company.tenant_id AND sale.company_id = company.company_id),
         'vendasComTrocoInferido', (SELECT pg_catalog.count(*) FROM public.pos_sales AS sale
                                     WHERE sale.tenant_id = company.tenant_id AND sale.company_id = company.company_id AND sale.change_cents > 0),
         'vendasComTrocoInferidoLimitado', (SELECT pg_catalog.count(*) FROM pg_temp.f5d1_limited_change AS limited
                                             WHERE limited.tenant_id = company.tenant_id AND limited.company_id = company.company_id),
         'movimentosConvertidos', (SELECT pg_catalog.count(*) FROM public.pos_cash_movements AS movement
                                    WHERE movement.tenant_id = company.tenant_id AND movement.company_id = company.company_id)),
       '[]'::jsonb, 0,
       -- FIX-F5-O1 (M2): cada venda em que o teto (dinheiro recebido) cortou o troco, com o excesso e o troco gravado.
       COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                          'tipo', 'troco inferido limitado', 'vendaId', limited.sale_id, 'excessoCents', limited.excess_cents,
                          'dinheiroCents', limited.cash_cents, 'trocoCents', limited.change_cents) ORDER BY limited.sale_id)
                   FROM pg_temp.f5d1_limited_change AS limited
                  WHERE limited.tenant_id = company.tenant_id AND limited.company_id = company.company_id), '[]'::jsonb),
       'system:migracao-f5-d1', 'system:migracao-f5-d1'
  FROM (SELECT DISTINCT register.tenant_id, register.company_id FROM public.pos_cash_registers AS register) AS company
 ORDER BY company.tenant_id, company.company_id
ON CONFLICT (tenant_id, company_id, migration) DO UPDATE
  SET counts = EXCLUDED.counts, warnings = EXCLUDED.warnings, updated_at = pg_catalog.now(), updated_by = EXCLUDED.updated_by;
DROP TABLE pg_temp.f5d1_limited_change;

-- RLS das tabelas antigas de volta ao que era.
ALTER TABLE public.pos_cash_registers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_cash_movements FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sales FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_items FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_payments FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_units FORCE ROW LEVEL SECURITY;

-- 10. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------
DO $f5d1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_role text;
  v_privilege text;
  v_column text;
  v_name text;
  v_function pg_catalog.regprocedure;
  v_trigger text[];
  v_bad bigint;
BEGIN
  -- RLS ligada e forçada em toda tabela tocada.
  FOREACH v_table IN ARRAY ARRAY['pos_terminals', 'pos_settings', 'pos_shift_events', 'pos_shift_closing_lines', 'pos_cash_registers',
    'pos_cash_movements', 'pos_sales', 'pos_sale_items', 'pos_sale_payments', 'pos_finance_ledger_entries', 'business_units'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_RLS_MISSING:%', v_table;
    END IF;
  END LOOP;
  -- Políticas das tabelas novas: exatamente as criadas aqui.
  FOREACH v_table IN ARRAY ARRAY['pos_terminals', 'pos_settings', 'pos_shift_events', 'pos_shift_closing_lines'] LOOP
    SELECT pg_catalog.count(*) INTO v_bad FROM pg_catalog.pg_policy AS p WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table);
    IF v_bad <> (CASE WHEN v_table IN ('pos_terminals', 'pos_settings') THEN 4 ELSE 3 END) THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_POLICY_MISSING:%:%', v_table, v_bad;
    END IF;
  END LOOP;
  -- Privilégios: sem DELETE para ninguém da aplicação; histórico sem UPDATE; outros papéis sem nada.
  FOREACH v_table IN ARRAY ARRAY['pos_terminals', 'pos_settings', 'pos_shift_events', 'pos_shift_closing_lines'] LOOP
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      -- Um privilégio por chamada (lista separada por vírgula responde "algum deles", FIX-O9).
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_PDV_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_PDV_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_PRIVILEGE:dz23_app:%:acesso-minimo', v_table;
    END IF;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.pos_shift_events', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.pos_shift_closing_lines', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_PRIVILEGE:dz23_app:historico-com-update';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'business_unit_id', 'code', 'is_legacy_default', 'create_request_sha256', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.pos_terminals', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_PRIVILEGE:dz23_app:pos_terminals.%', v_column;
    END IF;
  END LOOP;

  -- Gatilhos ligados.
  FOREACH v_trigger SLICE 1 IN ARRAY ARRAY[
    ARRAY['pos_terminals', 'trg_pos_terminals_guard'], ARRAY['pos_settings', 'trg_pos_settings_guard'],
    ARRAY['pos_cash_registers', 'trg_pos_cash_registers_terminal'], ARRAY['pos_cash_registers', 'trg_pos_cash_registers_money_sync'],
    ARRAY['pos_cash_movements', 'trg_pos_cash_movements_money_sync'], ARRAY['pos_sales', 'trg_pos_sales_money_sync'],
    ARRAY['pos_sale_items', 'trg_pos_sale_items_money_sync'], ARRAY['pos_sale_payments', 'trg_pos_sale_payments_money_sync'],
    ARRAY['pos_finance_ledger_entries', 'trg_pos_finance_ledger_entries_money_sync'],
    ARRAY['pos_shift_events', 'trg_pos_shift_events_scope'], ARRAY['pos_shift_events', 'trg_pos_shift_events_append_only'],
    ARRAY['pos_shift_closing_lines', 'trg_pos_shift_closing_lines_scope'], ARRAY['pos_shift_closing_lines', 'trg_pos_shift_closing_lines_append_only']] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = pg_catalog.to_regclass('public.' || v_trigger[1]) AND t.tgname = v_trigger[2]
                      AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_TRIGGER_MISSING:%', v_trigger[2];
    END IF;
  END LOOP;

  -- Funções: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f5_pos_terminals_guard()', 'dz23_private.f5_pos_settings_guard()', 'dz23_private.f5_pos_money_columns_sync()',
    'dz23_private.f5_pos_register_terminal()', 'dz23_private.f5_pos_shift_child_scope()', 'dz23_private.f5_pos_reject_mutation()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  -- Índices: o novo por terminal existe; os dois antigos saíram.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'uq_pos_cash_registers_one_open_per_terminal')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public'
                 AND indexname IN ('uq_pos_cash_registers_one_open_per_unit', 'uq_pos_cash_registers_one_open_per_company_legacy')) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_INDEX_MISMATCH';
  END IF;

  -- Dados: todo turno com terminal da mesma unidade; centavos = reais × 100 em toda linha.
  SELECT pg_catalog.count(*) INTO v_bad
    FROM public.pos_cash_registers AS register
    LEFT JOIN public.pos_terminals AS terminal
      ON terminal.tenant_id = register.tenant_id AND terminal.company_id = register.company_id AND terminal.id = register.terminal_id
   WHERE terminal.id IS NULL OR terminal.business_unit_id IS DISTINCT FROM register.business_unit_id;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_TERMINAL_BACKFILL_INCOMPLETE:%', v_bad;
  END IF;
  SELECT (SELECT pg_catalog.count(*) FROM public.pos_cash_registers AS r
           WHERE r.initial_amount * 100 IS DISTINCT FROM r.initial_amount_cents OR r.expected_amount * 100 IS DISTINCT FROM r.expected_amount_cents
              OR r.informed_amount * 100 IS DISTINCT FROM r.informed_amount_cents OR r.difference * 100 IS DISTINCT FROM r.difference_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_cash_movements AS m WHERE m.amount * 100 IS DISTINCT FROM m.amount_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_sales AS s
           WHERE s.discount * 100 IS DISTINCT FROM s.discount_cents OR s.subtotal * 100 IS DISTINCT FROM s.subtotal_cents OR s.total * 100 IS DISTINCT FROM s.total_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_sale_items AS i
           WHERE i.unit_price * 100 IS DISTINCT FROM i.unit_price_cents OR i.discount * 100 IS DISTINCT FROM i.discount_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_sale_payments AS p WHERE p.amount * 100 IS DISTINCT FROM p.amount_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_finance_ledger_entries AS e WHERE e.amount * 100 IS DISTINCT FROM e.amount_cents)
    INTO v_bad;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_CENTS_BACKFILL_MISMATCH:%', v_bad;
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
    RAISE EXCEPTION 'DZ23_F5_PDV_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5d1_check$;

SET LOCAL search_path TO DEFAULT;
