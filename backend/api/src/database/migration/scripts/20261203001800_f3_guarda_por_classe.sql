-- F3-GUARDA + F3-EXPURGO: matriz de guarda por classe documental (docs/security/matriz-de-guarda.md §3, classes 1–9) e
-- eliminação ao fim da guarda. Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 4 tabelas,
-- 2 colunas, 11 funções, 1 índice em tabela existente e 5 gatilhos; troca o corpo de 2 funções (CREATE OR REPLACE, mesma assinatura, dono e ACL).
-- Não apaga nem muda dado (só semeia a política).
--
--   1. public.privacy_retention_policies: a política por classe, versionada e SÓ-INSERÇÃO (nova versão = linha nova;
--      gatilho reject_audit_mutation até para o dono), global (sem empresa), semeada com a matriz — os MESMOS valores de
--      backend/api/src/privacy/retention/retention-policy.ts (provado por f3-guarda-migration.test.ts e
--      f3-guarda.integration.test.ts). Prazos técnicos: todos a_validar = true (PEND-07); onde a matriz diz "a validar",
--      o mínimo legal citado, com a origem em value_origin (minimo_legal / proposta_tecnica / vinculo). App só lê.
--   2. dz23_private.privacy_retention_until(classe, fato, ligados[], trava) — a conta do prazo (igual à do TypeScript):
--      fim_do_ano (31/12 do ano do fato + N), dias, meses (mês curto prende no último dia) e maior_ligado; segue o maior
--      ligado quando a classe manda (razão → título; extrato conciliado → título); com trava (guarda estendida), NULL.
--      Mais: privacy_retention_source_class (fonte → classe), privacy_document_fact_date (fato do título: competência,
--      vencimentos, baixas, cancelamento e renegociação), privacy_document_holds (título em aberto, cobrança viva,
--      parcelamento em aberto, pagamento sem título, processo), privacy_document_retention, privacy_bank_transaction_documents
--      (títulos conciliados com a linha), privacy_retention_record_holds e privacy_retention_record_until. Todas SECURITY
--      INVOKER (o app as usa sob o RLS dele), STABLE/IMMUTABLE, search_path fixo, EXECUTE só dz23_app.
--   3. public.privacy_legal_holds: a trava "processo ligado" (judicial, administrativo, fiscalização, parcelamento fiscal):
--      por pessoa ou por registro; RLS da empresa; o app insere e encerra (released_at, só uma vez); nunca apaga.
--   4. privacy_retention_records ganha policy_class e policy_version (FK para a política). Gatilho BEFORE INSERT: registro
--      novo SEM classe é recusado (PRIVACY_RETENTION_POLICY_REQUIRED), a classe tem de ser a da fonte
--      (PRIVACY_RETENTION_POLICY_CLASS_MISMATCH) e a base legal é a DA CLASSE (preenchida se vier vazia; outra →
--      PRIVACY_RETENTION_LEGAL_BASIS_MISMATCH). Os registros antigos ficam como estão (classe nula = "antes da F3-GUARDA").
--   5. dz23_private.f3_anonymize_party_finance (da 001797) e dz23_private.f3_anonymize_party_dda (da 001750): o mesmo
--      corpo, mas o prazo vem da política (antes: make_date(ano + 5, 12, 31) à mão) e o DDA grava classe, versão e a base
--      legal da classe (antes: o texto genérico "fiscal e contábil, 5 anos"). Datas de timestamp no fuso de São Paulo.
--   6. Expurgo (F3-EXPURGO): public.privacy_purge_runs (cada rodada, simulada ou real, só contagens) e
--      public.privacy_purge_events (cada eliminação: classe, fonte, id e o prazo; NUNCA o dado eliminado), ambas
--      só-inserção; dz23_private.privacy_purge_expired(inquilino, empresa, modo, lote) SECURITY DEFINER (dono
--      dz23_migrator, search_path fixo, EXECUTE só dz23_app), só na empresa da transação:
--        - registro de guarda vencido e sem trava → DELETE (o nome e o documento guardados somem);
--        - arquivo original do extrato (classe 3; o conteúdo nunca foi gravado, só nome e SHA-256) vencido e sem trava →
--          o nome vira um rótulo, o hash fica;
--        - aviso do provedor (classe 4): o corpo bruto nunca é gravado (só payload_sha256) → só conta;
--        - razão (classe 2) → só conta (eliminação por período fica para a dona + contador); audit_trail não é lida nem
--          mexida.
--      Modo 'simular' só conta (o padrão da rotina até a dona ratificar a matriz, decisão F3-GUARDA-D1); 'real' elimina até
--      o lote (1–500) por tipo. A data de hoje é a do banco em São Paulo (o chamador não escolhe "hoje").
-- Bloco final (falha fechada): RLS forçado e políticas exatas, privilégios, gatilhos, semente (9 classes), funções (dono,
-- search_path, SECURITY DEFINER só nas três, ACL sem PUBLIC, corpo pelo PERFORM ... IF NOT FOUND) e dono (proowner) de
-- TODA função SECURITY DEFINER dos esquemas da aplicação.
-- Reversão manual: scripts/down/20261203001800_f3_guarda_por_classe.sql (recusa se já houve eliminação, guarda com classe,
-- trava ou rodada registradas).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3guarda_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = pg_catalog.to_regprocedure('dz23_private.f3_anonymize_party_finance(text, text, uuid, text)')
     AND pg_catalog.strpos(p.prosrc, 'f3_privacy_text_identifies_any') > 0;
  IF NOT FOUND
     OR pg_catalog.to_regprocedure('dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.reject_audit_mutation()') IS NULL
     OR pg_catalog.to_regclass('public.privacy_retention_records') IS NULL
     OR pg_catalog.to_regclass('public.fin_statement_imports') IS NULL
     OR pg_catalog.to_regclass('public.provider_webhook_events') IS NULL
     OR pg_catalog.to_regclass('public.fin_reconciliation_undos') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql e a 20261203001797_f3_fix8_evento_contabil_e_guarda.sql.';
  END IF;
END
$f3guarda_role$;

-- 1. Política por classe documental (global, versionada, só-inserção) ------------------------------------------------

