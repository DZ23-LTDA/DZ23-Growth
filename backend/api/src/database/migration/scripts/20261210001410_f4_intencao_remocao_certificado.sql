-- F4-FIX-O8 (item 7): intenção de remover o certificado A1, gravada ANTES de o emissor apagar o arquivo. Antes, o emissor
-- apagava o PFX (irreversível) entre duas transações sem nada gravado: se a gravação da remoção falhasse depois, o DZ23
-- continuava tratando o certificado como atual. Agora a remoção tem duas linhas SÓ-INSERÇÃO (nenhum UPDATE):
--   1. public.fiscal_certificate_removal_intents (esta migração): a intenção "pendente" (quem, quando, motivo);
--   2. public.fiscal_certificate_removals (20261210001360): a conclusão, depois de o emissor confirmar (204/404).
-- Intenção sem conclusão = remoção PENDENTE: a emissão do estabelecimento falha fechada (CERTIFICADO_REMOCAO_PENDENTE) até
-- concluir (remover de novo: o 204/404 do emissor conclui) ou até outro certificado ser enviado.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 1 tabela, 1 função de gatilho (SECURITY
-- INVOKER) e 3 gatilhos. Não apaga nem muda dado existente. RLS ENABLE + FORCE; dz23_app só SELECT e INSERT.
--
-- Reversão manual: scripts/down/20261210001410_f4_intencao_remocao_certificado.sql (recusa com qualquer intenção gravada).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_intencao_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.company_establishments', 'public.fiscal_certificates', 'public.fiscal_certificate_removals'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210001401 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation()';
  END IF;
END
$f4_intencao_role$;

-- 1. Intenção de remover (só-inserção) ----------------------------------------------------------------------------------
CREATE TABLE public.fiscal_certificate_removal_intents (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    certificate_id uuid NOT NULL,
    establishment_id uuid NOT NULL,
    reason text NOT NULL,
    requested_by text NOT NULL,
    requested_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_certificate_removal_intents_pkey PRIMARY KEY (tenant_id, company_id, certificate_id),
    CONSTRAINT fiscal_certificate_removal_intents_certificate_fkey FOREIGN KEY (tenant_id, company_id, certificate_id) REFERENCES public.fiscal_certificates (tenant_id, company_id, id),
    CONSTRAINT fiscal_certificate_removal_intents_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_certificate_removal_intents_reason_check CHECK (pg_catalog.char_length(pg_catalog.btrim(reason)) BETWEEN 3 AND 500),
    CONSTRAINT fiscal_certificate_removal_intents_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(requested_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_certificate_removal_intents IS
  'F4-FIX-O8 (item 7): intenção de remover o certificado A1, gravada ANTES de o emissor apagar o arquivo. SÓ-INSERÇÃO. Sem a conclusão em fiscal_certificate_removals, a remoção está pendente e a emissão do estabelecimento falha fechada.';

-- Carimbo do instante (o do banco) e o certificado tem de ser do estabelecimento.
CREATE FUNCTION dz23_private.f4_certificate_removal_intent_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
DECLARE
  v_establishment uuid;
BEGIN
  SELECT c.establishment_id INTO v_establishment FROM public.fiscal_certificates AS c
   WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND c.id = NEW.certificate_id;
  IF NOT FOUND OR v_establishment <> NEW.establishment_id THEN
    RAISE EXCEPTION 'FISCAL_CERTIFICATE_REMOVAL_INTENT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_CERTIFICATE_REMOVAL_INTENT_MISMATCH',
      DETAIL = 'A intenção de remover é do certificado deste estabelecimento.';
  END IF;
  NEW.requested_at := pg_catalog.now();
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.f4_certificate_removal_intent_stamp() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_certificate_removal_intent_stamp() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_certificate_removal_intents_stamp BEFORE INSERT ON public.fiscal_certificate_removal_intents FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_certificate_removal_intent_stamp();
CREATE TRIGGER trg_fiscal_certificate_removal_intents_append_only BEFORE UPDATE OR DELETE ON public.fiscal_certificate_removal_intents FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_certificate_removal_intents_no_truncate BEFORE TRUNCATE ON public.fiscal_certificate_removal_intents FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 2. RLS e privilégios ---------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_certificate_removal_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_certificate_removal_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_certificate_removal_intents_app_select ON public.fiscal_certificate_removal_intents FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_certificate_removal_intents_app_insert ON public.fiscal_certificate_removal_intents FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_certificate_removal_intents_migrator ON public.fiscal_certificate_removal_intents TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_certificate_removal_intents FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_certificate_removal_intents FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_certificate_removal_intents TO dz23_app;

-- 3. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------------------
DO $f4_intencao_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table constant text := 'public.fiscal_certificate_removal_intents';
  v_role text;
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass) <> 3
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
          WHERE p.polrelid = v_table::pg_catalog.regclass
            AND p.polname IN ('fiscal_certificate_removal_intents_app_select', 'fiscal_certificate_removal_intents_app_insert',
                              'fiscal_certificate_removal_intents_migrator')) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_POLICY_MISSING';
  END IF;

  -- Exigidos de dz23_app, UM POR VEZ (com lista, has_table_privilege é verdadeiro com QUALQUER um deles).
  IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_PRIVILEGE:dz23_app:select-insert';
  END IF;
  -- Proibidos (aqui a lista está certa: "algum deles" já é falha). Só-inserção: dz23_app nunca atualiza nem apaga.
  IF pg_catalog.has_table_privilege('dz23_app', v_table, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR pg_catalog.has_any_column_privilege('dz23_app', v_table, 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_PRIVILEGE:dz23_app:update-delete';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = v_table::pg_catalog.regclass) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_TRIGGER_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = v_table::pg_catalog.regclass AND k.contype = 'f') <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_FK_MISSING';
  END IF;

  -- Função: dono dz23_migrator, search_path fixo, NÃO SECURITY DEFINER, nada para PUBLIC nem para outro papel.
  v_name := 'dz23_private.f4_certificate_removal_intent_stamp()';
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_name::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
     OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_name::pg_catalog.regprocedure
       AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_FUNCTION_UNSAFE:%', v_name;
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
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4_intencao_check$;

SET LOCAL search_path TO DEFAULT;
