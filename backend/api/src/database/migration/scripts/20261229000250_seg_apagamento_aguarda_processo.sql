-- SEG-13 (R-SEG-19): o apagamento a pedido do titular espera enquanto houver processo aberto ligado à pessoa.
-- Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- public.privacy_erase_suspensions: uma linha por pedido que precisou esperar: desde quando, por quais processos (hold_ids, de
-- privacy_legal_holds) e motivos, quando foi retomado e, se for o caso, a decisão de quem administra a empresa de seguir assim mesmo
-- (motivo, quem e quando). A decisão vale só para os processos citados nela (decided_holds); qualquer outro faz o pedido esperar.
-- O gatilho garante no banco que a decisão cita processo aberto da mesma empresa, só cresce e leva a hora do servidor.
--
-- RLS: ENABLE + FORCE, só a empresa da sessão. dz23_app sem DELETE e sem trocar o pedido nem a pessoa.
-- Dados: a migração não altera nenhuma linha. Reversão manual: scripts/down/20261229000250_seg_apagamento_aguarda_processo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $segproc_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$segproc_role$;

CREATE TABLE public.privacy_erase_suspensions (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    request_id uuid NOT NULL,
    party_id uuid NOT NULL,
    reasons text[] NOT NULL,
    hold_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    suspended_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    resumed_at timestamp with time zone,
    decision_reason text,
    decided_by text,
    decided_at timestamp with time zone,
    decided_holds uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT privacy_erase_suspensions_pkey PRIMARY KEY (tenant_id, company_id, request_id),
    CONSTRAINT privacy_erase_suspensions_request_fkey FOREIGN KEY (tenant_id, company_id, request_id)
      REFERENCES public.privacy_subject_requests(tenant_id, company_id, id),
    CONSTRAINT privacy_erase_suspensions_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT privacy_erase_suspensions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT privacy_erase_suspensions_reasons_check CHECK (pg_catalog.cardinality(reasons) BETWEEN 1 AND 5
      AND reasons <@ ARRAY['processo_judicial', 'processo_administrativo', 'fiscalizacao', 'parcelamento_fiscal', 'outro']),
    CONSTRAINT privacy_erase_suspensions_decision_check CHECK ((decision_reason IS NULL AND decided_by IS NULL AND decided_at IS NULL AND pg_catalog.cardinality(decided_holds) = 0)
      OR (decision_reason IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND pg_catalog.cardinality(decided_holds) > 0
          AND pg_catalog.char_length(pg_catalog.btrim(decision_reason)) >= 10 AND pg_catalog.char_length(decision_reason) <= 1000 AND pg_catalog.char_length(decided_by) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_erase_suspensions_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200)
);
COMMENT ON TABLE public.privacy_erase_suspensions IS 'SEG-13 (R-SEG-19): pedido de apagamento à espera do fim de um processo ligado à pessoa, ou retomado por decisão registrada.';
CREATE INDEX privacy_erase_suspensions_waiting_idx ON public.privacy_erase_suspensions USING btree (tenant_id, company_id, party_id) WHERE (resumed_at IS NULL);

-- SECURITY INVOKER: vale para o app e para o dono; quem grava só enxerga os processos da própria empresa.
CREATE FUNCTION dz23_private.privacy_erase_suspension_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_new uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.decided_at IS NOT NULL OR NEW.decision_reason IS NOT NULL OR NEW.decided_by IS NOT NULL OR pg_catalog.cardinality(NEW.decided_holds) > 0 THEN
      RAISE EXCEPTION 'PRIVACY_ERASE_DECISION_INVALID' USING ERRCODE = '42501', DETAIL = 'A espera nasce sem decisão.';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.decision_reason, NEW.decided_by, NEW.decided_at, NEW.decided_holds)
     IS NOT DISTINCT FROM ROW(OLD.decision_reason, OLD.decided_by, OLD.decided_at, OLD.decided_holds) THEN
    RETURN NEW;
  END IF;
  v_new := ARRAY(SELECT DISTINCT item FROM pg_catalog.unnest(NEW.decided_holds) AS item WHERE item <> ALL (OLD.decided_holds));
  IF NOT (NEW.decided_holds @> OLD.decided_holds) OR pg_catalog.cardinality(v_new) = 0
     OR (SELECT pg_catalog.count(*) FROM public.privacy_legal_holds AS h
          WHERE h.tenant_id = NEW.tenant_id AND h.company_id = NEW.company_id AND h.released_at IS NULL AND h.id = ANY (v_new)) <> pg_catalog.cardinality(v_new) THEN
    RAISE EXCEPTION 'PRIVACY_ERASE_DECISION_INVALID' USING ERRCODE = '42501',
      DETAIL = 'A decisão cita processos abertos da mesma empresa; a anterior não se altera.';
  END IF;
  NEW.decided_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.privacy_erase_suspension_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_erase_suspension_guard() FROM PUBLIC;
CREATE TRIGGER trg_privacy_erase_suspensions_guard BEFORE INSERT OR UPDATE ON public.privacy_erase_suspensions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_erase_suspension_guard();

ALTER TABLE public.privacy_erase_suspensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_erase_suspensions FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_erase_suspensions_app_select ON public.privacy_erase_suspensions FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_suspensions_app_insert ON public.privacy_erase_suspensions FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_suspensions_app_update ON public.privacy_erase_suspensions FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_suspensions_migrator ON public.privacy_erase_suspensions TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.privacy_erase_suspensions FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_erase_suspensions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.privacy_erase_suspensions TO dz23_app;
GRANT UPDATE (reasons, hold_ids, suspended_at, resumed_at, decision_reason, decided_by, decided_at, decided_holds, updated_at) ON TABLE public.privacy_erase_suspensions TO dz23_app;

-- Conferência final. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $segproc_check$
DECLARE
  runtime_role text;
  privilege text;
BEGIN
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.privacy_erase_suspensions'::regclass)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = 'public.privacy_erase_suspensions'::regclass) <> 4 THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_RLS_MISSING';
  END IF;
  FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', 'public.privacy_erase_suspensions', privilege) <> (privilege IN ('SELECT', 'INSERT')) THEN
      RAISE EXCEPTION 'DZ23_SEG_PROCESSO_APP_PRIVILEGE:%', privilege;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.privacy_erase_suspensions', privilege) THEN
        RAISE EXCEPTION 'DZ23_SEG_PROCESSO_RUNTIME_ACCESS:%:%', runtime_role, privilege;
      END IF;
    END LOOP;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.privacy_erase_suspensions', 'party_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_COLUMN_PRIVILEGE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.privacy_erase_suspensions'::regclass AND tgname = 'trg_privacy_erase_suspensions_guard' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_GUARD_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_erase_suspension_guard()', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_SEG_PROCESSO_GUARD_ACCESS:%', runtime_role;
    END IF;
  END LOOP;
END
$segproc_check$;

SET LOCAL search_path TO DEFAULT;
