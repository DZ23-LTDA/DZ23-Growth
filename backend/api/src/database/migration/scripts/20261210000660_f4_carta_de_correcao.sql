-- F4-E2 (REQ-F4-007; adendo DEC-69: REQ-F4-110): carta de correção eletrônica (CC-e, evento 110110) da NF-e, do CT-e e do CT-e OS.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (1 tabela, 1 função, 2 gatilhos, índices e
-- políticas); não altera tabela existente nem apaga dado.
--
-- Número: 000660 é da E2 (000625 é da M4; 000700 é da E3 e 000720 da M3). A linha do tempo `fiscal_document_events` (D4,
-- só-inserção, kind 'cce' já previsto) recebe SÓ a carta REGISTRADA (com o protocolo do evento), então a sequência dela é o
-- nSeqEvento. O que a linha do tempo não guarda — o texto, a chave de idempotência (só o hash), o hash do pedido e a sequência
-- RESERVADA antes de falar com o emissor — fica aqui.
--
--   1. public.fiscal_correction_letters — a carta: nota (FK composta), sequência 1–20, sequência devolvida pelo emissor, texto
--      15–1000, correções do CT-e (jsonb 1–20), hashes, estado (pendente, registrada, rejeitada, nao_enviada), protocolo do
--      evento, evento da linha do tempo (FK composta), rejeição, quem pediu e quando. RLS por dz23.tenant_id/dz23.company_id.
--      Unicidade: chave de idempotência por empresa; sequência por nota ENQUANTO a carta está pendente ou registrada (a recusada
--      e a não enviada devolvem o número).
--   2. dz23_private.f4_correction_letter_guard() — INSERT só de carta `pendente` em nota v2 AUTORIZADA de modelo com CC-e (NF-e,
--      CT-e, CT-e OS); UPDATE só pelas transições pendente → registrada | rejeitada | nao_enviada e nao_enviada → pendente (o texto,
--      os hashes, o dono e a data não mudam; `registrada` exige o evento `cce` registrado da MESMA nota com o MESMO protocolo);
--      DELETE e TRUNCATE recusados.
--
-- Limites com fonte: texto 15–1000 (MOC 7.0 §5.10.1, xCorrecao/HP20a), nSeqEvento 1–20 (MOC 7.0 GA03a/594; MOC CT-e 4.00 O01/636),
-- protocolo do evento de 15 dígitos (NF-e e CT-e), até 20 correções por carta do CT-e (infCorrecao 1-n do MOC CT-e 4.00, limitado pelo DZ23).
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261210000660_f4_carta_de_correcao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4e2_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_documents', 'public.fiscal_document_events'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_CCE_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000550 (documentos fiscais v2) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation (20261210000400)';
  END IF;
  -- A FK composta para o evento usa a chave única (tenant, empresa, nota, id) criada pela G1 (20261210000600).
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS c
     WHERE c.conrelid = 'public.fiscal_document_events'::pg_catalog.regclass AND c.contype IN ('u', 'p')
       AND (SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_catalog.pg_attribute AS a
             WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) = ARRAY['company_id', 'document_id', 'id', 'tenant_id']) THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_DEPENDENCY_MISSING:%', 'fiscal_document_events (tenant_id, company_id, document_id, id) (20261210000600)';
  END IF;
END
$f4e2_role$;

