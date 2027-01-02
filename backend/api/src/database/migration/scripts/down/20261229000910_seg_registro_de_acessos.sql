-- Reversão manual da 20261229000910 (não roda no motor). Recusa se há troca de senha ou vínculo anotado: sem isso, uma cópia restaurada traria de
-- volta a senha antiga e quem saiu. Antes: volte o código da API para a versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_acessos_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ACESSOS_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM dz23_private.privacy_erasures WHERE kind IN ('senha', 'vinculo_fim', 'vinculo_volta')) THEN
    RAISE EXCEPTION 'DZ23_SEG_ACESSOS_DOWN_DATA' USING HINT = 'Há troca de senha ou vínculo anotado. Corrija para a frente.';
  END IF;
END
$seg_acessos_down$;

DROP TRIGGER trg_user_credentials_note_change ON public.user_credentials;
DROP TRIGGER trg_tenant_memberships_note_change ON public.tenant_memberships;
DROP TRIGGER trg_company_memberships_note_change ON public.company_memberships;
DROP FUNCTION dz23_private.note_password_change();
DROP FUNCTION dz23_private.note_membership_change();
ALTER TABLE public.user_credentials DROP COLUMN password_changed_at;
ALTER TABLE dz23_private.privacy_erasure_origin DROP COLUMN access_since;

DROP INDEX dz23_private.uq_privacy_erasures_access;
DROP INDEX dz23_private.uq_privacy_erasures_once;
ALTER TABLE dz23_private.privacy_erasures ADD CONSTRAINT privacy_erasures_once_key UNIQUE (kind, subject_id);
ALTER TABLE dz23_private.privacy_erasures DROP CONSTRAINT privacy_erasures_kind_check;
ALTER TABLE dz23_private.privacy_erasures ADD CONSTRAINT privacy_erasures_kind_check CHECK (kind = ANY (ARRAY['registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular']));
COMMENT ON TABLE dz23_private.privacy_erasures IS 'SEG-13: o que foi apagado, para refazer depois de restaurar uma cópia de segurança. Dado pseudonimizado (só identificadores): acesso e prazo em docs/security/politica-de-retencao.md.';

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
  ON CONFLICT (kind, subject_id) DO NOTHING;
  RETURN NULL;
END;
$note$;

SET LOCAL search_path TO DEFAULT;
