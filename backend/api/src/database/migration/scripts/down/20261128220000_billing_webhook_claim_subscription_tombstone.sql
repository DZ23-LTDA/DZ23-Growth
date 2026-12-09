-- Desfaz a 20261128220000_billing_webhook_claim_subscription_tombstone.sql (F0-D6f, reserva do evento Stripe e marcador de assinatura encerrada).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128220000_billing_webhook_claim_subscription_tombstone.sql  COMMIT;
-- Depois apague a linha 20261128220000_billing_webhook_claim_subscription_tombstone.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Apaga a tabela billing_subscription_tombstones e a coluna webhook_events.claimed_at.
--
-- ORDEM INVERSA OBRIGATÓRIA (F3-FIX8): a 20261128240000 põe política, privilégio por coluna e CHECK nessa mesma
-- tabela. Desfaça ANTES a 20261128240000 (down/20261128240000_... e a linha dela em schema_migrations); com ela
-- ainda aplicada este down recusa (DZ23_F0_DOWN_DEPENDENT_MIGRATION) — senão o DROP levaria junto o que a 240000
-- criou e ela continuaria marcada como aplicada, sem nunca rodar de novo.
--
-- RECUSA (não muda nada) quando:
--   - há evento Stripe reservado (claimed_at gravado): outro processo pode estar aplicando o evento;
--   - há marcador de assinatura gravado: é o que faz a assinatura nascer encerrada quando o deleted da
--     Stripe chegou antes; sumiria com a tabela;
--   - (F3-FIX8) a 20261128240000 ainda está registrada em schema_migrations (ordem inversa, acima).
-- O que se perde: nada de dado (recusa antes).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d6f_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d6f_down_role$;

LOCK TABLE public.webhook_events, public.billing_subscription_tombstones IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.webhook_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.billing_subscription_tombstones NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f0d6f_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.webhook_events WHERE claimed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:evento Stripe reservado'
      USING HINT = 'Há evento Stripe com reserva (claimed_at); espere o processamento terminar antes de desfazer.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.billing_subscription_tombstones) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:marcador de assinatura'
      USING HINT = 'Há marcadores de assinatura gravados; exporte billing_subscription_tombstones antes de desfazer.';
  END IF;
  -- F3-FIX8 (D): ordem inversa. O ledger do motor (public.schema_migrations) diz se a 240000 ainda está aplicada.
  IF pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL THEN
    PERFORM 1 FROM public.schema_migrations WHERE filename = '20261128240000_billing_webhook_claim_token_restrictive_marker.sql';
    IF FOUND THEN
      RAISE EXCEPTION 'DZ23_F0_DOWN_DEPENDENT_MIGRATION:20261128240000_billing_webhook_claim_token_restrictive_marker.sql'
        USING HINT = 'Desfaça antes a 20261128240000 (down/ e a linha em schema_migrations): os downs vão em ordem inversa.';
    END IF;
  END IF;
END
$f0d6f_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.webhook_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.billing_subscription_tombstones FORCE ROW LEVEL SECURITY;

DROP TABLE public.billing_subscription_tombstones;
ALTER TABLE public.webhook_events DROP COLUMN claimed_at;

SET LOCAL search_path TO DEFAULT;
