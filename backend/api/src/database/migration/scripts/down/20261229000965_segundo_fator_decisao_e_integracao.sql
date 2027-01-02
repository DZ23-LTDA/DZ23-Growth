-- Desfaz a 20261229000965_segundo_fator_decisao_e_integracao.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como dz23_migrator, e depois apague a linha
-- dela de schema_migrations. Vem antes da volta da 20261229000840.
--
-- Efeito: aprovar compra e consultar crédito deixam de exigir o segundo fator, e a data das chaves de integração volta a contar só do prazo.
-- Recusa (DZ23_SEGUNDO_FATOR_EM_USO) se houver recusa "não é a pessoa da conta" ainda sem prova nem liberação: o pedido seguinte voltaria a
-- concluir sozinho.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.segundo_fator_decisao_down_xid', pg_catalog.txid_current()::text, true);

DO $sf2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.segundo_fator_decisao_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_DOWN_NOT_IN_TRANSACTION' USING HINT = 'Rode dentro de uma transação.';
  END IF;
END
$sf2_down_role$;

LOCK TABLE public.auth_second_factor_requests IN ACCESS EXCLUSIVE MODE;
DO $sf2_down_check$
BEGIN
  IF EXISTS (SELECT 1 FROM public.auth_second_factor_requests refused
              WHERE refused.status = 'refused' AND refused.refusal = 'not_recognized' AND refused.proven_after_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.auth_second_factor_requests released
                                 WHERE released.user_id = refused.user_id AND released.status = 'released' AND released.resolved_at > refused.resolved_at)) THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_EM_USO' USING HINT = 'Há conta com pedido recusado por não ser da pessoa.';
  END IF;
END
$sf2_down_check$;

DROP TRIGGER trg_user_passkeys_protected_insert ON public.user_passkeys;
DROP TRIGGER trg_user_passkeys_protected_update ON public.user_passkeys;
DROP TRIGGER trg_user_totp_protected_insert ON public.user_totp;
DROP TRIGGER trg_user_totp_protected_update ON public.user_totp;
DROP TRIGGER trg_user_passkeys_unprotected_delete ON public.user_passkeys;
DROP TRIGGER trg_user_passkeys_unprotected_update ON public.user_passkeys;
DROP TRIGGER trg_user_totp_unprotected_delete ON public.user_totp;
DROP TRIGGER trg_user_totp_unprotected_update ON public.user_totp;
DROP FUNCTION public.second_factor_note_protected();
DROP FUNCTION public.second_factor_note_unprotected();
DROP FUNCTION public.second_factor_trust_requests(uuid);

CREATE OR REPLACE FUNCTION public.second_factor_required(p_user text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tenant_memberships membership
     WHERE membership.user_id = p_user AND membership.status = 'active'
       AND (membership.role IN ('tenant_owner', 'tenant_admin') OR pg_catalog.starts_with(membership.role, 'platform_'))
  ) OR EXISTS (
    SELECT 1
      FROM public.company_memberships membership
      LEFT JOIN public.access_profiles preset
        ON membership.access_profile_id IS NULL AND preset.tenant_id = membership.tenant_id AND preset.company_id = membership.company_id
       AND preset.is_system AND preset.preset_key = CASE membership.role
             WHEN 'financial' THEN 'financeiro' WHEN 'sales' THEN 'vendedor' WHEN 'operator' THEN 'atendente'
             WHEN 'accountant' THEN 'contador' ELSE 'somente_leitura' END
     WHERE membership.user_id = p_user AND membership.status = 'active'
       AND (
         membership.role IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin', 'manager')
         OR (membership.access_profile_id IS NULL AND preset.id IS NULL AND membership.role IN ('financial', 'accountant'))
         OR EXISTS (
           SELECT 1 FROM public.access_profile_grants item
            WHERE item.profile_id = COALESCE(membership.access_profile_id, preset.id)
              AND ((item.actions && ARRAY['create', 'edit', 'delete', 'approve']
                  AND item.resource IN ('finance_receivables', 'finance_payables', 'bank_accounts', 'charges', 'reconciliation', 'payment_batches',
                    'finance_setup', 'commissions', 'contracts', 'fiscal', 'fiscal_setup', 'fiscal_received', 'users', 'settings')
                  AND NOT (item.resource = 'charges' AND item.own_only))
                -- Registrar o pedido do titular (create) não abre dado pessoal; atender, sim.
                OR (item.resource = 'privacy_requests' AND item.actions && ARRAY['edit', 'delete', 'approve'])))
         OR EXISTS (
           SELECT 1 FROM public.company_settings settings
            WHERE settings.tenant_id = membership.tenant_id AND settings.company_id = membership.company_id
              AND settings.deleted_at IS NULL AND settings.second_factor_for_all)
       )
  )
