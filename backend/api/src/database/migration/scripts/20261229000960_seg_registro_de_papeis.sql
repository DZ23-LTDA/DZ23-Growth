-- PEND-345 (segunda parte): o registro que fica fora do banco também anota a troca de papel, a de um perfil de acesso e a do aplicativo autenticador,
-- para uma cópia restaurada não devolver o papel que a pessoa já não tinha nem aceitar de novo o aplicativo que ela trocou. Só o identificador e a
-- hora: nem papel, nem perfil, nem segredo. Migração para a frente; roda na transação do motor, como dz23_migrator. Nenhum acesso muda aqui.
--
--   papel             o papel ou o perfil de um vínculo mudou; o identificador é o do vínculo
--   perfil            as permissões de um perfil próprio da empresa mudaram; o identificador é o do perfil
--   aplicativo_fim    a pessoa desligou o aplicativo; o identificador é o da pessoa, que não é de uma empresa só ('-')
--   aplicativo_volta  a pessoa ligou um aplicativo, o primeiro ou outro: o que conta é o último dos dois
--
-- access_changed_at é a hora da última mudança, escrita só pelo gatilho: é por ela que o comando sabe se a linha do banco é de antes do que o registro
-- diz. No aplicativo essa hora é a própria confirmed_at. access_since recomeça agora: cópia de antes desta migração não prova o que mudou.
--
-- Reversão manual: scripts/down/20261229000960_seg_registro_de_papeis.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_papeis_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_PAPEIS_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_papeis_role$;

ALTER TABLE dz23_private.privacy_erasures DROP CONSTRAINT privacy_erasures_kind_check;
ALTER TABLE dz23_private.privacy_erasures ADD CONSTRAINT privacy_erasures_kind_check CHECK (kind = ANY (ARRAY['registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular', 'senha', 'vinculo_fim', 'vinculo_volta', 'papel', 'perfil', 'aplicativo_fim', 'aplicativo_volta']));
DROP INDEX dz23_private.uq_privacy_erasures_once;
DROP INDEX dz23_private.uq_privacy_erasures_access;
CREATE UNIQUE INDEX uq_privacy_erasures_once ON dz23_private.privacy_erasures USING btree (kind, subject_id) WHERE (kind <> ALL (ARRAY['senha', 'vinculo_fim', 'vinculo_volta', 'papel', 'perfil', 'aplicativo_fim', 'aplicativo_volta']));
CREATE UNIQUE INDEX uq_privacy_erasures_access ON dz23_private.privacy_erasures USING btree (subject_id, erased_at, kind) WHERE (kind = ANY (ARRAY['senha', 'vinculo_fim', 'vinculo_volta', 'papel', 'perfil', 'aplicativo_fim', 'aplicativo_volta']));
COMMENT ON TABLE dz23_private.privacy_erasures IS 'SEG-13: o que foi apagado e o que mudou no acesso de cada pessoa (senha, vínculo, papel, perfil e aplicativo), para refazer depois de restaurar uma cópia de segurança. Dado pseudonimizado (só identificadores): acesso e prazo em docs/security/politica-de-retencao.md.';

ALTER TABLE public.tenant_memberships ADD COLUMN access_changed_at timestamp with time zone;
ALTER TABLE public.company_memberships ADD COLUMN access_changed_at timestamp with time zone;
ALTER TABLE public.access_profiles ADD COLUMN access_changed_at timestamp with time zone;
COMMENT ON COLUMN public.tenant_memberships.access_changed_at IS 'Hora da última troca de papel, escrita só pelo gatilho; vazia: nenhuma desde a migração 20261229000960.';
COMMENT ON COLUMN public.company_memberships.access_changed_at IS 'Hora da última troca de papel ou de perfil, escrita só pelo gatilho; vazia: nenhuma desde a migração 20261229000960.';
COMMENT ON COLUMN public.access_profiles.access_changed_at IS 'Hora da última mudança do perfil, escrita só pelo gatilho; vazia: nenhuma desde a migração 20261229000960.';

-- TG_ARGV[0]: 'papel' ou 'perfil'.
CREATE FUNCTION dz23_private.note_access_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $note$
DECLARE
  v_kind text := TG_ARGV[0];
  v_old jsonb := pg_catalog.to_jsonb(OLD);
  v_new jsonb := pg_catalog.to_jsonb(NEW);
  v_tenant text := v_new ->> 'tenant_id';
  -- O vínculo com o cliente inteiro não é de uma empresa.
  v_company text := COALESCE(v_new ->> 'company_id', '-');
  v_at timestamptz := NEW.access_changed_at;
