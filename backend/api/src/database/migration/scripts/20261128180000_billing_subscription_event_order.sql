-- F0-D6d (auditoria Codex da D6c, MÉDIO; auditoria Qwen da D6c, I).
-- Migração para a frente sobre a 20261128170000; roda na transação do motor.
--
-- 1. subscriptions.last_stripe_event_at: o instante (event.created da Stripe) do último
--    evento customer.subscription.* aplicado à assinatura. A Stripe não garante ordem de
--    entrega; um customer.subscription.updated antigo chegando depois de um mais novo (ou
--    depois do customer.subscription.deleted) não pode voltar o estado para trás nem
--    reabrir assinatura cancelada. Nula para assinaturas que ainda não receberam evento;
--    sem default, o ADD COLUMN não reescreve a tabela.
-- 2. storage_quota_reservations: a aplicação só insere e atualiza (reservar, confirmar,
--    devolver); nunca apaga linha. O DELETE dado a dz23_app na 20261128170000 sai.

SET LOCAL lock_timeout = 0;
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_event_order_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_EVENT_ORDER_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_event_order_role$;

ALTER TABLE public.subscriptions ADD COLUMN last_stripe_event_at timestamp with time zone;

REVOKE DELETE ON TABLE public.storage_quota_reservations FROM dz23_app;

SET LOCAL search_path TO DEFAULT;
