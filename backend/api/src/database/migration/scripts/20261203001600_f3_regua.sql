-- F3-E7: régua de cobrança por e-mail, SMS e WhatsApp. Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Cria 5 tabelas, 4 funções e gatilhos; troca a função de padrões do financeiro por uma
-- nova versão (o que a 000700 fazia continua igual, MAIS a régua padrão) e a chama para toda empresa; não
-- altera tabela existente nem apaga dado.
--
--   - fin_dunning_policies: a régua da empresa (uma padrão), com a janela de envio (8h–20h de Brasília no
--     máximo; a empresa só estreita), domingo (desligado por padrão) e o nome do MODELO APROVADO do WhatsApp
--     (sem ele, o WhatsApp é pulado: fora da janela de 24 h a Meta só aceita modelo).
--   - fin_dunning_steps: os passos (dias em relação ao vencimento, −30 a 120; canais; modelo do texto). Passo
--     tirado da régua não some (removed_at): as mensagens antigas continuam apontando para ele.
--   - fin_dunning_dispatches: cada envio ao provedor (pode agrupar parcelas do mesmo cliente). No máximo UM
--     despacho vivo (enviando, enviada ou incerta) por cliente, canal e dia de Brasília (índice único parcial):
--     a regra "1 mensagem por cliente por canal por dia" vale mesmo com duas instâncias da rotina.
--   - fin_dunning_messages: uma linha por (parcela, passo, canal), id por HKDF; o corpo enviado NÃO é guardado
--     (só o SHA-256), nem o destinatário.
--   - fin_party_dunning_prefs: o cliente que não quer receber (ou só por alguns canais) e o SHA-256 do token do
--     link "não quero mais receber" (o token em claro nunca é gravado).
--   - dz23_private.fin_dunning_opt_out_scope(hash): o link público não tem sessão; esta função (SECURITY
--     DEFINER, dono dz23_migrator) devolve SÓ a empresa (tenant_id, company_id) do token.
--   - dz23_private.f3_provision_finance_defaults: nova versão (mesma assinatura, mesmo dono, EXECUTE só para
--     dz23_app) = a da 000700 MAIS a régua padrão do plano (−3 e-mail; no dia e-mail + WhatsApp; +3 e-mail +
--     WhatsApp; +10 e-mail + SMS + WhatsApp; +30 e-mail), ids por HKDF, IGUAL a DEFAULT_POLICY_STEPS
--     (backend/api/src/dunning/dunning.repository.ts; o teste estático compara). Os passos só entram quando a
--     régua acabou de nascer: rodar de novo não refaz o que a empresa mudou.
--
-- Proteções:
--   1. RLS ligado e forçado nas 5 tabelas; políticas <tabela>_app_* pela empresa da transação
--      (dz23.tenant_id/dz23.company_id; sem escopo, nada) e <tabela>_migrator. Sem DELETE para o app em
--      nenhuma; a régua nasce só pela função de padrões (o app não insere régua).
--   2. FK COMPOSTAS (tenant_id, company_id, <ref>_id): parcela, passo, cliente e despacho da MESMA empresa.
--   3. Privilégio mínimo: UPDATE só nas colunas de andamento; identidade, parcela, passo, cliente, dia do
--      passo e autoria nunca mudam (gatilhos repetem a regra até para o dono).
--   4. Gatilhos de guarda: a mensagem nasce agendada; enviada, cancelada e pulada são finais; tentativas só
--      sobem (até 3, CHECK); o despacho nasce 'enviando' e só passa a enviada|falhou|incerta (final); passo
--      tirado da régua não volta.
--   5. A preferência do cliente pode ser apagada pelo dono das tabelas (LGPD, H1); o app não apaga.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, índices, funções (dono, search_path,
-- ACL), régua padrão em toda empresa e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da
-- aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER e as FKs pedem trava rápida; com fila de bloqueio, falha
-- rápido em vez de parar a API. Reversão manual: scripts/down/20261203001600_f3_regua.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e7_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_REGUA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_installments') IS NULL
     OR pg_catalog.to_regclass('public.fin_charges') IS NULL
     OR pg_catalog.to_regclass('public.parties') IS NULL
     OR pg_catalog.to_regclass('public.fin_dre_layouts') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f3_provision_finance_defaults(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.deterministic_uuid(text, text[])') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_REGUA_DEPENDENCY_MISSING:%', 'títulos (B2), cobranças (E1), pessoas e DRE gerencial (B7)'
      USING HINT = 'As migrações até a 20261203001400 precisam estar aplicadas.';
  END IF;
END
$f3e7_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_dunning_policies (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    active boolean DEFAULT true NOT NULL,
    quiet_start time without time zone DEFAULT '08:00:00'::time without time zone NOT NULL,
    quiet_end time without time zone DEFAULT '20:00:00'::time without time zone NOT NULL,
    allow_sunday boolean DEFAULT false NOT NULL,
    whatsapp_template_name text,
    whatsapp_template_language text DEFAULT 'pt_BR'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_dunning_policies_pkey PRIMARY KEY (id),
    CONSTRAINT fin_dunning_policies_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_dunning_policies_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_dunning_policies_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT fin_dunning_policies_window_check CHECK (quiet_start >= '08:00:00'::time without time zone AND quiet_end <= '20:00:00'::time without time zone AND quiet_start < quiet_end),
    CONSTRAINT fin_dunning_policies_template_check CHECK ((whatsapp_template_name IS NULL) OR (whatsapp_template_name ~ '^[a-z0-9_]+$'::text AND pg_catalog.char_length(whatsapp_template_name) <= 512)),
    CONSTRAINT fin_dunning_policies_language_check CHECK (whatsapp_template_language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'::text),
    CONSTRAINT fin_dunning_policies_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE UNIQUE INDEX fin_dunning_policies_one_default ON public.fin_dunning_policies USING btree (tenant_id, company_id) WHERE is_default;

CREATE TABLE public.fin_dunning_steps (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    policy_id uuid NOT NULL,
    "position" integer NOT NULL,
    offset_days integer NOT NULL,
    channels text[] NOT NULL,
    template_key text NOT NULL,
    attach_charge boolean DEFAULT true NOT NULL,
    removed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_dunning_steps_pkey PRIMARY KEY (id),
    CONSTRAINT fin_dunning_steps_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_dunning_steps_policy_fkey FOREIGN KEY (tenant_id, company_id, policy_id) REFERENCES public.fin_dunning_policies(tenant_id, company_id, id),
    CONSTRAINT fin_dunning_steps_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_dunning_steps_position_check CHECK ("position" BETWEEN 0 AND 50),
    CONSTRAINT fin_dunning_steps_offset_check CHECK (offset_days BETWEEN (-30) AND 120),
    CONSTRAINT fin_dunning_steps_channels_check CHECK (channels <@ ARRAY['email'::text, 'sms'::text, 'whatsapp'::text] AND pg_catalog.cardinality(channels) BETWEEN 1 AND 3),
    CONSTRAINT fin_dunning_steps_template_check CHECK (template_key = ANY (ARRAY['lembrete_antes'::text, 'vence_hoje'::text, 'atraso_leve'::text, 'atraso_medio'::text, 'atraso_final'::text])),
    CONSTRAINT fin_dunning_steps_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

-- Um passo vivo por dia da régua.
CREATE UNIQUE INDEX fin_dunning_steps_live_offset ON public.fin_dunning_steps USING btree (tenant_id, company_id, policy_id, offset_days) WHERE (removed_at IS NULL);

CREATE TABLE public.fin_dunning_dispatches (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    party_id uuid NOT NULL,
    channel text NOT NULL,
    local_date date NOT NULL,
    status text DEFAULT 'enviando'::text NOT NULL,
    provider text NOT NULL,
    provider_message_id text,
    body_sha256 text,
    error_code text,
    attempted_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_dunning_dispatches_pkey PRIMARY KEY (id),
    CONSTRAINT fin_dunning_dispatches_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_dunning_dispatches_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_dunning_dispatches_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_dunning_dispatches_channel_check CHECK (channel = ANY (ARRAY['email'::text, 'sms'::text, 'whatsapp'::text])),
    CONSTRAINT fin_dunning_dispatches_status_check CHECK (status = ANY (ARRAY['enviando'::text, 'enviada'::text, 'falhou'::text, 'incerta'::text])),
    CONSTRAINT fin_dunning_dispatches_provider_check CHECK (provider ~ '^[a-z][a-z0-9_]{1,40}$'::text),
    CONSTRAINT fin_dunning_dispatches_sent_check CHECK ((status <> 'enviada'::text) OR (provider_message_id IS NOT NULL AND body_sha256 IS NOT NULL)),
    CONSTRAINT fin_dunning_dispatches_failed_check CHECK ((status <> ALL (ARRAY['falhou'::text, 'incerta'::text])) OR (error_code IS NOT NULL)),
    CONSTRAINT fin_dunning_dispatches_hash_check CHECK ((body_sha256 IS NULL) OR (body_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fin_dunning_dispatches_error_check CHECK ((error_code IS NULL) OR (error_code ~ '^[A-Z0-9_]{2,80}$'::text)),
    CONSTRAINT fin_dunning_dispatches_text_length_check CHECK (pg_catalog.char_length(COALESCE(provider_message_id, '')) <= 200),
    CONSTRAINT fin_dunning_dispatches_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

-- No máximo UM despacho vivo (ou em dúvida) por cliente, canal e dia de Brasília.
CREATE UNIQUE INDEX fin_dunning_dispatches_one_per_day ON public.fin_dunning_dispatches USING btree (tenant_id, company_id, party_id, channel, local_date)
  WHERE (status = ANY (ARRAY['enviando'::text, 'enviada'::text, 'incerta'::text]));
CREATE INDEX fin_dunning_dispatches_status_idx ON public.fin_dunning_dispatches USING btree (tenant_id, company_id, status, attempted_at);

CREATE TABLE public.fin_dunning_messages (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    installment_id uuid NOT NULL,
    step_id uuid NOT NULL,
    party_id uuid NOT NULL,
    channel text NOT NULL,
    status text DEFAULT 'agendada'::text NOT NULL,
    scheduled_for timestamp with time zone NOT NULL,
    sent_at timestamp with time zone,
    provider text,
    provider_message_id text,
    skip_reason text,
    error_code text,
    body_sha256 text,
    attempts integer DEFAULT 0 NOT NULL,
    dispatch_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_dunning_messages_pkey PRIMARY KEY (id),
    CONSTRAINT fin_dunning_messages_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_dunning_messages_installment_step_channel_key UNIQUE (installment_id, step_id, channel),
    CONSTRAINT fin_dunning_messages_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_dunning_messages_step_fkey FOREIGN KEY (tenant_id, company_id, step_id) REFERENCES public.fin_dunning_steps(tenant_id, company_id, id),
    CONSTRAINT fin_dunning_messages_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_dunning_messages_dispatch_fkey FOREIGN KEY (tenant_id, company_id, dispatch_id) REFERENCES public.fin_dunning_dispatches(tenant_id, company_id, id),
    CONSTRAINT fin_dunning_messages_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_dunning_messages_channel_check CHECK (channel = ANY (ARRAY['email'::text, 'sms'::text, 'whatsapp'::text])),
    CONSTRAINT fin_dunning_messages_status_check CHECK (status = ANY (ARRAY['agendada'::text, 'enviada'::text, 'falhou'::text, 'cancelada'::text, 'pulada'::text])),
    CONSTRAINT fin_dunning_messages_attempts_check CHECK (attempts BETWEEN 0 AND 3),
    CONSTRAINT fin_dunning_messages_sent_check CHECK ((status <> 'enviada'::text) OR (sent_at IS NOT NULL AND provider_message_id IS NOT NULL AND body_sha256 IS NOT NULL)),
    CONSTRAINT fin_dunning_messages_skip_check CHECK ((status <> 'pulada'::text) OR (skip_reason IS NOT NULL)),
    CONSTRAINT fin_dunning_messages_failed_check CHECK ((status <> 'falhou'::text) OR (error_code IS NOT NULL)),
    CONSTRAINT fin_dunning_messages_hash_check CHECK ((body_sha256 IS NULL) OR (body_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fin_dunning_messages_skip_reason_check CHECK ((skip_reason IS NULL) OR (skip_reason ~ '^[a-z_]{3,60}$'::text)),
    CONSTRAINT fin_dunning_messages_error_check CHECK ((error_code IS NULL) OR (error_code ~ '^[A-Z0-9_]{2,80}$'::text)),
    CONSTRAINT fin_dunning_messages_provider_check CHECK ((provider IS NULL) OR (provider ~ '^[a-z][a-z0-9_]{1,40}$'::text)),
    CONSTRAINT fin_dunning_messages_text_length_check CHECK (pg_catalog.char_length(COALESCE(provider_message_id, '')) <= 200),
    CONSTRAINT fin_dunning_messages_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE INDEX fin_dunning_messages_due_idx ON public.fin_dunning_messages USING btree (tenant_id, company_id, status, scheduled_for);
CREATE INDEX fin_dunning_messages_installment_idx ON public.fin_dunning_messages USING btree (tenant_id, company_id, installment_id);
CREATE INDEX fin_dunning_messages_party_idx ON public.fin_dunning_messages USING btree (tenant_id, company_id, party_id);
CREATE INDEX fin_dunning_messages_dispatch_idx ON public.fin_dunning_messages USING btree (tenant_id, company_id, dispatch_id) WHERE (dispatch_id IS NOT NULL);

CREATE TABLE public.fin_party_dunning_prefs (
    party_id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    opted_out boolean DEFAULT false NOT NULL,
    channels text[],
    reason text,
    opt_out_token_hash text,
    opted_out_at timestamp with time zone,
    opted_out_via text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_party_dunning_prefs_pkey PRIMARY KEY (party_id),
    CONSTRAINT fin_party_dunning_prefs_tenant_company_party_key UNIQUE (tenant_id, company_id, party_id),
    CONSTRAINT fin_party_dunning_prefs_token_key UNIQUE (opt_out_token_hash),
    CONSTRAINT fin_party_dunning_prefs_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_party_dunning_prefs_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_party_dunning_prefs_channels_check CHECK ((channels IS NULL) OR (channels <@ ARRAY['email'::text, 'sms'::text, 'whatsapp'::text])),
    CONSTRAINT fin_party_dunning_prefs_token_check CHECK ((opt_out_token_hash IS NULL) OR (opt_out_token_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fin_party_dunning_prefs_opt_out_check CHECK ((opted_out AND opted_out_at IS NOT NULL AND opted_out_via IS NOT NULL) OR (NOT opted_out AND opted_out_at IS NULL AND opted_out_via IS NULL)),
    CONSTRAINT fin_party_dunning_prefs_via_check CHECK ((opted_out_via IS NULL) OR (opted_out_via = ANY (ARRAY['usuario'::text, 'link'::text]))),
    CONSTRAINT fin_party_dunning_prefs_reason_check CHECK (pg_catalog.char_length(COALESCE(reason, '')) <= 500),
    CONSTRAINT fin_party_dunning_prefs_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

-- 2. Guardas (SECURITY INVOKER: como dz23_app, só vê a empresa dele) --------------------------------------

CREATE FUNCTION dz23_private.fin_dunning_row_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  -- Empresa e autoria não mudam (vale até para o dono).
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE',
      DETAIL = 'Empresa e autoria da régua não mudam.';
  END IF;
  IF TG_TABLE_NAME = 'fin_party_dunning_prefs' THEN
    IF NEW.party_id IS DISTINCT FROM OLD.party_id THEN
      RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE', DETAIL = 'O cliente da preferência não muda.';
    END IF;
  ELSIF (pg_catalog.to_jsonb(NEW) ->> 'id') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) ->> 'id') THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE', DETAIL = 'O id não muda.';
  END IF;
  IF TG_TABLE_NAME = 'fin_dunning_policies'
     AND (pg_catalog.to_jsonb(NEW) ->> 'is_default') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) ->> 'is_default') THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE', DETAIL = 'A régua padrão não troca.';
  END IF;
  IF TG_TABLE_NAME = 'fin_dunning_steps' THEN
    IF (pg_catalog.to_jsonb(NEW) ->> 'policy_id') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) ->> 'policy_id')
       OR (pg_catalog.to_jsonb(NEW) ->> 'offset_days') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) ->> 'offset_days') THEN
      RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE',
        DETAIL = 'O dia do passo não muda: tire o passo e crie outro.';
    END IF;
    IF (pg_catalog.to_jsonb(OLD) ->> 'removed_at') IS NOT NULL THEN
      RAISE EXCEPTION 'DUNNING_STEP_REMOVED' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_STEP_REMOVED', DETAIL = 'Passo tirado da régua não volta.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_dunning_row_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dunning_row_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_dunning_policies_guard BEFORE INSERT OR UPDATE ON public.fin_dunning_policies FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dunning_row_guard();
CREATE TRIGGER trg_fin_dunning_steps_guard BEFORE INSERT OR UPDATE ON public.fin_dunning_steps FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dunning_row_guard();
CREATE TRIGGER trg_fin_party_dunning_prefs_guard BEFORE INSERT OR UPDATE ON public.fin_party_dunning_prefs FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dunning_row_guard();

CREATE FUNCTION dz23_private.fin_dunning_message_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'agendada' OR NEW.attempts <> 0 OR NEW.sent_at IS NOT NULL OR NEW.provider_message_id IS NOT NULL
       OR NEW.dispatch_id IS NOT NULL OR NEW.body_sha256 IS NOT NULL THEN
      RAISE EXCEPTION 'DUNNING_MESSAGE_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_STATUS_INVALID',
        DETAIL = 'A mensagem da régua nasce agendada, sem envio.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.installment_id IS DISTINCT FROM OLD.installment_id OR NEW.step_id IS DISTINCT FROM OLD.step_id OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE',
      DETAIL = 'Parcela, passo, cliente e canal da mensagem não mudam.';
  END IF;
  IF OLD.status = ANY (ARRAY['enviada', 'cancelada', 'pulada']) THEN
    RAISE EXCEPTION 'DUNNING_MESSAGE_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_FINAL',
      DETAIL = 'Mensagem enviada, cancelada ou pulada não muda mais.';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'DUNNING_MESSAGE_ATTEMPTS' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_ATTEMPTS', DETAIL = 'Tentativas só sobem.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_dunning_message_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dunning_message_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_dunning_messages_guard BEFORE INSERT OR UPDATE ON public.fin_dunning_messages FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dunning_message_guard();

CREATE FUNCTION dz23_private.fin_dunning_dispatch_guard() RETURNS trigger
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
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE',
      DETAIL = 'O despacho não muda de cliente, canal, dia nem provedor.';
  END IF;
  IF OLD.status <> 'enviando' OR NEW.status <> ALL (ARRAY['enviada', 'falhou', 'incerta']) THEN
    RAISE EXCEPTION 'DUNNING_DISPATCH_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_DISPATCH_FINAL',
      DETAIL = pg_catalog.format('O despacho não passa de %s para %s.', OLD.status, NEW.status);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_dunning_dispatch_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dunning_dispatch_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_dunning_dispatches_guard BEFORE INSERT OR UPDATE ON public.fin_dunning_dispatches FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dunning_dispatch_guard();

-- 3. Empresa do token do link "não quero mais receber" (sem sessão) --------------------------------------

CREATE FUNCTION dz23_private.fin_dunning_opt_out_scope(p_token_hash text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $scope$
BEGIN
  IF p_token_hash IS NULL OR NOT (p_token_hash ~ '^[0-9a-f]{64}$') THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT pr.tenant_id, pr.company_id
      FROM public.fin_party_dunning_prefs AS pr
     WHERE pr.opt_out_token_hash = p_token_hash
     LIMIT 1;
END;
$scope$;
ALTER FUNCTION dz23_private.fin_dunning_opt_out_scope(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dunning_opt_out_scope(text) FROM PUBLIC;

-- 4. Padrões do financeiro por empresa: nova versão (000700 + régua padrão) ----------------------------

CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $provision$
DECLARE
  v_today date := pg_catalog.timezone('America/Sao_Paulo', pg_catalog.now())::date;
  v_layout uuid;
  v_policy uuid;
BEGIN
  -- A empresa tem de existir e ser do inquilino passado. Não lê variáveis de sessão: quem chama
  -- (dz23_app) pode defini-las. A função só cria os padrões que faltam; não muda o que existe.
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_tenant_id = '' OR p_company_id = ''
     OR NOT EXISTS (
       SELECT 1
       FROM public.companies AS company
       WHERE company.id::text = p_company_id
         AND company.tenant_id = p_tenant_id
     ) THEN
    RAISE EXCEPTION 'FINANCE_DEFAULTS_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A empresa pedida não existe ou não é do inquilino informado.';
  END IF;

  -- Plano padrão: (chave, nome, tipo, grupo do DRE, chave de sistema, posição). IGUAL a default-chart.ts.
  INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, system_key, "position", created_by)
  SELECT dz23_private.deterministic_uuid('dz23:f3:finance-default-category:v1', ARRAY[p_tenant_id, p_company_id, chart.key]),
         p_tenant_id, p_company_id, chart.name, chart.kind, chart.dre_group, chart.system_key, chart.chart_position,
         'sistema:padroes-financeiro-f3'
  FROM (VALUES
      ('vendas_produtos', 'Vendas de produtos', 'receita', 'receita_bruta', 'vendas_produtos', 1),
      ('servicos', 'Prestação de serviços', 'receita', 'receita_bruta', 'servicos', 2),
      ('juros_recebidos', 'Juros e multas recebidos', 'receita', 'receitas_financeiras', 'juros_recebidos', 3),
      ('descontos_obtidos', 'Descontos obtidos', 'receita', 'receitas_financeiras', 'descontos_obtidos', 4),
      ('outras_receitas', 'Outras receitas', 'receita', 'outras_receitas', NULL, 5),
      ('impostos_vendas', 'Impostos sobre vendas', 'despesa', 'deducoes', NULL, 6),
      ('devolucoes', 'Devoluções e cancelamentos', 'despesa', 'deducoes', NULL, 7),
      ('descontos_concedidos', 'Descontos concedidos', 'despesa', 'despesas_financeiras', 'descontos_concedidos', 8),
      ('custo_mercadorias', 'Custo das mercadorias', 'despesa', 'custos', NULL, 9),
      ('fornecedores_insumos', 'Fornecedores e insumos', 'despesa', 'custos', NULL, 10),
      ('salarios_encargos', 'Salários e encargos', 'despesa', 'despesas_operacionais', NULL, 11),
      ('pro_labore', 'Pró-labore', 'despesa', 'despesas_operacionais', NULL, 12),
      ('aluguel', 'Aluguel', 'despesa', 'despesas_operacionais', NULL, 13),
      ('agua_luz_internet', 'Água, luz e internet', 'despesa', 'despesas_operacionais', NULL, 14),
      ('marketing', 'Marketing', 'despesa', 'despesas_operacionais', NULL, 15),
      ('comissoes', 'Comissões de vendas', 'despesa', 'despesas_operacionais', 'comissoes', 16),
      ('sistemas_assinaturas', 'Sistemas e assinaturas', 'despesa', 'despesas_operacionais', NULL, 17),
      ('tarifas', 'Tarifas bancárias', 'despesa', 'despesas_financeiras', 'tarifas', 18),
      ('juros_pagos', 'Juros e multas pagos', 'despesa', 'despesas_financeiras', 'juros_pagos', 19),
      ('irpj_csll', 'IRPJ e CSLL', 'despesa', 'impostos_sobre_lucro', NULL, 20),
      ('compra_equipamentos', 'Compra de equipamentos', 'despesa', 'investimentos', NULL, 21),
      ('retiradas', 'Retirada dos sócios', 'despesa', 'retiradas', 'retiradas', 22)
  ) AS chart(key, name, kind, dre_group, system_key, chart_position)
  ORDER BY chart.chart_position
  ON CONFLICT DO NOTHING;

  -- Conta padrão: "Caixa da empresa", saldo inicial 0, aberta hoje (Brasília). Se a empresa já tem
  -- outra conta padrão, o índice parcial recusa e nada muda.
  INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_balance_cents, opening_date, is_default, active, created_by)
  VALUES (dz23_private.deterministic_uuid('dz23:f3:finance-default-account:v1', ARRAY[p_tenant_id, p_company_id, 'caixa']),
          p_tenant_id, p_company_id, 'Caixa da empresa', 'caixa', 0, v_today, true, true, 'sistema:padroes-financeiro-f3')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.fin_settings (tenant_id, company_id, updated_by)
  VALUES (p_tenant_id, p_company_id, 'sistema:padroes-financeiro-f3')
  ON CONFLICT DO NOTHING;

  -- F3-B7: modelo "DRE padrão" (IGUAL a backend/api/src/finance/dre/default-layout.ts). As linhas só entram
  -- quando o modelo acabou de nascer: rodar de novo não refaz o que a empresa mudou no modelo.
  INSERT INTO public.fin_dre_layouts (id, tenant_id, company_id, name, is_default, created_by)
  VALUES (dz23_private.deterministic_uuid('dz23:f3:dre-default-layout:v1', ARRAY[p_tenant_id, p_company_id]),
          p_tenant_id, p_company_id, 'DRE padrão', true, 'sistema:padroes-financeiro-f3')
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_layout;
  IF v_layout IS NOT NULL THEN
    -- Linhas: (posição, chave, rótulo, tipo, grupos do DRE, fórmula, mostra percentual).
    INSERT INTO public.fin_dre_lines (id, tenant_id, company_id, layout_id, "position", key, label, kind, dre_groups, formula, show_percent, created_by)
    SELECT dz23_private.deterministic_uuid('dz23:f3:dre-default-line:v1', ARRAY[p_tenant_id, p_company_id, line.key]),
           p_tenant_id, p_company_id, v_layout, line.line_position, line.key, line.label, line.kind, line.dre_groups, line.formula,
           line.show_percent, 'sistema:padroes-financeiro-f3'
    FROM (VALUES
      (0, 'receita_bruta', 'Receita bruta', 'grupos', ARRAY['receita_bruta']::text[], NULL::jsonb, true),
      (1, 'deducoes', '(−) Deduções', 'grupos', ARRAY['deducoes']::text[], NULL::jsonb, true),
      (2, 'receita_liquida', '= Receita líquida', 'formula', NULL::text[], '{"op": "soma", "terms": [{"key": "receita_bruta", "sign": 1}, {"key": "deducoes", "sign": 1}]}'::jsonb, true),
      (3, 'custos', '(−) Custos', 'grupos', ARRAY['custos']::text[], NULL::jsonb, true),
      (4, 'lucro_bruto', '= Lucro bruto', 'formula', NULL::text[], '{"op": "soma", "terms": [{"key": "receita_liquida", "sign": 1}, {"key": "custos", "sign": 1}]}'::jsonb, true),
      (5, 'despesas_operacionais', '(−) Despesas operacionais', 'grupos', ARRAY['despesas_operacionais']::text[], NULL::jsonb, true),
      (6, 'receitas_financeiras', '(+) Receitas financeiras', 'grupos', ARRAY['receitas_financeiras']::text[], NULL::jsonb, true),
      (7, 'despesas_financeiras', '(−) Despesas financeiras', 'grupos', ARRAY['despesas_financeiras']::text[], NULL::jsonb, true),
      (8, 'outras_receitas_despesas', '(+/−) Outras receitas e despesas', 'grupos', ARRAY['outras_receitas', 'outras_despesas']::text[], NULL::jsonb, true),
      (9, 'resultado_antes_ir', '= Resultado antes do IR', 'formula', NULL::text[], '{"op": "soma", "terms": [{"key": "lucro_bruto", "sign": 1}, {"key": "despesas_operacionais", "sign": 1}, {"key": "receitas_financeiras", "sign": 1}, {"key": "despesas_financeiras", "sign": 1}, {"key": "outras_receitas_despesas", "sign": 1}]}'::jsonb, true),
      (10, 'impostos_sobre_lucro', '(−) IRPJ e CSLL', 'grupos', ARRAY['impostos_sobre_lucro']::text[], NULL::jsonb, true),
      (11, 'lucro_liquido', '= Lucro líquido', 'formula', NULL::text[], '{"op": "soma", "terms": [{"key": "resultado_antes_ir", "sign": 1}, {"key": "impostos_sobre_lucro", "sign": 1}]}'::jsonb, true),
      (12, 'fora_do_resultado', 'Fora do resultado', 'titulo', NULL::text[], NULL::jsonb, false),
      (13, 'investimentos', 'Investimentos', 'grupos', ARRAY['investimentos']::text[], NULL::jsonb, false),
      (14, 'retiradas', 'Retiradas', 'grupos', ARRAY['retiradas']::text[], NULL::jsonb, false)
    ) AS line(line_position, key, label, kind, dre_groups, formula, show_percent)
    ORDER BY line.line_position;
  END IF;

  -- F3-E7: régua de cobrança padrão (IGUAL a DEFAULT_POLICY_STEPS em backend/api/src/dunning/dunning.repository.ts).
  -- Os passos só entram quando a régua acabou de nascer: rodar de novo não refaz o que a empresa mudou.
  INSERT INTO public.fin_dunning_policies (id, tenant_id, company_id, name, is_default, active, created_by)
  VALUES (dz23_private.deterministic_uuid('dz23:f3:dunning-default-policy:v1', ARRAY[p_tenant_id, p_company_id]),
          p_tenant_id, p_company_id, 'Régua padrão', true, true, 'sistema:padroes-financeiro-f3')
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_policy;
  IF v_policy IS NOT NULL THEN
    -- Passos: (posição, dias em relação ao vencimento, canais, modelo).
    INSERT INTO public.fin_dunning_steps (id, tenant_id, company_id, policy_id, "position", offset_days, channels, template_key, attach_charge, created_by)
    SELECT dz23_private.deterministic_uuid('dz23:f3:dunning-default-step:v1', ARRAY[p_tenant_id, p_company_id, step.offset_days::text]),
           p_tenant_id, p_company_id, v_policy, step.step_position, step.offset_days, step.channels, step.template_key, true, 'sistema:padroes-financeiro-f3'
    FROM (VALUES
      (0, -3, ARRAY['email']::text[], 'lembrete_antes'),
      (1, 0, ARRAY['email', 'whatsapp']::text[], 'vence_hoje'),
      (2, 3, ARRAY['email', 'whatsapp']::text[], 'atraso_leve'),
      (3, 10, ARRAY['email', 'sms', 'whatsapp']::text[], 'atraso_medio'),
      (4, 30, ARRAY['email']::text[], 'atraso_final')
    ) AS step(step_position, offset_days, channels, template_key)
    ORDER BY step.step_position;
  END IF;
END;
$provision$;
ALTER FUNCTION dz23_private.f3_provision_finance_defaults(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) TO dz23_app;

-- Régua padrão para todas as empresas que já existem (o resto da 000700 já está lá e não muda).
DO $f3e7_provision$
BEGIN
  PERFORM dz23_private.f3_provision_finance_defaults(company.tenant_id, company.id::text)
     FROM public.companies AS company;
END
$f3e7_provision$;

-- 5. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_dunning_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dunning_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_dunning_policies_app_select ON public.fin_dunning_policies FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_policies_app_update ON public.fin_dunning_policies FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_policies_migrator ON public.fin_dunning_policies TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_dunning_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dunning_steps FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_dunning_steps_app_select ON public.fin_dunning_steps FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_steps_app_insert ON public.fin_dunning_steps FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_steps_app_update ON public.fin_dunning_steps FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_steps_migrator ON public.fin_dunning_steps TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_dunning_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dunning_dispatches FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_dunning_dispatches_app_select ON public.fin_dunning_dispatches FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_dispatches_app_insert ON public.fin_dunning_dispatches FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_dispatches_app_update ON public.fin_dunning_dispatches FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_dispatches_migrator ON public.fin_dunning_dispatches TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_dunning_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dunning_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_dunning_messages_app_select ON public.fin_dunning_messages FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_messages_app_insert ON public.fin_dunning_messages FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_messages_app_update ON public.fin_dunning_messages FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dunning_messages_migrator ON public.fin_dunning_messages TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_party_dunning_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_party_dunning_prefs FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_party_dunning_prefs_app_select ON public.fin_party_dunning_prefs FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_party_dunning_prefs_app_insert ON public.fin_party_dunning_prefs FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_party_dunning_prefs_app_update ON public.fin_party_dunning_prefs FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_party_dunning_prefs_migrator ON public.fin_party_dunning_prefs TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.fin_dunning_policies FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_dunning_policies FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.fin_dunning_policies TO dz23_app;
GRANT UPDATE (name, active, quiet_start, quiet_end, allow_sunday, whatsapp_template_name, whatsapp_template_language, updated_by) ON TABLE public.fin_dunning_policies TO dz23_app;
REVOKE ALL ON TABLE public.fin_dunning_steps FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_dunning_steps FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_dunning_steps TO dz23_app;
GRANT UPDATE ("position", channels, template_key, attach_charge, removed_at, updated_by) ON TABLE public.fin_dunning_steps TO dz23_app;
REVOKE ALL ON TABLE public.fin_dunning_dispatches FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_dunning_dispatches FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_dunning_dispatches TO dz23_app;
GRANT UPDATE (status, provider_message_id, body_sha256, error_code, finished_at, updated_by) ON TABLE public.fin_dunning_dispatches TO dz23_app;
REVOKE ALL ON TABLE public.fin_dunning_messages FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_dunning_messages FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_dunning_messages TO dz23_app;
GRANT UPDATE (status, scheduled_for, sent_at, provider, provider_message_id, skip_reason, error_code, body_sha256, attempts, dispatch_id, updated_by) ON TABLE public.fin_dunning_messages TO dz23_app;
REVOKE ALL ON TABLE public.fin_party_dunning_prefs FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_party_dunning_prefs FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_party_dunning_prefs TO dz23_app;
GRANT UPDATE (opted_out, channels, reason, opt_out_token_hash, opted_out_at, opted_out_via, updated_by) ON TABLE public.fin_party_dunning_prefs TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.fin_dunning_opt_out_scope(text) TO dz23_app;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3e7_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_allowed text[];
  v_name text;
  v_function regprocedure;
  v_bad bigint;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_dunning_policies', 'fin_dunning_steps', 'fin_dunning_dispatches', 'fin_dunning_messages', 'fin_party_dunning_prefs'] LOOP
    PERFORM 1 FROM pg_catalog.pg_class AS c
     WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE v_table
      WHEN 'fin_dunning_policies' THEN ARRAY[v_table || '_app_select', v_table || '_app_update', v_table || '_migrator']
      ELSE ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table) AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table) AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_REGUA_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR (v_table <> 'fin_dunning_policies' AND NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT'))
       OR (v_table = 'fin_dunning_policies' AND pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT')) THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_PRIVILEGE:dz23_app:%:select-insert', v_table;
    END IF;
    -- UPDATE só nas colunas de andamento.
    v_allowed := CASE v_table
      WHEN 'fin_dunning_policies' THEN ARRAY['name', 'active', 'quiet_start', 'quiet_end', 'allow_sunday', 'whatsapp_template_name', 'whatsapp_template_language', 'updated_by']
      WHEN 'fin_dunning_steps' THEN ARRAY['position', 'channels', 'template_key', 'attach_charge', 'removed_at', 'updated_by']
      WHEN 'fin_dunning_dispatches' THEN ARRAY['status', 'provider_message_id', 'body_sha256', 'error_code', 'finished_at', 'updated_by']
      WHEN 'fin_dunning_messages' THEN ARRAY['status', 'scheduled_for', 'sent_at', 'provider', 'provider_message_id', 'skip_reason', 'error_code', 'body_sha256', 'attempts', 'dispatch_id', 'updated_by']
      ELSE ARRAY['opted_out', 'channels', 'reason', 'opt_out_token_hash', 'opted_out_at', 'opted_out_via', 'updated_by'] END;
    SELECT a.attname INTO v_column
      FROM pg_catalog.pg_attribute AS a
     WHERE a.attrelid = pg_catalog.to_regclass('public.' || v_table) AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT (a.attname = ANY (v_allowed))
       AND pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, a.attname, 'UPDATE')
     LIMIT 1;
    IF v_column IS NOT NULL THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_PRIVILEGE:dz23_app:%.%', v_table, v_column;
    END IF;
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, 'updated_by', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_PRIVILEGE:dz23_app:%:update-missing', v_table;
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.fin_dunning_policies'::pg_catalog.regclass, 'trg_fin_dunning_policies_guard'),
           ('public.fin_dunning_steps'::pg_catalog.regclass, 'trg_fin_dunning_steps_guard'),
           ('public.fin_party_dunning_prefs'::pg_catalog.regclass, 'trg_fin_party_dunning_prefs_guard'),
           ('public.fin_dunning_messages'::pg_catalog.regclass, 'trg_fin_dunning_messages_guard'),
           ('public.fin_dunning_dispatches'::pg_catalog.regclass, 'trg_fin_dunning_dispatches_guard'))) <> 5 THEN
    RAISE EXCEPTION 'DZ23_F3_REGUA_TRIGGER_MISSING';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['fin_dunning_policies_one_default', 'fin_dunning_steps_live_offset', 'fin_dunning_dispatches_one_per_day'] LOOP
    PERFORM 1 FROM pg_catalog.pg_index AS i
     WHERE i.indexrelid = pg_catalog.to_regclass('public.' || v_name) AND i.indisunique AND i.indpred IS NOT NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_INDEX_MISSING:%', v_name;
    END IF;
  END LOOP;

  -- Guardas: dono dz23_migrator, search_path fixo, SECURITY INVOKER, nada para PUBLIC nem para o app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_dunning_row_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.fin_dunning_message_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.fin_dunning_dispatch_guard()'::pg_catalog.regprocedure] LOOP
    PERFORM 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl WHERE p.oid = v_function AND acl.grantee = v_app) THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_FUNCTION_UNSAFE:dz23_app:%', v_function;
    END IF;
  END LOOP;
  -- As duas SECURITY DEFINER: dono dz23_migrator, search_path fixo, sem ler variável de sessão, EXECUTE só para o app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_dunning_opt_out_scope(text)'::pg_catalog.regprocedure,
                                    'dz23_private.f3_provision_finance_defaults(text, text)'::pg_catalog.regprocedure] LOOP
    PERFORM 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_function AND p.proowner = v_migrator AND p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND pg_catalog.strpos(p.prosrc, 'current_setting') = 0;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
                WHERE p.oid = v_function AND acl.grantee <> v_app AND acl.grantee <> p.proowner)
       OR NOT pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F3_REGUA_FUNCTION_PUBLIC:%', v_function;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_function_privilege(v_role, v_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_F3_REGUA_FUNCTION_PUBLIC:%:%', v_role, v_function;
      END IF;
    END LOOP;
  END LOOP;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = 'dz23_private.f3_provision_finance_defaults(text, text)'::pg_catalog.regprocedure
     AND pg_catalog.strpos(p.prosrc, 'fin_dre_layouts') > 0 AND pg_catalog.strpos(p.prosrc, 'fin_dunning_policies') > 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_REGUA_FUNCTION_UNSAFE:f3_provision_finance_defaults:corpo';
  END IF;

  -- Toda empresa com a régua padrão e os 5 passos (ou os que ela mudou).
  SELECT pg_catalog.count(*) INTO v_bad
    FROM public.companies AS company
   WHERE NOT EXISTS (SELECT 1 FROM public.fin_dunning_policies AS policy
                      WHERE policy.tenant_id = company.tenant_id AND policy.company_id = company.id::text AND policy.is_default
                        AND EXISTS (SELECT 1 FROM public.fin_dunning_steps AS step
                                     WHERE step.tenant_id = policy.tenant_id AND step.company_id = policy.company_id AND step.policy_id = policy.id));
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F3_REGUA_DEFAULTS_MISSING:%', v_bad;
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
    RAISE EXCEPTION 'DZ23_F3_REGUA_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3e7_check$;

SET LOCAL search_path TO DEFAULT;