$$;

CREATE OR REPLACE FUNCTION public.second_factor_key_stop(p_user uuid, p_enforced boolean, p_use boolean)
    RETURNS TABLE(stops_at timestamp with time zone, stopped boolean, waiting_notice boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  deadline timestamp with time zone;
  warned timestamp with time zone;
  last_day timestamp with time zone;
BEGIN
  IF NOT p_enforced OR public.second_factor_has_method(p_user) OR NOT public.second_factor_required(p_user::text) THEN
    RETURN QUERY SELECT NULL::timestamp with time zone, false, false;
    RETURN;
  END IF;
  IF p_use THEN
    INSERT INTO public.auth_second_factor_deadlines (user_id, started_at, due_at) VALUES (p_user, now(), now() + '7 days'::interval)
      ON CONFLICT ON CONSTRAINT auth_second_factor_deadlines_pkey DO NOTHING;
  END IF;
  SELECT item.due_at INTO deadline FROM public.auth_second_factor_deadlines item WHERE item.user_id = p_user;
  SELECT min(item.sent_at) INTO warned FROM public.auth_second_factor_key_notices item WHERE item.user_id = p_user AND item.kind = 'reminder';
  last_day := deadline + '30 days'::interval;
  RETURN QUERY SELECT
    CASE WHEN warned IS NULL AND deadline <= now() THEN last_day ELSE LEAST(GREATEST(deadline, COALESCE(warned, now()) + '1 day'::interval), last_day) END,
    COALESCE(deadline <= now() AND (warned + '1 day'::interval <= now() OR last_day <= now()), false),
    COALESCE(deadline <= now() AND warned IS NULL, false);
END
$$;

DROP FUNCTION public.second_factor_unprotected_key_creators();
CREATE FUNCTION public.second_factor_unprotected_key_creators() RETURNS TABLE(user_id uuid, due_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  WITH creators AS MATERIALIZED (
    SELECT DISTINCT item.created_by::uuid AS user_id FROM public.developer_api_keys item
     WHERE item.active AND (item.expires_at IS NULL OR item.expires_at > now()) AND pg_catalog.pg_input_is_valid(item.created_by, 'uuid')
  )
  SELECT deadline.user_id, deadline.due_at
    FROM creators creator JOIN public.auth_second_factor_deadlines deadline ON deadline.user_id = creator.user_id
   WHERE NOT public.second_factor_has_method(deadline.user_id) AND public.second_factor_required(deadline.user_id::text)
$$;

CREATE OR REPLACE FUNCTION public.second_factor_unwarned_key_creators() RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT count(*)::integer FROM public.second_factor_unprotected_key_creators() creator
   WHERE creator.due_at <= now() - '7 days'::interval
     AND NOT EXISTS (SELECT 1 FROM public.auth_second_factor_key_notices item
                      WHERE item.user_id = creator.user_id AND item.kind = 'reminder' AND item.sent_at IS NOT NULL)
$$;

CREATE OR REPLACE FUNCTION public.second_factor_queue_key_notices(p_enforced boolean) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  queued integer := 0;
  person record;
  outbox uuid;
BEGIN
  IF NOT p_enforced OR NOT pg_try_advisory_xact_lock(hashtextextended('dz23:second-factor-key-notices', 0)) THEN
    RETURN 0;
  END IF;
  UPDATE public.auth_second_factor_key_notices item SET sent_at = mail.completed_at
    FROM dz23_api.auth_password_reset_request_outbox mail
   WHERE item.sent_at IS NULL AND mail.id = item.outbox_id AND mail.state = 'sent';
  DELETE FROM public.auth_second_factor_key_notices item WHERE public.second_factor_has_method(item.user_id);
  DELETE FROM public.auth_second_factor_key_notices item
   WHERE item.sent_at IS NULL AND item.queued_at < now() - '1 hour'::interval
     AND NOT EXISTS (SELECT 1 FROM dz23_api.auth_password_reset_request_outbox mail
                      WHERE mail.id = item.outbox_id AND mail.state IN ('pending', 'leased') AND mail.expires_at > now());
  FOR person IN
    WITH creators AS MATERIALIZED (
      SELECT creator.user_id, creator.due_at, CASE WHEN creator.due_at <= now() + '1 day'::interval THEN 'reminder' ELSE 'start' END AS kind
        FROM public.second_factor_unprotected_key_creators() creator
    )
    SELECT creator.user_id, creator.kind, recipient.id AS recipient_id, recipient.email,
           CASE creator.kind WHEN 'start' THEN creator.due_at
             ELSE LEAST(GREATEST(creator.due_at, now() + '1 day'::interval), creator.due_at + '30 days'::interval) END AS due_at,
           recipient.id = creator.user_id AS own
      FROM creators creator
      CROSS JOIN LATERAL (
        SELECT creator.user_id AS id
        UNION ALL
        SELECT owner.user_id::uuid FROM public.second_factor_owner_ids(creator.user_id::text) owner
         WHERE pg_catalog.pg_input_is_valid(owner.user_id, 'uuid')
      ) target
      JOIN dz23_api.users recipient ON recipient.id = target.id AND recipient.status = 'active'
     WHERE NOT EXISTS (SELECT 1 FROM public.auth_second_factor_key_notices item
                        WHERE item.user_id = creator.user_id AND item.kind = creator.kind AND item.recipient_id = recipient.id)
  LOOP
    INSERT INTO dz23_api.auth_password_reset_request_outbox (recipient_email, delivery_kind, expires_at, notice_event, notice_due_at)
      VALUES (person.email, 'security_notice', now() + '1 day'::interval,
        CASE WHEN person.own THEN 'integration_key_stops' ELSE 'team_integration_key_stops' END, person.due_at)
      RETURNING id INTO outbox;
    INSERT INTO public.auth_second_factor_key_notices (user_id, kind, recipient_id, outbox_id)
      VALUES (person.user_id, person.kind, person.recipient_id, outbox);
    queued := queued + 1;
  END LOOP;
  RETURN queued;
END
$$;

DROP FUNCTION public.list_team_second_factor_requests(text);
CREATE FUNCTION public.list_team_second_factor_requests(p_owner text)
    RETURNS TABLE(id uuid, user_id uuid, origin text, created_at timestamp with time zone, wait_until timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT request.id, request.user_id, request.origin, request.created_at, request.wait_until
    FROM public.auth_second_factor_requests request
   WHERE request.status = 'open' AND (request.contested_at IS NOT NULL OR request.created_at > now() - '7 days'::interval)
     AND public.second_factor_owner_covers(p_owner, request.user_id::text)
   ORDER BY request.created_at, request.id
$$;

DROP FUNCTION public.second_factor_key_deadline(uuid);
ALTER TABLE public.auth_second_factor_deadlines DROP COLUMN protected_since, DROP COLUMN unprotected_at, DROP COLUMN key_due_at;
ALTER TABLE public.auth_second_factor_requests DROP COLUMN proven_after_at;

DO $sf2_down_functions$
DECLARE
  signature text;
  allowed text;
  runtime_role text;
BEGIN
  FOR signature, allowed IN VALUES
    ('public.list_team_second_factor_requests(text)', 'dz23_app'), ('public.second_factor_unprotected_key_creators()', NULL) LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO dz23_migrator', signature);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', signature);
    IF allowed IS NOT NULL THEN EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO %I', signature, allowed); END IF;
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF runtime_role IS DISTINCT FROM allowed AND pg_catalog.has_function_privilege(runtime_role, signature, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_FUNCTION_ACCESS:%:%', runtime_role, signature;
      END IF;
    END LOOP;
  END LOOP;
END
$sf2_down_functions$;

SET LOCAL search_path TO DEFAULT;
