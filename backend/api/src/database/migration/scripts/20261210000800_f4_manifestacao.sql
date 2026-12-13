-- F4-F2 (REQ-F4-013): manifestação do destinatário da NF-e recebida, no prazo, com alertas. Migração para a frente; roda
-- na transação do motor, como dz23_migrator. Cria 3 tabelas e 3 gatilhos (função só-inserção da C1, SECURITY INVOKER);
-- troca a regra de alvo de public.fiscal_document_files (G1) para aceitar o XML do evento de manifestação e acrescenta a
-- FK dele. Não apaga nem muda dado.
--
-- Fontes conferidas no texto oficial baixado (evidencias/F04/K1/fontes): Ajuste SINIEF 07/05, cláusulas décima quinta-A
-- (eventos), -B (quem registra) e -C (prazos: caput e § 6º na redação do Ajuste SINIEF 14/26, efeitos desde 01/06/2026 —
-- 90 dias; § 4º do Ajuste 44/20 — ciência em 10 dias; §§ 2º e 3º do Ajuste 43/23 — cada conclusiva até 2 vezes, vale a
-- mais recente, retificação em até 30 dias da primeira) e NT 2020.001 v1.60 (códigos 210200/210210/210220/210240,
-- xJust 15–255 só na 210240, nSeqEvento até 2, prova cStat 135/136 + nProt de 15 dígitos).
--
-- 1. public.fiscal_received_manifestations: SÓ-INSERÇÃO (dz23_private.f4_fiscal_reject_mutation da C1). Uma linha por
--    tentativa com o resultado ("registrado" só com protocolo de 15 dígitos e o instante do registro; "rejeitado" com o
--    motivo da autoridade; "situacao_incerta" e "nao_enviado" sem prova). Tipo e código do evento coerentes; sequência
--    1–2 (ciência só 1); justificativa só (e sempre) na operação não realizada, 15–255; conclusiva só por PESSOA
--    (ciência pode ser automática, se a dona ligar — PEND-34). Uma linha registrada por (nota, evento, sequência) e um
--    resultado final por chave de envio (hash).
-- 2. public.fiscal_received_manifestation_alerts: alerta do sino "NF-e pendente de manifestação" a 7, 3 e 1 dia do
--    prazo, uma vez cada (UNIQUE nota, prazo, limiar); só-inserção.
-- 3. public.fiscal_received_settings: ciência automática por estabelecimento, padrão DESLIGADA (PEND-34); quem decidiu e
--    quando. O app só tem UPDATE nessas colunas; a rota exige fiscal_setup: aprovar.
-- 4. Arquivo fiscal (G1): fiscal_document_files passa a aceitar `xml_evento` com received_id (o XML do evento de
--    manifestação) e a FK composta (tenant, empresa, received_id, event_id) → manifestação DESTA nota.
-- 5. RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id; REVOKE de PUBLIC e dos papéis de serviço; GRANT mínimo.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, FK e regra do alvo.
--
-- Nenhuma função nova; nenhuma SECURITY DEFINER. lock_timeout curto (as FK novas pegam trava por instantes).
-- Reversão manual: scripts/down/20261210000800_f4_manifestacao.sql (recusa com linha gravada).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4f2_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_received_documents', 'public.fiscal_document_files', 'public.company_establishments'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000750 (documentos recebidos) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation()';
  END IF;
END
$f4f2_role$;