-- 1. Carta de correção -----------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_correction_letters (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    document_id uuid NOT NULL,
    sequence integer NOT NULL,
    provider_sequence integer,
    correction_text text NOT NULL,
    changes jsonb,
    idempotency_key_hash text NOT NULL,
    request_hash text NOT NULL,
    state text NOT NULL,
    protocol text,
    event_id uuid,
    registered_at timestamp with time zone,
    rejection_code text,
    rejection_message text,
    requested_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    concluded_at timestamp with time zone,
    CONSTRAINT fiscal_correction_letters_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_correction_letters_key_key UNIQUE (tenant_id, company_id, idempotency_key_hash),
    CONSTRAINT fiscal_correction_letters_document_fkey FOREIGN KEY (tenant_id, company_id, document_id)
      REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_correction_letters_event_fkey FOREIGN KEY (tenant_id, company_id, document_id, event_id)
      REFERENCES public.fiscal_document_events (tenant_id, company_id, document_id, id),
    CONSTRAINT fiscal_correction_letters_sequence_check CHECK (sequence BETWEEN 1 AND 20),
    CONSTRAINT fiscal_correction_letters_provider_sequence_check CHECK ((provider_sequence IS NULL) OR (provider_sequence BETWEEN 1 AND 20)),
    CONSTRAINT fiscal_correction_letters_text_check CHECK (pg_catalog.char_length(correction_text) BETWEEN 15 AND 1000
      AND pg_catalog.btrim(correction_text) = correction_text),
    CONSTRAINT fiscal_correction_letters_changes_check CHECK ((changes IS NULL)
      OR ((pg_catalog.jsonb_typeof(changes) = 'array') AND (pg_catalog.jsonb_array_length(changes) BETWEEN 1 AND 20))),
    CONSTRAINT fiscal_correction_letters_hash_check CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$' AND request_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT fiscal_correction_letters_state_check CHECK (state = ANY (ARRAY['pendente'::text, 'registrada'::text, 'rejeitada'::text, 'nao_enviada'::text])),
    -- Protocolo do evento (NF-e e CT-e: 15 dígitos) e o evento da linha do tempo só existem na carta REGISTRADA.
    CONSTRAINT fiscal_correction_letters_proof_check CHECK (
      ((state = 'registrada'::text) AND (protocol ~ '^[0-9]{15}$') AND (event_id IS NOT NULL) AND (provider_sequence IS NOT NULL) AND (concluded_at IS NOT NULL))
      OR ((state <> 'registrada'::text) AND (protocol IS NULL) AND (event_id IS NULL) AND (provider_sequence IS NULL) AND (registered_at IS NULL))),
    CONSTRAINT fiscal_correction_letters_rejection_check CHECK (
      ((state = 'rejeitada'::text) AND (rejection_code IS NOT NULL) AND (pg_catalog.char_length(rejection_code) BETWEEN 1 AND 60)
         AND ((rejection_message IS NULL) OR (pg_catalog.char_length(rejection_message) <= 500)))
      OR ((state <> 'rejeitada'::text) AND (rejection_code IS NULL) AND (rejection_message IS NULL))),
    CONSTRAINT fiscal_correction_letters_concluded_check CHECK ((state = 'pendente'::text) = (concluded_at IS NULL)),
    CONSTRAINT fiscal_correction_letters_requested_by_check CHECK (pg_catalog.char_length(requested_by) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_correction_letters IS
  'F4-E2: carta de correção (CC-e, evento 110110) da NF-e, do CT-e e do CT-e OS: texto, sequência 1–20 reservada pelo DZ23, hash da chave de idempotência e estado. "Registrada" só com o protocolo do evento e a linha `cce` da linha do tempo.';
COMMENT ON COLUMN public.fiscal_correction_letters.sequence IS 'F4-E2: nSeqEvento esperado pelo DZ23 (última registrada + 1); a linha `cce` registrada da linha do tempo tem a mesma sequência.';
COMMENT ON COLUMN public.fiscal_correction_letters.provider_sequence IS 'F4-E2: nSeqEvento que o emissor devolveu na prova; diferente de `sequence` = divergência (bloqueia as próximas cartas até a conferência).';

CREATE INDEX fiscal_correction_letters_document_idx ON public.fiscal_correction_letters USING btree (tenant_id, company_id, document_id, sequence, created_at);
-- Um número por nota enquanto a carta está pendente ou registrada: a recusada e a não enviada devolvem o número.
CREATE UNIQUE INDEX fiscal_correction_letters_active_sequence_key ON public.fiscal_correction_letters USING btree (tenant_id, company_id, document_id, sequence)
  WHERE (state = ANY (ARRAY['pendente'::text, 'registrada'::text]));

-- 2. Guarda ---------------------------------------------------------------------------------------------------------
-- SECURITY INVOKER: lê `fiscal_documents` e a linha do tempo com o papel de quem grava (o app enxerga só a empresa dele pela RLS).
CREATE FUNCTION dz23_private.f4_correction_letter_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_type text;
  v_status text;
  v_version integer;
  v_events bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CCE_LETTER_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_CCE_LETTER_IMMUTABLE',
      DETAIL = 'A carta de correção não é apagada.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'pendente' THEN
      RAISE EXCEPTION 'CCE_LETTER_STATE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_CCE_LETTER_STATE_INVALID',
        DETAIL = 'A carta nasce pendente; o resultado vem do emissor.';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.correction_text IS DISTINCT FROM OLD.correction_text
       OR NEW.changes IS DISTINCT FROM OLD.changes OR NEW.idempotency_key_hash IS DISTINCT FROM OLD.idempotency_key_hash
       OR NEW.request_hash IS DISTINCT FROM OLD.request_hash OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'CCE_LETTER_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_CCE_LETTER_KEY_IMMUTABLE',
        DETAIL = 'Nota, texto, hashes, quem pediu e quando não mudam.';
    END IF;
    IF NOT ((OLD.state = 'pendente' AND NEW.state = ANY (ARRAY['registrada', 'rejeitada', 'nao_enviada']))
            OR (OLD.state = 'nao_enviada' AND NEW.state = 'pendente')) THEN
      RAISE EXCEPTION 'CCE_LETTER_TRANSITION_FORBIDDEN' USING ERRCODE = '23514', HINT = 'DZ23_CCE_LETTER_TRANSITION_FORBIDDEN',
        DETAIL = pg_catalog.format('A carta %s não passa para %s.', OLD.state, NEW.state);
    END IF;
  END IF;

  -- A carta pendente existe só para nota v2 autorizada de modelo com CC-e (a conferência vale na entrada e na reabertura).
  IF TG_OP = 'INSERT' OR NEW.state = 'pendente' THEN
    SELECT d.type, d.canonical_status, d.model_version INTO v_type, v_status, v_version
      FROM public.fiscal_documents AS d
     WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.document_id;
    IF NOT FOUND OR v_version IS DISTINCT FROM 2 OR v_type <> ALL (ARRAY['nfe', 'cte', 'cteos']) THEN
      RAISE EXCEPTION 'CCE_LETTER_MODEL_NOT_ALLOWED' USING ERRCODE = '23514', HINT = 'DZ23_CCE_LETTER_MODEL_NOT_ALLOWED',
        DETAIL = 'Só NF-e, CT-e e CT-e OS (documento v2) têm carta de correção.';
    END IF;
    IF v_status <> 'autorizada' THEN
      RAISE EXCEPTION 'CCE_LETTER_DOCUMENT_NOT_AUTHORIZED' USING ERRCODE = '23514', HINT = 'DZ23_CCE_LETTER_DOCUMENT_NOT_AUTHORIZED',
        DETAIL = 'Só nota autorizada recebe carta de correção.';
    END IF;
  END IF;

  -- "Registrada" só com o evento `cce` registrado desta nota, com o mesmo protocolo e a mesma sequência.
  IF NEW.state = 'registrada' THEN
    SELECT pg_catalog.count(*) INTO v_events FROM public.fiscal_document_events AS e
     WHERE e.tenant_id = NEW.tenant_id AND e.company_id = NEW.company_id AND e.document_id = NEW.document_id AND e.id = NEW.event_id
       AND e.kind = 'cce' AND e.result = 'registrado' AND e.protocol = NEW.protocol AND e.sequence = NEW.sequence;
    IF v_events = 0 THEN
      RAISE EXCEPTION 'CCE_LETTER_PROOF_MISSING' USING ERRCODE = '23514', HINT = 'DZ23_CCE_LETTER_PROOF_MISSING',
        DETAIL = 'A carta só fica registrada com o evento cce registrado, de mesmo protocolo e sequência, na linha do tempo da nota.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_correction_letter_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_correction_letter_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_correction_letters_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_correction_letters
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_correction_letter_guard();
CREATE TRIGGER trg_fiscal_correction_letters_no_truncate BEFORE TRUNCATE ON public.fiscal_correction_letters
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. RLS e privilégios ------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_correction_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_correction_letters FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_correction_letters_app_select ON public.fiscal_correction_letters FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_correction_letters_app_insert ON public.fiscal_correction_letters FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_correction_letters_app_update ON public.fiscal_correction_letters FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_correction_letters_migrator ON public.fiscal_correction_letters TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.fiscal_correction_letters FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_correction_letters FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_correction_letters TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------------------
DO $f4e2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_function pg_catalog.regprocedure := 'dz23_private.f4_correction_letter_guard()'::pg_catalog.regprocedure;
  v_policies constant text[] := ARRAY['fiscal_correction_letters_app_select', 'fiscal_correction_letters_app_insert', 'fiscal_correction_letters_app_update', 'fiscal_correction_letters_migrator'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.fiscal_correction_letters'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_correction_letters'::pg_catalog.regclass AND p.polname = ANY (v_policies))
       <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_correction_letters'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_correction_letters', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_correction_letters', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_CCE_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_correction_letters', 'SELECT,INSERT,UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_PRIVILEGE:dz23_app:acesso-minimo';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.fiscal_correction_letters'::pg_catalog.regclass, 'trg_fiscal_correction_letters_guard'),
           ('public.fiscal_correction_letters'::pg_catalog.regclass, 'trg_fiscal_correction_letters_no_truncate'))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_FUNCTION_UNSAFE:%', v_function;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
              WHERE p.oid = v_function AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_FUNCTION_UNSAFE:acl:%', v_function;
  END IF;
END
$f4e2_check$;

SET LOCAL search_path TO DEFAULT;
