-- 20261229000965_segundo_fator_decisao_e_integracao.sql
--
-- Segundo fator obrigatório (DEC-90), complemento da 20261229000840.
-- 1. Aprovar compra e consultar crédito exigem o segundo fator.
-- 2. Recusa "quem pediu não é a pessoa da conta": os pedidos seguintes esperam decisão até a pessoa provar o segundo fator ou alguém liberar.
-- 3. Chave de integração: quem fica sem nenhum método depois de 30 dias ou mais protegido tem 7 dias, contados da remoção.
-- 4. A lista do dono diz quando a conclusão automática foi impedida.
--
-- Reversão manual: scripts/down/20261229000965_segundo_fator_decisao_e_integracao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $sf2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$sf2_role$;

ALTER TABLE public.auth_second_factor_requests ADD COLUMN proven_after_at timestamp with time zone;
COMMENT ON COLUMN public.auth_second_factor_requests.proven_after_at IS
  'Na recusa "não é a pessoa da conta": quando a pessoa provou o segundo fator depois dela. Vazio: pedido novo não conclui sozinho.';

-- Chamada só depois da prova do segundo fator.
CREATE FUNCTION public.second_factor_trust_requests(p_user uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  UPDATE public.auth_second_factor_requests request SET proven_after_at = now()
   WHERE request.user_id = p_user AND request.status = 'refused' AND request.refusal = 'not_recognized' AND request.proven_after_at IS NULL
$$;

ALTER TABLE public.auth_second_factor_deadlines
  ADD COLUMN protected_since timestamp with time zone,
  ADD COLUMN unprotected_at timestamp with time zone,
  ADD COLUMN key_due_at timestamp with time zone;
COMMENT ON COLUMN public.auth_second_factor_deadlines.protected_since IS
  'Quando a pessoa, sem nenhum método em uso, passou a ter um. Vazio: já tinha quando o prazo começou, ou nunca teve.';
COMMENT ON COLUMN public.auth_second_factor_deadlines.unprotected_at IS
  'Quando a pessoa ficou, pela última vez, sem nenhum método em uso.';
COMMENT ON COLUMN public.auth_second_factor_deadlines.key_due_at IS
  'Prazo novo só das chaves de integração: 7 dias depois de ficar sem método, para quem esteve protegido por 30 dias ou mais.';

-- Só dispara quando um método passa a valer. Com outro já em uso, a proteção não recomeça.
CREATE FUNCTION public.second_factor_note_protected() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF (SELECT count(*) FROM public.user_passkeys item WHERE item.user_id = NEW.user_id AND item.suspended_at IS NULL)
     + (SELECT count(*) FROM public.user_totp item WHERE item.user_id = NEW.user_id AND item.confirmed_at IS NOT NULL) = 1 THEN
    UPDATE public.auth_second_factor_deadlines deadline SET protected_since = now() WHERE deadline.user_id = NEW.user_id;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER trg_user_passkeys_protected_insert AFTER INSERT ON public.user_passkeys
  FOR EACH ROW WHEN (NEW.suspended_at IS NULL) EXECUTE FUNCTION public.second_factor_note_protected();
CREATE TRIGGER trg_user_passkeys_protected_update AFTER UPDATE OF suspended_at ON public.user_passkeys
  FOR EACH ROW WHEN (OLD.suspended_at IS NOT NULL AND NEW.suspended_at IS NULL) EXECUTE FUNCTION public.second_factor_note_protected();
CREATE TRIGGER trg_user_totp_protected_insert AFTER INSERT ON public.user_totp
  FOR EACH ROW WHEN (NEW.confirmed_at IS NOT NULL) EXECUTE FUNCTION public.second_factor_note_protected();
CREATE TRIGGER trg_user_totp_protected_update AFTER UPDATE OF confirmed_at ON public.user_totp
  FOR EACH ROW WHEN (OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL) EXECUTE FUNCTION public.second_factor_note_protected();

-- Só dispara quando um método em uso deixa de estar. Depois de 30 dias ou mais de proteção, as chaves de integração ganham prazo novo, e os
-- avisos recomeçam com a data nova. Com menos, a data e os avisos anteriores continuam valendo.
CREATE FUNCTION public.second_factor_note_unprotected() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  renewed boolean;
BEGIN
  IF public.second_factor_has_method(OLD.user_id) THEN RETURN NULL; END IF;
  SELECT COALESCE(deadline.protected_since, deadline.started_at) <= now() - '30 days'::interval INTO renewed
    FROM public.auth_second_factor_deadlines deadline WHERE deadline.user_id = OLD.user_id FOR UPDATE;
  UPDATE public.auth_second_factor_deadlines deadline
     SET unprotected_at = now(), key_due_at = CASE WHEN renewed THEN now() + '7 days'::interval ELSE deadline.key_due_at END
   WHERE deadline.user_id = OLD.user_id;
  IF renewed THEN DELETE FROM public.auth_second_factor_key_notices item WHERE item.user_id = OLD.user_id; END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER trg_user_passkeys_unprotected_delete AFTER DELETE ON public.user_passkeys
  FOR EACH ROW WHEN (OLD.suspended_at IS NULL) EXECUTE FUNCTION public.second_factor_note_unprotected();
CREATE TRIGGER trg_user_passkeys_unprotected_update AFTER UPDATE OF suspended_at ON public.user_passkeys
  FOR EACH ROW WHEN (OLD.suspended_at IS NULL AND NEW.suspended_at IS NOT NULL) EXECUTE FUNCTION public.second_factor_note_unprotected();
CREATE TRIGGER trg_user_totp_unprotected_delete AFTER DELETE ON public.user_totp
  FOR EACH ROW WHEN (OLD.confirmed_at IS NOT NULL) EXECUTE FUNCTION public.second_factor_note_unprotected();
CREATE TRIGGER trg_user_totp_unprotected_update AFTER UPDATE OF confirmed_at ON public.user_totp
  FOR EACH ROW WHEN (OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS NULL) EXECUTE FUNCTION public.second_factor_note_unprotected();

-- Prazo das chaves de integração de uma pessoa e o último dia delas sem aviso entregue: 30 dias depois do prazo de entrada, e nunca antes do
-- prazo novo, quando há um.
CREATE FUNCTION public.second_factor_key_deadline(p_user uuid) RETURNS TABLE(due_at timestamp with time zone, last_day timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT GREATEST(item.due_at, item.key_due_at), GREATEST(item.due_at + '30 days'::interval, item.key_due_at)
    FROM public.auth_second_factor_deadlines item WHERE item.user_id = p_user
$$;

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
                OR (item.resource = 'credit_checks' AND item.actions && ARRAY['create', 'edit', 'delete', 'approve'])
                OR (item.resource = 'purchases' AND 'approve' = ANY (item.actions))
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
  SELECT item.due_at, item.last_day INTO deadline, last_day FROM public.second_factor_key_deadline(p_user) item;
  SELECT min(item.sent_at) INTO warned FROM public.auth_second_factor_key_notices item WHERE item.user_id = p_user AND item.kind = 'reminder';
  RETURN QUERY SELECT
    CASE WHEN warned IS NULL AND deadline <= now() THEN last_day ELSE LEAST(GREATEST(deadline, COALESCE(warned, now()) + '1 day'::interval), last_day) END,
    COALESCE(deadline <= now() AND (warned + '1 day'::interval <= now() OR last_day <= now()), false),
    COALESCE(deadline <= now() AND warned IS NULL, false);
END
$$;

DROP FUNCTION public.second_factor_unprotected_key_creators();
CREATE FUNCTION public.second_factor_unprotected_key_creators() RETURNS TABLE(user_id uuid, due_at timestamp with time zone, last_day timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  WITH creators AS MATERIALIZED (
    SELECT DISTINCT item.created_by::uuid AS user_id FROM public.developer_api_keys item
     WHERE item.active AND (item.expires_at IS NULL OR item.expires_at > now()) AND pg_catalog.pg_input_is_valid(item.created_by, 'uuid')
  )
  SELECT creator.user_id, deadline.due_at, deadline.last_day
    FROM creators creator CROSS JOIN LATERAL public.second_factor_key_deadline(creator.user_id) deadline
   WHERE NOT public.second_factor_has_method(creator.user_id) AND public.second_factor_required(creator.user_id::text)
$$;

-- Quem tirou a proteção depois do último dia parou a chave com o próprio gesto: não é aviso que deixou de sair.
CREATE OR REPLACE FUNCTION public.second_factor_unwarned_key_creators() RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT count(*)::integer FROM public.second_factor_unprotected_key_creators() creator
   WHERE (creator.due_at <= now() - '7 days'::interval OR creator.last_day <= now())
     AND NOT EXISTS (SELECT 1 FROM public.auth_second_factor_deadlines item WHERE item.user_id = creator.user_id AND item.unprotected_at >= creator.last_day)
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
  DELETE FROM public.auth_second_factor_key_notices item
   WHERE item.sent_at IS NULL AND item.queued_at < now() - '1 hour'::interval
     AND NOT EXISTS (SELECT 1 FROM dz23_api.auth_password_reset_request_outbox mail
                      WHERE mail.id = item.outbox_id AND mail.state IN ('pending', 'leased') AND mail.expires_at > now());
  FOR person IN
    WITH creators AS MATERIALIZED (
      SELECT creator.user_id, creator.due_at, creator.last_day, CASE WHEN creator.due_at <= now() + '1 day'::interval THEN 'reminder' ELSE 'start' END AS kind
        FROM public.second_factor_unprotected_key_creators() creator
    )
    SELECT creator.user_id, creator.kind, recipient.id AS recipient_id, recipient.email,
           CASE creator.kind WHEN 'start' THEN creator.due_at
             ELSE LEAST(GREATEST(creator.due_at, now() + '1 day'::interval), creator.last_day) END AS due_at,
           recipient.id = creator.user_id AS own
      FROM creators creator
      CROSS JOIN LATERAL (
        SELECT creator.user_id AS id
        UNION ALL
        SELECT owner.user_id::uuid FROM public.second_factor_owner_ids(creator.user_id::text) owner
         WHERE pg_catalog.pg_input_is_valid(owner.user_id, 'uuid')
      ) target
      JOIN dz23_api.users recipient ON recipient.id = target.id AND recipient.status = 'active'
     WHERE creator.last_day > now()
       AND NOT EXISTS (SELECT 1 FROM public.auth_second_factor_key_notices item
                        WHERE item.user_id = creator.user_id AND item.kind = creator.kind AND item.recipient_id = recipient.id)
  LOOP
    INSERT INTO dz23_api.auth_password_reset_request_outbox (recipient_email, delivery_kind, expires_at, notice_event, notice_due_at)
      VALUES (person.email, 'security_notice', LEAST(now() + '1 day'::interval, person.due_at),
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
    RETURNS TABLE(id uuid, user_id uuid, origin text, created_at timestamp with time zone, wait_until timestamp with time zone,
      contested_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT request.id, request.user_id, request.origin, request.created_at, request.wait_until, request.contested_at
    FROM public.auth_second_factor_requests request
   WHERE request.status = 'open' AND (request.contested_at IS NOT NULL OR request.created_at > now() - '7 days'::interval)
     AND public.second_factor_owner_covers(p_owner, request.user_id::text)
   ORDER BY request.created_at, request.id
$$;

DO $sf2_functions$
DECLARE
  signature text;
  allowed text;
  runtime_role text;
BEGIN
  FOR signature, allowed IN VALUES
    ('public.second_factor_trust_requests(uuid)', 'dz23_app'), ('public.list_team_second_factor_requests(text)', 'dz23_app'),
    ('public.second_factor_note_protected()', NULL), ('public.second_factor_note_unprotected()', NULL), ('public.second_factor_key_deadline(uuid)', NULL),
    ('public.second_factor_unprotected_key_creators()', NULL) LOOP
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
$sf2_functions$;

SET LOCAL search_path TO DEFAULT;
