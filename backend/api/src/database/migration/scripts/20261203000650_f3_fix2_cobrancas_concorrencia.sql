-- F3-FIX2: correções da auditoria da onda 3 (Codex + DeepSeek) no banco. Migração para a frente; roda
-- na transação do motor, como dz23_migrator. Só acrescenta (2 colunas, 2 índices) e troca o corpo de 2
-- funções da 000500; não apaga dado.
--
--   1. fin_charges.sending_at — marca "em envio" da reconsulta de uma tentativa INCERTA (falhou com
--      dúvida): o app grava a marca num UPDATE condicional (livre ou vencida há 2 min) ANTES de chamar o
--      provedor; quem não pega a marca não chama. A 'criando' parada usa compare-and-set no
--      attempted_at (sem coluna nova). ALTO da auditoria Codex: dois POST no Asaas (sem chave de
--      idempotência) por corrida em dispatch/settleUncertain.
--   2. fin_charges_one_open_attempt_per_installment — defesa no banco: uma só tentativa "aberta" por
--      parcela, contando a viva ('criando'/'ativa') E a incerta ('falhou' + outcome_uncertain). Enquanto
--      houver uma incerta, outra tentativa não nasce (23505), nem por corrida.
--   3. provider_webhook_events.last_attempt_at + record_provider_webhook_event: o aviso que ficou em
--      'recebido' (processo caiu entre gravar e fechar) há mais de 15 min volta a ser processado quando o
--      provedor repete o aviso com o MESMO corpo (attempts + 1, last_attempt_at = agora). O gatilho de
--      guarda passa a aceitar essa volta (recebido → recebido só com attempts + 1).
--   4. fin_bank_connections_connect_nonce_key — o nonce do state (sha256) é único enquanto a conexão
--      está pendente: o uso único do retorno do banco não depende só da aplicação.
-- Bloco final (falha fechada): colunas, índices, privilégio do app, funções trocadas (dono, SECURITY
-- DEFINER/INVOKER, search_path, ACL) e dono (proowner) de TODA função SECURITY DEFINER da aplicação.
--
-- lock_timeout curto: ADD COLUMN sem valor padrão e CREATE INDEX pedem trava rápida; com fila, falha
-- rápido em vez de parar a API. Os índices são pequenos (cobranças e conexões da F3, recentes).
-- Reversão manual: scripts/down/20261203000650_f3_fix2_cobrancas_concorrencia.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_charges') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_DEPENDENCY_MISSING:%', 'cobranças (fin_charges)'
      USING HINT = 'A migração 20261203000600 precisa estar aplicada.';
  END IF;
  IF pg_catalog.to_regclass('public.provider_webhook_events') IS NULL OR pg_catalog.to_regclass('public.fin_bank_connections') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_DEPENDENCY_MISSING:%', 'conexões e avisos (fin_bank_connections, provider_webhook_events)'
      USING HINT = 'A migração 20261203000500 precisa estar aplicada.';
  END IF;
END
$f3fix2_role$;

-- 1. Cobranças: marca "em envio" e defesa da tentativa incerta ----------------------------------------

ALTER TABLE public.fin_charges ADD COLUMN sending_at timestamp with time zone;
GRANT UPDATE (sending_at) ON TABLE public.fin_charges TO dz23_app;

CREATE UNIQUE INDEX fin_charges_one_open_attempt_per_installment ON public.fin_charges USING btree (tenant_id, company_id, installment_id)
  WHERE ((status = ANY (ARRAY['criando'::text, 'ativa'::text])) OR ((status = 'falhou'::text) AND outcome_uncertain));

-- 2. Aviso preso em "recebido" -------------------------------------------------------------------------

ALTER TABLE public.provider_webhook_events ADD COLUMN last_attempt_at timestamp with time zone;

-- Mesmo dono e ACL da 000500 (CREATE OR REPLACE mantém dono e privilégios); SECURITY INVOKER.
CREATE OR REPLACE FUNCTION dz23_private.provider_webhook_event_guard() RETURNS trigger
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
     OR NOT ((OLD.status = 'recebido' AND NEW.status <> 'recebido')
          OR (OLD.status = 'falhou' AND NEW.status = 'recebido')
          OR (OLD.status = 'recebido' AND NEW.status = 'recebido' AND NEW.attempts = OLD.attempts + 1))
     OR (NEW.last_attempt_at IS DISTINCT FROM OLD.last_attempt_at AND NEW.status IS DISTINCT FROM 'recebido') THEN
    RAISE EXCEPTION 'PROVIDER_WEBHOOK_EVENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PROVIDER_WEBHOOK_EVENT_IMMUTABLE',
      DETAIL = 'Evento de aviso só muda a situação (recebido → processado/ignorado/falhou; falhou → recebido; recebido parado → recebido de novo).';
  END IF;
  RETURN NEW;
