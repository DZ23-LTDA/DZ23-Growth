-- F2-B5: consultas de crédito (histórico por pessoa). Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- credit_checks: uma linha por consulta paga ao provedor (Serasa, ou o simulador local fora de
-- produção). Guarda só o RESUMO do relatório (score, faixa de risco, negativações, protestos, ações
-- judiciais, falência e a recomendação do DZ23), nunca o JSON bruto do provedor (LGPD: mínimo
-- necessário), com a base legal da consulta (proteção do crédito, LGPD art. 7º, X) e quem pediu.
-- Regras da API: backend/api/src/credit/credit-check.service.ts.
--
-- Proteções:
--   1. RLS ligado e forçado; políticas credit_checks_app_select|insert pela empresa da transação
--      (sem escopo, nada) e credit_checks_migrator.
--   2. Privilégio mínimo: o app só lê e insere (consulta feita não muda nem some); os demais papéis
--      de execução não alcançam a tabela.
--   3. Chaves: id derivado da idempotencyKey (a mesma chave devolve a mesma consulta); chave de
--      envio única por empresa; FK composta (tenant_id, company_id, party_id) para a pessoa da MESMA
--      empresa.
--
-- lock_timeout curto: CREATE TABLE/INDEX pegam trava rápida; com fila de bloqueio, falha rápido em
-- vez de parar a API.
--
-- Reversão manual: scripts/down/20261202001000_f2_consultas_de_credito.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_credito_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CREDITO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_CREDITO_DEPENDENCY_MISSING'
      USING HINT = 'A migração 20261202000400_f2_pessoas (parties) precisa estar aplicada.';
  END IF;
END
$f2_credito_role$;

CREATE TABLE public.credit_checks (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    party_id uuid NOT NULL,
    provider text NOT NULL,
    protocol text NOT NULL,
    checked_at timestamp with time zone NOT NULL,
    score integer,
    risk_band text NOT NULL,
    negative_count integer NOT NULL,
    negative_total numeric(14,2) NOT NULL,
    protest_count integer NOT NULL,
    protest_total numeric(14,2) NOT NULL,
    lawsuit_count integer,
    bankruptcy boolean,
    recommendation text NOT NULL,
    legal_basis text DEFAULT 'protecao_credito_lgpd_art7_x'::text NOT NULL,
    requested_by text NOT NULL,
    idempotency_key text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT credit_checks_pkey PRIMARY KEY (id),
    CONSTRAINT credit_checks_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT credit_checks_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT credit_checks_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT credit_checks_provider_check CHECK (provider IN ('serasa', 'simulador')),
    CONSTRAINT credit_checks_risk_band_check CHECK (risk_band IN ('baixo', 'medio', 'alto', 'indisponivel')),
    CONSTRAINT credit_checks_recommendation_check CHECK (recommendation IN ('aprovar', 'analisar', 'recusar')),
    CONSTRAINT credit_checks_score_check CHECK (((score IS NULL) OR ((score >= 0) AND (score <= 1000)))),
    CONSTRAINT credit_checks_amounts_check CHECK (((negative_count >= 0) AND (negative_total >= (0)::numeric) AND (protest_count >= 0) AND (protest_total >= (0)::numeric) AND ((lawsuit_count IS NULL) OR (lawsuit_count >= 0)))),
    CONSTRAINT credit_checks_protocol_check CHECK (((pg_catalog.char_length(protocol) >= 1) AND (pg_catalog.char_length(protocol) <= 200))),
    CONSTRAINT credit_checks_legal_basis_check CHECK (((pg_catalog.char_length(legal_basis) >= 1) AND (pg_catalog.char_length(legal_basis) <= 100))),
    CONSTRAINT credit_checks_idempotency_key_check CHECK (((pg_catalog.char_length(idempotency_key) >= 8) AND (pg_catalog.char_length(idempotency_key) <= 200))),
    CONSTRAINT credit_checks_actor_check CHECK (((pg_catalog.char_length(requested_by) >= 1) AND (pg_catalog.char_length(requested_by) <= 200) AND (pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200) AND (pg_catalog.char_length(updated_by) >= 1) AND (pg_catalog.char_length(updated_by) <= 200)))
);

CREATE INDEX idx_credit_checks_party ON public.credit_checks USING btree (tenant_id, company_id, party_id, checked_at DESC) WHERE (deleted_at IS NULL);

ALTER TABLE public.credit_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY credit_checks_app_select ON public.credit_checks FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY credit_checks_app_insert ON public.credit_checks FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY credit_checks_migrator ON public.credit_checks TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo. Os privilégios padrão do esquema dariam SELECT, INSERT, UPDATE e DELETE ao app:
-- tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.credit_checks FROM PUBLIC;
REVOKE ALL ON TABLE public.credit_checks FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.credit_checks TO dz23_app;

DO $f2_credito_check$
DECLARE
  expected_policies text[] := ARRAY['credit_checks_app_select', 'credit_checks_app_insert', 'credit_checks_migrator'];
  runtime_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.credit_checks'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CREDITO_RLS_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.credit_checks'::pg_catalog.regclass AND p.polname = ANY (expected_policies)
  ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.credit_checks'::pg_catalog.regclass AND NOT (p.polname = ANY (expected_policies))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CREDITO_POLICY_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.credit_checks', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.credit_checks', 'UPDATE')
       OR (runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.credit_checks', 'SELECT,INSERT')) THEN
      RAISE EXCEPTION 'DZ23_F2_CREDITO_PRIVILEGE:%', runtime_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.credit_checks', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.credit_checks', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F2_CREDITO_APP_ACCESS_MISSING';
  END IF;
END
$f2_credito_check$;

SET LOCAL search_path TO DEFAULT;
