-- REQ-F3-020/022: fila do aviso de estorno. Migração para a frente, na transação do motor, como dz23_migrator. Não altera dado existente e a
-- versão anterior do app continua funcionando com ela (INSERT ... ON CONFLICT DO NOTHING sem alvo).
--
--   1. public.fin_refund_notices: um aviso de estorno por linha, guardado antes de ser registrado. Fica 'pendente' até virar a pendência "estorno no
--      provedor"; não é apagado nem reaberto (gatilho e privilégios). Só ids, valores e datas: nenhum dado de pessoa e nenhum corpo de aviso.
--   2. public.fin_unapplied_payments.refund_total_cents: total já estornado no provedor a que a linha chegou. A chave única passa a contar com
--      ele, para a mesma cobrança ter mais de um estorno. Os outros motivos seguem com uma linha por pagamento.
--
-- Reversão manual: scripts/down/20261229000955_f3_estorno_na_fila.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3_estorno_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_NA_FILA_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3_estorno_role$;

CREATE TABLE public.fin_refund_notices (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    charge_id uuid NOT NULL,
    provider text NOT NULL,
    provider_charge_id text NOT NULL,
    event_id text NOT NULL,
    payload_sha256 text NOT NULL,
    refund_total_cents bigint,
    total_unknown boolean DEFAULT false NOT NULL,
    fee_refunded_cents bigint,
    occurred_at timestamp with time zone NOT NULL,
    occurred_on date NOT NULL,
    received_at timestamp with time zone NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_reason text,
    status text DEFAULT 'pendente'::text NOT NULL,
    applied_at timestamp with time zone,
    created_by text NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fin_refund_notices_pkey PRIMARY KEY (id),
    CONSTRAINT fin_refund_notices_event_key UNIQUE (tenant_id, company_id, provider, event_id),
    CONSTRAINT fin_refund_notices_charge_fkey FOREIGN KEY (tenant_id, company_id, charge_id) REFERENCES public.fin_charges(tenant_id, company_id, id),
    CONSTRAINT fin_refund_notices_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_refund_notices_provider_check CHECK (provider ~ '^(pix_bcb|stripe|parceiro_[a-z0-9_]{1,40})$'::text),
    CONSTRAINT fin_refund_notices_ref_check CHECK (pg_catalog.btrim(provider_charge_id) <> '' AND pg_catalog.char_length(provider_charge_id) <= 255
      AND pg_catalog.char_length(event_id) BETWEEN 1 AND 255 AND payload_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fin_refund_notices_cents_check CHECK (((refund_total_cents IS NULL) OR (refund_total_cents BETWEEN 1 AND 9007199254740991))
      AND ((fee_refunded_cents IS NULL) OR (fee_refunded_cents BETWEEN 0 AND 9007199254740991)) AND (NOT total_unknown OR refund_total_cents IS NULL)),
    CONSTRAINT fin_refund_notices_attempts_check CHECK (attempts BETWEEN 0 AND 1000000),
    CONSTRAINT fin_refund_notices_reason_check CHECK ((last_reason IS NULL) OR (last_reason = ANY (ARRAY['sem_valor'::text, 'sem_resposta'::text, 'sem_credencial'::text, 'falha'::text]))),
    CONSTRAINT fin_refund_notices_status_check CHECK ((status = ANY (ARRAY['pendente'::text, 'registrado'::text])) AND ((status = 'pendente'::text) = (applied_at IS NULL))),
    CONSTRAINT fin_refund_notices_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);
COMMENT ON TABLE public.fin_refund_notices IS
  'REQ-F3-020: aviso de estorno do provedor, guardado antes de ser registrado. Fica pendente até o registro; refund_total_cents é o total já estornado da cobrança (vazio = tudo).';
CREATE INDEX fin_refund_notices_open_idx ON public.fin_refund_notices USING btree (tenant_id, company_id, next_attempt_at) WHERE (status = 'pendente'::text);
CREATE INDEX fin_refund_notices_charge_idx ON public.fin_refund_notices USING btree (tenant_id, company_id, charge_id);

CREATE FUNCTION dz23_private.fin_refund_notice_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'pendente'
     OR (NEW.id, NEW.tenant_id, NEW.company_id, NEW.charge_id, NEW.provider, NEW.provider_charge_id, NEW.event_id, NEW.payload_sha256)
        IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.charge_id, OLD.provider, OLD.provider_charge_id, OLD.event_id, OLD.payload_sha256)
     OR (NEW.refund_total_cents, NEW.total_unknown, NEW.fee_refunded_cents, NEW.occurred_at, NEW.occurred_on, NEW.received_at, NEW.created_by)
        IS DISTINCT FROM (OLD.refund_total_cents, OLD.total_unknown, OLD.fee_refunded_cents, OLD.occurred_at, OLD.occurred_on, OLD.received_at, OLD.created_by) THEN
    RAISE EXCEPTION 'FIN_REFUND_NOTICE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FIN_REFUND_NOTICE_IMMUTABLE',
      DETAIL = 'Aviso de estorno não é apagado, não muda de conteúdo e só passa de pendente para registrado, uma vez.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_refund_notice_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_refund_notice_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_refund_notices_guard BEFORE UPDATE OR DELETE ON public.fin_refund_notices FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_refund_notice_guard();