CREATE TABLE public.privacy_retention_policies (
    policy_class text NOT NULL,
    class_number smallint NOT NULL,
    version integer NOT NULL,
    title text NOT NULL,
    reference_fact text NOT NULL,
    rule text NOT NULL,
    amount integer,
    follows_linked boolean NOT NULL,
    extended_hold boolean NOT NULL,
    legal_basis text NOT NULL,
    after_period text NOT NULL,
    value_origin text NOT NULL,
    a_validar boolean NOT NULL,
    validated_by text,
    validated_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT privacy_retention_policies_pkey PRIMARY KEY (policy_class, version),
    CONSTRAINT privacy_retention_policies_number_key UNIQUE (class_number, version),
    CONSTRAINT privacy_retention_policies_class_check CHECK (policy_class ~ '^[a-z][a-z_]{1,39}$'),
    CONSTRAINT privacy_retention_policies_number_check CHECK (class_number BETWEEN 1 AND 99),
    CONSTRAINT privacy_retention_policies_version_check CHECK (version >= 1),
    CONSTRAINT privacy_retention_policies_rule_check CHECK (((rule = ANY (ARRAY['fim_do_ano', 'dias', 'meses'])) AND (amount BETWEEN 1 AND 36500))
      OR ((rule = 'maior_ligado') AND (amount IS NULL))),
    CONSTRAINT privacy_retention_policies_after_check CHECK (after_period = ANY (ARRAY['anonimizar', 'nao_apagar', 'eliminar_arquivo', 'eliminar_corpo', 'a_definir', 'eliminar'])),
    CONSTRAINT privacy_retention_policies_origin_check CHECK (value_origin = ANY (ARRAY['minimo_legal', 'proposta_tecnica', 'vinculo'])),
    CONSTRAINT privacy_retention_policies_text_check CHECK ((pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 200)
      AND (pg_catalog.char_length(pg_catalog.btrim(reference_fact)) BETWEEN 1 AND 100)
      AND (pg_catalog.char_length(legal_basis) BETWEEN 1 AND 300)
      AND (pg_catalog.char_length(pg_catalog.btrim(created_by)) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_retention_policies_validation_check CHECK (((validated_by IS NULL) = (validated_at IS NULL))
      AND (a_validar = (validated_at IS NULL))
      AND ((validated_by IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(validated_by)) BETWEEN 1 AND 200)))
);

-- Semente: a matriz da F3-PRE (versão 1). Os MESMOS valores de retention-policy.ts (uma linha por classe).
INSERT INTO public.privacy_retention_policies (policy_class, class_number, version, title, reference_fact, rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)
VALUES
  ('titulo', 1, 1, 'Título financeiro (a pagar/receber) e parcelas', 'ultima_baixa_cancelamento_ou_renegociacao', 'fim_do_ano', 5, false, true, 'LGPD art. 16, I; CTN arts. 173, 174 e 195, parágrafo único; CC arts. 1.194 e 206, §5º, I — título financeiro: até 31/12 do 5º ano depois da última baixa, cancelamento ou renegociação, com guarda estendida (mínimo legal; máximo a validar)', 'anonimizar', 'minimo_legal', true, 'migracao:20261203001800'),
  ('razao', 2, 1, 'Baixas, estornos, razão e transferências', 'data_do_lancamento', 'fim_do_ano', 5, true, true, 'LGPD art. 16, I; CC art. 1.194; CTN art. 195, parágrafo único; Lei 8.218/1991 art. 11 (a validar) — razão e baixas: o maior entre 31/12 do 5º ano do fato e a guarda do título ligado; nunca se apaga linha isolada', 'nao_apagar', 'minimo_legal', true, 'migracao:20261203001800'),
  ('extrato', 3, 1, 'Extrato bancário (linhas e arquivo importado)', 'data_do_lancamento_no_extrato', 'fim_do_ano', 5, true, true, 'LGPD art. 16, I; CC art. 1.194; CTN art. 195, parágrafo único — extrato bancário: até 31/12 do 5º ano depois do lançamento; conciliado com título, segue a guarda do título (guarda estendida)', 'eliminar_arquivo', 'minimo_legal', true, 'migracao:20261203001800'),
  ('aviso_provedor', 4, 1, 'Corpo bruto do aviso do provedor de cobrança', 'recebimento_do_aviso', 'dias', 180, false, false, 'LGPD art. 16, I; CC art. 1.194 — corpo bruto do aviso do provedor: 180 dias depois do recebimento (proposta técnica, a validar); depois só o resumo e o hash. A cobrança emitida segue a classe 1', 'eliminar_corpo', 'proposta_tecnica', true, 'migracao:20261203001800'),
  ('nota_fiscal', 5, 1, 'Nota fiscal (F4)', 'autorizacao_da_nota', 'fim_do_ano', 5, false, true, 'LGPD art. 16, I; Ajuste SINIEF 07/05; CTN arts. 173 e 195 — nota fiscal: até 31/12 do 5º ano depois da autorização (mínimo legal; a validar com contador na F4)', 'a_definir', 'minimo_legal', true, 'migracao:20261203001800'),
  ('contrato', 6, 1, 'Contrato (venda recorrente) e mandato do Pix Automático', 'fim_do_contrato_ou_mandato', 'fim_do_ano', 5, false, true, 'LGPD art. 16, I; CC arts. 205 e 206, §5º, I; regulamento do Pix (a validar) — contrato e mandato Pix Automático: até 31/12 do 5º ano depois do fim (mínimo legal citado; prazo prescricional a validar com jurídico)', 'anonimizar', 'minimo_legal', true, 'migracao:20261203001800'),
  ('cadastro', 7, 1, 'Dado cadastral (pessoa e contato)', 'ultimo_vinculo', 'maior_ligado', NULL, true, true, 'LGPD arts. 15, 16 e 18 — dado cadastral: enquanto houver registro guardado das classes 1 a 6 que precise dele (o maior prazo ligado); prazo de inatividade a definir pela dona', 'anonimizar', 'vinculo', true, 'migracao:20261203001800'),
  ('auditoria', 8, 1, 'Trilha de auditoria (negócio)', 'data_do_evento', 'maior_ligado', NULL, true, true, 'LGPD art. 37; CC art. 1.194; Plano §18.16 — trilha de auditoria: o maior prazo entre os documentos auditados; hoje sem expurgo', 'nao_apagar', 'vinculo', true, 'migracao:20261203001800'),
  ('log_tecnico', 9, 1, 'Log técnico e de acesso', 'data_do_registro', 'meses', 6, false, false, 'Marco Civil da Internet (Lei 12.965/2014) art. 15 — log técnico e de acesso: 6 meses (mínimo legal); máximo a definir', 'eliminar', 'minimo_legal', true, 'migracao:20261203001800');

DO $f3guarda_seed$
BEGIN
  -- Tabela nova, ainda sem RLS: a contagem não depende de política.
  IF (SELECT pg_catalog.count(*) FROM public.privacy_retention_policies AS p WHERE p.version = 1 AND p.a_validar) <> 9
     OR (SELECT pg_catalog.count(DISTINCT p.class_number) FROM public.privacy_retention_policies AS p) <> 9 THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_SEED';
  END IF;
END
$f3guarda_seed$;

CREATE TRIGGER trg_privacy_retention_policies_append_only BEFORE DELETE OR UPDATE ON public.privacy_retention_policies
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();

-- 2. Trava "processo ligado" (guarda estendida) ---------------------------------------------------------------------

CREATE TABLE public.privacy_legal_holds (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    party_id uuid,
    source text,
    source_id text,
    reason text NOT NULL,
    reference text,
    opened_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    released_at timestamp with time zone,
    released_by text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT privacy_legal_holds_pkey PRIMARY KEY (id),
    CONSTRAINT privacy_legal_holds_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT privacy_legal_holds_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_legal_holds_target_check CHECK ((party_id IS NOT NULL) OR (source IS NOT NULL)),
    CONSTRAINT privacy_legal_holds_source_pair_check CHECK ((source IS NULL) = (source_id IS NULL)),
    CONSTRAINT privacy_legal_holds_source_check CHECK ((source IS NULL) OR (source = ANY (ARRAY['sales_document', 'receivable', 'sales_contract', 'fin_document',
      'fin_bank_transaction', 'fin_pix_mandate', 'fin_dda_boleto', 'fin_statement_import']))),
    CONSTRAINT privacy_legal_holds_source_id_check CHECK ((source_id IS NULL) OR (pg_catalog.char_length(source_id) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_legal_holds_reason_check CHECK (reason = ANY (ARRAY['processo_judicial', 'processo_administrativo', 'fiscalizacao', 'parcelamento_fiscal', 'outro'])),
    CONSTRAINT privacy_legal_holds_reference_check CHECK ((reference IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(reference)) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_legal_holds_release_check CHECK (((released_at IS NULL) = (released_by IS NULL)) AND ((released_by IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(released_by)) BETWEEN 1 AND 200))),
    CONSTRAINT privacy_legal_holds_actor_check CHECK ((pg_catalog.char_length(pg_catalog.btrim(created_by)) BETWEEN 1 AND 200) AND (pg_catalog.char_length(pg_catalog.btrim(updated_by)) BETWEEN 1 AND 200))
);
CREATE INDEX idx_privacy_legal_holds_party ON public.privacy_legal_holds USING btree (tenant_id, company_id, party_id) WHERE (released_at IS NULL);
CREATE INDEX idx_privacy_legal_holds_source ON public.privacy_legal_holds USING btree (tenant_id, company_id, source, source_id) WHERE (released_at IS NULL);

-- SECURITY INVOKER: vale para o app e para o dono. A trava nunca some; encerrar é final.
CREATE FUNCTION dz23_private.privacy_legal_hold_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'PRIVACY_LEGAL_HOLD_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Trava de guarda (processo) não é apagada: encerre com released_at.';
  END IF;
  IF OLD.released_at IS NOT NULL
     OR (pg_catalog.to_jsonb(NEW) - ARRAY['released_at', 'released_by', 'updated_at', 'updated_by'])
        IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['released_at', 'released_by', 'updated_at', 'updated_by'])
     OR NEW.released_at IS NULL THEN
    RAISE EXCEPTION 'PRIVACY_LEGAL_HOLD_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Da trava de guarda só se registra o encerramento (uma vez); o resto não muda.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.privacy_legal_hold_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_legal_hold_guard() FROM PUBLIC;
CREATE TRIGGER trg_privacy_legal_holds_guard BEFORE DELETE OR UPDATE ON public.privacy_legal_holds
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_legal_hold_guard();

-- 3. Trilha do expurgo (só-inserção) -------------------------------------------------------------------------------

CREATE TABLE public.privacy_purge_runs (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    mode text NOT NULL,
    business_date date NOT NULL,
    policy_version integer NOT NULL,
    counts jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT privacy_purge_runs_pkey PRIMARY KEY (id),
    CONSTRAINT privacy_purge_runs_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT privacy_purge_runs_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_purge_runs_mode_check CHECK (mode = ANY (ARRAY['simular', 'real'])),
    CONSTRAINT privacy_purge_runs_counts_check CHECK (pg_catalog.jsonb_typeof(counts) = 'object'),
    CONSTRAINT privacy_purge_runs_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) BETWEEN 1 AND 200)
);
CREATE INDEX idx_privacy_purge_runs_company ON public.privacy_purge_runs USING btree (tenant_id, company_id, created_at DESC);

