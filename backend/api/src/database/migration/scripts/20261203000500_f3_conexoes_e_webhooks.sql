-- F3-D3: conexões de Open Finance (consentimento guardado), contas do provedor ligadas às contas do
-- cadastro, eventos de aviso dos provedores (só inserção) e os vínculos que faltavam no extrato.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 3 tabelas, 3 guardas,
-- 4 funções SECURITY DEFINER e acrescenta colunas/restrições a fin_bank_transactions (D1) sem apagar dado.
--
-- Proteções:
--   1. RLS ligado e forçado nas 3 tabelas. fin_bank_connections e fin_bank_connection_accounts: políticas
--      <tabela>_app_* pela empresa da transação (dz23.tenant_id/dz23.company_id) e <tabela>_migrator;
--      sem DELETE para o app (revogar = situação 'revogada'; desligar conta = unlinked_at).
--      provider_webhook_events: o app só LÊ as linhas da própria empresa; gravar (antes de saber a
--      empresa) e fechar o evento só pelas funções SECURITY DEFINER abaixo.
--   2. Consentimento guardado na conexão: quem autorizou e quando (consent_granted_*), até quando vale
--      (consent_expires_at), aviso de vencimento (consent_expiring_notified_at) e revogação
--      (consent_revoked_*). Nada do titular (CPF/CNPJ) fica no banco: vai só ao provedor na criação do
--      link. O nonce do state só por sha256, apagado ao concluir (uso único).
--   3. FK COMPOSTAS: conta ligada → conexão e conta do cadastro da MESMA empresa. No extrato (pendência
--      da D1 e achado da auditoria Codex da onda 2): connection_id → conexão da mesma empresa E a dupla
--      (conexão, conta) precisa estar ligada (fin_bank_connection_accounts) — linha de conexão de outra
--      empresa ou de conta que a conexão não cobre é recusada pelo banco.
--   4. Mesma transação vinda do arquivo (OFX/CSV) e do Open Finance (achado Codex da onda 2): a linha
--      que chega depois aponta para a irmã em duplicate_of (MESMA conta, uma irmã por linha, imutável);
--      o serviço nem grava a segunda quando o FITID do arquivo é o id do provedor. A conciliação (D4)
--      trata duplicate_of como "provável duplicata" e nunca baixa as duas.
--   5. Guardas (SECURITY INVOKER, valem até para o dono): conexão revogada não muda mais; item, provedor
--      e consentimento concedido não mudam depois de gravados; conta ligada só ganha unlinked_*;
--      evento de aviso só muda a situação (recebido → processado/ignorado/falhou; falhou → recebido
--      na retentativa) e nunca é apagado.
--   6. Funções SECURITY DEFINER (dono dz23_migrator, search_path = pg_catalog, EXECUTE só dz23_app):
--      record_provider_webhook_event (grava o evento antes de saber a empresa; repetido → false),
--      finish_provider_webhook_event (fecha o evento e o liga à empresa da transação de quem chama) e
--      f3_open_finance_webhook_targets (acha conexão por item ou conta do provedor; devolve só ids).
--   7. O worker do financeiro sincroniza com DATABASE_URL (papel dz23_app, RLS por empresa); por isso
--      NENHUM privilégio de TABELA vai para dz23_scheduler.
--   8. Lista de empresas do worker (decisão do coordenador na onda 3: antecipada da B8, porque a
--      open-finance-sync é a primeira rotina registrada; a B8 NÃO recria):
--      dz23_private.finance_worker_companies() — SECURITY DEFINER, dono dz23_migrator, search_path =
--      pg_catalog, devolve só (tenant_id, company_id) das empresas com status 'active'; EXECUTE só para
--      dz23_scheduler (DATABASE_SCHEDULER_URL do worker); dz23_app e PUBLIC sem acesso.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, FKs, funções (dono, search_path,
-- ACL) e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE/ALTER pegam trava rápida; com fila de bloqueio, falha rápido em vez de
-- parar a API. Reversão manual: scripts/down/20261203000500_f3_conexoes_e_webhooks.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d3_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_bank_accounts') IS NULL
     OR pg_catalog.to_regclass('public.fin_bank_transactions') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_bank_transaction_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_DEPENDENCY_MISSING:%', 'contas bancárias (000200) e extratos (000400)'
      USING HINT = 'As migrações até a 20261203000450 precisam estar aplicadas.';
  END IF;
