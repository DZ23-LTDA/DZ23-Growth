-- F3-C2: comissões e PDV lançam no razão. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Só acrescenta (2 colunas, 2 FKs compostas, 1 CHECK, 2 funções de guarda, 3 gatilhos e
-- 2 índices); não apaga dado nem muda linha existente.
--
--   - commission_payouts.fin_installment_id: a parcela do razão do título a pagar da comissão
--     (LedgerCommissionPayables). O pagamento continua gravando payable_record_id (contrato da F2);
--     quando esse id é uma parcela da MESMA empresa, o gatilho preenche fin_installment_id com ele e
--     confere que a parcela é do título da comissão (origin 'comissao', origin_ref = id do pagamento).
--     Pagamento antigo (título em workspace_records) fica com fin_installment_id nulo até a C3.
--   - pos_finance_ledger_entries.fin_installment_id: a parcela do razão de cada forma de pagamento da
--     venda do PDV (PosFinanceLedgerService). Linha 'pos_sale' tem de apontar para um dos dois — o título
--     antigo (workspace_record_id) ou a parcela (fin_installment_id); o gatilho confere que a parcela é
--     de um título do PDV desta venda (origin 'pdv', origin_ref = '<venda>:<índice>').
--
-- Proteções:
--   1. FK COMPOSTAS (tenant_id, company_id, fin_installment_id) → fin_installments(tenant_id, company_id, id):
--      vínculo só com parcela da mesma empresa (o RLS das duas tabelas continua o da F2, forçado).
--   2. Vínculo imutável: fin_installment_id não muda depois de gravado (nem pelo app, que tem UPDATE na
--      tabela do PDV); só dz23_migrator (C3 liga o legado migrado). Em commission_payouts o app nem tem
--      UPDATE na coluna (privilégio da F2 só em status/updated_*).
--   3. commission_payouts: CHECK (fin_installment_id IS NULL OR fin_installment_id = payable_record_id) e
--      "pelo menos um dos dois ids" (num_nonnulls >= 1).
--   4. Guardas SECURITY INVOKER (leem a parcela pelo RLS de quem grava), dono dz23_migrator, search_path
--      fixo, sem EXECUTE para PUBLIC nem para o app.
-- Bloco final (falha fechada): colunas, FKs, CHECKs, gatilhos, funções (dono, search_path, ACL), RLS
-- forçado nas duas tabelas e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: ALTER TABLE e as FKs pegam trava curta (a FK pede SHARE ROW EXCLUSIVE em
-- fin_installments); com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203000900_f3_comissao_pdv_razao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_installments') IS NULL
     OR pg_catalog.to_regclass('public.commission_payouts') IS NULL
     OR pg_catalog.to_regclass('public.pos_finance_ledger_entries') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_DEPENDENCY_MISSING:%', 'fin_installments, commission_payouts, pos_finance_ledger_entries'
      USING HINT = 'As migrações até a 20261203000300 precisam estar aplicadas.';
  END IF;
END
$f3c2_role$;

-- 1. Colunas, FKs compostas e CHECKs ---------------------------------------------------------------

ALTER TABLE public.commission_payouts ADD COLUMN fin_installment_id uuid;
ALTER TABLE public.commission_payouts
  ADD CONSTRAINT commission_payouts_fin_installment_fkey FOREIGN KEY (tenant_id, company_id, fin_installment_id)
    REFERENCES public.fin_installments(tenant_id, company_id, id);
ALTER TABLE public.commission_payouts
  ADD CONSTRAINT commission_payouts_payable_ref_check CHECK (
    pg_catalog.num_nonnulls(payable_record_id, fin_installment_id) >= 1
    AND (fin_installment_id IS NULL OR fin_installment_id = payable_record_id)
  );
CREATE UNIQUE INDEX commission_payouts_fin_installment_key ON public.commission_payouts USING btree (tenant_id, company_id, fin_installment_id)
  WHERE (fin_installment_id IS NOT NULL);

ALTER TABLE public.pos_finance_ledger_entries ADD COLUMN fin_installment_id uuid;
ALTER TABLE public.pos_finance_ledger_entries
  ADD CONSTRAINT pos_finance_ledger_entries_fin_installment_fkey FOREIGN KEY (tenant_id, company_id, fin_installment_id)
    REFERENCES public.fin_installments(tenant_id, company_id, id);
ALTER TABLE public.pos_finance_ledger_entries
  ADD CONSTRAINT pos_finance_ledger_entries_title_ref_check CHECK (
    movement_type <> 'pos_sale' OR pg_catalog.num_nonnulls(workspace_record_id, fin_installment_id) >= 1
  );
CREATE INDEX pos_finance_ledger_entries_fin_installment_idx ON public.pos_finance_ledger_entries USING btree (tenant_id, company_id, fin_installment_id)
  WHERE (fin_installment_id IS NOT NULL);

-- 2. Guarda do pagamento de comissão ----------------------------------------------------------------

