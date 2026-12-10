-- Desfaz a 20261128180000_billing_subscription_event_order.sql (F0-D6d, ordem dos eventos de assinatura).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128180000_billing_subscription_event_order.sql  COMMIT;
-- Depois apague a linha 20261128180000_billing_subscription_event_order.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Tira subscriptions.last_stripe_event_at e devolve a dz23_app o DELETE em storage_quota_reservations
-- (como era na 20261128170000).
--
-- RECUSA (não muda nada) quando:
--   - alguma assinatura tem last_stripe_event_at gravado (é o que impede um evento antigo da Stripe de
--     voltar o estado para trás; sumiria com a coluna).
-- O que se perde: nada de dado (recusa antes).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d6d_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d6d_down_role$;

LOCK TABLE public.subscriptions IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.subscriptions NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f0d6d_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.subscriptions WHERE last_stripe_event_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:ordem de evento da assinatura'
      USING HINT = 'Há assinatura com last_stripe_event_at; exporte a coluna antes de desfazer.';
  END IF;
END
$f0d6d_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.subscriptions FORCE ROW LEVEL SECURITY;

ALTER TABLE public.subscriptions DROP COLUMN last_stripe_event_at;
GRANT DELETE ON TABLE public.storage_quota_reservations TO dz23_app;

SET LOCAL search_path TO DEFAULT;
