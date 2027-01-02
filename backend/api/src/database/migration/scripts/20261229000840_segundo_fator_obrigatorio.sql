-- DEC-90: segundo fator obrigatório para dono, administrador e quem mexe com dinheiro, contratos, notas, acessos ou pedidos de privacidade. Migração para a frente; roda
-- na transação do motor, como dz23_migrator. Não apaga nem altera dado: ninguém é barrado por ela, o prazo começa no uso.
--
-- public.auth_second_factor_enforcement: uma linha só, gravada quando o primeiro e-mail de verdade sai pelo provedor. Sem ela nada é exigido:
--   as telas recomendam e nenhum prazo corre. Depois dela não há caminho no sistema para desligar, mesmo que o e-mail pare.
-- public.auth_second_factor_key_notices: os avisos ao criador e aos donos antes de uma chave de integração parar; sem aviso entregue, não para.
-- public.auth_second_factor_deadlines: o prazo de 7 dias de cada pessoa, contado do primeiro uso em que ela passou a precisar. Nasce uma vez,
--   não recomeça e só encurta (recuperação de conta). O aplicativo não lê nem grava direto: só pelas funções abaixo.
-- public.auth_sessions.second_factor_at: quando esta sessão foi provada com chave de acesso, aplicativo autenticador ou código de recuperação.
-- public.company_settings.second_factor_for_all: a empresa pede de todos. Não há como dispensar dono e administrador.
-- public.auth_second_factor_requests.wait_until: recuperação pelo link do e-mail com a senha atual; só vale depois desta data (72 horas
--   ou mais do pedido). Situação nova, recovered: a própria pessoa concluiu depois da espera.
-- dz23_api.auth_password_reset_request_outbox.notice_due_at: a data que o aviso informa. O link pedido pelo dono leva notice_event.
-- Funções (SECURITY DEFINER). dz23_app: second_factor_enforced_since, second_factor_required, second_factor_state, second_factor_end_grace,
--   second_factor_key_stop, second_factor_owner_ids, second_factor_owner_covers, list_team_second_factor_requests,
--   close_team_second_factor_request, second_factor_contest_request e list_company_second_factor_pending. dz23_scheduler (quem entrega os e-mails):
--   second_factor_start_enforcement, second_factor_queue_key_notices e second_factor_unwarned_key_creators.
--
-- Reversão manual: scripts/down/20261229000840_segundo_fator_obrigatorio.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $sf_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$sf_role$;

CREATE TABLE public.auth_second_factor_deadlines (
    user_id uuid NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    due_at timestamp with time zone NOT NULL,
    CONSTRAINT auth_second_factor_deadlines_pkey PRIMARY KEY (user_id),
    CONSTRAINT auth_second_factor_deadlines_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE,
    CONSTRAINT auth_second_factor_deadlines_due_check CHECK (due_at <= started_at + '7 days'::interval)
);
ALTER TABLE public.auth_second_factor_deadlines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_second_factor_deadlines FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_second_factor_deadlines_migrator ON public.auth_second_factor_deadlines TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.auth_second_factor_deadlines FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_second_factor_deadlines FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
COMMENT ON TABLE public.auth_second_factor_deadlines IS
  'Prazo de cada pessoa para ativar o segundo fator. Não recomeça; só as funções second_factor_state e second_factor_end_grace gravam.';

CREATE TABLE public.auth_second_factor_enforcement (
    only_row boolean DEFAULT true NOT NULL,
    since timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT auth_second_factor_enforcement_pkey PRIMARY KEY (only_row),
    CONSTRAINT auth_second_factor_enforcement_only_row_check CHECK (only_row)
);
ALTER TABLE public.auth_second_factor_enforcement ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_second_factor_enforcement FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_second_factor_enforcement_migrator ON public.auth_second_factor_enforcement TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.auth_second_factor_enforcement FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_second_factor_enforcement FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
COMMENT ON TABLE public.auth_second_factor_enforcement IS
  'Desde quando o segundo fator é exigido. Só second_factor_start_enforcement grava, uma vez; nenhuma função apaga.';

