-- F4-E3 (REQ-F4-008; adendo DEC-69: REQ-F4-118): inutilização de numeração da NF-e (55) e da NFC-e (65), só onde o serviço existe.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (1 tabela, 1 função, 2 gatilhos, índices e
-- políticas); não altera tabela existente nem apaga dado.
--
-- Número: 000700 é da E3 (000660 é da E2; 000720 é da M3). A numeração é do emissor (open_notas_br, ONB-023): o DZ23 NÃO reserva
-- número; esta tabela lembra o que o DZ23 mandou inutilizar (faixa, série, modelo, justificativa, provedor, ambiente, a prova do
-- emissor) para nunca repetir, nunca sobrepor faixa e nunca atingir nota viva.
--
--   1. public.fiscal_number_voids — a inutilização: estabelecimento (FK composta), modelo 55|65, série 0–999 (sem zeros à esquerda),
--      faixa 1–999999999, justificativa 15–255, origem (pedido_dono | lacuna_emissor), provedor e ambiente em que foi pedida, hashes da
--      chave de idempotência e do pedido, estado (pendente, homologada, rejeitada, nao_enviada), protocolo de 15 dígitos (SÓ na
--      homologada), a prova resumida (jsonb), rejeição, quem pediu e quando. RLS por dz23.tenant_id/dz23.company_id.
--   2. dz23_private.f4_number_void_guard() — INSERT só de pedido `pendente`; UPDATE só pelas transições pendente → homologada |
--      rejeitada | nao_enviada e nao_enviada → pendente (a faixa, a justificativa, os hashes, o dono e a data não mudam; depois de
--      homologada a linha NÃO muda mais); toda entrada em `pendente` confere, sob trava por estabelecimento/modelo/série/ambiente, que
--      a faixa não cruza outra inutilização `pendente` ou `homologada` (DZ23_VOID_RANGE_OVERLAP) e não contém número de nota v2 que
--      consumiu o número (DZ23_VOID_RANGE_HAS_DOCUMENT; a rejeitada e o rascunho não consomem); DELETE e TRUNCATE recusados.
--
-- Limites com fonte: justificativa 15–255 (MOC 7.0 item 5.3, xJust), série 0–999 e números 1–999999999 (Anexo I do MOC 7.0, nNFIni/
-- nNFFin), protocolo de 15 dígitos (nProt). A NT 2023.002 v1.02 elimina o serviço em AC, BA e SP: a disponibilidade vem do emissor
-- (`/v2/capacidades`), não do banco.
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261210000700_f4_inutilizacao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4e3_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_VOID_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_documents', 'public.company_establishments'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_VOID_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000550 (documentos fiscais v2) e a 20261210000200 (estabelecimentos) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_VOID_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation (20261210000400)';
  END IF;
END
$f4e3_role$;