-- 1. Manifestações (só-inserção) ---------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_received_manifestations (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    received_id uuid NOT NULL,
    kind text NOT NULL,
    event_type text NOT NULL,
    sequence smallint NOT NULL,
    result text NOT NULL,
    protocol text,
    registered_at timestamp with time zone,
    justification text,
    rejection_code text,
    rejection_message text,
    provider_id text NOT NULL,
    environment text NOT NULL,
    due_date date,
    deadline_source text,
    idempotency_key_hash text NOT NULL,
    request_hash text NOT NULL,
    actor_id text NOT NULL,
    actor_kind text NOT NULL,
    automatic boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_received_manifestations_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_received_manifestations_received_id_key UNIQUE (tenant_id, company_id, received_id, id),
    CONSTRAINT fiscal_received_manifestations_received_fkey FOREIGN KEY (tenant_id, company_id, received_id) REFERENCES public.fiscal_received_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_received_manifestations_kind_check CHECK (kind = ANY (ARRAY['ciencia'::text, 'confirmacao'::text, 'desconhecimento'::text, 'nao_realizada'::text])),
    CONSTRAINT fiscal_received_manifestations_event_type_check CHECK (((kind = 'ciencia'::text) AND (event_type = '210210'::text))
      OR ((kind = 'confirmacao'::text) AND (event_type = '210200'::text))
      OR ((kind = 'desconhecimento'::text) AND (event_type = '210220'::text))
      OR ((kind = 'nao_realizada'::text) AND (event_type = '210240'::text))),
    CONSTRAINT fiscal_received_manifestations_sequence_check CHECK ((sequence BETWEEN 1 AND 2) AND ((kind <> 'ciencia'::text) OR (sequence = 1))),
    CONSTRAINT fiscal_received_manifestations_result_check CHECK (result = ANY (ARRAY['registrado'::text, 'rejeitado'::text, 'situacao_incerta'::text, 'nao_enviado'::text])),
    CONSTRAINT fiscal_received_manifestations_proof_check CHECK (((result <> 'registrado'::text) OR ((protocol IS NOT NULL) AND (registered_at IS NOT NULL)))
      AND ((protocol IS NULL) OR (protocol ~ '^[0-9]{15}$'::text))
      AND ((result = 'registrado'::text) OR (protocol IS NULL))),
    CONSTRAINT fiscal_received_manifestations_justification_check CHECK (((kind = 'nao_realizada'::text) = (justification IS NOT NULL))
      AND ((justification IS NULL) OR ((pg_catalog.char_length(justification) BETWEEN 15 AND 255) AND (justification = pg_catalog.btrim(justification))))),
    CONSTRAINT fiscal_received_manifestations_rejection_check CHECK (((result = 'rejeitado'::text) = (rejection_code IS NOT NULL))
      AND ((rejection_code IS NULL) OR (pg_catalog.char_length(rejection_code) BETWEEN 1 AND 60))
      AND ((rejection_message IS NULL) OR (pg_catalog.char_length(rejection_message) <= 500))),
    CONSTRAINT fiscal_received_manifestations_provider_check CHECK (provider_id = ANY (ARRAY['focus_nfe'::text, 'open_notas_br'::text])),
    CONSTRAINT fiscal_received_manifestations_environment_check CHECK (environment = ANY (ARRAY['simulacao'::text, 'homologacao'::text, 'producao'::text])),
    CONSTRAINT fiscal_received_manifestations_deadline_check CHECK ((deadline_source IS NULL) OR (pg_catalog.char_length(deadline_source) BETWEEN 1 AND 500)),
    CONSTRAINT fiscal_received_manifestations_hash_check CHECK ((idempotency_key_hash ~ '^[0-9a-f]{64}$'::text) AND (request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fiscal_received_manifestations_actor_check CHECK ((actor_kind = ANY (ARRAY['pessoa'::text, 'sistema'::text]))
      AND (pg_catalog.char_length(pg_catalog.btrim(actor_id)) BETWEEN 1 AND 200)
      AND ((actor_kind = 'pessoa'::text) OR ((kind = 'ciencia'::text) AND automatic))
      AND ((NOT automatic) OR ((kind = 'ciencia'::text) AND (actor_kind = 'sistema'::text))))
);

COMMENT ON TABLE public.fiscal_received_manifestations IS
  'F4-F2: manifestação do destinatário (NT 2020.001; Ajuste SINIEF 07/05 cl. 15-A a 15-C). Só-inserção: uma linha por tentativa; "registrado" só com o protocolo do evento. Conclusiva só por pessoa; ciência automática só se ligada (PEND-34).';

CREATE UNIQUE INDEX fiscal_received_manifestations_sequence_key ON public.fiscal_received_manifestations USING btree (tenant_id, company_id, received_id, event_type, sequence)
  WHERE (result = 'registrado'::text);
CREATE UNIQUE INDEX fiscal_received_manifestations_idempotency_key ON public.fiscal_received_manifestations USING btree (tenant_id, company_id, idempotency_key_hash)
  WHERE (result = ANY (ARRAY['registrado'::text, 'rejeitado'::text]));
CREATE INDEX fiscal_received_manifestations_received_idx ON public.fiscal_received_manifestations USING btree (tenant_id, company_id, received_id, created_at);

CREATE TRIGGER trg_fiscal_received_manifestations_append_only BEFORE UPDATE OR DELETE ON public.fiscal_received_manifestations FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_received_manifestations_no_truncate BEFORE TRUNCATE ON public.fiscal_received_manifestations FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 2. Alertas do prazo (só-inserção, uma vez cada) ------------------------------------------------------------------------
CREATE TABLE public.fiscal_received_manifestation_alerts (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    received_id uuid NOT NULL,
    threshold_days smallint NOT NULL,
    due_date date NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_received_manifestation_alerts_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_received_manifestation_alerts_once_key UNIQUE (tenant_id, company_id, received_id, due_date, threshold_days),
    CONSTRAINT fiscal_received_manifestation_alerts_received_fkey FOREIGN KEY (tenant_id, company_id, received_id) REFERENCES public.fiscal_received_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_received_manifestation_alerts_threshold_check CHECK (threshold_days = ANY (ARRAY[7, 3, 1])),
    CONSTRAINT fiscal_received_manifestation_alerts_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_received_manifestation_alerts IS
  'F4-F2: alerta do sino "NF-e pendente de manifestação" a 7, 3 e 1 dia do prazo, uma vez cada (fonte do sino, I7). Só-inserção.';

CREATE TRIGGER trg_fiscal_received_manifestation_alerts_append_only BEFORE UPDATE OR DELETE ON public.fiscal_received_manifestation_alerts FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_received_manifestation_alerts_no_truncate BEFORE TRUNCATE ON public.fiscal_received_manifestation_alerts FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. Configuração por estabelecimento (ciência automática, padrão desligada) -------------------------------------------
CREATE TABLE public.fiscal_received_settings (
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid NOT NULL,
    auto_acknowledge boolean DEFAULT false NOT NULL,
    decided_by text NOT NULL,
    decided_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_received_settings_pkey PRIMARY KEY (tenant_id, company_id, establishment_id),
    CONSTRAINT fiscal_received_settings_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_received_settings_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(decided_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_received_settings IS
  'F4-F2: ciência automática das notas recebidas por estabelecimento. Padrão DESLIGADA (PEND-34: só liga com decisão da dona, fiscal_setup: aprovar). Nunca manifesta de forma conclusiva.';

-- 4. Arquivo fiscal (G1): XML do evento de manifestação --------------------------------------------------------------
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_target_check;
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_target_check CHECK (((document_id IS NOT NULL) <> (received_id IS NOT NULL))
      AND ((received_id IS NULL) OR (kind = ANY (ARRAY['xml_recebido'::text, 'xml_evento'::text])))
      AND ((document_id IS NULL) OR (kind <> 'xml_recebido'::text))
      AND ((kind = 'xml_evento'::text) = (event_id IS NOT NULL))
      AND ((kind = 'pdf'::text) = (pdf_kind IS NOT NULL))
      AND ((document_id IS NULL) OR ((origin_kind IS NOT NULL) AND (origin_id IS NOT NULL))));
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_manifestation_fkey FOREIGN KEY (tenant_id, company_id, received_id, event_id) REFERENCES public.fiscal_received_manifestations (tenant_id, company_id, received_id, id);
CREATE UNIQUE INDEX fiscal_document_files_received_event_key ON public.fiscal_document_files USING btree (tenant_id, company_id, received_id, event_id, sha256)
  WHERE ((received_id IS NOT NULL) AND (event_id IS NOT NULL));

-- 5. RLS e privilégios -------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_received_manifestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_received_manifestations FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_received_manifestations_app_select ON public.fiscal_received_manifestations FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_manifestations_app_insert ON public.fiscal_received_manifestations FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_manifestations_migrator ON public.fiscal_received_manifestations TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_received_manifestation_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_received_manifestation_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_received_manifestation_alerts_app_select ON public.fiscal_received_manifestation_alerts FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_manifestation_alerts_app_insert ON public.fiscal_received_manifestation_alerts FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_manifestation_alerts_migrator ON public.fiscal_received_manifestation_alerts TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_received_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_received_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_received_settings_app_select ON public.fiscal_received_settings FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_settings_app_insert ON public.fiscal_received_settings FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_settings_app_update ON public.fiscal_received_settings FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_settings_migrator ON public.fiscal_received_settings TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_received_manifestations FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_received_manifestations FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fiscal_received_manifestation_alerts FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_received_manifestation_alerts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fiscal_received_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_received_settings FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_received_manifestations TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_received_manifestation_alerts TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_received_settings TO dz23_app;
GRANT UPDATE (auto_acknowledge, decided_by, decided_at, updated_at) ON TABLE public.fiscal_received_settings TO dz23_app;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------
DO $f4f2_check$
DECLARE
  v_role text;
  v_table text;
  v_policies integer;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['public.fiscal_received_manifestations', 'public.fiscal_received_manifestation_alerts', 'public.fiscal_received_settings'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE WHEN v_table = 'public.fiscal_received_settings' THEN 4 ELSE 3 END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass) <> v_policies THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_PRIVILEGE:dz23_app:select-insert:%', v_table;
    END IF;
  END LOOP;
  -- Manifestação e alerta: nenhuma coluna com UPDATE para o app (só-inserção).
  FOREACH v_table IN ARRAY ARRAY['public.fiscal_received_manifestations', 'public.fiscal_received_manifestation_alerts'] LOOP
    IF pg_catalog.has_any_column_privilege('dz23_app', v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_PRIVILEGE:dz23_app:update:%', v_table;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['establishment_id', 'tenant_id', 'company_id', 'created_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_received_settings', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_PRIVILEGE:dz23_app:update-settings:%', v_name;
    END IF;
  END LOOP;

  FOREACH v_name IN ARRAY ARRAY['public.fiscal_received_manifestations:trg_fiscal_received_manifestations_append_only',
                                'public.fiscal_received_manifestations:trg_fiscal_received_manifestations_no_truncate',
                                'public.fiscal_received_manifestation_alerts:trg_fiscal_received_manifestation_alerts_append_only',
                                'public.fiscal_received_manifestation_alerts:trg_fiscal_received_manifestation_alerts_no_truncate'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
                      AND t.tgrelid = pg_catalog.split_part(v_name, ':', 1)::pg_catalog.regclass AND t.tgname = pg_catalog.split_part(v_name, ':', 2)) THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_TRIGGER_MISSING:%', v_name;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS k
                  WHERE k.conrelid = 'public.fiscal_document_files'::pg_catalog.regclass AND k.conname = 'fiscal_document_files_manifestation_fkey' AND k.contype = 'f')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS k
                     WHERE k.conrelid = 'public.fiscal_document_files'::pg_catalog.regclass AND k.conname = 'fiscal_document_files_target_check' AND k.contype = 'c'
                       AND pg_catalog.pg_get_constraintdef(k.oid) LIKE '%xml_evento%') THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_FILES_RULE_MISSING';
  END IF;

  -- O arquivo fiscal continua só-inserção para o app.
  IF pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_document_files', 'UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_PRIVILEGE:dz23_app:fiscal_document_files';
  END IF;
END
$f4f2_check$;

SET LOCAL search_path TO DEFAULT;
