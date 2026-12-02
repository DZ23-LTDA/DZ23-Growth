-- F2-D2: cache dos índices de reajuste (IPCA, IGP-M e INPC) do SGS do Banco Central. Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- Tabela GLOBAL, sem inquilino: é o dado público do Banco Central, igual para todas as empresas
-- (mesmo padrão da 20261202000300, tabelas fiscais). Por isso não tem as colunas do bloco padrão
-- (tenant_id, company_id, created_by...): não há dono nem empresa; a identidade da linha é
-- (índice, mês). `source` diz de onde veio (bcb-sgs ou o simulador local de desenvolvimento) e
-- `fetched_at` quando foi buscado.
--
-- Proteções:
--   1. RLS ligado e forçado. dz23_app (API) só LÊ, e só numa transação com escopo de inquilino
--      (dz23.tenant_id preenchido): sem sessão de empresa, nada. Não há política de escrita para o app.
--   2. Quem grava é o agendador (dz23_scheduler, gerador de cobranças da D4): lê, insere e atualiza
--      (upsert do valor revisado), só nos índices conhecidos e só com fonte conhecida. Ninguém apaga
--      (sem DELETE/TRUNCATE para papel de execução); correção só pelo migrador.
--   3. CHECK: índice, mês AAAA-MM, fonte e percentual > -100 % (numeric(9,6) limita o resto).
--      Mês ausente é ausência de linha: nunca há "zero" gravado no lugar de índice não publicado.
--
-- lock_timeout curto: CREATE TABLE/POLICY pegam trava rápida em tabela nova; com fila de bloqueio,
-- falha rápido em vez de parar a API.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_indices_de_reajuste_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$f2_indices_de_reajuste_role$;

CREATE TABLE public.index_rates (
    index_code text NOT NULL,
    month text NOT NULL,
    percent numeric(9,6) NOT NULL,
    source text NOT NULL,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT index_rates_pkey PRIMARY KEY (index_code, month),
    CONSTRAINT index_rates_index_code_check CHECK (index_code IN ('ipca', 'igpm', 'inpc')),
    CONSTRAINT index_rates_month_check CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT index_rates_source_check CHECK (source IN ('bcb-sgs', 'simulador')),
    CONSTRAINT index_rates_percent_check CHECK (percent > -100::numeric)
);

ALTER TABLE public.index_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.index_rates FORCE ROW LEVEL SECURITY;
-- Dado público sem inquilino: o app lê todas as linhas, mas só dentro de uma transação com escopo de
-- inquilino (a rota exige sessão). Sem escopo (current_setting devolve NULL ou ''), nada.
CREATE POLICY index_rates_app_select ON public.index_rates FOR SELECT TO dz23_app
  USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text);
-- O agendador é global (roda para todas as empresas); a política limita às séries conhecidas (a mesma
-- lista do CHECK), para uma série nova exigir migração consciente, e a fonte às duas conhecidas.
CREATE POLICY index_rates_scheduler_select ON public.index_rates FOR SELECT TO dz23_scheduler
  USING (index_code IN ('ipca', 'igpm', 'inpc'));
CREATE POLICY index_rates_scheduler_insert ON public.index_rates FOR INSERT TO dz23_scheduler
  WITH CHECK (index_code IN ('ipca', 'igpm', 'inpc') AND source IN ('bcb-sgs', 'simulador'));
CREATE POLICY index_rates_scheduler_update ON public.index_rates FOR UPDATE TO dz23_scheduler
  USING (index_code IN ('ipca', 'igpm', 'inpc'))
  WITH CHECK (index_code IN ('ipca', 'igpm', 'inpc') AND source IN ('bcb-sgs', 'simulador'));
CREATE POLICY index_rates_migrator ON public.index_rates TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria INSERT/UPDATE/DELETE
-- ao app) antes do GRANT.
REVOKE ALL ON TABLE public.index_rates FROM PUBLIC;
REVOKE ALL ON TABLE public.index_rates FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.index_rates TO dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.index_rates TO dz23_scheduler;

-- Conferência final: RLS forçado, exatamente as 5 políticas (com o comando certo) e o privilégio
-- efetivo de cada papel de execução. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_indices_de_reajuste_check$
DECLARE
  runtime_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.index_rates'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_RLS_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.index_rates'::pg_catalog.regclass
      AND (p.polname, p.polcmd) IN (
        ('index_rates_app_select', 'r'), ('index_rates_scheduler_select', 'r'),
        ('index_rates_scheduler_insert', 'a'), ('index_rates_scheduler_update', 'w'),
        ('index_rates_migrator', '*')
      )
  ) <> 5 OR (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.index_rates'::pg_catalog.regclass
  ) <> 5 THEN
    RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_POLICY_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.index_rates', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.index_rates', 'REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_PRIVILEGE:%', runtime_role;
    END IF;
    IF runtime_role <> 'dz23_scheduler' AND (
         pg_catalog.has_table_privilege(runtime_role, 'public.index_rates', 'INSERT,UPDATE')
         OR pg_catalog.has_any_column_privilege(runtime_role, 'public.index_rates', 'INSERT,UPDATE')
       ) THEN
      RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_PRIVILEGE:%', runtime_role;
    END IF;
    IF runtime_role NOT IN ('dz23_app', 'dz23_scheduler') AND pg_catalog.has_any_column_privilege(runtime_role, 'public.index_rates', 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_PRIVILEGE:%', runtime_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.index_rates', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_scheduler', 'public.index_rates', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_scheduler', 'public.index_rates', 'INSERT')
     OR NOT pg_catalog.has_table_privilege('dz23_scheduler', 'public.index_rates', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_ACCESS_MISSING';
  END IF;
END
$f2_indices_de_reajuste_check$;

SET LOCAL search_path TO DEFAULT;
