-- Desfaz a 20261202001200_f2_comissoes.sql (F2-C6). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202001200_f2_comissoes.sql  COMMIT;
-- Depois apague a linha 20261202001200_f2_comissoes.sql de schema_migrations.
--
-- Só desfaz com as 3 tabelas VAZIAS: com qualquer comissão ou pagamento, recusa
-- (DZ23_COMMISSIONS_NOT_EMPTY) e nada muda — o título a pagar já criado no Financeiro aponta o
-- pagamento. Apaga dos filhos para o pai; DROP TABLE leva junto políticas e índices.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_comissoes_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_COMISSOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.commission_payout_lines) THEN
    RAISE EXCEPTION 'DZ23_COMMISSIONS_NOT_EMPTY:%', 'commission_payout_lines';
  END IF;
  IF EXISTS (SELECT 1 FROM public.commission_payouts) THEN
    RAISE EXCEPTION 'DZ23_COMMISSIONS_NOT_EMPTY:%', 'commission_payouts';
  END IF;
  IF EXISTS (SELECT 1 FROM public.commission_entries) THEN
    RAISE EXCEPTION 'DZ23_COMMISSIONS_NOT_EMPTY:%', 'commission_entries';
  END IF;
END
$f2_comissoes_down$;

DROP TABLE public.commission_payout_lines;
DROP TABLE public.commission_payouts;
DROP TABLE public.commission_entries;

SET LOCAL search_path TO DEFAULT;
