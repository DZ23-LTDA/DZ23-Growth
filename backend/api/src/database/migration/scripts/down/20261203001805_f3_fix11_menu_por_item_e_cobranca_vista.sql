-- Desfaz a 20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql (F3-FIX11): apaga fin_charges.viewed_at (com a
-- restrição, a guarda trg_fin_charges_viewed_at, a função dz23_private.fin_charge_viewed_guard() e o UPDATE do app na
-- coluna) e volta company_settings_menu_pinned_check ao texto EXATO da 20261203001804 (lista juntada por vírgula).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator, no psql com cada comando na SUA linha (o \i consome a linha inteira; COMMIT na mesma linha não roda):
--   BEGIN;
--   \i down/20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql
--   COMMIT;
-- Depois apague a linha 20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql de schema_migrations.
-- RECUSA, sem mudar nada:
--   - DZ23_F3_FIX11_DOWN_NOT_IN_TRANSACTION: rodado fora de uma transação explícita;
--   - DZ23_F3_FIX11_DOWN_HAS_ROWS:fin_charges.viewed_at: alguma cobrança já teve a página pública aberta (apagar a coluna
--     jogaria fora a informação "vista pelo cliente").
-- A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off): "nenhuma" não mente. Toda a mudança é
-- um ÚNICO comando (DO) que confere a transação de novo: mesmo no psql em autocommit e sem ON_ERROR_STOP, nada muda.
-- A restrição antiga do menu é mais fraca que a nova: toda linha válida hoje continua válida.
-- ATENÇÃO: sem a 001805 o código da F3-FIX11 falha (lê e grava fin_charges.viewed_at); o código precisa sair junto.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix11_down_tx$
BEGIN
  -- Fora de BEGIN (cada comando na sua transação, ou o arquivo inteiro numa transação implícita de um comando só) o
  -- início da transação é o início do comando: recusa.
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FIX11_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql  depois  COMMIT;';
  END IF;
END
$f3fix11_down_tx$;

DO $f3fix11_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX11_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.fin_charge_viewed_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX11_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql não está aplicada.';
  END IF;
END
$f3fix11_down_role$;

DO $f3fix11_down_apply$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FIX11_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql  depois  COMMIT;';
  END IF;

  LOCK TABLE public.fin_charges IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE public.company_settings IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.fin_charges NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);

  IF EXISTS (SELECT 1 FROM public.fin_charges AS c WHERE c.viewed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX11_DOWN_HAS_ROWS:fin_charges.viewed_at'
      USING HINT = 'Alguma cobrança já teve a página pública aberta; apagar a coluna jogaria fora essa informação. Corrija para a frente.';
  END IF;

  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.fin_charges FORCE ROW LEVEL SECURITY;

  REVOKE UPDATE (viewed_at) ON TABLE public.fin_charges FROM dz23_app;
  DROP TRIGGER trg_fin_charges_viewed_at ON public.fin_charges;
  DROP FUNCTION dz23_private.fin_charge_viewed_guard();
  ALTER TABLE public.fin_charges DROP CONSTRAINT fin_charges_viewed_at_check;
  ALTER TABLE public.fin_charges DROP COLUMN viewed_at;

  ALTER TABLE public.company_settings DROP CONSTRAINT company_settings_menu_pinned_check;
  ALTER TABLE public.company_settings
    ADD CONSTRAINT company_settings_menu_pinned_check CHECK (
      pg_catalog.cardinality(menu_pinned) <= 25
      AND pg_catalog.array_position(menu_pinned, NULL::text) IS NULL
      AND NOT (''::text = ANY (menu_pinned))
      AND pg_catalog.array_to_string(menu_pinned, ','::text) ~ '^([a-z][a-z0-9_-]{0,39}(,|$))*$'::text
    );
END
$f3fix11_down_apply$;

SET LOCAL search_path TO DEFAULT;
