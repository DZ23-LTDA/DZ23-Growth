-- F7-B7 (R-F7-47 e 49): a cobrança por WhatsApp sai pela fila única. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Número reservado pelo plano da F7 para a B7 (20270101000800).
--
--   fin_dunning_dispatches.inbox_message_id   a mensagem do atendimento que leva esta cobrança. Vazio = despacho de e-mail, SMS ou de
--                                             antes desta versão. A chave é conferida no COMMIT: a reserva do dia vem antes da mensagem.
--   fin_dunning_dispatch_guard                a ligação não muda; incerta -> enviada só quando a mensagem está na fila.
--   list_due_omnichannel_outbox_scopes        empresas com linha vencida na fila, para a rotina de 1 minuto da API. Devolve só ids.
--
-- Travas: coluna nova sem valor padrão, sem reescrever a tabela. Nenhum despacho antigo é ligado, reaberto nem reenviado.
-- Reversão manual: scripts/down/20270101000800_f7_cobranca_na_fila.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7b7_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['fin_dunning_dispatches', 'inbox_messages', 'inbox_channel_outbox', 'messaging_dunning_consent'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_name) THEN
      RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7b7_role$;

ALTER TABLE public.fin_dunning_dispatches ADD COLUMN inbox_message_id uuid;
ALTER TABLE public.fin_dunning_dispatches
  ADD CONSTRAINT fin_dunning_dispatches_inbox_message_check CHECK (inbox_message_id IS NULL OR channel = 'whatsapp'::text),
  ADD CONSTRAINT fin_dunning_dispatches_inbox_message_fk FOREIGN KEY (tenant_id, company_id, inbox_message_id) REFERENCES public.inbox_messages (tenant_id, company_id, id)
    DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX uq_fin_dunning_dispatches_inbox_message ON public.fin_dunning_dispatches USING btree (tenant_id, company_id, inbox_message_id) WHERE (inbox_message_id IS NOT NULL);
COMMENT ON COLUMN public.fin_dunning_dispatches.inbox_message_id IS 'F7-B7: mensagem da fila única que leva esta cobrança. Não muda.';

CREATE OR REPLACE FUNCTION dz23_private.fin_dunning_dispatch_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'enviando' OR NEW.provider_message_id IS NOT NULL OR NEW.finished_at IS NOT NULL THEN
      RAISE EXCEPTION 'DUNNING_DISPATCH_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_DISPATCH_STATUS_INVALID',
        DETAIL = 'O despacho nasce enviando.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.party_id IS DISTINCT FROM OLD.party_id OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.local_date IS DISTINCT FROM OLD.local_date
     OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.attempted_at IS DISTINCT FROM OLD.attempted_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.inbox_message_id IS DISTINCT FROM OLD.inbox_message_id THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE',
      DETAIL = 'O despacho não muda de cliente, canal, dia, provedor nem mensagem.';
  END IF;
  -- F7-B7: o aviso do provedor pode provar, depois, que a mensagem incerta da fila saiu. Só esse passo, e só pela fila.
  IF OLD.status = 'incerta' AND NEW.status = 'enviada' AND OLD.inbox_message_id IS NOT NULL THEN
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF OLD.status <> 'enviando' OR NEW.status <> ALL (ARRAY['enviada', 'falhou', 'incerta']) THEN
    RAISE EXCEPTION 'DUNNING_DISPATCH_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_DISPATCH_FINAL',
      DETAIL = pg_catalog.format('O despacho não passa de %s para %s.', OLD.status, NEW.status);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;

CREATE FUNCTION public.list_due_omnichannel_outbox_scopes(p_limit integer) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $scopes$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPES_LIMIT_INVALID' USING ERRCODE = '22023';
  END IF;
  -- A mais atrasada primeiro. Quem reclama a linha continua sendo o claim, sob a RLS da empresa.
  RETURN QUERY
    SELECT o.tenant_id, o.company_id
      FROM public.inbox_channel_outbox AS o
     WHERE (o.status = 'pending' AND o.next_attempt_at <= pg_catalog.now())
        OR (o.status = 'processing' AND o.lease_expires_at <= pg_catalog.now())
     GROUP BY o.tenant_id, o.company_id
     ORDER BY pg_catalog.min(o.next_attempt_at)
     LIMIT p_limit;
END;
$scopes$;
ALTER FUNCTION public.list_due_omnichannel_outbox_scopes(integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION public.list_due_omnichannel_outbox_scopes(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.list_due_omnichannel_outbox_scopes(integer) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION public.list_due_omnichannel_outbox_scopes(integer) TO dz23_app;

DO $f7b7_check$
DECLARE
  v_oid oid := 'public.list_due_omnichannel_outbox_scopes(integer)'::pg_catalog.regprocedure;
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_oid AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog'])
     OR NOT pg_catalog.has_function_privilege('dz23_app', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_FUNCTION_UNSAFE:%', 'list_due_omnichannel_outbox_scopes';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['public', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(v_role, v_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_FUNCTION_UNSAFE:%', v_role;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.fin_dunning_dispatches'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_RLS_MISSING:%', 'fin_dunning_dispatches';
  END IF;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_dunning_dispatches', 'inbox_message_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_PRIVILEGE:%', 'inbox_message_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgname = 'trg_fin_dunning_dispatches_guard') THEN
    RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_TRIGGER_MISSING';
  END IF;
END
$f7b7_check$;

SET LOCAL search_path TO DEFAULT;