END
$f3d3_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_bank_connections (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    provider text NOT NULL,
    provider_item_id text,
    status text DEFAULT 'pendente'::text NOT NULL,
    institution_id text,
    institution_name text,
    provider_accounts jsonb DEFAULT '[]'::jsonb NOT NULL,
    connect_nonce_sha256 text,
    connect_expires_at timestamp with time zone,
    consent_granted_at timestamp with time zone,
    consent_granted_by text,
    consent_expires_at timestamp with time zone,
    consent_expiring_notified_at timestamp with time zone,
    consent_revoked_at timestamp with time zone,
    consent_revoked_by text,
    last_sync_at timestamp with time zone,
    last_success_at timestamp with time zone,
    last_error_code text,
    last_error_at timestamp with time zone,
    sync_requested_at timestamp with time zone,
    sync_cursor jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_bank_connections_pkey PRIMARY KEY (id),
    CONSTRAINT fin_bank_connections_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_bank_connections_provider_item_key UNIQUE (provider, provider_item_id),
    CONSTRAINT fin_bank_connections_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_bank_connections_provider_check CHECK (provider = ANY (ARRAY['simulador'::text, 'polp'::text])),
    CONSTRAINT fin_bank_connections_status_check CHECK (status = ANY (ARRAY['pendente'::text, 'ativa'::text, 'expirada'::text, 'erro'::text, 'revogada'::text])),
    CONSTRAINT fin_bank_connections_item_check CHECK ((provider_item_id IS NULL) OR (pg_catalog.btrim(provider_item_id) <> '' AND pg_catalog.char_length(provider_item_id) <= 255)),
    CONSTRAINT fin_bank_connections_pending_check CHECK ((status <> 'pendente'::text) OR (provider_item_id IS NULL AND connect_nonce_sha256 IS NOT NULL AND connect_expires_at IS NOT NULL)),
    CONSTRAINT fin_bank_connections_consent_check CHECK ((status <> ALL (ARRAY['ativa'::text, 'expirada'::text, 'erro'::text])) OR (provider_item_id IS NOT NULL AND consent_granted_at IS NOT NULL AND consent_granted_by IS NOT NULL)),
    CONSTRAINT fin_bank_connections_revoked_check CHECK ((status = 'revogada'::text) = (consent_revoked_at IS NOT NULL)),
    CONSTRAINT fin_bank_connections_revoked_by_check CHECK ((consent_revoked_at IS NULL) = (consent_revoked_by IS NULL)),
    CONSTRAINT fin_bank_connections_nonce_check CHECK ((connect_nonce_sha256 IS NULL) OR (connect_nonce_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fin_bank_connections_accounts_check CHECK (pg_catalog.jsonb_typeof(provider_accounts) = 'array'::text AND pg_catalog.jsonb_array_length(provider_accounts) <= 50),
    CONSTRAINT fin_bank_connections_cursor_check CHECK ((sync_cursor IS NULL) OR (pg_catalog.jsonb_typeof(sync_cursor) = 'object'::text)),
    CONSTRAINT fin_bank_connections_error_check CHECK (((last_error_code IS NULL) = (last_error_at IS NULL)) AND ((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z0-9_]{2,80}$'::text))),
    CONSTRAINT fin_bank_connections_text_length_check CHECK (
      pg_catalog.char_length(COALESCE(institution_id, '')) <= 100
      AND pg_catalog.char_length(COALESCE(institution_name, '')) <= 200
      AND pg_catalog.char_length(COALESCE(consent_granted_by, '')) <= 200
      AND pg_catalog.char_length(COALESCE(consent_revoked_by, '')) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200),
    CONSTRAINT fin_bank_connections_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fin_bank_connection_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    connection_id uuid NOT NULL,
    provider_account_id text NOT NULL,
    bank_account_id uuid NOT NULL,
    unlinked_at timestamp with time zone,
    unlinked_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_bank_connection_accounts_pkey PRIMARY KEY (id),
    CONSTRAINT fin_bank_connection_accounts_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_bank_connection_accounts_pair_key UNIQUE (tenant_id, company_id, connection_id, bank_account_id),
    CONSTRAINT fin_bank_connection_accounts_connection_fkey FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES public.fin_bank_connections(tenant_id, company_id, id),
    CONSTRAINT fin_bank_connection_accounts_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_bank_connection_accounts_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_bank_connection_accounts_provider_account_check CHECK (pg_catalog.btrim(provider_account_id) <> '' AND pg_catalog.char_length(provider_account_id) <= 255),
    CONSTRAINT fin_bank_connection_accounts_unlinked_check CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL)),
    CONSTRAINT fin_bank_connection_accounts_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(unlinked_by, '')) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE TABLE public.provider_webhook_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider text NOT NULL,
    event_id text NOT NULL,
    tenant_id text,
    company_id text,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    payload_sha256 text NOT NULL,
    status text DEFAULT 'recebido'::text NOT NULL,
    error_code text,
    attempts integer DEFAULT 1 NOT NULL,
    processed_at timestamp with time zone,
    CONSTRAINT provider_webhook_events_pkey PRIMARY KEY (id),
    CONSTRAINT provider_webhook_events_provider_event_key UNIQUE (provider, event_id),
    CONSTRAINT provider_webhook_events_provider_check CHECK (provider ~ '^[a-z0-9_]{2,40}$'::text),
    CONSTRAINT provider_webhook_events_event_check CHECK (pg_catalog.char_length(event_id) BETWEEN 1 AND 255 AND event_id !~ '[[:cntrl:]]'::text),
    CONSTRAINT provider_webhook_events_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT provider_webhook_events_status_check CHECK (status = ANY (ARRAY['recebido'::text, 'processado'::text, 'ignorado'::text, 'falhou'::text])),
    CONSTRAINT provider_webhook_events_error_check CHECK ((error_code IS NULL) OR (error_code ~ '^[A-Z0-9_]{2,80}$'::text)),
    CONSTRAINT provider_webhook_events_scope_check CHECK ((tenant_id IS NULL) = (company_id IS NULL)),
    CONSTRAINT provider_webhook_events_scope_length_check CHECK ((tenant_id IS NULL) OR (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT provider_webhook_events_processed_check CHECK ((status = 'recebido'::text) = (processed_at IS NULL)),
    CONSTRAINT provider_webhook_events_attempts_check CHECK (attempts BETWEEN 1 AND 1000)
);

CREATE INDEX fin_bank_connections_company_status_idx ON public.fin_bank_connections USING btree (tenant_id, company_id, status);
CREATE UNIQUE INDEX fin_bank_connection_accounts_active_bank_account_key ON public.fin_bank_connection_accounts USING btree (tenant_id, company_id, bank_account_id) WHERE (unlinked_at IS NULL);
CREATE UNIQUE INDEX fin_bank_connection_accounts_active_provider_account_key ON public.fin_bank_connection_accounts USING btree (tenant_id, company_id, connection_id, provider_account_id) WHERE (unlinked_at IS NULL);
CREATE INDEX fin_bank_connection_accounts_provider_account_idx ON public.fin_bank_connection_accounts USING btree (provider_account_id) WHERE (unlinked_at IS NULL);
CREATE INDEX provider_webhook_events_scope_idx ON public.provider_webhook_events USING btree (tenant_id, company_id, received_at DESC) WHERE (tenant_id IS NOT NULL);

-- 2. Extrato (D1): vínculo da conexão e provável duplicata -------------------------------------------

ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_connection_fkey FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES public.fin_bank_connections(tenant_id, company_id, id);
ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_connection_account_fkey FOREIGN KEY (tenant_id, company_id, connection_id, bank_account_id) REFERENCES public.fin_bank_connection_accounts(tenant_id, company_id, connection_id, bank_account_id);
CREATE INDEX fin_bank_transactions_connection_idx ON public.fin_bank_transactions USING btree (tenant_id, company_id, connection_id) WHERE (connection_id IS NOT NULL);

ALTER TABLE public.fin_bank_transactions ADD COLUMN duplicate_of uuid;
ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_account_id_key UNIQUE (tenant_id, company_id, bank_account_id, id);
ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_duplicate_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id, duplicate_of) REFERENCES public.fin_bank_transactions(tenant_id, company_id, bank_account_id, id);
ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_duplicate_check CHECK ((duplicate_of IS NULL) OR (duplicate_of <> id));
CREATE UNIQUE INDEX fin_bank_transactions_duplicate_key ON public.fin_bank_transactions USING btree (tenant_id, company_id, duplicate_of) WHERE (duplicate_of IS NOT NULL);

-- A guarda da D1 ganha duplicate_of entre as colunas imutáveis (o resto igual).
CREATE OR REPLACE FUNCTION dz23_private.fin_bank_transaction_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pendente' THEN
      RAISE EXCEPTION 'BANK_TRANSACTION_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_BANK_TRANSACTION_STATUS_INVALID',
        DETAIL = 'Lançamento do extrato nasce pendente; a conciliação muda depois.';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
       OR NEW.import_id IS DISTINCT FROM OLD.import_id
       OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
       OR NEW.posted_on IS DISTINCT FROM OLD.posted_on
       OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
       OR NEW.fitid IS DISTINCT FROM OLD.fitid
       OR NEW.check_number IS DISTINCT FROM OLD.check_number
       OR NEW.provider_tx_id IS DISTINCT FROM OLD.provider_tx_id
       OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key
       OR NEW.balance_after_cents IS DISTINCT FROM OLD.balance_after_cents
       OR NEW.retention_until IS DISTINCT FROM OLD.retention_until
       OR NEW.duplicate_of IS DISTINCT FROM OLD.duplicate_of
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR ((NEW.description IS DISTINCT FROM OLD.description
            OR NEW.counterparty_name IS DISTINCT FROM OLD.counterparty_name
            OR NEW.counterparty_document IS DISTINCT FROM OLD.counterparty_document)
           AND CURRENT_USER <> 'dz23_migrator') THEN
      RAISE EXCEPTION 'BANK_TRANSACTION_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_BANK_TRANSACTION_IMMUTABLE',
        DETAIL = 'Lançamento do extrato não muda: só a situação (pendente, conciliada, ignorada).';
    END IF;
    NEW.updated_at := pg_catalog.now();
  END IF;
  NEW.search_text := dz23_private.search_normalize(pg_catalog.concat_ws(' ', NEW.description, NEW.counterparty_name));
  RETURN NEW;
END;
$guard$;

-- 3. Guardas -----------------------------------------------------------------------------------------

CREATE FUNCTION dz23_private.fin_bank_connection_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pendente' OR NEW.provider_item_id IS NOT NULL OR NEW.consent_granted_at IS NOT NULL THEN
      RAISE EXCEPTION 'BANK_CONNECTION_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_BANK_CONNECTION_STATUS_INVALID',
        DETAIL = 'A conexão nasce pendente, sem item nem consentimento.';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'revogada' THEN
    RAISE EXCEPTION 'BANK_CONNECTION_REVOKED' USING ERRCODE = '42501', HINT = 'DZ23_BANK_CONNECTION_REVOKED',
      DETAIL = 'Conexão revogada não muda mais; conecte o banco de novo.';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.institution_id IS DISTINCT FROM OLD.institution_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.provider_item_id IS NOT NULL AND NEW.provider_item_id IS DISTINCT FROM OLD.provider_item_id)
     OR (OLD.consent_granted_at IS NOT NULL AND (NEW.consent_granted_at IS DISTINCT FROM OLD.consent_granted_at
                                                 OR NEW.consent_granted_by IS DISTINCT FROM OLD.consent_granted_by)) THEN
    RAISE EXCEPTION 'BANK_CONNECTION_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_BANK_CONNECTION_IMMUTABLE',
      DETAIL = 'Provedor, item e consentimento concedido não mudam depois de gravados.';
  END IF;
  IF NEW.status = 'pendente' AND OLD.status <> 'pendente' THEN
    RAISE EXCEPTION 'BANK_CONNECTION_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_BANK_CONNECTION_STATUS_INVALID',
      DETAIL = 'Conexão autorizada não volta a pendente.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_bank_connection_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_bank_connection_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_bank_connections_guard BEFORE INSERT OR UPDATE ON public.fin_bank_connections FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_bank_connection_guard();

CREATE FUNCTION dz23_private.fin_bank_connection_account_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.unlinked_at IS NOT NULL THEN
      RAISE EXCEPTION 'BANK_CONNECTION_ACCOUNT_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_BANK_CONNECTION_ACCOUNT_IMMUTABLE',
        DETAIL = 'A ligação nasce ativa.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.provider_account_id IS DISTINCT FROM OLD.provider_account_id
     OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.unlinked_at IS NOT NULL AND (NEW.unlinked_at IS DISTINCT FROM OLD.unlinked_at OR NEW.unlinked_by IS DISTINCT FROM OLD.unlinked_by)) THEN
    RAISE EXCEPTION 'BANK_CONNECTION_ACCOUNT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_BANK_CONNECTION_ACCOUNT_IMMUTABLE',
      DETAIL = 'A ligação só pode ser desfeita (uma vez).';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_bank_connection_account_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_bank_connection_account_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_bank_connection_accounts_guard BEFORE INSERT OR UPDATE ON public.fin_bank_connection_accounts FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_bank_connection_account_guard();

