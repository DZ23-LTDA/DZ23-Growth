-- Desfaz a 20261128210000_omnichannel_lease_exhausted_sent.sql (F0-D8e, lease esgotado com id do provedor conclui como enviado).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128210000_omnichannel_lease_exhausted_sent.sql  COMMIT;
-- Depois apague a linha 20261128210000_omnichannel_lease_exhausted_sent.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Volta public.claim_omnichannel_outbox(integer, integer, text[]) ao corpo da 20261128160000 (CREATE OR
-- REPLACE: dono, SECURITY DEFINER e EXECUTE do worker ficam). Com ele, lease esgotado de envio que já tem
-- id do provedor volta a terminar em dead_letter (a mensagem continua entregue; só a fila mostra falha).
--
-- Não recusa por dado: não apaga nem altera dado.
-- O que se perde: nada de dado; só o corpo da função.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d8e_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d8e_down_role$;

CREATE OR REPLACE FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer, p_effects text[]) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, lease_owner text, lease_token uuid, lease_expires_at timestamp with time zone, correlation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
  v_owner text := pg_catalog.format('%s:%s', SESSION_USER, pg_catalog.pg_backend_pid());
  v_max_attempts constant integer := 5;
  v_dead record;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 100 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_BATCH_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_lease_ms IS NULL OR p_lease_ms < 300 OR p_lease_ms > 600000 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_LEASE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_effects IS NULL OR pg_catalog.cardinality(p_effects) = 0 OR pg_catalog.array_position(p_effects, NULL) IS NOT NULL
     OR NOT (p_effects <@ ARRAY['inbound_received', 'outbound_send']::text[]) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_EFFECTS_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;

  -- Lease esgotado: dead_letter; envio iniciado sem id do provedor = incerto (não reenvia).
  FOR v_dead IN
    WITH exhausted AS (
      SELECT outbox.id
      FROM public.inbox_channel_outbox AS outbox
      WHERE outbox.effect = ANY (p_effects)
        AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
        AND outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now()
        AND outbox.attempts + 1 >= v_max_attempts
      ORDER BY outbox.next_attempt_at, outbox.created_at
      FOR UPDATE SKIP LOCKED
      LIMIT p_batch
    )
    UPDATE public.inbox_channel_outbox AS outbox SET
      attempts = outbox.attempts + 1,
      status = 'dead_letter',
      lease_owner = NULL,
      lease_token = NULL,
      lease_expires_at = NULL,
      reason_code = CASE WHEN outbox.effect = 'outbound_send' AND outbox.dispatch_token IS NOT NULL AND outbox.provider_message_id IS NULL
        THEN 'OMNICHANNEL_DISPATCH_UNCERTAIN' ELSE 'OUTBOX_LEASE_EXHAUSTED' END,
      updated_at = pg_catalog.now()
    FROM exhausted
    WHERE outbox.id = exhausted.id
    RETURNING outbox.id AS outbox_id, outbox.tenant_id AS outbox_tenant_id, outbox.company_id AS outbox_company_id,
      outbox.message_id AS outbox_message_id, outbox.effect AS outbox_effect, outbox.reason_code AS outbox_reason_code,
      outbox.provider_message_id AS outbox_provider_message_id
  LOOP
    IF v_dead.outbox_effect = 'outbound_send' AND v_dead.outbox_provider_message_id IS NULL THEN
      PERFORM public.omnichannel_outbox_settle_message(v_dead.outbox_tenant_id, v_dead.outbox_company_id, v_dead.outbox_message_id, v_dead.outbox_id,
        CASE WHEN v_dead.outbox_reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN' THEN 'uncertain' ELSE 'failed' END,
        v_dead.outbox_reason_code, 'OUTBOX_LEASE_EXHAUSTED');
    END IF;
  END LOOP;

  RETURN QUERY
  WITH candidates AS (
    SELECT outbox.id, outbox.status = 'processing' AS recovering
    FROM public.inbox_channel_outbox AS outbox
    WHERE outbox.effect = ANY (p_effects)
      AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
      AND ((outbox.status = 'pending' AND outbox.next_attempt_at <= pg_catalog.now())
        OR (outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now() AND outbox.attempts + 1 < v_max_attempts))
    ORDER BY outbox.next_attempt_at, outbox.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT p_batch
  ), claimed AS (
    UPDATE public.inbox_channel_outbox AS outbox SET
      attempts = outbox.attempts + CASE WHEN candidates.recovering THEN 1 ELSE 0 END,
      status = 'processing',
      lease_owner = v_owner,
      lease_token = pg_catalog.gen_random_uuid(),
      lease_expires_at = pg_catalog.now() + (p_lease_ms * interval '1 millisecond'),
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
  ORDER BY claimed.next_attempt_at, claimed.created_at;
END;
$$;

SET LOCAL search_path TO DEFAULT;