END;
$guard$;

-- Novo → true. Repetido → false (o aviso responde 200 sem efeito), salvo, com o MESMO corpo: a
-- retentativa de um evento que FALHOU, ou o evento preso em 'recebido' há mais de 15 min (o processo
-- caiu entre gravar e fechar). UPDATE atômico: um só ganha; a nova tentativa marca last_attempt_at.
CREATE OR REPLACE FUNCTION dz23_private.record_provider_webhook_event(p_provider text, p_event_id text, p_sha256 text) RETURNS boolean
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
     SET status = 'recebido', error_code = NULL, processed_at = NULL, attempts = event.attempts + 1,
         last_attempt_at = pg_catalog.now()
   WHERE event.provider = p_provider AND event.event_id = p_event_id
     AND event.payload_sha256 = p_sha256
     AND event.attempts < 1000
     AND (event.status = 'falhou'
       OR (event.status = 'recebido' AND COALESCE(event.last_attempt_at, event.received_at) < pg_catalog.now() - interval '15 minutes'));
  RETURN FOUND;
END;
$record$;

-- 3. State de uso único --------------------------------------------------------------------------------

CREATE UNIQUE INDEX fin_bank_connections_connect_nonce_key ON public.fin_bank_connections USING btree (connect_nonce_sha256)
  WHERE (connect_nonce_sha256 IS NOT NULL);

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3fix2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_role text;
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.fin_charges'::pg_catalog.regclass AND a.attname = 'sending_at' AND NOT a.attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = 'public.provider_webhook_events'::pg_catalog.regclass AND a.attname = 'last_attempt_at' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_COLUMN_MISSING';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i
                  WHERE i.indexrelid = 'public.fin_charges_one_open_attempt_per_installment'::pg_catalog.regclass
                    AND i.indrelid = 'public.fin_charges'::pg_catalog.regclass AND i.indisunique AND i.indisvalid AND i.indpred IS NOT NULL)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i
                     WHERE i.indexrelid = 'public.fin_bank_connections_connect_nonce_key'::pg_catalog.regclass
                       AND i.indrelid = 'public.fin_bank_connections'::pg_catalog.regclass AND i.indisunique AND i.indisvalid AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_INDEX_MISSING';
  END IF;

  -- O app grava a marca; ninguém mais. A coluna do aviso só a função SECURITY DEFINER grava.
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_charges', 'sending_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_PRIVILEGE:dz23_app:fin_charges.sending_at';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_column_privilege(v_role, 'public.fin_charges', 'sending_at', 'SELECT,INSERT,UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_FIX2_PRIVILEGE:%:fin_charges.sending_at', v_role;
    END IF;
  END LOOP;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_column_privilege(v_role, 'public.provider_webhook_events', 'last_attempt_at', 'INSERT,UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_FIX2_PRIVILEGE:%:provider_webhook_events.last_attempt_at', v_role;
    END IF;
  END LOOP;

  -- Guarda trocada: dono dz23_migrator, SECURITY INVOKER, search_path fixo, nada para PUBLIC nem para o app.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.provider_webhook_event_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_FUNCTION_UNSAFE:dz23_private.provider_webhook_event_guard()';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.provider_webhook_event_guard()'::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee = v_app))) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_FUNCTION_PRIVILEGE:dz23_private.provider_webhook_event_guard()';
  END IF;

  -- Gravação do aviso trocada: dono dz23_migrator, SECURITY DEFINER, search_path fixo, EXECUTE só do app (e do dono).
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.record_provider_webhook_event(text, text, text)'::pg_catalog.regprocedure AND p.proowner = v_migrator AND p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_FUNCTION_UNSAFE:dz23_private.record_provider_webhook_event(text, text, text)';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.record_provider_webhook_event(text, text, text)'::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (
                SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl
                 WHERE acl.privilege_type = 'EXECUTE' AND acl.grantee <> v_migrator AND acl.grantee <> v_app)))
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.record_provider_webhook_event(text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_FUNCTION_PRIVILEGE:dz23_private.record_provider_webhook_event(text, text, text)';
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
    RAISE EXCEPTION 'DZ23_F3_FIX2_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3fix2_check$;

SET LOCAL search_path TO DEFAULT;