CREATE TABLE public.privacy_purge_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    run_id uuid NOT NULL,
    policy_class text NOT NULL,
    policy_version integer,
    source text NOT NULL,
    source_id text NOT NULL,
    action text NOT NULL,
    retention_until date NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT privacy_purge_events_pkey PRIMARY KEY (id),
    CONSTRAINT privacy_purge_events_once_key UNIQUE (tenant_id, company_id, source, source_id, action),
    CONSTRAINT privacy_purge_events_run_fkey FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES public.privacy_purge_runs(tenant_id, company_id, id) DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT privacy_purge_events_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_purge_events_source_check CHECK (source = ANY (ARRAY['privacy_retention_record', 'fin_statement_import'])),
    CONSTRAINT privacy_purge_events_source_id_check CHECK (source_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    CONSTRAINT privacy_purge_events_action_check CHECK (action = ANY (ARRAY['eliminado', 'arquivo_eliminado'])),
    CONSTRAINT privacy_purge_events_class_check CHECK (policy_class ~ '^[a-z][a-z_]{1,39}$')
);
CREATE INDEX idx_privacy_purge_events_run ON public.privacy_purge_events USING btree (tenant_id, company_id, run_id);

CREATE TRIGGER trg_privacy_purge_runs_append_only BEFORE DELETE OR UPDATE ON public.privacy_purge_runs
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_privacy_purge_events_append_only BEFORE DELETE OR UPDATE ON public.privacy_purge_events
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();

-- 4. Funções do prazo (SECURITY INVOKER) ---------------------------------------------------------------------------

CREATE FUNCTION dz23_private.privacy_retention_source_class(p_source text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $class$
  SELECT CASE p_source
    WHEN 'sales_document' THEN 'titulo'
    WHEN 'receivable' THEN 'titulo'
    WHEN 'sales_contract' THEN 'contrato'
    WHEN 'fin_document' THEN 'titulo'
    WHEN 'fin_bank_transaction' THEN 'extrato'
    WHEN 'fin_pix_mandate' THEN 'contrato'
    WHEN 'fin_dda_boleto' THEN 'titulo'
  END
$class$;

-- A conta do prazo (o mesmo que retentionUntil do TypeScript). Versão vigente = a maior da classe.
CREATE FUNCTION dz23_private.privacy_retention_until(p_class text, p_fact date, p_linked date[] DEFAULT NULL, p_held boolean DEFAULT false) RETURNS date
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $until$
DECLARE
  v_policy public.privacy_retention_policies%ROWTYPE;
  v_linked date;
  v_until date;
BEGIN
  SELECT p.* INTO v_policy FROM public.privacy_retention_policies AS p WHERE p.policy_class = p_class ORDER BY p.version DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_CLASS_UNKNOWN' USING ERRCODE = '22023', DETAIL = pg_catalog.format('Classe %L não está na matriz de guarda.', p_class);
  END IF;
  IF p_fact IS NULL OR p_fact < DATE '1900-01-01' OR p_fact > DATE '9000-12-31' THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_DATE_INVALID' USING ERRCODE = '22023', DETAIL = 'Fato de referência sem data ou fora de 1900–9000.';
  END IF;
  IF v_policy.extended_hold
     AND (COALESCE(p_held, false)
          OR ((v_policy.follows_linked OR v_policy.rule = 'maior_ligado') AND p_linked IS NOT NULL AND pg_catalog.array_position(p_linked, NULL) IS NOT NULL)) THEN
    RETURN NULL;
  END IF;
  SELECT pg_catalog.max(x.d) INTO v_linked FROM pg_catalog.unnest(COALESCE(p_linked, ARRAY[]::date[])) AS x(d);
  v_until := CASE v_policy.rule
    WHEN 'fim_do_ano' THEN pg_catalog.make_date(EXTRACT(year FROM p_fact)::integer + v_policy.amount, 12, 31)
    WHEN 'dias' THEN p_fact + v_policy.amount
    WHEN 'meses' THEN (p_fact + pg_catalog.make_interval(months => v_policy.amount))::date
    WHEN 'maior_ligado' THEN GREATEST(p_fact, v_linked)
  END;
  IF v_policy.follows_linked THEN
    v_until := GREATEST(v_until, v_linked);
  END IF;
  RETURN v_until;
END;
$until$;

-- Fato de referência do título (classe 1): competência, vencimentos, baixas, cancelamento e renegociação (o mais recente).
CREATE FUNCTION dz23_private.privacy_document_fact_date(p_tenant_id text, p_company_id text, p_document_id uuid) RETURNS date
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $fact$
  SELECT GREATEST(d.competence_date,
           (SELECT pg_catalog.max(i.due_date) FROM public.fin_installments AS i
             WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id),
           (SELECT pg_catalog.max(s.paid_on) FROM public.fin_settlements AS s
              JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
             WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id),
           (SELECT pg_catalog.max((i.cancelled_at AT TIME ZONE 'America/Sao_Paulo')::date) FROM public.fin_installments AS i
             WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id),
           (SELECT pg_catalog.max((r.created_at AT TIME ZONE 'America/Sao_Paulo')::date) FROM public.fin_renegotiation_items AS ri
              JOIN public.fin_installments AS i ON i.tenant_id = ri.tenant_id AND i.company_id = ri.company_id AND i.id = ri.installment_id
              JOIN public.fin_renegotiations AS r ON r.tenant_id = ri.tenant_id AND r.company_id = ri.company_id AND r.id = ri.renegotiation_id
             WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id))
    FROM public.fin_documents AS d
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.id = p_document_id
$fact$;

-- Travas do título (guarda estendida): o prazo não corre enquanto houver alguma.
CREATE FUNCTION dz23_private.privacy_document_holds(p_tenant_id text, p_company_id text, p_document_id uuid) RETURNS text[]
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $holds$
  SELECT pg_catalog.array_remove(ARRAY[
    CASE WHEN EXISTS (SELECT 1 FROM public.fin_installments AS i
                       WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND i.document_id = p_document_id
                         AND i.status = ANY (ARRAY['aberta', 'parcial'])) THEN 'titulo_aberto' END,
    CASE WHEN EXISTS (SELECT 1 FROM public.fin_charges AS c
                        JOIN public.fin_installments AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
                       WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND i.document_id = p_document_id
                         AND c.status = ANY (ARRAY['criando', 'ativa'])) THEN 'cobranca_viva' END,
    CASE WHEN EXISTS (SELECT 1 FROM public.fin_renegotiation_items AS ri
                        JOIN public.fin_installments AS i ON i.tenant_id = ri.tenant_id AND i.company_id = ri.company_id AND i.id = ri.installment_id
                        JOIN public.fin_documents AS n ON n.tenant_id = ri.tenant_id AND n.company_id = ri.company_id AND n.renegotiation_id = ri.renegotiation_id
                        JOIN public.fin_installments AS ni ON ni.tenant_id = n.tenant_id AND ni.company_id = n.company_id AND ni.document_id = n.id
                       WHERE ri.tenant_id = p_tenant_id AND ri.company_id = p_company_id AND i.document_id = p_document_id
                         AND ni.status = ANY (ARRAY['aberta', 'parcial'])) THEN 'parcelamento_aberto' END,
    CASE WHEN EXISTS (SELECT 1 FROM public.fin_unapplied_payments AS u
                        JOIN public.fin_installments AS i ON i.tenant_id = u.tenant_id AND i.company_id = u.company_id AND i.id = u.installment_id
                       WHERE u.tenant_id = p_tenant_id AND u.company_id = p_company_id AND i.document_id = p_document_id
                         AND u.status = 'pendente') THEN 'pagamento_sem_titulo' END,
    CASE WHEN EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
                        JOIN public.fin_documents AS d ON d.tenant_id = h.tenant_id AND d.company_id = h.company_id AND d.id = p_document_id
                       WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id AND h.released_at IS NULL
                         AND ((h.source = 'fin_document' AND h.source_id = p_document_id::text) OR (h.party_id IS NOT NULL AND h.party_id = d.party_id))) THEN 'processo' END
  ]::text[], NULL)
$holds$;

CREATE FUNCTION dz23_private.privacy_document_retention(p_tenant_id text, p_company_id text, p_document_id uuid) RETURNS date
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $retention$
  SELECT dz23_private.privacy_retention_until('titulo', dz23_private.privacy_document_fact_date(p_tenant_id, p_company_id, p_document_id), NULL,
           pg_catalog.cardinality(dz23_private.privacy_document_holds(p_tenant_id, p_company_id, p_document_id)) > 0)
$retention$;