-- 1. Inutilização de numeração ------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_number_voids (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid NOT NULL,
    model text NOT NULL,
    series text NOT NULL,
    number_from integer NOT NULL,
    number_to integer NOT NULL,
    justification text NOT NULL,
    origin text NOT NULL,
    provider_id text NOT NULL,
    environment text NOT NULL,
    idempotency_key_hash text NOT NULL,
    request_hash text NOT NULL,
    state text NOT NULL,
    protocol text,
    registered_at timestamp with time zone,
    proof jsonb,
    rejection_code text,
    rejection_message text,
    requested_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    concluded_at timestamp with time zone,
    CONSTRAINT fiscal_number_voids_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_number_voids_key_key UNIQUE (tenant_id, company_id, idempotency_key_hash),
    CONSTRAINT fiscal_number_voids_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_number_voids_model_check CHECK (model = ANY (ARRAY['55'::text, '65'::text])),
    CONSTRAINT fiscal_number_voids_series_check CHECK (series ~ '^(0|[1-9][0-9]{0,2})$'),
    CONSTRAINT fiscal_number_voids_range_check CHECK (number_from >= 1 AND number_to >= number_from AND number_to <= 999999999),
    CONSTRAINT fiscal_number_voids_justification_check CHECK (pg_catalog.char_length(justification) BETWEEN 15 AND 255
      AND pg_catalog.btrim(justification) = justification AND justification !~ '[[:cntrl:]]'),
    CONSTRAINT fiscal_number_voids_origin_check CHECK (origin = ANY (ARRAY['pedido_dono'::text, 'lacuna_emissor'::text])),
    CONSTRAINT fiscal_number_voids_provider_check CHECK (provider_id ~ '^[a-z][a-z0-9_]{1,40}$'),
    CONSTRAINT fiscal_number_voids_environment_check CHECK (environment = ANY (ARRAY['simulacao'::text, 'homologacao'::text, 'producao'::text])),
    CONSTRAINT fiscal_number_voids_hash_check CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$' AND request_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT fiscal_number_voids_state_check CHECK (state = ANY (ARRAY['pendente'::text, 'homologada'::text, 'rejeitada'::text, 'nao_enviada'::text])),
    -- Protocolo de 15 dígitos (nProt) e o instante do registro só existem na inutilização HOMOLOGADA.
    CONSTRAINT fiscal_number_voids_proof_check CHECK (
      ((state = 'homologada'::text) AND (protocol ~ '^[0-9]{15}$') AND (registered_at IS NOT NULL) AND (concluded_at IS NOT NULL))
      OR ((state <> 'homologada'::text) AND (protocol IS NULL) AND (registered_at IS NULL) AND (proof IS NULL))),
    CONSTRAINT fiscal_number_voids_proof_shape_check CHECK ((proof IS NULL) OR (pg_catalog.jsonb_typeof(proof) = 'object')),
    CONSTRAINT fiscal_number_voids_rejection_check CHECK (
      ((state = 'rejeitada'::text) AND (rejection_code IS NOT NULL) AND (pg_catalog.char_length(rejection_code) BETWEEN 1 AND 60)
         AND ((rejection_message IS NULL) OR (pg_catalog.char_length(rejection_message) <= 500)))
      OR ((state <> 'rejeitada'::text) AND (rejection_code IS NULL) AND (rejection_message IS NULL))),
    CONSTRAINT fiscal_number_voids_concluded_check CHECK ((state = 'pendente'::text) = (concluded_at IS NULL)),
    CONSTRAINT fiscal_number_voids_requested_by_check CHECK (pg_catalog.char_length(requested_by) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_number_voids IS
  'F4-E3: inutilização de numeração da NF-e (55) e da NFC-e (65): faixa, série, justificativa, provedor, ambiente e a prova do emissor. A numeração é do emissor; o DZ23 só lembra o que mandou inutilizar. "Homologada" só com o protocolo de 15 dígitos; depois disso a linha não muda.';
COMMENT ON COLUMN public.fiscal_number_voids.origin IS 'F4-E3: pedido_dono (faixa pedida pela pessoa) ou lacuna_emissor (faixa dentro de lacuna que o emissor informou).';
COMMENT ON COLUMN public.fiscal_number_voids.proof IS 'F4-E3: só o que prova (cStat, xMotivo, nProt, dhRecbto, tpAmb) — nunca o corpo inteiro do emissor.';

CREATE INDEX fiscal_number_voids_slot_idx ON public.fiscal_number_voids USING btree (tenant_id, company_id, establishment_id, model, series, environment, number_from)
  WHERE (state = ANY (ARRAY['pendente'::text, 'homologada'::text]));
CREATE INDEX fiscal_number_voids_list_idx ON public.fiscal_number_voids USING btree (tenant_id, company_id, created_at DESC, id DESC);

-- 2. Guarda ---------------------------------------------------------------------------------------------------------
-- SECURITY INVOKER: lê `fiscal_documents` e as inutilizações com o papel de quem grava (o app enxerga só a empresa dele pela RLS).
CREATE FUNCTION dz23_private.f4_number_void_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'NUMBER_VOID_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_VOID_IMMUTABLE',
      DETAIL = 'A inutilização de numeração não é apagada.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'pendente' THEN
      RAISE EXCEPTION 'NUMBER_VOID_STATE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_VOID_STATE_INVALID',
        DETAIL = 'A inutilização nasce pendente; o resultado vem do emissor.';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id OR NEW.model IS DISTINCT FROM OLD.model OR NEW.series IS DISTINCT FROM OLD.series
       OR NEW.number_from IS DISTINCT FROM OLD.number_from OR NEW.number_to IS DISTINCT FROM OLD.number_to
       OR NEW.justification IS DISTINCT FROM OLD.justification OR NEW.origin IS DISTINCT FROM OLD.origin
       OR NEW.provider_id IS DISTINCT FROM OLD.provider_id OR NEW.environment IS DISTINCT FROM OLD.environment
       OR NEW.idempotency_key_hash IS DISTINCT FROM OLD.idempotency_key_hash OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'NUMBER_VOID_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_VOID_KEY_IMMUTABLE',
        DETAIL = 'Estabelecimento, faixa, série, justificativa, hashes, provedor, ambiente, quem pediu e quando não mudam.';
    END IF;
    IF NOT ((OLD.state = 'pendente' AND NEW.state = ANY (ARRAY['homologada', 'rejeitada', 'nao_enviada']))
            OR (OLD.state = 'nao_enviada' AND NEW.state = 'pendente')) THEN
      RAISE EXCEPTION 'NUMBER_VOID_TRANSITION_FORBIDDEN' USING ERRCODE = '23514', HINT = 'DZ23_VOID_TRANSITION_FORBIDDEN',
        DETAIL = pg_catalog.format('A inutilização %s não passa para %s.', OLD.state, NEW.state);
    END IF;
  END IF;

  -- Toda entrada em `pendente` (pedido novo ou nova tentativa) confere a faixa, sob trava do lugar (duas chamadas ao mesmo
  -- tempo não passam juntas pela conferência).
  IF NEW.state = 'pendente' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      pg_catalog.concat_ws('|', 'f4_number_void', NEW.tenant_id::text, NEW.company_id::text, NEW.establishment_id::text, NEW.model, NEW.series, NEW.environment), 0));
    IF EXISTS (
      SELECT 1 FROM public.fiscal_number_voids AS v
                WHERE v.tenant_id = NEW.tenant_id AND v.company_id = NEW.company_id AND v.establishment_id = NEW.establishment_id AND v.model = NEW.model
                  AND v.series = NEW.series AND v.environment = NEW.environment AND v.id <> NEW.id AND v.state = ANY (ARRAY['pendente', 'homologada'])
                  AND v.number_from <= NEW.number_to AND v.number_to >= NEW.number_from) THEN
      RAISE EXCEPTION 'NUMBER_VOID_RANGE_OVERLAP' USING ERRCODE = '23514', HINT = 'DZ23_VOID_RANGE_OVERLAP',
        DETAIL = 'A faixa se sobrepõe a outra inutilização pendente ou homologada desta série.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.fiscal_documents AS d
                WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.model_version = 2 AND d.establishment_id = NEW.establishment_id
                  AND d.type = (CASE NEW.model WHEN '55' THEN 'nfe' ELSE 'nfce' END) AND d.environment = NEW.environment
                  AND d.canonical_status = ANY (ARRAY['enviando', 'processando', 'autorizada', 'denegada', 'cancelamento_pendente', 'cancelada', 'erro_envio', 'situacao_incerta', 'em_contingencia'])
                  AND (CASE WHEN d.series ~ '^[0-9]{1,3}$' THEN d.series::integer END) = NEW.series::integer
                  AND (CASE WHEN d.number ~ '^[0-9]{1,9}$' THEN d.number::integer END) BETWEEN NEW.number_from AND NEW.number_to) THEN
      RAISE EXCEPTION 'NUMBER_VOID_RANGE_HAS_DOCUMENT' USING ERRCODE = '23514', HINT = 'DZ23_VOID_RANGE_HAS_DOCUMENT',
        DETAIL = 'A faixa contém o número de uma nota fiscal emitida pelo DZ23; número de nota emitida não se inutiliza.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_number_void_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_number_void_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_number_voids_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_number_voids
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_number_void_guard();
CREATE TRIGGER trg_fiscal_number_voids_no_truncate BEFORE TRUNCATE ON public.fiscal_number_voids
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. RLS e privilégios ------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_number_voids ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_number_voids FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_number_voids_app_select ON public.fiscal_number_voids FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_number_voids_app_insert ON public.fiscal_number_voids FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_number_voids_app_update ON public.fiscal_number_voids FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_number_voids_migrator ON public.fiscal_number_voids TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.fiscal_number_voids FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_number_voids FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_number_voids TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------------------
DO $f4e3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_function pg_catalog.regprocedure := 'dz23_private.f4_number_void_guard()'::pg_catalog.regprocedure;
  v_policies constant text[] := ARRAY['fiscal_number_voids_app_select', 'fiscal_number_voids_app_insert', 'fiscal_number_voids_app_update', 'fiscal_number_voids_migrator'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.fiscal_number_voids'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_VOID_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_number_voids'::pg_catalog.regclass AND p.polname = ANY (v_policies))
       <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_number_voids'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F4_VOID_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_number_voids', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_number_voids', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_VOID_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_number_voids', 'SELECT,INSERT,UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_VOID_PRIVILEGE:dz23_app:acesso-minimo';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.fiscal_number_voids'::pg_catalog.regclass, 'trg_fiscal_number_voids_guard'),
           ('public.fiscal_number_voids'::pg_catalog.regclass, 'trg_fiscal_number_voids_no_truncate'))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_VOID_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F4_VOID_FUNCTION_UNSAFE:%', v_function;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
              WHERE p.oid = v_function AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F4_VOID_FUNCTION_UNSAFE:acl:%', v_function;
  END IF;
END
$f4e3_check$;

SET LOCAL search_path TO DEFAULT;