BEGIN
  NEW.access_changed_at := OLD.access_changed_at;
  -- Refazer, numa cópia restaurada, a mudança que o registro já conhece: fica a hora dela, sem linha nova.
  IF v_at IS DISTINCT FROM OLD.access_changed_at
     AND EXISTS (SELECT 1 FROM dz23_private.privacy_erasures AS e WHERE e.kind = v_kind AND e.subject_id = NEW.id AND e.erased_at = v_at) THEN
    NEW.access_changed_at := v_at;
    RETURN NEW;
  END IF;
  -- As permissões ficam em outra tabela, e quem as muda sempre passa por esta linha.
  IF v_kind = 'papel' AND (v_old ->> 'role') IS NOT DISTINCT FROM (v_new ->> 'role')
     AND (v_old ->> 'access_profile_id') IS NOT DISTINCT FROM (v_new ->> 'access_profile_id') THEN
    RETURN NEW;
  END IF;
  -- A hora só anda para a frente, mesmo que o relógio do servidor novo esteja atrás. Milissegundos: é o que o arquivo de fora guarda.
  v_at := pg_catalog.date_trunc('milliseconds', GREATEST(pg_catalog.clock_timestamp(),
    (SELECT pg_catalog.max(e.erased_at) + '1 millisecond'::interval FROM dz23_private.privacy_erasures AS e WHERE e.kind = v_kind AND e.subject_id = NEW.id)));
  INSERT INTO dz23_private.privacy_erasures (kind, tenant_id, company_id, subject_id, digest, erased_at)
  VALUES (v_kind, v_tenant, v_company, NEW.id, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_kind || ':' || v_tenant || ':' || v_company || ':' || NEW.id::text, 'UTF8')), 'hex'), v_at);
  NEW.access_changed_at := v_at;
  RETURN NEW;
END;
$note$;
ALTER FUNCTION dz23_private.note_access_change() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.note_access_change() FROM PUBLIC;

CREATE FUNCTION dz23_private.note_authenticator_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $note$
DECLARE
  v_kind text := CASE WHEN TG_OP = 'DELETE' THEN 'aplicativo_fim' ELSE 'aplicativo_volta' END;
  v_user uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END;
  v_last record;
  v_at timestamptz;
BEGIN
  -- Configuração que não chegou a ser confirmada não vale para entrar.
  IF TG_OP = 'DELETE' AND OLD.confirmed_at IS NULL THEN RETURN OLD; END IF;
  IF TG_OP = 'INSERT' AND NEW.confirmed_at IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.confirmed_at IS NULL OR OLD.confirmed_at IS NOT NULL) THEN RETURN NEW; END IF;
  SELECT e.kind, e.erased_at INTO v_last FROM dz23_private.privacy_erasures AS e
   WHERE e.kind IN ('aplicativo_fim', 'aplicativo_volta') AND e.subject_id = v_user ORDER BY e.erased_at DESC LIMIT 1;
  -- Tirar de novo, numa cópia restaurada, o que o registro já diz não é uma mudança nova.
  IF TG_OP = 'DELETE' AND v_last.kind = 'aplicativo_fim' THEN RETURN OLD; END IF;
  v_at := pg_catalog.date_trunc('milliseconds', GREATEST(pg_catalog.clock_timestamp(), v_last.erased_at + '1 millisecond'::interval));
  INSERT INTO dz23_private.privacy_erasures (kind, tenant_id, company_id, subject_id, digest, erased_at)
  VALUES (v_kind, '-', '-', v_user, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_kind || ':' || '-' || ':' || '-' || ':' || v_user::text, 'UTF8')), 'hex'), v_at);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  NEW.confirmed_at := v_at;
  RETURN NEW;
END;
$note$;
ALTER FUNCTION dz23_private.note_authenticator_change() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.note_authenticator_change() FROM PUBLIC;

CREATE TRIGGER trg_tenant_memberships_note_role BEFORE UPDATE ON public.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION dz23_private.note_access_change('papel');
CREATE TRIGGER trg_company_memberships_note_role BEFORE UPDATE ON public.company_memberships
  FOR EACH ROW EXECUTE FUNCTION dz23_private.note_access_change('papel');
-- O perfil pronto é igual em todas as empresas e só muda com uma versão do sistema.
CREATE TRIGGER trg_access_profiles_note_change BEFORE UPDATE ON public.access_profiles
  FOR EACH ROW WHEN (NOT NEW.is_system) EXECUTE FUNCTION dz23_private.note_access_change('perfil');
CREATE TRIGGER trg_user_totp_note_change BEFORE INSERT OR UPDATE OR DELETE ON public.user_totp
  FOR EACH ROW EXECUTE FUNCTION dz23_private.note_authenticator_change();

UPDATE dz23_private.privacy_erasure_origin SET access_since = pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

-- Conferência final: os quatro gatilhos ligados e nenhum papel de execução chama as funções.
DO $seg_papeis_check$
DECLARE
  runtime_role text;
  note_function text;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE t.tgenabled = 'O'
        AND t.tgfoid IN ('dz23_private.note_access_change()'::regprocedure, 'dz23_private.note_authenticator_change()'::regprocedure)) <> 4 THEN
    RAISE EXCEPTION 'DZ23_SEG_PAPEIS_TRIGGER_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH note_function IN ARRAY ARRAY['dz23_private.note_access_change()', 'dz23_private.note_authenticator_change()'] LOOP
      IF pg_catalog.has_function_privilege(runtime_role, note_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_SEG_PAPEIS_EXPOSED:%', runtime_role;
      END IF;
    END LOOP;
  END LOOP;
END
$seg_papeis_check$;

SET LOCAL search_path TO DEFAULT;