CREATE FUNCTION dz23_private.provider_webhook_event_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'PROVIDER_WEBHOOK_EVENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PROVIDER_WEBHOOK_EVENT_IMMUTABLE',
      DETAIL = 'Evento de aviso é evidência: não é apagado.';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.payload_sha256 IS DISTINCT FROM OLD.payload_sha256
     OR (OLD.tenant_id IS NOT NULL AND (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id))
     OR NOT ((OLD.status = 'recebido' AND NEW.status <> 'recebido') OR (OLD.status = 'falhou' AND NEW.status = 'recebido')) THEN
    RAISE EXCEPTION 'PROVIDER_WEBHOOK_EVENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PROVIDER_WEBHOOK_EVENT_IMMUTABLE',
      DETAIL = 'Evento de aviso só muda a situação (recebido → processado/ignorado/falhou; falhou → recebido).';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.provider_webhook_event_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.provider_webhook_event_guard() FROM PUBLIC;
CREATE TRIGGER trg_provider_webhook_events_guard BEFORE UPDATE OR DELETE ON public.provider_webhook_events FOR EACH ROW EXECUTE FUNCTION dz23_private.provider_webhook_event_guard();

-- 4. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_bank_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_bank_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_bank_connections_app_select ON public.fin_bank_connections FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_connections_app_insert ON public.fin_bank_connections FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_connections_app_update ON public.fin_bank_connections FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_connections_migrator ON public.fin_bank_connections TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_bank_connection_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_bank_connection_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_bank_connection_accounts_app_select ON public.fin_bank_connection_accounts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_connection_accounts_app_insert ON public.fin_bank_connection_accounts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_connection_accounts_app_update ON public.fin_bank_connection_accounts FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_connection_accounts_migrator ON public.fin_bank_connection_accounts TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.provider_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_webhook_events FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_webhook_events_app_select ON public.provider_webhook_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY provider_webhook_events_migrator ON public.provider_webhook_events TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente antes do GRANT.
REVOKE ALL ON TABLE public.fin_bank_connections FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_bank_connections FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_bank_connection_accounts FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_bank_connection_accounts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.provider_webhook_events FROM PUBLIC;
REVOKE ALL ON TABLE public.provider_webhook_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_bank_connections TO dz23_app;
GRANT UPDATE (provider_item_id, status, institution_name, provider_accounts, connect_nonce_sha256, connect_expires_at, consent_granted_at, consent_granted_by, consent_expires_at, consent_expiring_notified_at, consent_revoked_at, consent_revoked_by, last_sync_at, last_success_at, last_error_code, last_error_at, sync_requested_at, sync_cursor, updated_by) ON TABLE public.fin_bank_connections TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_bank_connection_accounts TO dz23_app;
GRANT UPDATE (unlinked_at, unlinked_by, updated_by) ON TABLE public.fin_bank_connection_accounts TO dz23_app;
GRANT SELECT ON TABLE public.provider_webhook_events TO dz23_app;

