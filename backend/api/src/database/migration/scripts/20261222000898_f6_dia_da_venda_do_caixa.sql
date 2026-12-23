-- FIX-F6-RISCO (R-F6-54, item 2): o dia da venda do caixa fica gravado na venda. Migração para a frente; roda na transação do motor,
-- como dz23_migrator.
--
-- Por quê: o dia era calculado na leitura, com o fuso que a empresa tem AGORA. Trocar o fuso mudava o dia das vendas coladas à
-- meia-noite, e um mês já fechado mudava de valor. sold_at não serve: é um instante, e só existe na venda feita sem internet.
--
-- O que muda:
-- 1. public.pos_sales.business_date (date, NOT NULL): o dia no fuso da empresa quando a venda entra. Quem grava é o banco (gatilho),
--    em toda inserção, na mesma transação. O dia segue created_at também na venda feita sem internet: é o dia em que o dinheiro, o
--    estoque e o espelho em Vendas dela entram; sold_at continua guardando a hora em que ela foi feita.
-- 2. O dia gravado não muda (o gatilho recusa). Relatórios, resumo, construtor, conferência e espelho leem esta coluna.
-- 3. Índice por empresa e dia, para os filtros de período.
--
-- Vendas antigas: recebem o dia no fuso VIGENTE da empresa. LIMITE: se a empresa já tinha trocado de fuso antes desta migração, o dia
-- das vendas de antes da troca é o do fuso de agora (o fuso antigo não está guardado); daqui em diante não muda mais.
--
-- lock_timeout curto: falha rápido em vez de parar o caixa. Reversão manual: scripts/down/20261222000898_f6_dia_da_venda_do_caixa.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6dvc_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = pg_catalog.to_regclass('public.pos_sales') AND attname = 'sold_at' AND NOT attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = pg_catalog.to_regclass('public.companies') AND attname = 'timezone' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_DEPENDENCY_MISSING:%', 'pos_sales.sold_at (20261213001000) e companies.timezone'
      USING HINT = 'Aplique as migrações anteriores.';
  END IF;
END
$f6dvc_role$;

-- Nenhuma venda entra entre o preenchimento e o gatilho.
LOCK TABLE public.pos_sales IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.pos_sales ADD COLUMN business_date date;

UPDATE public.pos_sales AS sale
   SET business_date = (sale.created_at AT TIME ZONE COALESCE((SELECT company.timezone FROM public.companies AS company
     WHERE company.tenant_id = sale.tenant_id AND company.id::text = sale.company_id), 'America/Sao_Paulo'))::date;

ALTER TABLE public.pos_sales ALTER COLUMN business_date SET NOT NULL;
COMMENT ON COLUMN public.pos_sales.business_date IS
  'FIX-F6-RISCO: dia da venda no fuso da empresa quando ela entrou (created_at). Gravado pelo banco e imutável: trocar o fuso não muda dia fechado. Venda anterior à 20261222000898: dia no fuso vigente na migração.';

CREATE FUNCTION dz23_private.pos_sales_business_date() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.business_date := (NEW.created_at AT TIME ZONE COALESCE((SELECT company.timezone FROM public.companies AS company
      WHERE company.tenant_id = NEW.tenant_id AND company.id::text = NEW.company_id), 'America/Sao_Paulo'))::date;
    RETURN NEW;
  END IF;
  IF NEW.business_date IS DISTINCT FROM OLD.business_date THEN
    RAISE EXCEPTION 'POS_SALE_BUSINESS_DATE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_SALE_BUSINESS_DATE_IMMUTABLE',
      DETAIL = 'O dia da venda do caixa é gravado quando ela entra e não muda.';
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.pos_sales_business_date() FROM PUBLIC;

CREATE TRIGGER trg_pos_sales_business_date BEFORE INSERT OR UPDATE OF business_date ON public.pos_sales
  FOR EACH ROW EXECUTE FUNCTION dz23_private.pos_sales_business_date();

CREATE INDEX idx_pos_sales_scope_business_date ON public.pos_sales USING btree (tenant_id, company_id, business_date) WHERE (deleted_at IS NULL);

-- Conferência final (falha fechada).
DO $f6dvc_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.pos_sales'::pg_catalog.regclass AND attname = 'business_date' AND attnotnull AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_CHECK:coluna';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.pos_sales'::pg_catalog.regclass AND tgname = 'trg_pos_sales_business_date' AND tgenabled <> 'D') THEN
    RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_CHECK:gatilho';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
      WHERE n.nspname = 'dz23_private' AND p.proname = 'pos_sales_business_date' AND NOT p.prosecdef
        AND 'search_path=pg_catalog' = ANY (COALESCE(p.proconfig, ARRAY[]::text[])) AND NOT pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')) THEN
    RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_CHECK:funcao';
  END IF;
END
$f6dvc_check$;

SET LOCAL search_path TO DEFAULT;
