-- Desfaz a 20261128240000_billing_webhook_claim_token_restrictive_marker.sql (F0-D6g, token da reserva e marcador de status restritivo).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128240000_billing_webhook_claim_token_restrictive_marker.sql  COMMIT;
-- Depois apague a linha 20261128240000_billing_webhook_claim_token_restrictive_marker.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Tira webhook_events.claim_token, a política e o UPDATE por coluna de dz23_app no marcador, e o CHECK de
-- status do marcador volta a aceitar só 'canceled' e 'incomplete_expired'.
--
-- RECUSA (não muda nada) quando:
--   - há evento Stripe com claim_token gravado (reserva com token em uso);
--   - há marcador com status fora de canceled/incomplete_expired (o CHECK antigo não aceita e o status
--     restritivo se perderia).
-- O que se perde: nada de dado (recusa antes).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d6g_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d6g_down_role$;

LOCK TABLE public.webhook_events, public.billing_subscription_tombstones IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.webhook_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.billing_subscription_tombstones NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f0d6g_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.webhook_events WHERE claim_token IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:token de reserva do evento Stripe'
      USING HINT = 'Há evento Stripe com claim_token; espere o processamento terminar antes de desfazer.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.billing_subscription_tombstones WHERE status NOT IN ('canceled', 'incomplete_expired')) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:marcador com status restritivo'
      USING HINT = 'Há marcador com status que o CHECK antigo não aceita; exporte billing_subscription_tombstones antes de desfazer.';
  END IF;
END
$f0d6g_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.webhook_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.billing_subscription_tombstones FORCE ROW LEVEL SECURITY;

REVOKE UPDATE (status, stripe_event_id, stripe_event_created_at) ON TABLE public.billing_subscription_tombstones FROM dz23_app;
DROP POLICY billing_subscription_tombstones_app_update ON public.billing_subscription_tombstones;
ALTER TABLE public.billing_subscription_tombstones DROP CONSTRAINT billing_subscription_tombstones_status_check;
ALTER TABLE public.billing_subscription_tombstones ADD CONSTRAINT billing_subscription_tombstones_status_check
  CHECK (status IN ('canceled', 'incomplete_expired'));
ALTER TABLE public.webhook_events DROP COLUMN claim_token;

SET LOCAL search_path TO DEFAULT;
