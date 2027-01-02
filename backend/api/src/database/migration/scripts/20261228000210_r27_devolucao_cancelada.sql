-- R27 DIN-1 (PEND-216 e PEND-162; regra 1 de MESMO-NUMERO): pendências do cancelamento da nota de devolução.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não muda linha gravada: só amplia a lista de tipos de
-- public.fin_late_facts, com um tipo para cada caso que o sistema não desfaz sozinho:
--   credito_usado     o crédito do cliente já foi pago ou usado: o valor fica para a pessoa acertar com o cliente;
--   estorno_pendente  a parcela mudou depois (renegociada, cancelada, num pagamento em andamento): o valor ainda precisa ser desfeito.
-- Reversão manual: scripts/down/20261228000210_r27_devolucao_cancelada.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
DO $r27din1b_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_DEVOLUCAO_CANCELADA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_late_facts') IS NULL THEN
    RAISE EXCEPTION 'DZ23_R27_DEVOLUCAO_CANCELADA_DEPENDENCY_MISSING:%', 'public.fin_late_facts';
  END IF;
END
$r27din1b_role$;

ALTER TABLE public.fin_late_facts DROP CONSTRAINT fin_late_facts_kind_check;
ALTER TABLE public.fin_late_facts ADD CONSTRAINT fin_late_facts_kind_check
  CHECK (kind = ANY (ARRAY['fato_atrasado'::text, 'credito_usado'::text, 'estorno_pendente'::text]));

COMMENT ON TABLE public.fin_late_facts IS 'R27 DIN-1: o que o financeiro não resolve sozinho e uma pessoa confere: fato com data em mês fechado (posted_on nulo = ainda não lançado) e o resto da devolução com nota cancelada.';

DO $r27din1b_check$
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
       WHERE c.conrelid = 'public.fin_late_facts'::pg_catalog.regclass AND c.conname = 'fin_late_facts_kind_check' AND c.contype = 'c' AND c.convalidated
         AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%fato_atrasado%credito_usado%estorno_pendente%') <> 1 THEN
    RAISE EXCEPTION 'DZ23_R27_DEVOLUCAO_CANCELADA_CHECK:%', 'tipos de fin_late_facts';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'public.fin_late_facts'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_R27_DEVOLUCAO_CANCELADA_CHECK:%', 'RLS de fin_late_facts';
  END IF;
END
$r27din1b_check$;

SET LOCAL search_path TO DEFAULT;