-- Títulos conciliados com a linha do extrato (conciliação não desfeita), pela baixa ou direto pelo título.
CREATE FUNCTION dz23_private.privacy_bank_transaction_documents(p_tenant_id text, p_company_id text, p_transaction_id uuid) RETURNS uuid[]
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $documents$
  SELECT COALESCE(pg_catalog.array_agg(DISTINCT d.id ORDER BY d.id), ARRAY[]::uuid[])
    FROM public.fin_reconciliations AS rc
    JOIN public.fin_reconciliation_items AS ri ON ri.tenant_id = rc.tenant_id AND ri.company_id = rc.company_id AND ri.reconciliation_id = rc.id
    LEFT JOIN public.fin_settlements AS s ON s.tenant_id = ri.tenant_id AND s.company_id = ri.company_id AND s.id = ri.settlement_id
    LEFT JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
    JOIN public.fin_documents AS d ON d.tenant_id = rc.tenant_id AND d.company_id = rc.company_id AND d.id = COALESCE(ri.document_id, i.document_id)
   WHERE rc.tenant_id = p_tenant_id AND rc.company_id = p_company_id AND rc.bank_transaction_id = p_transaction_id
     AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u
                      WHERE u.tenant_id = rc.tenant_id AND u.company_id = rc.company_id AND u.reconciliation_id = rc.id)
$documents$;

-- Travas de um registro de guarda: processo (pela pessoa ou pelo registro) e as da fonte.
CREATE FUNCTION dz23_private.privacy_retention_record_holds(p_tenant_id text, p_company_id text, p_record_id uuid) RETURNS text[]
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $record_holds$
DECLARE
  c_uuid CONSTANT text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_record public.privacy_retention_records%ROWTYPE;
  v_holds text[] := ARRAY[]::text[];
  v_document uuid;
BEGIN
  SELECT r.* INTO v_record FROM public.privacy_retention_records AS r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.id = p_record_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_NOT_FOUND' USING ERRCODE = '02000';
  END IF;
  -- (Consultas de dado da empresa, em tempo de execução, sob o papel de quem chama: não é trava de migração.)
  PERFORM 1 FROM public.privacy_legal_holds AS h
   WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id AND h.released_at IS NULL
     AND (h.party_id = v_record.party_id OR (h.source = v_record.source AND h.source_id = v_record.source_id));
  IF FOUND THEN
    v_holds := v_holds || 'processo'::text;
  END IF;
  IF v_record.source_id ~ c_uuid THEN
    IF v_record.source = 'fin_document' THEN
      v_holds := v_holds || dz23_private.privacy_document_holds(p_tenant_id, p_company_id, v_record.source_id::uuid);
    ELSIF v_record.source = 'fin_bank_transaction' THEN
      FOREACH v_document IN ARRAY dz23_private.privacy_bank_transaction_documents(p_tenant_id, p_company_id, v_record.source_id::uuid) LOOP
        v_holds := v_holds || dz23_private.privacy_document_holds(p_tenant_id, p_company_id, v_document);
      END LOOP;
    ELSIF v_record.source = 'fin_dda_boleto' THEN
      SELECT i.document_id INTO v_document FROM public.fin_dda_boletos AS b
        JOIN public.fin_installments AS i ON i.tenant_id = b.tenant_id AND i.company_id = b.company_id AND i.id = b.installment_id
       WHERE b.tenant_id = p_tenant_id AND b.company_id = p_company_id AND b.id = v_record.source_id::uuid;
      IF v_document IS NOT NULL THEN
        v_holds := v_holds || dz23_private.privacy_document_holds(p_tenant_id, p_company_id, v_document);
      END IF;
    ELSIF v_record.source = 'fin_pix_mandate' THEN
      PERFORM 1 FROM public.fin_pix_mandates AS m
       WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.id = v_record.source_id::uuid
         AND m.status = ANY (ARRAY['criando', 'aguardando_autorizacao', 'ativa']);
      IF FOUND THEN
        v_holds := v_holds || 'contrato_vivo'::text;
      END IF;
    ELSIF v_record.source = 'sales_contract' THEN
      PERFORM 1 FROM public.sales_contracts AS c
       WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.id = v_record.source_id::uuid
         AND c.deleted_at IS NULL AND c.status = ANY (ARRAY['ativo', 'suspenso']);
      IF FOUND THEN
        v_holds := v_holds || 'contrato_vivo'::text;
      END IF;
    END IF;
  END IF;
  RETURN ARRAY(SELECT DISTINCT x.h FROM pg_catalog.unnest(v_holds) AS x(h) ORDER BY x.h);
END;
$record_holds$;

-- Prazo de um registro de guarda hoje: o gravado, ou mais se o fato do título andou (baixa, estorno, renegociação depois).
CREATE FUNCTION dz23_private.privacy_retention_record_until(p_tenant_id text, p_company_id text, p_record_id uuid) RETURNS date
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $record_until$
DECLARE
  c_uuid CONSTANT text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_record public.privacy_retention_records%ROWTYPE;
  v_until date;
  v_fact date;
  v_document uuid;
BEGIN
  SELECT r.* INTO v_record FROM public.privacy_retention_records AS r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.id = p_record_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_NOT_FOUND' USING ERRCODE = '02000';
  END IF;
  v_until := v_record.retention_until;
  IF v_record.source_id ~ c_uuid AND v_record.source = 'fin_document' THEN
    v_fact := dz23_private.privacy_document_fact_date(p_tenant_id, p_company_id, v_record.source_id::uuid);
    IF v_fact IS NOT NULL THEN
      v_until := GREATEST(v_until, dz23_private.privacy_retention_until('titulo', v_fact));
    END IF;
  ELSIF v_record.source_id ~ c_uuid AND v_record.source = 'fin_bank_transaction' THEN
    FOREACH v_document IN ARRAY dz23_private.privacy_bank_transaction_documents(p_tenant_id, p_company_id, v_record.source_id::uuid) LOOP
      v_until := GREATEST(v_until, dz23_private.privacy_retention_until('titulo', dz23_private.privacy_document_fact_date(p_tenant_id, p_company_id, v_document)));
    END LOOP;
  END IF;
  RETURN v_until;
END;
$record_until$;

-- 5. Registro de guarda com classe e versão -------------------------------------------------------------------------

ALTER TABLE public.privacy_retention_records ADD COLUMN policy_class text;
ALTER TABLE public.privacy_retention_records ADD COLUMN policy_version integer;
ALTER TABLE public.privacy_retention_records ADD CONSTRAINT privacy_retention_records_policy_pair_check CHECK ((policy_class IS NULL) = (policy_version IS NULL));
ALTER TABLE public.privacy_retention_records ADD CONSTRAINT privacy_retention_records_policy_fkey FOREIGN KEY (policy_class, policy_version)
  REFERENCES public.privacy_retention_policies(policy_class, version);
CREATE INDEX idx_privacy_retention_records_until ON public.privacy_retention_records USING btree (tenant_id, company_id, retention_until);

-- SECURITY INVOKER: roda com o papel de quem insere (o app, ou o dono dentro da anonimização do DDA).
CREATE FUNCTION dz23_private.privacy_retention_record_policy() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $policy$
DECLARE
  v_basis text;
BEGIN
  IF NEW.policy_class IS NULL OR NEW.policy_version IS NULL THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_POLICY_REQUIRED' USING ERRCODE = '23514',
      DETAIL = 'Todo registro de guarda novo diz a classe e a versão da política (matriz de guarda): o prazo nunca é calculado fora dela.';
  END IF;
  IF NEW.policy_class IS DISTINCT FROM dz23_private.privacy_retention_source_class(NEW.source) THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_POLICY_CLASS_MISMATCH' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('A fonte %s é da classe %s, não %s.', NEW.source, dz23_private.privacy_retention_source_class(NEW.source), NEW.policy_class);
  END IF;
  SELECT p.legal_basis INTO v_basis FROM public.privacy_retention_policies AS p
   WHERE p.policy_class = NEW.policy_class AND p.version = NEW.policy_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_POLICY_UNKNOWN' USING ERRCODE = '23503';
  END IF;
  IF NEW.legal_basis IS NULL THEN
    NEW.legal_basis := v_basis;
  ELSIF NEW.legal_basis IS DISTINCT FROM v_basis THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_LEGAL_BASIS_MISMATCH' USING ERRCODE = '23514',
      DETAIL = 'A base legal do registro de guarda é a da classe (privacy_retention_policies.legal_basis).';
  END IF;
  RETURN NEW;
END;
$policy$;
CREATE TRIGGER trg_privacy_retention_records_policy BEFORE INSERT ON public.privacy_retention_records
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_retention_record_policy();

-- 6. Anonimização do financeiro e do DDA com a política ------------------------------------------------------------

CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd';
  v_label text;
  v_request uuid;
  v_records integer := 0;
  v_names text[];
  v_bank_names text[];
  v_documents text[];
  v_normalized text[];
  v_has_finance boolean;
  v_words text;
  v_pattern text;
  v_open_receivables integer := 0;
  v_open_payables integer := 0;
  v_active_charges integer := 0;
  v_active_mandates integer := 0;
  v_pending_unapplied integer := 0;
  c_documents integer := 0;
  c_document_texts integer := 0;
  c_ledger integer := 0;
  c_charges integer := 0;
  c_transactions integer := 0;
  c_mandates integer := 0;
  c_rules integer := 0;
  c_import_rows integer := 0;
  c_dunning_preferences integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL OR p_protocol IS NULL
     OR p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A anonimização do financeiro só vale para a empresa da transação e um protocolo LGPD-AAAA-NNNNNN.';
  END IF;
  v_label := 'Titular anonimizado ' || p_protocol;

  -- Pessoa desta empresa já anonimizada por ESTE protocolo (o nome é o rótulo dele).
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL AND p.name = v_label;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada por este protocolo, nesta empresa, tem o financeiro anonimizado.';
  END IF;
  -- O pedido de anonimização/eliminação deste protocolo, em aberto (a transação do serviço fecha depois).
  SELECT r.id INTO v_request
    FROM public.privacy_subject_requests r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.protocol = p_protocol
     AND (r.party_id IS NULL OR r.party_id = p_party_id)
     AND r.type = ANY (ARRAY['anonimizacao', 'eliminacao'])
     AND r.status = ANY (ARRAY['aberto', 'em_andamento'])
     AND r.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN' USING ERRCODE = '42501',
      DETAIL = 'O financeiro só é anonimizado dentro do pedido de anonimização ou eliminação em aberto.';
  END IF;

  -- Defesa em profundidade: com pendência no financeiro, nada muda (o serviço já devolve 409 antes).
  SELECT pg_catalog.count(*) FILTER (WHERE d.direction = 'receber'), pg_catalog.count(*) FILTER (WHERE d.direction = 'pagar')
    INTO v_open_receivables, v_open_payables
    FROM public.fin_installments i
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND d.party_id = p_party_id
     AND i.status = ANY (ARRAY['aberta', 'parcial']);
  SELECT pg_catalog.count(*) INTO v_active_charges
    FROM public.fin_charges c
    JOIN public.fin_installments i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND d.party_id = p_party_id
     AND c.status = ANY (ARRAY['criando', 'ativa']);
  SELECT pg_catalog.count(*) INTO v_active_mandates
    FROM public.fin_pix_mandates m
   WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id
     AND m.status = ANY (ARRAY['criando', 'aguardando_autorizacao', 'ativa']);
  SELECT pg_catalog.count(*) INTO v_pending_unapplied
    FROM public.fin_unapplied_payments u
    JOIN public.fin_installments i ON i.tenant_id = u.tenant_id AND i.company_id = u.company_id AND i.id = u.installment_id
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE u.tenant_id = p_tenant_id AND u.company_id = p_company_id AND d.party_id = p_party_id
     AND u.status = 'pendente';
  IF v_open_receivables + v_open_payables + v_active_charges + v_active_mandates + v_pending_unapplied > 0 THEN
    RAISE EXCEPTION 'PARTY_HAS_OPEN_FINANCE' USING ERRCODE = '55000',
      DETAIL = pg_catalog.format('a receber %s, a pagar %s, cobranças %s, Pix Automático %s, pagamentos sem título %s',
        v_open_receivables, v_open_payables, v_active_charges, v_active_mandates, v_pending_unapplied);
  END IF;

  -- Pessoa com financeiro (título, Pix Automático ou lançamento do razão ligado a ela): o que exige a guarda.
  -- (Consulta de dados da empresa da transação, sob a RLS dela, dentro da função: não é trava de migração.)
  v_has_finance := EXISTS (SELECT 1 FROM public.fin_documents d WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id)
    OR EXISTS (SELECT 1 FROM public.fin_pix_mandates m WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id)
    OR EXISTS (SELECT 1 FROM public.fin_ledger_entries e WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.party_id = p_party_id);

  -- F3-FIX8: nome e documento antigos de TODOS os registros de guarda deste pedido (antes: LIMIT 1, o 1º registro).
  -- Nomes: os dos registros do cadastro/títulos/Pix (o do cadastro); só sem nenhum, os das linhas do extrato.
  -- Documentos: todos, sem máscara (o CHECK do registro já guarda só letras e dígitos).
  SELECT pg_catalog.count(*)::integer,
         pg_catalog.array_agg(DISTINCT rr.retained_name ORDER BY rr.retained_name)
           FILTER (WHERE rr.source <> 'fin_bank_transaction' AND NULLIF(dz23_private.search_normalize(rr.retained_name), '') IS NOT NULL),
         pg_catalog.array_agg(DISTINCT rr.retained_name ORDER BY rr.retained_name)
           FILTER (WHERE rr.source = 'fin_bank_transaction' AND NULLIF(dz23_private.search_normalize(rr.retained_name), '') IS NOT NULL),
         pg_catalog.array_agg(DISTINCT pg_catalog.regexp_replace(pg_catalog.upper(rr.retained_document_value), '[^0-9A-Z]', '', 'g')
             ORDER BY pg_catalog.regexp_replace(pg_catalog.upper(rr.retained_document_value), '[^0-9A-Z]', '', 'g'))
           FILTER (WHERE NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(rr.retained_document_value, '')), '[^0-9A-Z]', '', 'g'), '') IS NOT NULL)
    INTO v_records, v_names, v_bank_names, v_documents
    FROM public.privacy_retention_records rr
   WHERE rr.tenant_id = p_tenant_id AND rr.company_id = p_company_id AND rr.request_id = v_request AND rr.party_id = p_party_id;
  v_names := COALESCE(v_names, v_bank_names);
  -- Falha fechada SÓ para quem tem financeiro: sem registro (a função não trocaria texto nenhum e devolveria contagens
  -- de "sucesso") ou com registros sem nome nem documento. Sem financeiro nenhum não há texto a trocar: segue.
  IF v_has_finance AND v_records = 0 THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_MISSING' USING ERRCODE = '42501',
      DETAIL = 'A pessoa tem financeiro e o registro de guarda deste pedido não foi gravado; nada foi anonimizado no financeiro.';
  ELSIF v_has_finance AND v_names IS NULL AND v_documents IS NULL THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_EMPTY' USING ERRCODE = '42501',
      DETAIL = 'Os registros de guarda deste pedido não têm nome nem documento; nada foi anonimizado no financeiro.';
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT dz23_private.search_normalize(n.name)) INTO v_normalized
    FROM pg_catalog.unnest(COALESCE(v_names, ARRAY[]::text[])) AS n(name);
  -- Palavras dos nomes com 3+ letras, sem os conectores (os mesmos do texto livre da F2), a mais longa primeiro.
  SELECT pg_catalog.string_agg(w.escaped, '|' ORDER BY pg_catalog.char_length(w.word) DESC, w.word)
    INTO v_words
    FROM (SELECT DISTINCT x.word, pg_catalog.regexp_replace(x.word, '([^a-z0-9])', '\\\1', 'g') AS escaped
            FROM pg_catalog.unnest(COALESCE(v_normalized, ARRAY[]::text[])) AS n(normalized),
                 pg_catalog.regexp_split_to_table(n.normalized, ' ') AS x(word)
           WHERE pg_catalog.char_length(x.word) >= 3 AND x.word <> ALL (ARRAY['das', 'dos', 'van', 'von', 'del'])) AS w;
  v_pattern := CASE WHEN v_words IS NULL THEN NULL ELSE '(^|[^a-z0-9])(' || v_words || ')($|[^a-z0-9])' END;

  -- A exceção das guardas: chave local da transação, ligada só em volta das gravações.
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true);

  -- Títulos: ficam (guarda da classe 1, F3-GUARDA); descrição e observação que citam a pessoa viram o rótulo.
  SELECT pg_catalog.count(*) INTO c_document_texts
    FROM public.fin_documents d
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id
     AND ((d.description IS DISTINCT FROM v_label AND dz23_private.f3_privacy_text_identifies_any(d.description, v_pattern, v_documents))
       OR (d.notes IS DISTINCT FROM v_label AND dz23_private.f3_privacy_text_identifies_any(d.notes, v_pattern, v_documents)));
  UPDATE public.fin_documents d
     SET description = CASE WHEN dz23_private.f3_privacy_text_identifies_any(d.description, v_pattern, v_documents) THEN v_label ELSE d.description END,
         notes = CASE WHEN dz23_private.f3_privacy_text_identifies_any(d.notes, v_pattern, v_documents) THEN v_label ELSE d.notes END,
         retention_until = GREATEST(d.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = d.tenant_id AND rr.company_id = d.company_id AND rr.request_id = v_request
               AND rr.source = 'fin_document' AND rr.source_id = d.id::text),
           dz23_private.privacy_retention_until('titulo', dz23_private.privacy_document_fact_date(d.tenant_id, d.company_id, d.id)))),
         updated_by = c_actor
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id;
  GET DIAGNOSTICS c_documents = ROW_COUNT;

  -- Razão: valores e datas intactos (o DRE e os saldos fecham igual); só a descrição que cita a pessoa.
  UPDATE public.fin_ledger_entries e
     SET description = v_label
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id
     AND (e.party_id = p_party_id OR EXISTS (
       SELECT 1 FROM public.fin_documents d
        WHERE d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id AND d.party_id = p_party_id))
     AND e.description IS DISTINCT FROM v_label
     AND dz23_private.f3_privacy_text_identifies_any(e.description, v_pattern, v_documents);
  GET DIAGNOSTICS c_ledger = ROW_COUNT;

  -- Cobranças das parcelas da pessoa: o pagador vira a marca; a guarda é a do título.
  UPDATE public.fin_charges c
     SET payer = pg_catalog.jsonb_build_object('anonymized', true, 'protocol', p_protocol, 'name', v_label,
                   'document', NULL, 'email', NULL, 'phone', NULL, 'address', NULL),
         description = CASE WHEN dz23_private.f3_privacy_text_identifies_any(c.description, v_pattern, v_documents) THEN v_label ELSE c.description END,
         retention_until = GREATEST(c.retention_until, d.retention_until),
         updated_by = c_actor
    FROM public.fin_installments i
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id
     AND i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
     AND d.party_id = p_party_id;
  GET DIAGNOSTICS c_charges = ROW_COUNT;

  -- Extrato: as linhas da pessoa são as do registro de guarda deste pedido (o serviço achou pelo documento,
  -- pela conciliação ou pelo nome). O nome da contraparte vira o rótulo; o documento sai; valor e data ficam.
  UPDATE public.fin_bank_transactions t
     SET counterparty_name = CASE WHEN t.counterparty_name IS NULL THEN NULL ELSE v_label END,
         counterparty_document = NULL,
         description = CASE
           WHEN dz23_private.f3_privacy_text_identifies_any(t.description, v_pattern, v_documents)
             OR dz23_private.f3_privacy_text_identifies(t.description, NULL, rr.retained_document_value)
             OR (NULLIF(dz23_private.search_normalize(t.counterparty_name), '') IS NOT NULL
                 AND pg_catalog.strpos(dz23_private.search_normalize(t.description), dz23_private.search_normalize(t.counterparty_name)) > 0)
           THEN v_label ELSE t.description END,
         retention_until = GREATEST(t.retention_until, rr.retention_until),
         updated_by = c_actor
    FROM public.privacy_retention_records rr
   WHERE rr.tenant_id = p_tenant_id AND rr.company_id = p_company_id AND rr.request_id = v_request AND rr.party_id = p_party_id
     AND rr.source = 'fin_bank_transaction'
     AND t.tenant_id = p_tenant_id AND t.company_id = p_company_id AND t.id::text = rr.source_id;
  GET DIAGNOSTICS c_transactions = ROW_COUNT;

  -- Pix Automático: fica (guarda pelo registro deste pedido ou, sem ele, pela classe do contrato — F3-GUARDA).
  UPDATE public.fin_pix_mandates m
     SET retention_until = GREATEST(m.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = m.tenant_id AND rr.company_id = m.company_id AND rr.request_id = v_request
               AND rr.source = 'fin_pix_mandate' AND rr.source_id = m.id::text),
           dz23_private.privacy_retention_until('contrato', GREATEST(m.start_date, m.end_date, (m.authorized_at AT TIME ZONE 'America/Sao_Paulo')::date,
             (m.cancelled_at AT TIME ZONE 'America/Sao_Paulo')::date)))),
         updated_by = c_actor
   WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id;
  GET DIAGNOSTICS c_mandates = ROW_COUNT;

  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', '', true);

  -- Regras aprendidas da conciliação da pessoa (ou com um dos nomes dela): desligadas e sem o nome.
  UPDATE public.fin_reconciliation_rules r
     SET match_text = 'titular anonimizado', active = false, updated_by = c_actor
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id
     AND (r.party_id = p_party_id OR (v_normalized IS NOT NULL AND r.match_text = ANY (v_normalized)))
     AND (r.match_text <> 'titular anonimizado' OR r.active);
  GET DIAGNOSTICS c_rules = ROW_COUNT;

  -- Linhas da planilha do financeiro (C7) da pessoa: esvaziadas, como a F2 faz com as outras planilhas.
  UPDATE public.data_import_rows r
     SET raw = '[]'::jsonb, normalized = NULL, errors = '[]'::jsonb, updated_at = pg_catalog.now()
    FROM public.data_import_batches b
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id
     AND b.tenant_id = p_tenant_id AND b.company_id = p_company_id AND b.id = r.batch_id
     AND b.target = 'finance-titles'
     AND (r.raw <> '[]'::jsonb OR r.normalized IS NOT NULL OR r.errors <> '[]'::jsonb)
     AND ((r.normalized ->> 'partyId') = p_party_id::text
       OR EXISTS (SELECT 1 FROM public.fin_documents d
                   WHERE d.tenant_id = r.tenant_id AND d.company_id = r.company_id AND d.id = r.record_id AND d.party_id = p_party_id));
  GET DIAGNOSTICS c_import_rows = ROW_COUNT;

  -- Régua (E7, mesma onda): as preferências da pessoa (canais, motivo e o hash do token do link "não quero
  -- mais receber") são apagadas. As mensagens ficam (só canal, situação, horários e o hash do corpo: a E7 não
  -- guarda destinatário nem texto) e a régua não envia para pessoa anonimizada. Só quando a tabela existe.
  IF pg_catalog.to_regclass('public.fin_party_dunning_prefs') IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.fin_party_dunning_prefs WHERE tenant_id = $1 AND company_id = $2 AND party_id = $3'
      USING p_tenant_id, p_company_id, p_party_id;
    GET DIAGNOSTICS c_dunning_preferences = ROW_COUNT;
  END IF;

  RETURN pg_catalog.jsonb_build_object('documents', c_documents, 'documentTexts', c_document_texts, 'ledgerEntries', c_ledger,
    'charges', c_charges, 'bankTransactions', c_transactions, 'pixMandates', c_mandates, 'reconciliationRules', c_rules,
    'importRows', c_import_rows, 'dunningPreferences', c_dunning_preferences);
