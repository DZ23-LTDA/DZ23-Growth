-- F4-FIX-CODEX-O6 (auditoria Codex da onda 6, achado C9): obrigação de devolver a cota de notas. Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Não apaga nem muda dado existente.
--
-- public.fiscal_quota_refunds: quando a nota vai a `erro_envio` (o envio não saiu, ou o emissor disse pela mesma conexão
-- que não a tem), a devolução da cota gasta por aquela tentativa vira uma linha gravada NA MESMA transação da troca de
-- estado. O serviço de emissão a cumpre logo depois do commit e a rotina `reconsulta-fiscal` cumpre as que ficaram para trás
-- (queda do processo ou billing fora do ar): a devolução nunca se perde. Uma linha por consumo (`consumption_key` = instante
-- da reserva ou do reenvio com a mesma referência), por isso gravar de novo não duplica. Só controle: códigos e instantes,
-- nunca conteúdo da nota. A chave estrangeira apaga junto com a nota (o gatilho de guarda já recusa apagar nota; só a
-- limpeza de teste, com os gatilhos desligados, chega a apagar).
--
-- Colunas padrão do bloco de migração da F4 (achado 9 da auditoria Codex, lote TRADUTOR-2; corrigido nesta própria migração
-- porque ela ainda não saiu de bancos descartáveis): `created_by` = o ator da operação que levou a nota a `erro_envio` (a
-- pessoa que emitiu/reconsultou, ou `sistema:reconsulta-fiscal` na rotina); `updated_at`/`updated_by` = quem tomou ou cumpriu
-- a obrigação por último (a pessoa logo depois do commit, ou a rotina). Não há gatilho de carimbo: o repositório grava os dois
-- em toda escrita (a tabela só é escrita por ele).
--
-- Reversão manual: scripts/down/20261210001330_f4_fix_auditoria_o6.sql (recusa enquanto houver obrigação gravada).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $fixo6_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_documents') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.fiscal_documents'::pg_catalog.regclass
                     AND attname = 'provider_request' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_DEPENDENCY_MISSING:%', 'public.fiscal_documents.provider_request'
      USING HINT = 'As migrações até a 20261210001320 precisam estar aplicadas.';
  END IF;
END
$fixo6_role$;

CREATE TABLE public.fiscal_quota_refunds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    document_id uuid NOT NULL,
    consumption_key text NOT NULL,
    reason text NOT NULL,
    attempts integer NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    last_error_code text,
    refunded_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    created_by text NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    updated_by text,
    CONSTRAINT fiscal_quota_refunds_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_quota_refunds_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id)
      ON DELETE CASCADE,
    CONSTRAINT fiscal_quota_refunds_key_check CHECK (consumption_key ~ '^[0-9A-Za-z:.+-]{1,64}$'),
    CONSTRAINT fiscal_quota_refunds_reason_check CHECK (reason = ANY (ARRAY['nao_enviada'::text, 'nao_localizada'::text])),
    CONSTRAINT fiscal_quota_refunds_attempts_check CHECK (attempts BETWEEN 0 AND 100000),
    CONSTRAINT fiscal_quota_refunds_error_check CHECK ((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z0-9_]{1,80}$')),
    CONSTRAINT fiscal_quota_refunds_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200 AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)))
);

COMMENT ON TABLE public.fiscal_quota_refunds IS
  'F4-FIX-CODEX-O6 (C9): obrigação de devolver a cota de notas gasta por uma tentativa que não chegou ao emissor, gravada na mesma transação que leva a nota a erro_envio; cumprida pelo serviço de emissão e pela rotina reconsulta-fiscal. Uma por consumo. Só códigos e instantes.';

CREATE UNIQUE INDEX fiscal_quota_refunds_consumption_key ON public.fiscal_quota_refunds USING btree (tenant_id, company_id, document_id, consumption_key);
CREATE INDEX fiscal_quota_refunds_due ON public.fiscal_quota_refunds USING btree (tenant_id, company_id, next_attempt_at) WHERE (refunded_at IS NULL);

ALTER TABLE public.fiscal_quota_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_quota_refunds FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_quota_refunds_app_select ON public.fiscal_quota_refunds FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_quota_refunds_app_insert ON public.fiscal_quota_refunds FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_quota_refunds_app_update ON public.fiscal_quota_refunds FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_quota_refunds_migrator ON public.fiscal_quota_refunds TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo
-- (sem DELETE: a obrigação cumprida fica, com o instante da devolução).
REVOKE ALL ON TABLE public.fiscal_quota_refunds FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_quota_refunds FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_quota_refunds TO dz23_app;

-- Falha fechada: RLS forçada, as quatro políticas e o GRANT mínimo.
DO $fixo6_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'public.fiscal_quota_refunds'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_CHECK:rls';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = 'public.fiscal_quota_refunds'::pg_catalog.regclass
       AND polname IN ('fiscal_quota_refunds_app_select', 'fiscal_quota_refunds_app_insert', 'fiscal_quota_refunds_app_update', 'fiscal_quota_refunds_migrator')) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_CHECK:politicas';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_quota_refunds', 'DELETE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_quota_refunds', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_CHECK:privilegios';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute WHERE attrelid = 'public.fiscal_quota_refunds'::pg_catalog.regclass AND NOT attisdropped
       AND ((attname IN ('created_by', 'updated_at') AND attnotnull) OR (attname = 'updated_by' AND NOT attnotnull))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_CHECK:colunas_padrao';
  END IF;
END
$fixo6_check$;

SET LOCAL search_path TO DEFAULT;
