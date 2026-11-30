-- F0-D8 (A06): processo dedicado da fila do omnichannel com papel de banco próprio.
-- Migração para a frente sobre a linha de base e a C4; roda na transação do motor.
--
-- O papel dz23_omnichannel_worker não tem privilégio em tabela nenhuma: alcança a fila
-- public.inbox_channel_outbox só por três funções SECURITY DEFINER (search_path fixo, sem
-- PUBLIC, EXECUTE só para ele):
--   * claim_omnichannel_outbox(batch, lease_ms)  reclama linhas vencidas com lease novo;
--   * complete_omnichannel_outbox(id, token, s)  conclui ('completed'), devolve com tentativa
--                                                contada ('failed') ou renova ('processing');
--   * omnichannel_outbox_backlog()               agregado para o health (sem dado de linha).
--
-- Escopo por inquilino: se a transação traz dz23.tenant_id e dz23.company_id, as funções só
-- enxergam linhas desse par (as duas chaves juntas ou nenhuma; metade falha fechado). Sem
-- escopo, o worker drena a fila de todos os inquilinos, e cada linha devolvida carrega o
-- próprio tenant_id/company_id.
--
-- Efeitos: o worker reclama e conclui só `inbound_received`, que não tem efeito externo.
-- O envio `outbound_send` (WhatsApp/Evolution) precisa do contexto da API — instância da
-- empresa, mídia e credencial da integração — que este papel não alcança por desenho; por
-- isso continua com o worker da API, e esta função não toca nessas linhas (reclamar e
-- falhar sem transporte mandaria a mensagem para dead_letter). Pendência registrada.
--
-- Papel criado só se faltar, sempre sem LOGIN e sem senha; login e senha são do operador
-- (scripts/banco-v1-bootstrap.sh no local, passo de bootstrap no CI).

SET LOCAL lock_timeout = 0;
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

-- 1. Papel do worker.
DO $omnichannel_worker_role$
BEGIN
  -- As funções SECURITY DEFINER rodam como o dono: precisa ser o migrador (a política
  -- irrestrita da fila abaixo é dele) ou um superusuário local.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dz23_omnichannel_worker') THEN
    BEGIN
      CREATE ROLE dz23_omnichannel_worker NOLOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'DZ23_DATABASE_ROLE_REQUIRED:dz23_omnichannel_worker'
        USING HINT = 'Crie o papel (NOSUPERUSER NOINHERIT NOBYPASSRLS) antes de rodar a migração.';
    END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'dz23_omnichannel_worker' AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'DZ23_DATABASE_ROLE_MUST_NOT_BYPASS_RLS:dz23_omnichannel_worker';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dz23_omnichannel_worker' AND rolinherit) THEN
    RAISE EXCEPTION 'DZ23_DATABASE_ROLE_MUST_BE_NOINHERIT:dz23_omnichannel_worker';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member ON member.oid = m.member
    WHERE member.rolname = 'dz23_omnichannel_worker'
  ) THEN
    RAISE EXCEPTION 'DZ23_RUNTIME_ROLE_MEMBERSHIP_FORBIDDEN:dz23_omnichannel_worker';
  END IF;
END
$omnichannel_worker_role$;

-- Nenhum privilégio direto em tabela ou sequência (nem por engano de operador).
REVOKE ALL ON ALL TABLES IN SCHEMA public, dz23_api, dz23_private FROM dz23_omnichannel_worker;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public, dz23_api, dz23_private FROM dz23_omnichannel_worker;

-- 2. O migrador (dono das tabelas e das funções abaixo) enxerga a fila de todos os
-- inquilinos, como nas tabelas da C4. A aplicação continua presa a inbox_channel_outbox_scope.
CREATE POLICY inbox_channel_outbox_migrator ON public.inbox_channel_outbox TO dz23_migrator USING (true) WITH CHECK (true);

-- 3. Funções da fila.

-- FUNCTION: public.claim_omnichannel_outbox(integer, integer)
CREATE FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, lease_owner text, lease_token uuid, lease_expires_at timestamp with time zone, correlation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
  v_owner text := pg_catalog.format('%s:%s', SESSION_USER, pg_catalog.pg_backend_pid());
  v_max_attempts constant integer := 5;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 100 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_BATCH_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_lease_ms IS NULL OR p_lease_ms < 300 OR p_lease_ms > 600000 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_LEASE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT outbox.id, outbox.status = 'processing' AS recovering
    FROM public.inbox_channel_outbox AS outbox
    WHERE outbox.effect = 'inbound_received'
      AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
      AND ((outbox.status = 'pending' AND outbox.next_attempt_at <= pg_catalog.now())
        OR (outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now()))
    ORDER BY outbox.next_attempt_at, outbox.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT p_batch
  ), claimed AS (
    UPDATE public.inbox_channel_outbox AS outbox SET
      attempts = outbox.attempts + CASE WHEN candidates.recovering THEN 1 ELSE 0 END,
      status = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN 'dead_letter' ELSE 'processing' END,
      lease_owner = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN NULL ELSE v_owner END,
      lease_token = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN NULL ELSE pg_catalog.gen_random_uuid() END,
      lease_expires_at = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN NULL
        ELSE pg_catalog.now() + (p_lease_ms * interval '1 millisecond') END,
      reason_code = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN 'OUTBOX_LEASE_EXHAUSTED' ELSE NULL END,
      updated_at = pg_catalog.now()
    FROM candidates
    WHERE outbox.id = candidates.id
    RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
      outbox.attempts, outbox.next_attempt_at, outbox.lease_owner, outbox.lease_token, outbox.lease_expires_at,
      outbox.correlation_id, outbox.created_at
  )
  SELECT claimed.id, claimed.tenant_id, claimed.company_id, claimed.message_id, claimed.effect, claimed.status,
    claimed.attempts, claimed.next_attempt_at, claimed.lease_owner, claimed.lease_token, claimed.lease_expires_at,
    claimed.correlation_id
  FROM claimed
  WHERE claimed.status = 'processing'
  ORDER BY claimed.next_attempt_at, claimed.created_at;
