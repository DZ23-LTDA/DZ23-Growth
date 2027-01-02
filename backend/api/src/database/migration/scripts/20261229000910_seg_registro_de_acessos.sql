-- PEND-345: o registro que fica fora do banco (20261229000630) também anota a troca de senha e o fim de um vínculo, para uma cópia restaurada não
-- trazer de volta a senha antiga nem quem saiu. Só o identificador e a hora: nem senha, nem resumo dela, nem nome, nem papel. Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Nenhum acesso muda aqui.
--
--   senha        a senha foi trocada ou deixou de valer; o identificador é o da pessoa, que não é de uma empresa só ('-')
--   vinculo_fim  a pessoa deixou de ter o vínculo com o cliente ou com a empresa; o identificador é o do vínculo
--   vinculo_volta  o mesmo vínculo voltou a valer: o que conta é o último dos dois
--
-- Ao contrário de um apagamento, os três podem acontecer mais de uma vez com o mesmo identificador: cada vez é uma linha, com a sua hora.
-- user_credentials.password_changed_at é a hora da última troca: é por ela que o comando sabe se a senha do banco é de antes do que o registro diz.
-- privacy_erasure_origin.access_since é desde quando o sistema anota: cópia de antes disso não prova o que mudou, e nela todas as senhas caem.
--
-- Reversão manual: scripts/down/20261229000910_seg_registro_de_acessos.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_acessos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ACESSOS_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_acessos_role$;

ALTER TABLE dz23_private.privacy_erasures DROP CONSTRAINT privacy_erasures_kind_check;
ALTER TABLE dz23_private.privacy_erasures ADD CONSTRAINT privacy_erasures_kind_check CHECK (kind = ANY (ARRAY['registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular', 'senha', 'vinculo_fim', 'vinculo_volta']));
ALTER TABLE dz23_private.privacy_erasures DROP CONSTRAINT privacy_erasures_once_key;
CREATE UNIQUE INDEX uq_privacy_erasures_once ON dz23_private.privacy_erasures USING btree (kind, subject_id) WHERE (kind <> ALL (ARRAY['senha', 'vinculo_fim', 'vinculo_volta']));
CREATE UNIQUE INDEX uq_privacy_erasures_access ON dz23_private.privacy_erasures USING btree (subject_id, erased_at, kind) WHERE (kind = ANY (ARRAY['senha', 'vinculo_fim', 'vinculo_volta']));
COMMENT ON TABLE dz23_private.privacy_erasures IS 'SEG-13: o que foi apagado, as senhas trocadas e os vínculos encerrados, para refazer depois de restaurar uma cópia de segurança. Dado pseudonimizado (só identificadores): acesso e prazo em docs/security/politica-de-retencao.md.';

ALTER TABLE dz23_private.privacy_erasure_origin ADD COLUMN access_since timestamp with time zone DEFAULT pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp()) NOT NULL;
ALTER TABLE public.user_credentials ADD COLUMN password_changed_at timestamp with time zone;
COMMENT ON COLUMN public.user_credentials.password_changed_at IS 'Hora da última troca, escrita só pelo gatilho; vazia: nenhuma desde a migração 20261229000910.';

-- O mesmo de 20261229000650; só a linha repetida passa a ser ignorada por qualquer das duas chaves.
CREATE OR REPLACE FUNCTION dz23_private.note_privacy_erasure() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $note$
DECLARE
  v_row jsonb := pg_catalog.to_jsonb(NEW);
  v_tenant text := v_row ->> 'tenant_id';
  -- A linha da Sofia sem empresa fica na empresa da transação; fora de uma, na primeira empresa do cliente: é sempre a mesma, e o comando de
  -- refazer encontra a linha por ela.
  v_company text := COALESCE(v_row ->> 'company_id', NULLIF(pg_catalog.current_setting('dz23.company_id', true), ''),
    (SELECT c.id::text FROM public.companies AS c WHERE c.tenant_id = v_row ->> 'tenant_id' ORDER BY c.created_at, c.id LIMIT 1));
  v_id text := v_row ->> 'id';
BEGIN
  INSERT INTO dz23_private.privacy_erasures (kind, tenant_id, company_id, subject_id, digest, erased_at)
  VALUES (TG_ARGV[0], v_tenant, v_company, v_id::uuid,
          pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(TG_ARGV[0] || ':' || v_tenant || ':' || v_company || ':' || v_id, 'UTF8')), 'hex'),
          COALESCE((v_row ->> 'anonymized_at')::timestamptz, (v_row ->> 'deleted_at')::timestamptz, pg_catalog.now()))
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$note$;

CREATE FUNCTION dz23_private.note_password_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $note$
DECLARE
  v_at timestamptz := NEW.password_changed_at;
