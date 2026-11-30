-- F0-D6e (item 4 das auditorias da D6d): alerta quando a Stripe desiste de reenviar o
-- checkout autenticado. Migração para a frente sobre a 20261128190000; roda na transação
-- do motor.
--
-- No checkout autenticado, se a leitura da assinatura na Stripe falha, o webhook grava
-- billing_events 'subscription_snapshot_failed' e responde 503: a Stripe reenvia por até
-- 3 dias. Se ela desistir, a empresa pagou e não tem assinatura local. Esta função lista,
-- para reconciliação manual, as falhas cuja última ocorrência é anterior a p_older_than e
-- que continuam sem assinatura local com o mesmo id Stripe.
--
-- Só lê. Devolve ids (tenant, empresa, assinatura Stripe), datas e contagem: nada de
-- payload, e-mail ou mensagem de erro. SECURITY DEFINER porque billing_events e
-- subscriptions têm RLS por empresa e a reconciliação atravessa empresas; quem executa é
-- só dz23_scheduler (script operacional billing:reconcile:snapshot-failures). PUBLIC e
-- dz23_app não executam.
--
-- lock_timeout curto: só cria função e mexe em ACL; se houver fila de bloqueio, falha rápido.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_snapshot_reconcile_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_SNAPSHOT_RECONCILE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_snapshot_reconcile_role$;

CREATE FUNCTION dz23_private.list_billing_snapshot_failures_without_subscription(p_older_than timestamp with time zone, p_limit integer)
  RETURNS TABLE(tenant_id text, company_id text, stripe_subscription_id text, first_failed_at timestamp with time zone, last_failed_at timestamp with time zone, failures bigint)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog'
  AS $$
    SELECT failure.tenant_id,
           failure.company_id,
           failure.metadata ->> 'stripeSubscriptionId' AS stripe_subscription_id,
           pg_catalog.min(failure.created_at) AS first_failed_at,
           pg_catalog.max(failure.created_at) AS last_failed_at,
           pg_catalog.count(*) AS failures
    FROM public.billing_events failure
    WHERE failure.event_type = 'subscription_snapshot_failed'
      AND failure.deleted_at IS NULL
      AND failure.company_id IS NOT NULL
      AND (failure.metadata ->> 'stripeSubscriptionId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.subscriptions subscription
        WHERE subscription.stripe_subscription_id = failure.metadata ->> 'stripeSubscriptionId'
          AND subscription.deleted_at IS NULL
      )
    GROUP BY failure.tenant_id, failure.company_id, failure.metadata ->> 'stripeSubscriptionId'
    HAVING pg_catalog.max(failure.created_at) < p_older_than
    ORDER BY pg_catalog.max(failure.created_at), failure.tenant_id, failure.company_id
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
  $$;

REVOKE ALL ON FUNCTION dz23_private.list_billing_snapshot_failures_without_subscription(timestamp with time zone, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.list_billing_snapshot_failures_without_subscription(timestamp with time zone, integer) FROM dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.list_billing_snapshot_failures_without_subscription(timestamp with time zone, integer) TO dz23_scheduler;

-- Checagens finais: definer com search_path fixo, sem execução para PUBLIC nem dz23_app.
DO $billing_snapshot_reconcile_check$
DECLARE
  v_function oid := 'dz23_private.list_billing_snapshot_failures_without_subscription(timestamp with time zone, integer)'::pg_catalog.regprocedure;
BEGIN
  IF NOT (SELECT proc.prosecdef FROM pg_catalog.pg_proc proc WHERE proc.oid = v_function) THEN
    RAISE EXCEPTION 'DZ23_BILLING_SNAPSHOT_RECONCILE_NOT_DEFINER';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc proc
    WHERE proc.oid = v_function AND proc.proconfig @> ARRAY['search_path=pg_catalog']::text[]
  ) THEN
    RAISE EXCEPTION 'DZ23_BILLING_SNAPSHOT_RECONCILE_SEARCH_PATH';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc proc, LATERAL pg_catalog.aclexplode(proc.proacl) acl
    WHERE proc.oid = v_function AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
  ) OR (SELECT proc.proacl IS NULL FROM pg_catalog.pg_proc proc WHERE proc.oid = v_function) THEN
    RAISE EXCEPTION 'DZ23_BILLING_SNAPSHOT_RECONCILE_PUBLIC_EXECUTE';
  END IF;
  IF pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_BILLING_SNAPSHOT_RECONCILE_APP_EXECUTE';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_scheduler', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_BILLING_SNAPSHOT_RECONCILE_SCHEDULER_MISSING';
  END IF;
END
$billing_snapshot_reconcile_check$;

SET LOCAL search_path TO DEFAULT;