END;
$$;

-- FUNCTION: public.complete_omnichannel_outbox(uuid, uuid, text)
CREATE FUNCTION public.complete_omnichannel_outbox(p_id uuid, p_token uuid, p_status text) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, correlation_id uuid, reason_code text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
  v_max_attempts constant integer := 5;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('completed', 'failed', 'processing') THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_STATUS_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN;
  END IF;

  -- Só a linha com este lease vivo, no escopo da transação quando houver.
  RETURN QUERY
  UPDATE public.inbox_channel_outbox AS outbox SET
    status = CASE p_status
      WHEN 'completed' THEN 'completed'
      WHEN 'processing' THEN 'processing'
      ELSE CASE WHEN outbox.attempts + 1 >= v_max_attempts THEN 'dead_letter' ELSE 'pending' END
    END,
    attempts = outbox.attempts + CASE WHEN p_status = 'failed' THEN 1 ELSE 0 END,
    next_attempt_at = CASE WHEN p_status = 'failed'
      THEN pg_catalog.now() + LEAST(interval '5 minutes', interval '1 second' * pg_catalog.power(2, outbox.attempts + 1))
      ELSE outbox.next_attempt_at END,
    reason_code = CASE WHEN p_status = 'failed' THEN 'OMNICHANNEL_WORKER_FAILED' ELSE outbox.reason_code END,
    lease_owner = CASE WHEN p_status = 'processing' THEN outbox.lease_owner ELSE NULL END,
    lease_token = CASE WHEN p_status = 'processing' THEN outbox.lease_token ELSE NULL END,
    -- Renovar mantém a duração original do lease (o claim grava updated_at no mesmo instante).
    lease_expires_at = CASE WHEN p_status = 'processing'
      THEN pg_catalog.now() + (outbox.lease_expires_at - outbox.updated_at) ELSE NULL END,
    completed_at = CASE WHEN p_status = 'completed' THEN pg_catalog.now() ELSE outbox.completed_at END,
    updated_at = pg_catalog.now()
  WHERE outbox.id = p_id
    AND outbox.effect = 'inbound_received'
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.lease_expires_at > pg_catalog.now()
    AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
  RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
    outbox.attempts, outbox.next_attempt_at, outbox.correlation_id, outbox.reason_code;
END;
$$;

-- FUNCTION: public.omnichannel_outbox_backlog()
-- Agregado da fila inteira (os dois efeitos): é o que o operador precisa ver no health.
CREATE FUNCTION public.omnichannel_outbox_backlog() RETURNS TABLE(backlog bigint, oldest_pending_seconds double precision)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.count(*)::bigint AS backlog,
    COALESCE(EXTRACT(EPOCH FROM (pg_catalog.now() - pg_catalog.min(outbox.created_at)
      FILTER (WHERE outbox.status = 'pending')))::double precision, 0) AS oldest_pending_seconds
  FROM public.inbox_channel_outbox AS outbox
  WHERE outbox.status IN ('pending', 'processing')
    AND (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '') IS NULL
      OR (outbox.tenant_id = pg_catalog.current_setting('dz23.tenant_id', true)
        AND outbox.company_id = pg_catalog.current_setting('dz23.company_id', true)))
$$;

-- ACL: só o worker executa.
REVOKE ALL ON FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer) TO dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION public.complete_omnichannel_outbox(p_id uuid, p_token uuid, p_status text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.complete_omnichannel_outbox(p_id uuid, p_token uuid, p_status text) TO dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION public.omnichannel_outbox_backlog() FROM PUBLIC;
GRANT ALL ON FUNCTION public.omnichannel_outbox_backlog() TO dz23_omnichannel_worker;

-- 4. Falha fechado se sobrar privilégio além das funções.
DO $omnichannel_worker_check$
DECLARE
  leaked text;
BEGIN
  SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I', n.nspname, c.relname), ', ')
  INTO leaked
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('public', 'dz23_api', 'dz23_private')
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND ((c.relkind <> 'S' AND pg_catalog.has_table_privilege('dz23_omnichannel_worker', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'))
      OR (c.relkind = 'S' AND pg_catalog.has_sequence_privilege('dz23_omnichannel_worker', c.oid, 'USAGE, SELECT, UPDATE')));
  IF leaked IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_TABLE_PRIVILEGE:%', leaked;
  END IF;

  IF NOT pg_catalog.has_function_privilege('dz23_omnichannel_worker', 'public.claim_omnichannel_outbox(integer, integer)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_omnichannel_worker', 'public.complete_omnichannel_outbox(uuid, uuid, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_omnichannel_worker', 'public.omnichannel_outbox_backlog()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FUNCTION_GRANT_MISSING';
  END IF;
  IF pg_catalog.has_function_privilege('dz23_app', 'public.claim_omnichannel_outbox(integer, integer)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'public.complete_omnichannel_outbox(uuid, uuid, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'public.omnichannel_outbox_backlog()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FUNCTION_LEAKED_TO_APP';
  END IF;
END
$omnichannel_worker_check$;

-- Devolve o search_path da sessão: o motor grava o ledger nesta mesma transação.
SET LOCAL search_path TO DEFAULT;