CREATE FUNCTION dz23_private.f3_commission_payout_installment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_origin text;
  v_origin_ref text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.fin_installment_id IS DISTINCT FROM OLD.fin_installment_id AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'COMMISSION_PAYOUT_INSTALLMENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_COMMISSION_PAYOUT_INSTALLMENT_IMMUTABLE',
        DETAIL = 'O título do pagamento de comissão não troca de parcela.';
    END IF;
    IF NEW.fin_installment_id IS NULL OR NEW.fin_installment_id IS NOT DISTINCT FROM OLD.fin_installment_id THEN
      RETURN NEW;
    END IF;
  END IF;

  -- payable_record_id que é parcela desta empresa → liga fin_installment_id a ela.
  -- (PERFORM + FOUND, sem "IF EXISTS (SELECT 1 FROM tabela)": a guarda da F0 reserva esse formato para
  -- travas de migração com LOCK; aqui é consulta do gatilho, em tempo de execução.)
  IF NEW.fin_installment_id IS NULL AND NEW.payable_record_id IS NOT NULL THEN
    PERFORM 1 FROM public.fin_installments AS i
     WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.payable_record_id;
    IF FOUND THEN
      NEW.fin_installment_id := NEW.payable_record_id;
    END IF;
  END IF;
  IF NEW.fin_installment_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT d.origin, d.origin_ref INTO v_origin, v_origin_ref
    FROM public.fin_installments AS i
    JOIN public.fin_documents AS d
      ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.fin_installment_id;
  IF v_origin IS DISTINCT FROM 'comissao' OR v_origin_ref IS DISTINCT FROM NEW.id::text THEN
    RAISE EXCEPTION 'COMMISSION_PAYOUT_INSTALLMENT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_COMMISSION_PAYOUT_INSTALLMENT_MISMATCH',
      DETAIL = 'A parcela ligada ao pagamento de comissão tem de ser do título deste pagamento (origem comissão).';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_commission_payout_installment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_commission_payout_installment_guard() FROM PUBLIC;

CREATE TRIGGER trg_commission_payouts_installment_guard BEFORE INSERT OR UPDATE OF fin_installment_id ON public.commission_payouts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f3_commission_payout_installment_guard();

-- 3. Guarda do efeito do PDV -------------------------------------------------------------------------

CREATE FUNCTION dz23_private.f3_pos_finance_entry_installment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_origin text;
  v_origin_ref text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.fin_installment_id IS DISTINCT FROM OLD.fin_installment_id OR NEW.workspace_record_id IS DISTINCT FROM OLD.workspace_record_id)
       AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'POS_FINANCE_ENTRY_TITLE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_FINANCE_ENTRY_TITLE_IMMUTABLE',
        DETAIL = 'O efeito do PDV não troca de título nem de parcela.';
    END IF;
    IF NEW.fin_installment_id IS NULL OR NEW.fin_installment_id IS NOT DISTINCT FROM OLD.fin_installment_id THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.fin_installment_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT d.origin, d.origin_ref INTO v_origin, v_origin_ref
    FROM public.fin_installments AS i
    JOIN public.fin_documents AS d
      ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.fin_installment_id;
  IF v_origin IS DISTINCT FROM 'pdv'
     OR v_origin_ref IS DISTINCT FROM (NEW.sale_id::text || ':' || NEW.payment_index::text) THEN
    RAISE EXCEPTION 'POS_FINANCE_ENTRY_INSTALLMENT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_POS_FINANCE_ENTRY_INSTALLMENT_MISMATCH',
      DETAIL = 'A parcela do efeito do PDV tem de ser do título desta venda e desta forma de pagamento (origem PDV).';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f3_pos_finance_entry_installment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_pos_finance_entry_installment_guard() FROM PUBLIC;

CREATE TRIGGER trg_pos_finance_entries_installment_guard BEFORE INSERT OR UPDATE ON public.pos_finance_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f3_pos_finance_entry_installment_guard();

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3c2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_name text;
  v_function regprocedure;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['commission_payouts', 'pos_finance_ledger_entries'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_RLS_MISSING:%', v_table;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute AS a
       WHERE a.attrelid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass AND a.attname = 'fin_installment_id'
         AND NOT a.attisdropped AND NOT a.attnotnull AND a.atttypid = 'uuid'::pg_catalog.regtype) THEN
      RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_COLUMN_MISSING:%', v_table;
    END IF;
  END LOOP;

  FOREACH v_name IN ARRAY ARRAY['commission_payouts_fin_installment_fkey', 'commission_payouts_payable_ref_check',
                                'pos_finance_ledger_entries_fin_installment_fkey', 'pos_finance_ledger_entries_title_ref_check'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS con WHERE con.conname = v_name AND con.convalidated
                     AND con.conrelid IN ('public.commission_payouts'::pg_catalog.regclass, 'public.pos_finance_ledger_entries'::pg_catalog.regclass)) THEN
      RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_CONSTRAINT_MISSING:%', v_name;
    END IF;
  END LOOP;
  -- As FKs são compostas pela empresa (3 colunas) e apontam para fin_installments.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS con
              WHERE con.conname IN ('commission_payouts_fin_installment_fkey', 'pos_finance_ledger_entries_fin_installment_fkey')
                AND (con.contype <> 'f' OR pg_catalog.cardinality(con.conkey) <> 3 OR con.confrelid <> 'public.fin_installments'::pg_catalog.regclass)) THEN
    RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_FK_NOT_COMPOSITE';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
                    AND t.tgrelid = 'public.commission_payouts'::pg_catalog.regclass AND t.tgname = 'trg_commission_payouts_installment_guard')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                     WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
                       AND t.tgrelid = 'public.pos_finance_ledger_entries'::pg_catalog.regclass AND t.tgname = 'trg_pos_finance_entries_installment_guard') THEN
    RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_TRIGGER_MISSING';
  END IF;

  -- O app não ganha UPDATE no vínculo do pagamento de comissão (só status/updated_*, da F2).
  IF pg_catalog.has_column_privilege('dz23_app', 'public.commission_payouts', 'fin_installment_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_PRIVILEGE:dz23_app:commission_payouts.fin_installment_id';
  END IF;

  -- Guardas: dono dz23_migrator, SECURITY INVOKER, search_path fixo, nada para PUBLIC nem para o app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.f3_commission_payout_installment_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.f3_pos_finance_entry_installment_guard()'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee IN (0, v_app)))) THEN
      RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3c2_check$;

SET LOCAL search_path TO DEFAULT;