-- 5. Funções SECURITY DEFINER ------------------------------------------------------------------------

-- Grava o evento ANTES de saber a empresa. Novo → true. Repetido → false (o aviso responde 200 sem
-- efeito), salvo a retentativa de um evento que FALHOU com o mesmo corpo (UPDATE atômico: um só ganha).
CREATE FUNCTION dz23_private.record_provider_webhook_event(p_provider text, p_event_id text, p_sha256 text) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog
AS $record$
BEGIN
  IF p_provider IS NULL OR p_provider !~ '^[a-z0-9_]{2,40}$'
     OR p_event_id IS NULL OR pg_catalog.char_length(p_event_id) NOT BETWEEN 1 AND 255 OR p_event_id ~ '[[:cntrl:]]'
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'DZ23_PROVIDER_WEBHOOK_EVENT_INVALID' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.provider_webhook_events (provider, event_id, payload_sha256)
  VALUES (p_provider, p_event_id, p_sha256)
  ON CONFLICT (provider, event_id) DO NOTHING;
  IF FOUND THEN
    RETURN true;
  END IF;
  UPDATE public.provider_webhook_events AS event
     SET status = 'recebido', error_code = NULL, processed_at = NULL, attempts = event.attempts + 1
   WHERE event.provider = p_provider AND event.event_id = p_event_id
     AND event.status = 'falhou'
     AND event.payload_sha256 = p_sha256
     AND event.attempts < 1000;
  RETURN FOUND;