CREATE TABLE public.auth_second_factor_key_notices (
    user_id uuid NOT NULL,
    kind text NOT NULL,
    recipient_id uuid NOT NULL,
    outbox_id uuid NOT NULL,
    queued_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    CONSTRAINT auth_second_factor_key_notices_pkey PRIMARY KEY (user_id, kind, recipient_id),
    CONSTRAINT auth_second_factor_key_notices_kind_check CHECK (kind IN ('start', 'reminder')),
    CONSTRAINT auth_second_factor_key_notices_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE,
    CONSTRAINT auth_second_factor_key_notices_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE
);
CREATE INDEX idx_auth_second_factor_key_notices_recipient ON public.auth_second_factor_key_notices USING btree (recipient_id);
ALTER TABLE public.auth_second_factor_key_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_second_factor_key_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_second_factor_key_notices_migrator ON public.auth_second_factor_key_notices TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.auth_second_factor_key_notices FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_second_factor_key_notices FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
COMMENT ON TABLE public.auth_second_factor_key_notices IS
  'Avisos sobre a chave de integração de user_id: no início do prazo e um dia antes de ela parar. sent_at: o provedor aceitou o e-mail.';

ALTER TABLE dz23_api.auth_password_reset_request_outbox ADD COLUMN notice_due_at timestamp with time zone;
ALTER TABLE dz23_api.auth_password_reset_request_outbox DROP CONSTRAINT auth_password_reset_request_outbox_notice_check;
ALTER TABLE dz23_api.auth_password_reset_request_outbox ADD CONSTRAINT auth_password_reset_request_outbox_notice_check
  CHECK ((notice_event IS NULL AND notice_device IS NULL AND notice_due_at IS NULL)
    OR (delivery_kind = 'password_reset' AND notice_event = 'email_proof' AND notice_device IS NULL AND notice_due_at IS NULL)
    OR (delivery_kind = 'security_notice' AND pg_catalog.char_length(notice_event) BETWEEN 1 AND 60
      AND (notice_device IS NULL OR pg_catalog.char_length(notice_device) BETWEEN 1 AND 80)));

ALTER TABLE public.auth_sessions ADD COLUMN second_factor_at timestamp with time zone;
COMMENT ON COLUMN public.auth_sessions.second_factor_at IS
  'Quando a sessão foi provada com o segundo fator. Vazio: só senha, Google ou chave que não conferiu a pessoa.';

ALTER TABLE public.company_settings ADD COLUMN second_factor_for_all boolean DEFAULT false NOT NULL;
COMMENT ON COLUMN public.company_settings.second_factor_for_all IS
  'true: todos da empresa precisam do segundo fator. false não dispensa dono, administrador nem quem mexe com dinheiro, contratos, notas, acessos ou pedidos de privacidade.';

ALTER TABLE public.auth_second_factor_requests ADD COLUMN wait_until timestamp with time zone;
ALTER TABLE public.auth_second_factor_requests ADD CONSTRAINT auth_second_factor_requests_wait_check
  CHECK (wait_until IS NULL OR (origin = 'password_reset' AND wait_until >= created_at + '72:00:00'::interval));
ALTER TABLE public.auth_second_factor_requests ADD COLUMN contested_at timestamp with time zone;
COMMENT ON COLUMN public.auth_second_factor_requests.contested_at IS
  'Quando alguém sem a prova do segundo fator impediu a conclusão automática. Daí em diante o pedido não vence: só o dono, a administração master ou a prova o encerram.';
ALTER TABLE public.auth_second_factor_requests DROP CONSTRAINT auth_second_factor_requests_status_check;
ALTER TABLE public.auth_second_factor_requests ADD CONSTRAINT auth_second_factor_requests_status_check
  CHECK (status IN ('open', 'released', 'refused', 'cancelled', 'recovered') AND (status <> 'recovered' OR wait_until IS NOT NULL));
GRANT INSERT (wait_until) ON TABLE public.auth_second_factor_requests TO dz23_app;
-- A própria pessoa cancela ou, passada a espera, conclui.
DROP POLICY auth_second_factor_requests_own_cancel ON public.auth_second_factor_requests;
CREATE POLICY auth_second_factor_requests_own_cancel ON public.auth_second_factor_requests FOR UPDATE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)) AND status = 'open')
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)) AND resolved_by = user_id::text
    AND (status = 'cancelled' OR (status = 'recovered' AND wait_until <= now())));