ALTER TABLE public.fin_refund_notices OWNER TO dz23_migrator;
ALTER TABLE public.fin_refund_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_refund_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_refund_notices_app_select ON public.fin_refund_notices FOR SELECT TO dz23_app
  USING (((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))));
CREATE POLICY fin_refund_notices_app_insert ON public.fin_refund_notices FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))));
CREATE POLICY fin_refund_notices_app_update ON public.fin_refund_notices FOR UPDATE TO dz23_app
  USING (((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))))
  WITH CHECK (((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))));
CREATE POLICY fin_refund_notices_migrator ON public.fin_refund_notices TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fin_refund_notices FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_refund_notices FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_refund_notices TO dz23_app;
GRANT UPDATE (next_attempt_at, attempts, last_reason, status, applied_at, updated_by) ON TABLE public.fin_refund_notices TO dz23_app;

-- 2. Mais de um estorno da mesma cobrança. Coluna nova sem UPDATE para o app (o GRANT de UPDATE da tabela é por coluna).
ALTER TABLE public.fin_unapplied_payments ADD COLUMN refund_total_cents bigint,
  ADD CONSTRAINT fin_unapplied_payments_refund_total_check CHECK ((refund_total_cents IS NULL)
    OR ((reason = 'estorno_no_provedor'::text) AND (refund_total_cents BETWEEN amount_cents AND 9007199254740991)));
COMMENT ON COLUMN public.fin_unapplied_payments.refund_total_cents IS
  'REQ-F3-020: total já estornado da cobrança no provedor depois desta linha (centavos). Vazio = primeiro estorno, do valor todo.';
CREATE UNIQUE INDEX fin_unapplied_payments_payment_total_key ON public.fin_unapplied_payments USING btree
  (tenant_id, company_id, provider, provider_charge_id, reason, COALESCE(refund_total_cents, (0)::bigint));
ALTER TABLE public.fin_unapplied_payments DROP CONSTRAINT fin_unapplied_payments_payment_key;

DO $f3_estorno_check$
DECLARE
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.fin_refund_notices'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_NA_FILA_RLS_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fin_refund_notices', 'UPDATE')
       OR pg_catalog.has_table_privilege(v_role, 'public.fin_refund_notices', 'DELETE')
       OR pg_catalog.has_table_privilege(v_role, 'public.fin_refund_notices', 'TRUNCATE')
       OR pg_catalog.has_table_privilege(v_role, 'public.fin_refund_notices', 'REFERENCES')
       OR pg_catalog.has_table_privilege(v_role, 'public.fin_refund_notices', 'TRIGGER')
       OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, 'public.fin_refund_notices', 'SELECT')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.fin_refund_notices', 'INSERT')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.fin_refund_notices', 'UPDATE')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.fin_refund_notices', 'REFERENCES'))) THEN
      RAISE EXCEPTION 'DZ23_F3_ESTORNO_NA_FILA_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_refund_notices', 'refund_total_cents', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fin_unapplied_payments', 'refund_total_cents', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_NA_FILA_PRIVILEGE:%', 'valor do estorno';
  END IF;
END
$f3_estorno_check$;

SET LOCAL search_path TO DEFAULT;