END;
$anonymize$;
ALTER FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) OWNER TO dz23_migrator;

CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_dda(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text, p_document text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd';
  v_version integer;
  v_basis text;
  v_label text;
  v_request uuid;
  v_document text;
  v_count integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL OR p_protocol IS NULL
     OR p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A anonimização do DDA só vale para a empresa da transação e um protocolo LGPD-AAAA-NNNNNN.';
  END IF;
  v_label := 'Titular anonimizado ' || p_protocol;
  -- F3-GUARDA: boleto do DDA é da classe 1 (título; lançado ou não — a matriz propõe prazo curto para o ignorado, a validar,
  -- e a guarda a mais é o lado seguro). Versão vigente e base legal da classe.
  SELECT p.version, p.legal_basis INTO v_version, v_basis
    FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'titulo' ORDER BY p.version DESC LIMIT 1;

  -- Pessoa desta empresa já anonimizada por ESTE protocolo (o nome é o rótulo dele).
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL AND p.name = v_label;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada por este protocolo, nesta empresa, tem o DDA anonimizado.';
  END IF;
  -- O pedido de anonimização/eliminação deste protocolo, em aberto (a transação do serviço fecha depois).
  SELECT r.id INTO v_request
    FROM public.privacy_subject_requests r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.protocol = p_protocol
     AND (r.party_id IS NULL OR r.party_id = p_party_id)
     AND r.type = ANY (ARRAY['anonimizacao', 'eliminacao'])
     AND r.status = ANY (ARRAY['aberto', 'em_andamento'])
     AND r.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN' USING ERRCODE = '42501',
      DETAIL = 'O DDA só é anonimizado dentro do pedido de anonimização ou eliminação em aberto.';
  END IF;

  -- Documento antigo da pessoa (o serviço passa o do cadastro, lido antes de limpar): só letras e dígitos, 8+.
  v_document := NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(p_document, '')), '[^0-9A-Z]', '', 'g'), '');
  IF v_document IS NOT NULL AND pg_catalog.char_length(v_document) < 8 THEN
    v_document := NULL;
  END IF;

  -- Guarda: nome e documento que saem da tela, por boleto (prazo da classe 1 pelo vencimento ou pela decisão, F3-GUARDA).
  INSERT INTO public.privacy_retention_records (tenant_id, company_id, request_id, party_id, source, source_id, retained_name,
      retained_document_kind, retained_document_value, retention_until, legal_basis, created_by, updated_by, policy_class, policy_version)
  SELECT b.tenant_id, b.company_id, v_request, p_party_id, 'fin_dda_boleto', b.id::text, b.beneficiary_name,
         CASE WHEN b.beneficiary_document ~ '^[0-9]{11}$' THEN 'cpf' WHEN b.beneficiary_document ~ '^[0-9A-Z]{12}[0-9]{2}$' THEN 'cnpj' END,
         CASE WHEN b.beneficiary_document ~ '^[0-9]{11}$' OR b.beneficiary_document ~ '^[0-9A-Z]{12}[0-9]{2}$' THEN b.beneficiary_document END,
         dz23_private.privacy_retention_until('titulo', GREATEST(b.due_date, (b.decided_at AT TIME ZONE 'America/Sao_Paulo')::date)),
         v_basis, c_actor, c_actor, 'titulo', v_version
    FROM public.fin_dda_boletos b
   WHERE b.tenant_id = p_tenant_id AND b.company_id = p_company_id
     AND (b.party_id = p_party_id OR (v_document IS NOT NULL AND b.beneficiary_document = v_document))
     AND b.beneficiary_name IS DISTINCT FROM v_label
  ON CONFLICT (tenant_id, company_id, source, source_id) DO NOTHING;

  -- A exceção das guardas: chave local da transação, ligada só em volta da gravação.
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true);
  UPDATE public.fin_dda_boletos b
     SET beneficiary_name = v_label,
         beneficiary_document = '',
         retention_until = GREATEST(b.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = b.tenant_id AND rr.company_id = b.company_id AND rr.source = 'fin_dda_boleto' AND rr.source_id = b.id::text),
           dz23_private.privacy_retention_until('titulo', GREATEST(b.due_date, (b.decided_at AT TIME ZONE 'America/Sao_Paulo')::date)))),
         updated_by = c_actor
   WHERE b.tenant_id = p_tenant_id AND b.company_id = p_company_id
     AND (b.party_id = p_party_id OR (v_document IS NOT NULL AND b.beneficiary_document = v_document))
     AND b.beneficiary_name IS DISTINCT FROM v_label;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', '', true);
  RETURN v_count;
