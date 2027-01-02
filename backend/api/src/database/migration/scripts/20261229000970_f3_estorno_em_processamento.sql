-- REQ-F3-020: estorno parcial em processamento e estorno de cobrança desconhecida. Migração para a frente, na transação do motor, como dz23_migrator.
-- Não altera dado existente; a versão anterior do app continua funcionando com ela.
--
--   1. public.fin_refund_notices: novo motivo 'em_processamento' (o provedor mostra um estorno que ainda não concluiu).
--   2. public.provider_unknown_refunds: estorno avisado de uma cobrança que o DZ23 não conhece. Não tem empresa; só códigos do provedor, valor e
--      datas, nenhum dado de pessoa. Não é apagado e só é encerrado uma vez, com motivo e quem encerrou.
--   3. dz23_private.keep_unknown_refund: o aviso já verificado guarda a linha, uma por aviso.
--      dz23_private.list_unknown_refunds e close_unknown_refund: só no escopo de plataforma (administração master).
--
-- Reversão manual: scripts/down/20261229000970_f3_estorno_em_processamento.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3_estorno_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_EM_PROCESSAMENTO_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3_estorno_role$;

ALTER TABLE public.fin_refund_notices DROP CONSTRAINT fin_refund_notices_reason_check,
  ADD CONSTRAINT fin_refund_notices_reason_check CHECK ((last_reason IS NULL)
    OR (last_reason = ANY (ARRAY['sem_valor'::text, 'em_processamento'::text, 'sem_resposta'::text, 'sem_credencial'::text, 'falha'::text])));

CREATE TABLE public.provider_unknown_refunds (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    provider text NOT NULL,
    provider_charge_id text NOT NULL,
    event_id text NOT NULL,
    refund_total_cents bigint,
    received_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    closed_at timestamp with time zone,
    closed_by text,
    close_reason text,
    CONSTRAINT provider_unknown_refunds_pkey PRIMARY KEY (id),
    CONSTRAINT provider_unknown_refunds_event_key UNIQUE (provider, event_id),
    CONSTRAINT provider_unknown_refunds_provider_check CHECK (provider ~ '^(pix_bcb|stripe|parceiro_[a-z0-9_]{1,40})$'::text),
    CONSTRAINT provider_unknown_refunds_ref_check CHECK (pg_catalog.char_length(provider_charge_id) BETWEEN 1 AND 255 AND pg_catalog.char_length(event_id) BETWEEN 1 AND 255),
    CONSTRAINT provider_unknown_refunds_cents_check CHECK ((refund_total_cents IS NULL) OR (refund_total_cents BETWEEN 1 AND 9007199254740991)),
    CONSTRAINT provider_unknown_refunds_close_check CHECK ((closed_at IS NULL AND closed_by IS NULL AND close_reason IS NULL)
      OR (closed_at IS NOT NULL AND pg_catalog.char_length(closed_by) BETWEEN 1 AND 200 AND pg_catalog.char_length(close_reason) BETWEEN 3 AND 500))
);
COMMENT ON TABLE public.provider_unknown_refunds IS
  'REQ-F3-020: estorno avisado pelo provedor de uma cobrança que o DZ23 não conhece. Sem empresa; a administração master confere no provedor e encerra com motivo.';
CREATE INDEX provider_unknown_refunds_open_idx ON public.provider_unknown_refunds USING btree (received_at, id) WHERE (closed_at IS NULL);

CREATE FUNCTION dz23_private.provider_unknown_refund_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP <> 'UPDATE' OR OLD.closed_at IS NOT NULL OR NEW.closed_at IS NULL
     OR (NEW.id, NEW.provider, NEW.provider_charge_id, NEW.event_id, NEW.refund_total_cents, NEW.received_at)
        IS DISTINCT FROM (OLD.id, OLD.provider, OLD.provider_charge_id, OLD.event_id, OLD.refund_total_cents, OLD.received_at) THEN
    RAISE EXCEPTION 'PROVIDER_UNKNOWN_REFUND_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'O estorno não é apagado, não muda de conteúdo e só é encerrado uma vez.';
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.provider_unknown_refund_guard() FROM PUBLIC;
CREATE TRIGGER trg_provider_unknown_refunds_guard BEFORE UPDATE OR DELETE ON public.provider_unknown_refunds
  FOR EACH ROW EXECUTE FUNCTION dz23_private.provider_unknown_refund_guard();

ALTER TABLE public.provider_unknown_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_unknown_refunds FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_unknown_refunds_migrator ON public.provider_unknown_refunds TO dz23_migrator USING (true) WITH CHECK (true);
-- Ninguém além do dono toca a tabela: tudo passa pelas funções abaixo.
REVOKE ALL ON TABLE public.provider_unknown_refunds FROM PUBLIC;
REVOKE ALL ON TABLE public.provider_unknown_refunds FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

CREATE FUNCTION dz23_private.keep_unknown_refund(p_provider text, p_provider_charge_id text, p_event_id text, p_refund_total_cents bigint) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
  INSERT INTO public.provider_unknown_refunds (provider, provider_charge_id, event_id, refund_total_cents)
  VALUES (p_provider, p_provider_charge_id, p_event_id, p_refund_total_cents)
  ON CONFLICT (provider, event_id) DO NOTHING
$function$;
REVOKE ALL ON FUNCTION dz23_private.keep_unknown_refund(text, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.keep_unknown_refund(text, text, text, bigint) TO dz23_app;

CREATE FUNCTION dz23_private.list_unknown_refunds(p_limit integer)
    RETURNS TABLE(id uuid, provider text, provider_charge_id text, event_id text, refund_total_cents bigint, received_at timestamp with time zone, total bigint)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT u.id, u.provider, u.provider_charge_id, u.event_id, u.refund_total_cents, u.received_at, pg_catalog.count(*) OVER ()
    FROM public.provider_unknown_refunds AS u
   WHERE u.closed_at IS NULL
   ORDER BY u.received_at, u.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
END
$function$;
REVOKE ALL ON FUNCTION dz23_private.list_unknown_refunds(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.list_unknown_refunds(integer) TO dz23_app;

CREATE FUNCTION dz23_private.close_unknown_refund(p_id uuid, p_reason text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  UPDATE public.provider_unknown_refunds AS u
     SET closed_at = pg_catalog.now(), close_reason = p_reason, closed_by = pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'))
   WHERE u.id = p_id AND u.closed_at IS NULL;
  RETURN FOUND;
END
$function$;
REVOKE ALL ON FUNCTION dz23_private.close_unknown_refund(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.close_unknown_refund(uuid, text) TO dz23_app;

SET LOCAL search_path TO DEFAULT;