-- Sem a prova do segundo fator, o pedido em espera não é cancelado: só deixa de concluir sozinho. true: deixou agora.
CREATE FUNCTION public.second_factor_contest_request(p_user uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  UPDATE public.auth_second_factor_requests request SET wait_until = NULL, contested_at = now()
   WHERE request.user_id = p_user AND request.status = 'open' AND request.wait_until IS NOT NULL AND request.created_at > now() - '7 days'::interval;
  RETURN FOUND;
END
$$;

-- Vazio: ainda não é exigido.
CREATE FUNCTION public.second_factor_enforced_since() RETURNS timestamp with time zone
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$ SELECT since FROM public.auth_second_factor_enforcement $$;

-- Chamada por quem entrega os e-mails, depois de um envio aceito pelo provedor. true: passou a valer agora.
CREATE FUNCTION public.second_factor_start_enforcement() RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  INSERT INTO public.auth_second_factor_enforcement DEFAULT VALUES ON CONFLICT DO NOTHING;
  RETURN FOUND;
END
$$;

-- Quem precisa: por pessoa, somando todas as empresas dela. Trocar de empresa não muda a resposta. É a única lista; permissão nova se
-- classifica em backend/tests/helpers/segundo-fator-por-permissao.ts.
CREATE FUNCTION public.second_factor_required(p_user text) RETURNS boolean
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

-- Situação da pessoa e da sessão. Com a exigência valendo (p_enforced), na primeira vez em que ela precisa o prazo de 7 dias começa.
CREATE FUNCTION public.second_factor_state(p_user uuid, p_session uuid, p_enforced boolean)
    RETURNS TABLE(required boolean, due_at timestamp with time zone, overdue boolean, active_passkeys integer, suspended_passkeys integer, totp boolean,
      proven boolean, email_proven boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  deadline timestamp with time zone;
BEGIN
  IF NOT public.second_factor_required(p_user::text) THEN
    RETURN QUERY SELECT false, NULL::timestamp with time zone, false, 0, 0, false, false, true;
    RETURN;
  END IF;
  SELECT item.due_at INTO deadline FROM public.auth_second_factor_deadlines item WHERE item.user_id = p_user;
  IF deadline IS NULL AND p_enforced THEN
    INSERT INTO public.auth_second_factor_deadlines (user_id, started_at, due_at) VALUES (p_user, now(), now() + '7 days'::interval)
      ON CONFLICT ON CONSTRAINT auth_second_factor_deadlines_pkey DO NOTHING;
    SELECT item.due_at INTO deadline FROM public.auth_second_factor_deadlines item WHERE item.user_id = p_user;
  END IF;
  RETURN QUERY
    SELECT true, deadline, COALESCE(deadline <= now(), false), keys.in_use, keys.set_aside,
      EXISTS (SELECT 1 FROM public.user_totp item WHERE item.user_id = p_user AND item.confirmed_at IS NOT NULL),
      EXISTS (SELECT 1 FROM public.auth_sessions item
               WHERE item.id = p_session AND item.user_id = p_user AND item.second_factor_at IS NOT NULL),
      NOT EXISTS (SELECT 1 FROM public.user_credentials item WHERE item.user_id = p_user AND NOT item.email_verified)
    FROM (SELECT (count(*) FILTER (WHERE item.suspended_at IS NULL))::integer AS in_use,
                 (count(*) FILTER (WHERE item.suspended_at IS NOT NULL))::integer AS set_aside
            FROM public.user_passkeys item WHERE item.user_id = p_user) AS keys;
END
$$;

-- Conta recuperada: o prazo acaba agora, e a pessoa entra só para ativar de novo.
CREATE FUNCTION public.second_factor_end_grace(p_user uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  INSERT INTO public.auth_second_factor_deadlines AS deadline (user_id, started_at, due_at) VALUES (p_user, now(), now())
  ON CONFLICT (user_id) DO UPDATE SET due_at = LEAST(deadline.due_at, EXCLUDED.due_at)
$$;

-- Tem chave de acesso em uso ou aplicativo ligado?
CREATE FUNCTION public.second_factor_has_method(p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT EXISTS (SELECT 1 FROM public.user_passkeys item WHERE item.user_id = p_user AND item.suspended_at IS NULL)
      OR EXISTS (SELECT 1 FROM public.user_totp item WHERE item.user_id = p_user AND item.confirmed_at IS NOT NULL)
$$;

-- Chave de integração: quando a de p_user para (vazio: não para) e se já parou. Para depois do prazo e de um dia inteiro com o último aviso
-- entregue; sem aviso entregue, 30 dias depois do prazo (waiting_notice). p_use: a chave está sendo usada agora, e o prazo de quem a criou
-- começa se ainda não começou.
CREATE FUNCTION public.second_factor_key_stop(p_user uuid, p_enforced boolean, p_use boolean)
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

-- Donos das empresas em que a pessoa está, menos ela: quem recebe o aviso.
CREATE FUNCTION public.second_factor_owner_ids(p_user text) RETURNS TABLE(user_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT owner.user_id FROM public.company_memberships person
    JOIN public.company_memberships owner ON owner.tenant_id = person.tenant_id AND owner.company_id = person.company_id
   WHERE person.user_id = p_user AND person.status = 'active'
     AND owner.status = 'active' AND owner.role IN ('company_owner', 'tenant_owner') AND owner.user_id <> p_user
  UNION
  SELECT owner.user_id FROM public.tenant_memberships person
    JOIN public.tenant_memberships owner ON owner.tenant_id = person.tenant_id
   WHERE person.user_id = p_user AND person.status = 'active'
     AND owner.status = 'active' AND owner.role = 'tenant_owner' AND owner.user_id <> p_user
$$;

-- O dono decide só por quem está inteiramente nas empresas dele, nunca por si nem pela equipe da plataforma.
CREATE FUNCTION public.second_factor_owner_covers(p_owner text, p_user text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT p_owner <> p_user
    AND EXISTS (SELECT 1 FROM public.tenant_memberships person WHERE person.user_id = p_user AND person.status = 'active')
    AND NOT EXISTS (
      SELECT 1 FROM public.tenant_memberships person
       WHERE person.user_id = p_user AND person.status = 'active'
         AND (pg_catalog.starts_with(person.role, 'platform_') OR NOT (
           EXISTS (SELECT 1 FROM public.tenant_memberships owner
                    WHERE owner.user_id = p_owner AND owner.status = 'active' AND owner.role = 'tenant_owner' AND owner.tenant_id = person.tenant_id)
           OR (person.role NOT IN ('tenant_owner', 'tenant_admin') AND EXISTS (
             SELECT 1 FROM public.company_memberships company
              WHERE company.user_id = p_user AND company.status = 'active' AND company.tenant_id = person.tenant_id))))
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.company_memberships person
       WHERE person.user_id = p_user AND person.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM public.tenant_memberships owner
                          WHERE owner.user_id = p_owner AND owner.status = 'active' AND owner.role = 'tenant_owner' AND owner.tenant_id = person.tenant_id)
         AND NOT EXISTS (SELECT 1 FROM public.company_memberships owner
                          JOIN public.tenant_memberships tenant ON tenant.user_id = owner.user_id AND tenant.tenant_id = owner.tenant_id AND tenant.status = 'active'
                          WHERE owner.user_id = p_owner AND owner.status = 'active' AND owner.role IN ('company_owner', 'tenant_owner')
                            AND owner.tenant_id = person.tenant_id AND owner.company_id = person.company_id)
    )
$$;

-- Quem criou chave de integração em uso, tem prazo correndo e ainda não protegeu a conta.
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

-- Quantas dessas pessoas passaram 7 dias do prazo sem que o último aviso fosse entregue a ninguém. Quem entrega os e-mails registra o erro.
CREATE FUNCTION public.second_factor_unwarned_key_creators() RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT count(*)::integer FROM public.second_factor_unprotected_key_creators() creator
   WHERE creator.due_at <= now() - '7 days'::interval
     AND NOT EXISTS (SELECT 1 FROM public.auth_second_factor_key_notices item
                      WHERE item.user_id = creator.user_id AND item.kind = 'reminder' AND item.sent_at IS NOT NULL)
$$;

-- Põe na fila os avisos sobre chaves de integração que vão parar: ao criador e aos donos, no começo do prazo e um dia antes. O aviso que
-- o provedor não aceitou volta à fila depois de uma hora. Quem ativou a proteção sai da lista, e um prazo futuro avisa de novo. Roda a cada
-- poucos segundos: parte de quem criou chave e busca cada pessoa pelo identificador, sem percorrer os usuários.
CREATE FUNCTION public.second_factor_queue_key_notices(p_enforced boolean) RETURNS integer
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

-- Pessoas ativas da empresa que precisam e ainda não têm método em uso. O dono vê o que falta; não faz nada no lugar delas.
CREATE FUNCTION public.list_company_second_factor_pending(p_tenant text, p_company text)
    RETURNS TABLE(user_id uuid, name text, email text, email_proven boolean, due_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT person.id, person.name, person.email,
         NOT EXISTS (SELECT 1 FROM public.user_credentials item WHERE item.user_id = person.id AND NOT item.email_verified), deadline.due_at
    FROM public.company_memberships membership
    JOIN dz23_api.users person ON person.id::text = membership.user_id AND person.status = 'active'
    LEFT JOIN public.auth_second_factor_deadlines deadline ON deadline.user_id = person.id
   WHERE membership.tenant_id = p_tenant AND membership.company_id = p_company AND membership.status = 'active'
     AND NOT public.second_factor_has_method(person.id) AND public.second_factor_required(person.id::text)
   ORDER BY deadline.due_at NULLS LAST, person.name, person.id
$$;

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

CREATE FUNCTION public.close_team_second_factor_request(p_owner text, p_id uuid, p_status text, p_reason text, p_identity_check text, p_refusal text)
    RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF p_status NOT IN ('released', 'refused') THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_DECISION:%', p_status;
  END IF;
  UPDATE public.auth_second_factor_requests request
     SET status = p_status, resolved_at = now(), resolved_by = p_owner, reason = p_reason, identity_check = p_identity_check, refusal = p_refusal
   WHERE request.id = p_id AND request.status = 'open' AND (request.contested_at IS NOT NULL OR request.created_at > now() - '7 days'::interval)
     AND public.second_factor_owner_covers(p_owner, request.user_id::text);
  RETURN FOUND;
END
$$;

DO $sf_functions$
DECLARE
  signature text;
  runtime_role text;
  reserved text;
BEGIN
  -- Uso interno das outras: ninguém de fora chama.
  FOREACH signature IN ARRAY ARRAY['public.second_factor_has_method(uuid)', 'public.second_factor_unprotected_key_creators()'] LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO dz23_migrator', signature);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', signature);
  END LOOP;
  FOREACH signature IN ARRAY ARRAY['public.second_factor_start_enforcement()', 'public.second_factor_queue_key_notices(boolean)',
    'public.second_factor_unwarned_key_creators()'] LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO dz23_migrator', signature);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', signature);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO dz23_scheduler', signature);
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_app', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_function_privilege(runtime_role, signature, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_FUNCTION_ACCESS:%:%', runtime_role, signature;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH signature IN ARRAY ARRAY[
    'public.second_factor_enforced_since()', 'public.second_factor_required(text)', 'public.second_factor_state(uuid, uuid, boolean)',
    'public.second_factor_end_grace(uuid)', 'public.second_factor_contest_request(uuid)', 'public.second_factor_key_stop(uuid, boolean, boolean)',
    'public.second_factor_owner_ids(text)', 'public.second_factor_owner_covers(text, text)', 'public.list_team_second_factor_requests(text)',
    'public.close_team_second_factor_request(text, uuid, text, text, text, text)', 'public.list_company_second_factor_pending(text, text)'] LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO dz23_migrator', signature);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', signature);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO dz23_app', signature);
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_function_privilege(runtime_role, signature, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_FUNCTION_ACCESS:%:%', runtime_role, signature;
      END IF;
    END LOOP;
  END LOOP;
  GRANT EXECUTE ON FUNCTION public.second_factor_enforced_since() TO dz23_scheduler;
  FOREACH reserved IN ARRAY ARRAY['public.auth_second_factor_deadlines', 'public.auth_second_factor_enforcement', 'public.auth_second_factor_key_notices'] LOOP
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, reserved, 'SELECT') OR pg_catalog.has_table_privilege(runtime_role, reserved, 'INSERT')
         OR pg_catalog.has_table_privilege(runtime_role, reserved, 'UPDATE') OR pg_catalog.has_table_privilege(runtime_role, reserved, 'DELETE') THEN
        RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_TABLE_ACCESS:%:%', runtime_role, reserved;
      END IF;
    END LOOP;
  END LOOP;
END
$sf_functions$;

SET LOCAL search_path TO DEFAULT;