END;
$anonymize$;
ALTER FUNCTION dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text) OWNER TO dz23_migrator;

-- 7. Expurgo ao fim da guarda (SECURITY DEFINER) -------------------------------------------------------------------

CREATE FUNCTION dz23_private.privacy_purge_expired(p_tenant_id text, p_company_id text, p_mode text, p_limit integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd-expurgo';
  c_file_label CONSTANT text := 'arquivo original eliminado ao fim da guarda (LGPD)';
  v_today date := (pg_catalog.now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_run uuid := pg_catalog.gen_random_uuid();
  v_version integer;
  v_item record;
  v_holds text[];
  v_until date;
  r_expired integer := 0;
  r_held integer := 0;
  r_postponed integer := 0;
  r_done integer := 0;
  f_expired integer := 0;
  f_held integer := 0;
  f_postponed integer := 0;
  f_done integer := 0;
  v_notices integer := 0;
  v_ledger integer := 0;
  v_counts jsonb;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'O expurgo só vale para a empresa da transação.';
  END IF;
  IF p_mode IS NULL OR p_mode <> ALL (ARRAY['simular', 'real']) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_MODE_INVALID' USING ERRCODE = '22023', DETAIL = 'Modo: simular (só conta) ou real (elimina).';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_LIMIT_INVALID' USING ERRCODE = '22023', DETAIL = 'Lote entre 1 e 500.';
  END IF;
  SELECT pg_catalog.max(p.version) INTO v_version FROM public.privacy_retention_policies AS p;

  -- 1. Registros de guarda vencidos: sem trava e com o prazo de hoje ainda vencido → eliminados (modo real).
  FOR v_item IN
    SELECT r.id, r.source, r.policy_class, r.policy_version
      FROM public.privacy_retention_records AS r
     WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.retention_until < v_today
     ORDER BY r.retention_until, r.id
  LOOP
    v_holds := dz23_private.privacy_retention_record_holds(p_tenant_id, p_company_id, v_item.id);
    IF pg_catalog.cardinality(v_holds) > 0 THEN
      r_held := r_held + 1;
      CONTINUE;
    END IF;
    v_until := dz23_private.privacy_retention_record_until(p_tenant_id, p_company_id, v_item.id);
    IF v_until >= v_today THEN
      r_postponed := r_postponed + 1;
      CONTINUE;
    END IF;
    r_expired := r_expired + 1;
    IF p_mode = 'real' AND r_done < p_limit THEN
      DELETE FROM public.privacy_retention_records AS r
       WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.id = v_item.id;
      INSERT INTO public.privacy_purge_events (tenant_id, company_id, run_id, policy_class, policy_version, source, source_id, action, retention_until)
      VALUES (p_tenant_id, p_company_id, v_run, COALESCE(v_item.policy_class, dz23_private.privacy_retention_source_class(v_item.source)),
              v_item.policy_version, 'privacy_retention_record', v_item.id::text, 'eliminado', v_until);
      r_done := r_done + 1;
    END IF;
  END LOOP;

  -- 2. Arquivo original do extrato (classe 3): o conteúdo nunca foi gravado; o nome vira o rótulo, o SHA-256 fica.
  --    Linha conciliada com título segue o título (trava dele trava o arquivo); processo ligado ao arquivo também trava.
  FOR v_item IN
    SELECT s.id, s.period_to
      FROM public.fin_statement_imports AS s
     WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id
       AND s.source = ANY (ARRAY['ofx', 'csv']) AND s.file_name IS DISTINCT FROM c_file_label
       AND dz23_private.privacy_retention_until('extrato', s.period_to) < v_today
     ORDER BY s.period_to, s.id
  LOOP
    v_until := dz23_private.privacy_retention_until('extrato', v_item.period_to,
      ARRAY(SELECT dz23_private.privacy_document_retention(p_tenant_id, p_company_id, x.document_id)
              FROM (SELECT DISTINCT d.document_id
                      FROM public.fin_bank_transactions AS t,
                           pg_catalog.unnest(dz23_private.privacy_bank_transaction_documents(p_tenant_id, p_company_id, t.id)) AS d(document_id)
                     WHERE t.tenant_id = p_tenant_id AND t.company_id = p_company_id AND t.import_id = v_item.id) AS x),
      EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
               WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id AND h.released_at IS NULL
                 AND h.source = 'fin_statement_import' AND h.source_id = v_item.id::text));
    IF v_until IS NULL THEN
      f_held := f_held + 1;
      CONTINUE;
    END IF;
    IF v_until >= v_today THEN
      f_postponed := f_postponed + 1;
      CONTINUE;
    END IF;
    f_expired := f_expired + 1;
    IF p_mode = 'real' AND f_done < p_limit THEN
      UPDATE public.fin_statement_imports AS s SET file_name = c_file_label
       WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.id = v_item.id;
      INSERT INTO public.privacy_purge_events (tenant_id, company_id, run_id, policy_class, policy_version, source, source_id, action, retention_until)
      VALUES (p_tenant_id, p_company_id, v_run, 'extrato', v_version, 'fin_statement_import', v_item.id::text, 'arquivo_eliminado', v_until);
      f_done := f_done + 1;
    END IF;
  END LOOP;

  -- 3. Aviso do provedor (classe 4): o corpo bruto nunca é gravado (só payload_sha256): só conta os que passaram do prazo.
  SELECT pg_catalog.count(*)::integer INTO v_notices
    FROM public.provider_webhook_events AS e
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.status <> 'recebido'
     AND dz23_private.privacy_retention_until('aviso_provedor', (e.received_at AT TIME ZONE 'America/Sao_Paulo')::date) < v_today;

  -- 4. Razão (classe 2): NUNCA apagado (só-inserção); conta o que passou do mínimo, para a decisão da dona + contador.
  SELECT pg_catalog.count(*)::integer INTO v_ledger
    FROM public.fin_ledger_entries AS e
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id
     AND dz23_private.privacy_retention_until('razao', e.entry_date) < v_today;

  v_counts := pg_catalog.jsonb_build_object(
    'runId', v_run, 'mode', p_mode, 'businessDate', v_today, 'policyVersion', v_version,
    'retentionRecords', pg_catalog.jsonb_build_object('expired', r_expired, 'held', r_held, 'postponed', r_postponed, 'eliminated', r_done),
    'statementFiles', pg_catalog.jsonb_build_object('expired', f_expired, 'held', f_held, 'postponed', f_postponed, 'eliminated', f_done),
    'providerNotices', pg_catalog.jsonb_build_object('pastPolicy', v_notices, 'bodyStored', false, 'eliminated', 0),
    'ledgerPendingDecision', v_ledger,
    'remaining', CASE WHEN p_mode = 'real' THEN (r_expired - r_done) + (f_expired - f_done) ELSE 0 END);
  INSERT INTO public.privacy_purge_runs (id, tenant_id, company_id, mode, business_date, policy_version, counts, created_by)
  VALUES (v_run, p_tenant_id, p_company_id, p_mode, v_today, v_version, v_counts, c_actor);
  RETURN v_counts;
END;
$purge$;
ALTER FUNCTION dz23_private.privacy_purge_expired(text, text, text, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_purge_expired(text, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_purge_expired(text, text, text, integer) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_expired(text, text, text, integer) TO dz23_app;

-- 8. Dono, ACL, RLS e privilégios ------------------------------------------------------------------------------------

ALTER FUNCTION dz23_private.privacy_retention_source_class(text) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_retention_until(text, date, date[], boolean) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_document_fact_date(text, text, uuid) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_document_holds(text, text, uuid) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_document_retention(text, text, uuid) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_bank_transaction_documents(text, text, uuid) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_retention_record_holds(text, text, uuid) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_retention_record_until(text, text, uuid) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_retention_record_policy() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_retention_source_class(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_retention_until(text, date, date[], boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_document_fact_date(text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_document_holds(text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_document_retention(text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_bank_transaction_documents(text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_retention_record_holds(text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_retention_record_until(text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.privacy_retention_record_policy() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_retention_source_class(text) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_retention_until(text, date, date[], boolean) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_document_fact_date(text, text, uuid) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_document_holds(text, text, uuid) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_document_retention(text, text, uuid) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_bank_transaction_documents(text, text, uuid) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_retention_record_holds(text, text, uuid) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_retention_record_until(text, text, uuid) TO dz23_app;

ALTER TABLE public.privacy_retention_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_retention_policies FORCE ROW LEVEL SECURITY;
-- Catálogo global sem inquilino (mesmo padrão de fiscal_reference_codes): o app lê todas as linhas, mas só dentro de
-- uma transação com escopo de inquilino. Sem escopo, nada.
CREATE POLICY privacy_retention_policies_app_select ON public.privacy_retention_policies FOR SELECT TO dz23_app
  USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text);
CREATE POLICY privacy_retention_policies_migrator ON public.privacy_retention_policies TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.privacy_legal_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_legal_holds FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_legal_holds_app_select ON public.privacy_legal_holds FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_legal_holds_app_insert ON public.privacy_legal_holds FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_legal_holds_app_update ON public.privacy_legal_holds FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_legal_holds_migrator ON public.privacy_legal_holds TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.privacy_purge_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_purge_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_purge_runs_app_select ON public.privacy_purge_runs FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_purge_runs_migrator ON public.privacy_purge_runs TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.privacy_purge_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_purge_events FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_purge_events_app_select ON public.privacy_purge_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_purge_events_migrator ON public.privacy_purge_events TO dz23_migrator USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria escrita ao app) antes do GRANT.
REVOKE ALL ON TABLE public.privacy_retention_policies FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_retention_policies FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.privacy_legal_holds FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_legal_holds FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.privacy_purge_runs FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_purge_runs FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.privacy_purge_events FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_purge_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.privacy_retention_policies TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.privacy_legal_holds TO dz23_app;
GRANT UPDATE (released_at, released_by, updated_at, updated_by) ON TABLE public.privacy_legal_holds TO dz23_app;
GRANT SELECT ON TABLE public.privacy_purge_runs TO dz23_app;
GRANT SELECT ON TABLE public.privacy_purge_events TO dz23_app;

-- Conferência final: falha (e desfaz tudo) se algo não ficou como deve. ------------------------------------------------
DO $f3guarda_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app');
  v_definers text[] := ARRAY['dz23_private.privacy_purge_expired(text, text, text, integer)', 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)',
                             'dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text)'];
  v_invokers text[] := ARRAY['dz23_private.privacy_retention_source_class(text)', 'dz23_private.privacy_retention_until(text, date, date[], boolean)',
                             'dz23_private.privacy_document_fact_date(text, text, uuid)', 'dz23_private.privacy_document_holds(text, text, uuid)',
                             'dz23_private.privacy_document_retention(text, text, uuid)', 'dz23_private.privacy_bank_transaction_documents(text, text, uuid)',
                             'dz23_private.privacy_retention_record_holds(text, text, uuid)', 'dz23_private.privacy_retention_record_until(text, text, uuid)'];
  v_triggers text[] := ARRAY['dz23_private.privacy_retention_record_policy()', 'dz23_private.privacy_legal_hold_guard()'];
  v_table text;
  v_name text;
  v_role text;
BEGIN
  IF v_migrator IS NULL OR v_app IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_ROLE_MISSING';
  END IF;
  -- Tabelas: RLS ligado e forçado, políticas exatas.
  FOREACH v_table IN ARRAY ARRAY['privacy_retention_policies', 'privacy_legal_holds', 'privacy_purge_runs', 'privacy_purge_events'] LOOP
    PERFORM 1 FROM pg_catalog.pg_class AS c
     WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_RLS:%', v_table;
    END IF;
    IF (SELECT pg_catalog.array_agg(p.policyname::text ORDER BY p.policyname) FROM pg_catalog.pg_policies AS p WHERE p.schemaname = 'public' AND p.tablename = v_table)
       IS DISTINCT FROM (CASE v_table
         WHEN 'privacy_legal_holds' THEN ARRAY[v_table || '_app_insert', v_table || '_app_select', v_table || '_app_update', v_table || '_migrator']
         ELSE ARRAY[v_table || '_app_select', v_table || '_migrator'] END) THEN
      RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_POLICY:%', v_table;
    END IF;
    IF pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'DELETE') OR pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'TRUNCATE')
       OR (v_table <> 'privacy_legal_holds' AND pg_catalog.has_any_column_privilege('dz23_app', 'public.' || v_table, 'INSERT,UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_PRIVILEGE:dz23_app:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.to_regrole(v_role) IS NOT NULL AND pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'SELECT') THEN
        RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.privacy_legal_holds', 'party_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.privacy_legal_holds', 'reason', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.privacy_retention_records', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.privacy_retention_records', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_PRIVILEGE:dz23_app:guarda';
  END IF;
  -- Gatilhos ligados.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled = 'O'
         AND t.tgname = ANY (ARRAY['trg_privacy_retention_policies_append_only', 'trg_privacy_legal_holds_guard', 'trg_privacy_purge_runs_append_only',
                                   'trg_privacy_purge_events_append_only', 'trg_privacy_retention_records_policy'])) <> 5 THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_TRIGGER';
  END IF;
  -- Funções: dono, search_path fixo, SECURITY DEFINER só nas três, ACL sem PUBLIC; o app executa as do prazo e o expurgo.
  FOREACH v_name IN ARRAY v_definers || v_invokers || v_triggers LOOP
    PERFORM 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_name::pg_catalog.regprocedure AND p.proowner = v_migrator
       AND p.prosecdef = (v_name = ANY (v_definers))
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_FUNCTION_UNSAFE:%', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY v_definers || v_invokers LOOP
    IF NOT pg_catalog.has_function_privilege('dz23_app', v_name, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_APP_ACCESS:%', v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF v_name = ANY (v_definers) AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) AND pg_catalog.has_function_privilege(v_role, v_name, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_FUNCTION_EXPOSED:%:%', v_role, v_name;
      END IF;
    END LOOP;
  END LOOP;
  -- Corpos: as anonimizações chamam a política (sem "ano + 5" à mão); o expurgo nunca apaga razão nem trilha.
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)'::pg_catalog.regprocedure
     AND pg_catalog.strpos(p.prosrc, 'privacy_retention_until(''titulo''') > 0 AND pg_catalog.strpos(p.prosrc, 'make_date') = 0
     AND pg_catalog.strpos(p.prosrc, 'f3_privacy_text_identifies_any') > 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_FUNCTION_BODY:f3_anonymize_party_finance';
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = 'dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text)'::pg_catalog.regprocedure
     AND pg_catalog.strpos(p.prosrc, 'privacy_retention_until(''titulo''') > 0 AND pg_catalog.strpos(p.prosrc, 'make_date') = 0
     AND pg_catalog.strpos(p.prosrc, 'policy_class, policy_version') > 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_FUNCTION_BODY:f3_anonymize_party_dda';
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = 'dz23_private.privacy_purge_expired(text, text, text, integer)'::pg_catalog.regprocedure
     AND pg_catalog.strpos(p.prosrc, 'PRIVACY_PURGE_SCOPE_MISMATCH') > 0
     AND p.prosrc !~* '(delete\s+from|update|truncate)\s+public\.(fin_ledger_entries|audit_trail|fin_settlements|accounting_events)';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_FUNCTION_BODY:privacy_purge_expired';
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
    RAISE EXCEPTION 'DZ23_F3_GUARDA_UP_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3guarda_check$;

SET LOCAL search_path TO DEFAULT;
