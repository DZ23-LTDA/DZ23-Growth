-- F0-D6f (auditorias Codex e Qwen da D6e). Migração para a frente sobre a 20261128210000;
-- roda na transação do motor.
--
-- 1. webhook_events.claimed_at: reserva atômica do evento Stripe. A aplicação reserva o
--    evento com INSERT ... ON CONFLICT DO UPDATE (status 'received' + claimed_at) antes de
--    aplicar; só quem reserva processa. Duas entregas simultâneas do mesmo evento não
--    processam as duas (trilha webhook_processed duplicada). Falha 503 limpa claimed_at
--    (o reenvio da Stripe processa); reserva de processo que caiu vence pelo tempo.
--    Nula nas linhas antigas; sem default, o ADD COLUMN não reescreve a tabela.
-- 2. billing_subscription_tombstones: o customer.subscription.deleted (ou created/updated
--    já encerrado) de uma assinatura que o DZ23 ainda não conhece grava aqui um marcador,
--    sob a mesma trava (advisory, por id Stripe) do provisionamento. Quem cria a assinatura
--    local (provisionamento do checkout público, checkout autenticado) respeita o marcador:
--    a assinatura nasce encerrada, e o deleted que chegou antes não some calado.
--    Sem tenant (a assinatura ainda não tem dono local): RLS pela chave da transação
--    dz23.stripe_subscription_id, como webhook_events usa dz23.webhook_event_id. A
--    aplicação só lê e insere; nada de UPDATE nem DELETE para dz23_app.
--
-- lock_timeout curto: ADD COLUMN pega trava exclusiva rápida em webhook_events; se houver
-- fila de bloqueio, falha rápido em vez de travar o webhook.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_webhook_claim_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_WEBHOOK_CLAIM_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_webhook_claim_role$;

ALTER TABLE public.webhook_events ADD COLUMN claimed_at timestamp with time zone;

CREATE TABLE public.billing_subscription_tombstones (
    stripe_subscription_id text NOT NULL,
    status text NOT NULL,
    stripe_event_id text NOT NULL,
    stripe_event_created_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT billing_subscription_tombstones_pkey PRIMARY KEY (stripe_subscription_id),
    CONSTRAINT billing_subscription_tombstones_status_check CHECK (status IN ('canceled', 'incomplete_expired')),
    CONSTRAINT billing_subscription_tombstones_subscription_id_check CHECK (pg_catalog.char_length(stripe_subscription_id) BETWEEN 1 AND 255),
    CONSTRAINT billing_subscription_tombstones_event_id_check CHECK (pg_catalog.char_length(stripe_event_id) BETWEEN 1 AND 255)
);

ALTER TABLE public.billing_subscription_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_subscription_tombstones FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_subscription_tombstones_app_select ON public.billing_subscription_tombstones FOR SELECT TO dz23_app
  USING (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true));
CREATE POLICY billing_subscription_tombstones_app_insert ON public.billing_subscription_tombstones FOR INSERT TO dz23_app
  WITH CHECK (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true));
CREATE POLICY billing_subscription_tombstones_migrator ON public.billing_subscription_tombstones TO dz23_migrator
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.billing_subscription_tombstones FROM PUBLIC;
-- Os privilégios padrão do migrador dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova;
-- aqui fica só leitura e inserção.
REVOKE ALL ON TABLE public.billing_subscription_tombstones FROM dz23_app;
GRANT SELECT, INSERT ON TABLE public.billing_subscription_tombstones TO dz23_app;

-- Checagens finais no próprio banco: RLS forçada; dz23_app sem UPDATE/DELETE; PUBLIC sem nada.
DO $billing_webhook_claim_check$
BEGIN
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class
          WHERE oid = 'public.billing_subscription_tombstones'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'DZ23_BILLING_TOMBSTONE_RLS_NOT_FORCED';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.billing_subscription_tombstones', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.billing_subscription_tombstones', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_BILLING_TOMBSTONE_APP_MUTATION';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class rel, LATERAL pg_catalog.aclexplode(rel.relacl) acl
    WHERE rel.oid = 'public.billing_subscription_tombstones'::pg_catalog.regclass AND acl.grantee = 0
  ) THEN
    RAISE EXCEPTION 'DZ23_BILLING_TOMBSTONE_PUBLIC_GRANT';
  END IF;
END
$billing_webhook_claim_check$;

SET LOCAL search_path TO DEFAULT;