END;
$record$;
ALTER FUNCTION dz23_private.record_provider_webhook_event(text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.record_provider_webhook_event(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.record_provider_webhook_event(text, text, text) TO dz23_app;

-- Fecha o evento (só de 'recebido') e o liga à empresa da transação de quem chama (dz23.tenant_id e
-- dz23.company_id, já com o RLS da empresa); sem escopo, fica sem empresa.
CREATE FUNCTION dz23_private.finish_provider_webhook_event(p_provider text, p_event_id text, p_status text, p_error_code text) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog
AS $finish$
DECLARE
  v_tenant text := NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '');
  v_company text := NULLIF(pg_catalog.current_setting('dz23.company_id', true), '');
BEGIN
  IF p_status IS NULL OR NOT (p_status = ANY (ARRAY['processado', 'ignorado', 'falhou']))
     OR (p_error_code IS NOT NULL AND p_error_code !~ '^[A-Z0-9_]{2,80}$') THEN
    RAISE EXCEPTION 'DZ23_PROVIDER_WEBHOOK_EVENT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF v_tenant IS NULL OR v_company IS NULL THEN
    v_tenant := NULL;
    v_company := NULL;
  END IF;
  UPDATE public.provider_webhook_events AS event
     SET status = p_status,
         error_code = p_error_code,
         processed_at = pg_catalog.now(),
         tenant_id = CASE WHEN event.tenant_id IS NULL THEN v_tenant ELSE event.tenant_id END,
         company_id = CASE WHEN event.tenant_id IS NULL THEN v_company ELSE event.company_id END
   WHERE event.provider = p_provider AND event.event_id = p_event_id
     AND event.status = 'recebido';
  RETURN FOUND;
END;
$finish$;
ALTER FUNCTION dz23_private.finish_provider_webhook_event(text, text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.finish_provider_webhook_event(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.finish_provider_webhook_event(text, text, text, text) TO dz23_app;

-- Conexões do aviso (sem empresa ainda): pelo item do provedor ou pela conta do provedor ligada.
-- Devolve só ids (nada de nome, conta ou valor); no máximo 20.
CREATE FUNCTION dz23_private.f3_open_finance_webhook_targets(p_provider text, p_item_id text, p_provider_account_id text)
  RETURNS TABLE (tenant_id text, company_id text, connection_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog
AS $targets$
BEGIN
  IF p_provider IS NULL OR (p_item_id IS NULL AND p_provider_account_id IS NULL) THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT connection.tenant_id, connection.company_id, connection.id
      FROM public.fin_bank_connections AS connection
     WHERE connection.provider = p_provider
       AND connection.status = ANY (ARRAY['ativa', 'expirada', 'erro'])
       AND ((p_item_id IS NOT NULL AND connection.provider_item_id = p_item_id)
         OR (p_provider_account_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM public.fin_bank_connection_accounts AS link
                WHERE link.tenant_id = connection.tenant_id AND link.company_id = connection.company_id
                  AND link.connection_id = connection.id AND link.provider_account_id = p_provider_account_id
                  AND link.unlinked_at IS NULL)))
     ORDER BY connection.tenant_id, connection.company_id, connection.id
     LIMIT 20;
END;
$targets$;
ALTER FUNCTION dz23_private.f3_open_finance_webhook_targets(text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_open_finance_webhook_targets(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f3_open_finance_webhook_targets(text, text, text) TO dz23_app;

-- Empresas que o worker do financeiro percorre (só ids; nada de nome, slug ou dado da empresa).
-- public.companies: id uuid, tenant_id text, status text ('active' = em uso).
CREATE FUNCTION dz23_private.finance_worker_companies()
  RETURNS TABLE (tenant_id text, company_id text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog
AS $worker_companies$
  SELECT company.tenant_id, company.id::text
    FROM public.companies AS company
   WHERE company.status = 'active'
   ORDER BY company.tenant_id, company.id
$worker_companies$;
ALTER FUNCTION dz23_private.finance_worker_companies() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.finance_worker_companies() FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.finance_worker_companies() FROM dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.finance_worker_companies() TO dz23_scheduler;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3d3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_scheduler oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_scheduler');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_function pg_catalog.regprocedure;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_bank_connections', 'fin_bank_connection_accounts', 'provider_webhook_events'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_CONEXOES_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE v_table
      WHEN 'provider_webhook_events' THEN ARRAY[v_table || '_app_select', v_table || '_migrator']
      ELSE ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_CONEXOES_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_CONEXOES_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F3_CONEXOES_APP_ACCESS_MISSING:%', v_table;
    END IF;
  END LOOP;

  -- Evento de aviso: o app só lê.
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.provider_webhook_events', 'INSERT,UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_PRIVILEGE:dz23_app:provider_webhook_events.write';
  END IF;
  -- Colunas que o app pode mudar, exatamente.
  SELECT a.attname INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.fin_bank_connections'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
     AND a.attname IN ('id', 'tenant_id', 'company_id', 'provider', 'institution_id', 'created_at', 'created_by', 'updated_at')
     AND pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_connections', a.attname, 'UPDATE')
   LIMIT 1;
  IF v_column IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_PRIVILEGE:dz23_app:fin_bank_connections.%', v_column;
  END IF;
  SELECT a.attname INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.fin_bank_connection_accounts'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
     AND a.attname NOT IN ('unlinked_at', 'unlinked_by', 'updated_by')
     AND pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_connection_accounts', a.attname, 'UPDATE')
   LIMIT 1;
  IF v_column IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_PRIVILEGE:dz23_app:fin_bank_connection_accounts.%', v_column;
  END IF;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_transactions', 'duplicate_of', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_PRIVILEGE:dz23_app:fin_bank_transactions.duplicate_of';
  END IF;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_connections', 'status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_connection_accounts', 'unlinked_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_APP_ACCESS_MISSING:update';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND t.tgname = ANY (ARRAY['trg_fin_bank_connections_guard', 'trg_fin_bank_connection_accounts_guard', 'trg_provider_webhook_events_guard', 'trg_fin_bank_transactions_guard'])) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_TRIGGER_MISSING';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
       WHERE c.conrelid = 'public.fin_bank_transactions'::pg_catalog.regclass AND c.contype = 'f'
         AND c.conname = ANY (ARRAY['fin_bank_transactions_connection_fkey', 'fin_bank_transactions_connection_account_fkey', 'fin_bank_transactions_duplicate_fkey'])) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_FK_MISSING';
  END IF;

  -- Guardas: dono dz23_migrator, search_path fixo, SECURITY INVOKER, nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.fin_bank_connection_guard()'::pg_catalog.regprocedure,
    'dz23_private.fin_bank_connection_account_guard()'::pg_catalog.regprocedure,
    'dz23_private.provider_webhook_event_guard()'::pg_catalog.regprocedure,
    'dz23_private.fin_bank_transaction_guard()'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_CONEXOES_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_CONEXOES_FUNCTION_PRIVILEGE:public:%', v_function;
    END IF;
  END LOOP;

  -- SECURITY DEFINER: dono dz23_migrator, search_path = pg_catalog, EXECUTE só dz23_app (e o dono).
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.record_provider_webhook_event(text, text, text)'::pg_catalog.regprocedure,
    'dz23_private.finish_provider_webhook_event(text, text, text, text)'::pg_catalog.regprocedure,
    'dz23_private.f3_open_finance_webhook_targets(text, text, text)'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function AND p.proowner = v_migrator AND p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_CONEXOES_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function
            AND (p.proacl IS NULL OR EXISTS (
                  SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl
                   WHERE acl.privilege_type = 'EXECUTE' AND acl.grantee <> v_migrator AND acl.grantee <> v_app)))
       OR NOT pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F3_CONEXOES_FUNCTION_PRIVILEGE:%', v_function;
    END IF;
  END LOOP;

  -- Lista de empresas do worker: dono dz23_migrator (proowner), SECURITY DEFINER, search_path fixo;
  -- EXECUTE só dz23_scheduler (e o dono); dz23_app e PUBLIC sem acesso.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.finance_worker_companies()'::pg_catalog.regprocedure
          AND p.proowner = v_migrator AND p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_WORKER_COMPANIES_UNSAFE';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.finance_worker_companies()'::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (
                SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl
                 WHERE acl.privilege_type = 'EXECUTE' AND acl.grantee <> v_migrator AND acl.grantee <> v_scheduler)))
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.finance_worker_companies()', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.finance_worker_companies()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_WORKER_COMPANIES_PRIVILEGE';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3d3_check$;

SET LOCAL search_path TO DEFAULT;
