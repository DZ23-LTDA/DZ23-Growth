-- CBS-MARCO: a CBS e o IBS só entram no que o cliente paga em operação a partir de 01/03/2027 (art. 348, § 5º, da LC 214/2025). O programa já
-- segue a regra; o banco a garante para qualquer versão dele, inclusive a anterior, se for preciso voltar. A recusa desfaz a transação inteira:
-- a venda não fica gravada pela metade.
-- Só olha conta do preço NOVA. Não toca: as já gravadas; o destaque de 2026, janeiro e fevereiro de 2027 (não entra na conta do preço: aqui ele
-- é zero); nem a nota que a autoridade devolveu com outro valor (fica em fiscal_documents).
-- Migração para a frente; roda na transação do motor, como dz23_migrator.
-- Reversão manual: scripts/down/20261228000380_cbs_ibs_cobrados_desde_marco.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $inicio_da_cobranca_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_INICIO_DA_COBRANCA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_price_compositions') IS NULL THEN
    RAISE EXCEPTION 'DZ23_INICIO_DA_COBRANCA_DEPENDENCY_MISSING';
  END IF;
END
$inicio_da_cobranca_role$;

CREATE FUNCTION dz23_private.fiscal_price_compositions_charge_start_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  RAISE EXCEPTION 'A CBS e o IBS só são cobrados do cliente em operação a partir de 01/03/2027; esta é de %.', pg_catalog.to_char(NEW.fact_date, 'DD/MM/YYYY')
    USING ERRCODE = '23514', CONSTRAINT = 'fiscal_price_compositions_charge_start',
      DETAIL = 'Nada foi gravado. Base: art. 348, § 5º, da LC 214/2025.',
      HINT = 'O programa em uso é anterior a esta regra. Volte à versão atual e refaça a operação.';
END;
$guard$;
ALTER FUNCTION dz23_private.fiscal_price_compositions_charge_start_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fiscal_price_compositions_charge_start_guard() FROM PUBLIC;
CREATE TRIGGER trg_fiscal_price_compositions_charge_start BEFORE INSERT ON public.fiscal_price_compositions
  FOR EACH ROW WHEN (NEW.fact_date < '2027-03-01'::date AND (NEW.cbs_cents <> 0 OR NEW.ibs_uf_cents <> 0 OR NEW.ibs_mun_cents <> 0))
  EXECUTE FUNCTION dz23_private.fiscal_price_compositions_charge_start_guard();

DO $inicio_da_cobranca_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.fiscal_price_compositions'::pg_catalog.regclass
       AND tgname = 'trg_fiscal_price_compositions_charge_start' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'DZ23_INICIO_DA_COBRANCA_CHECK:%', 'gatilho';
  END IF;
END
$inicio_da_cobranca_check$;

SET LOCAL search_path TO DEFAULT;
