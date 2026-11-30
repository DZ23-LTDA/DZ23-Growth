-- F0-D6g (auditorias Codex, Qwen e DeepSeek da D6f). Migração para a frente sobre a
-- 20261128230000; roda na transação do motor.
--
-- 1. webhook_events.claim_token: cada reserva do evento Stripe leva um token próprio. Concluir
--    (processed/failed) e liberar a reserva conferem o token: um processo lento cuja reserva
--    venceu (e foi retomada por outro) não conclui o evento de novo nem duplica a trilha.
--    Nula nas linhas antigas; sem default, o ADD COLUMN não reescreve a tabela.
-- 2. billing_subscription_tombstones guarda também o último status que restringe o acesso
--    (past_due, unpaid, paused, incomplete) de assinatura ainda desconhecida, e um evento
--    mais novo (event.created) atualiza o marcador — active/trialing só atualizam um marcador
--    que já existe; encerrado (canceled, incomplete_expired) não sai mais. Quem cria a
--    assinatura local respeita o mais recente e, no empate, o mais restritivo.
--    dz23_app ganha UPDATE só nas colunas do status (nunca na chave), sob a mesma RLS pela
--    chave da transação dz23.stripe_subscription_id; continua sem DELETE.
--
-- lock_timeout curto: ADD COLUMN e a troca do CHECK pegam trava exclusiva rápida; se houver
-- fila de bloqueio, falha rápido em vez de travar o webhook.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_claim_token_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_CLAIM_TOKEN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_claim_token_role$;

ALTER TABLE public.webhook_events ADD COLUMN claim_token uuid;

-- O CHECK antigo só aceitava os estados finais; o novo aceita todo status de assinatura.
ALTER TABLE public.billing_subscription_tombstones
  DROP CONSTRAINT billing_subscription_tombstones_status_check;
ALTER TABLE public.billing_subscription_tombstones
  ADD CONSTRAINT billing_subscription_tombstones_status_check
  CHECK (status IN ('trialing', 'active', 'past_due', 'canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused'));

CREATE POLICY billing_subscription_tombstones_app_update ON public.billing_subscription_tombstones FOR UPDATE TO dz23_app
  USING (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true))
  WITH CHECK (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true));

GRANT UPDATE (status, stripe_event_id, stripe_event_created_at) ON TABLE public.billing_subscription_tombstones TO dz23_app;

-- Checagens finais no próprio banco: RLS forçada; dz23_app sem DELETE, sem UPDATE da tabela
-- inteira nem da chave; PUBLIC sem nada; a coluna do token existe.
DO $billing_claim_token_check$
BEGIN
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class
          WHERE oid = 'public.billing_subscription_tombstones'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'DZ23_BILLING_MARKER_RLS_NOT_FORCED';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.billing_subscription_tombstones', 'DELETE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.billing_subscription_tombstones', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.billing_subscription_tombstones', 'stripe_subscription_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.billing_subscription_tombstones', 'created_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_BILLING_MARKER_APP_MUTATION';
  END IF;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.billing_subscription_tombstones', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_BILLING_MARKER_APP_UPDATE_MISSING';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class rel, LATERAL pg_catalog.aclexplode(rel.relacl) acl
    WHERE rel.oid = 'public.billing_subscription_tombstones'::pg_catalog.regclass AND acl.grantee = 0
  ) THEN
    RAISE EXCEPTION 'DZ23_BILLING_MARKER_PUBLIC_GRANT';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.webhook_events'::pg_catalog.regclass AND attname = 'claim_token' AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'DZ23_WEBHOOK_CLAIM_TOKEN_MISSING';
  END IF;
END
$billing_claim_token_check$;

SET LOCAL search_path TO DEFAULT;
