-- Reversão manual da 20261229000830 (não roda no motor). Não perde dado: volta a função da 20261229000810.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_check_start$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_CHECK_START_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_check_start$;

CREATE OR REPLACE FUNCTION public.billing_payment_check_delay(p_days integer) RETURNS TABLE(companies integer, since timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT pg_catalog.count(*)::integer, pg_catalog.min(late.since)
  FROM (
    SELECT COALESCE(k.confirmed_at, pg_catalog.min(s.created_at)) AS since
    FROM public.subscriptions s
    LEFT JOIN public.billing_payment_checks k ON k.tenant_id = s.tenant_id::text AND k.company_id = s.company_id::text
    WHERE s.deleted_at IS NULL AND s.stripe_subscription_id IS NOT NULL
      AND (s.status NOT IN ('canceled', 'incomplete_expired') OR s.paid_until > pg_catalog.now()
           OR EXISTS (SELECT 1 FROM public.billing_payment_movements m
                      WHERE m.stripe_subscription_id = s.stripe_subscription_id AND m.kind = 'dispute' AND m.blocks AND m.settled IS NOT TRUE))
    GROUP BY s.tenant_id, s.company_id, k.confirmed_at
  ) late
  WHERE late.since < pg_catalog.now() - pg_catalog.make_interval(days => p_days);
END
$function$;
SET LOCAL search_path TO DEFAULT;