BEGIN
  NEW.password_changed_at := OLD.password_changed_at;
  IF NEW.password_hash = OLD.password_hash AND NOT (OLD.status = 'active' AND NEW.status <> 'active') THEN
    RETURN NEW;
  END IF;
  -- Refazer, numa cópia restaurada, a troca que o registro já conhece: fica a hora dela, sem linha nova.
  IF NEW.password_hash = OLD.password_hash AND v_at IS DISTINCT FROM OLD.password_changed_at
     AND EXISTS (SELECT 1 FROM dz23_private.privacy_erasures AS e WHERE e.kind = 'senha' AND e.subject_id = NEW.user_id AND e.erased_at = v_at) THEN
    NEW.password_changed_at := v_at;
    RETURN NEW;
  END IF;
  -- A hora de cada pessoa só anda para a frente, mesmo que o relógio do servidor novo esteja atrás. Milissegundos: é o que o arquivo de fora guarda.
  v_at := pg_catalog.date_trunc('milliseconds', GREATEST(pg_catalog.clock_timestamp(),
    (SELECT pg_catalog.max(e.erased_at) + '1 millisecond'::interval FROM dz23_private.privacy_erasures AS e WHERE e.kind = 'senha' AND e.subject_id = NEW.user_id)));
  INSERT INTO dz23_private.privacy_erasures (kind, tenant_id, company_id, subject_id, digest, erased_at)
  VALUES ('senha', '-', '-', NEW.user_id, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('senha' || ':' || '-' || ':' || '-' || ':' || NEW.user_id::text, 'UTF8')), 'hex'), v_at);
  NEW.password_changed_at := v_at;
  RETURN NEW;
END;
$note$;
ALTER FUNCTION dz23_private.note_password_change() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.note_password_change() FROM PUBLIC;

CREATE FUNCTION dz23_private.note_membership_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $note$
DECLARE
  v_kind text := CASE WHEN NEW.status IN ('active', 'invited') THEN 'vinculo_volta' ELSE 'vinculo_fim' END;
  -- O vínculo com o cliente inteiro não é de uma empresa.
  v_company text := COALESCE(pg_catalog.to_jsonb(NEW) ->> 'company_id', '-');
  v_last record;
BEGIN
  IF (OLD.status IN ('active', 'invited')) = (NEW.status IN ('active', 'invited')) THEN
    RETURN NULL;
  END IF;
  SELECT e.kind, e.erased_at INTO v_last FROM dz23_private.privacy_erasures AS e
   WHERE e.kind IN ('vinculo_fim', 'vinculo_volta') AND e.subject_id = NEW.id ORDER BY e.erased_at DESC LIMIT 1;
  -- Refazer, numa cópia restaurada, o que o registro já diz não é uma mudança nova.
  IF v_last.kind = v_kind THEN
    RETURN NULL;
  END IF;
  INSERT INTO dz23_private.privacy_erasures (kind, tenant_id, company_id, subject_id, digest, erased_at)
  VALUES (v_kind, NEW.tenant_id, v_company, NEW.id, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_kind || ':' || NEW.tenant_id || ':' || v_company || ':' || NEW.id::text, 'UTF8')), 'hex'),
          pg_catalog.date_trunc('milliseconds', GREATEST(pg_catalog.clock_timestamp(), v_last.erased_at + '1 millisecond'::interval)));
  RETURN NULL;
END;
$note$;
ALTER FUNCTION dz23_private.note_membership_change() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.note_membership_change() FROM PUBLIC;

CREATE TRIGGER trg_user_credentials_note_change BEFORE UPDATE ON public.user_credentials
  FOR EACH ROW EXECUTE FUNCTION dz23_private.note_password_change();
CREATE TRIGGER trg_tenant_memberships_note_change AFTER UPDATE OF status ON public.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION dz23_private.note_membership_change();
CREATE TRIGGER trg_company_memberships_note_change AFTER UPDATE OF status ON public.company_memberships
  FOR EACH ROW EXECUTE FUNCTION dz23_private.note_membership_change();

-- Conferência final: os três gatilhos ligados e nenhum papel de execução chama as funções.
DO $seg_acessos_check$
DECLARE
  runtime_role text;
  note_function text;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE t.tgenabled = 'O'
        AND t.tgfoid IN ('dz23_private.note_password_change()'::regprocedure, 'dz23_private.note_membership_change()'::regprocedure)) <> 3 THEN
    RAISE EXCEPTION 'DZ23_SEG_ACESSOS_TRIGGER_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH note_function IN ARRAY ARRAY['dz23_private.note_password_change()', 'dz23_private.note_membership_change()', 'dz23_private.note_privacy_erasure()'] LOOP
      IF pg_catalog.has_function_privilege(runtime_role, note_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_SEG_ACESSOS_EXPOSED:%', runtime_role;
      END IF;
    END LOOP;
  END LOOP;
END
$seg_acessos_check$;

SET LOCAL search_path TO DEFAULT;
