-- Reversão manual da 20261229000960 (não roda no motor). Recusa se há papel, perfil ou aplicativo anotado: sem isso, uma cópia restaurada devolveria o
-- papel antigo e o aplicativo trocado. Antes: volte o código da API para a versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_papeis_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_PAPEIS_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM dz23_private.privacy_erasures WHERE kind IN ('papel', 'perfil', 'aplicativo_fim', 'aplicativo_volta')) THEN
    RAISE EXCEPTION 'DZ23_SEG_PAPEIS_DOWN_DATA' USING HINT = 'Há papel, perfil ou aplicativo anotado. Corrija para a frente.';
  END IF;
END
$seg_papeis_down$;

DROP TRIGGER trg_tenant_memberships_note_role ON public.tenant_memberships;
DROP TRIGGER trg_company_memberships_note_role ON public.company_memberships;
DROP TRIGGER trg_access_profiles_note_change ON public.access_profiles;
DROP TRIGGER trg_user_totp_note_change ON public.user_totp;
DROP FUNCTION dz23_private.note_access_change();
DROP FUNCTION dz23_private.note_authenticator_change();
ALTER TABLE public.tenant_memberships DROP COLUMN access_changed_at;
ALTER TABLE public.company_memberships DROP COLUMN access_changed_at;
ALTER TABLE public.access_profiles DROP COLUMN access_changed_at;

DROP INDEX dz23_private.uq_privacy_erasures_access;
DROP INDEX dz23_private.uq_privacy_erasures_once;
ALTER TABLE dz23_private.privacy_erasures DROP CONSTRAINT privacy_erasures_kind_check;
ALTER TABLE dz23_private.privacy_erasures ADD CONSTRAINT privacy_erasures_kind_check CHECK (kind = ANY (ARRAY['registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular', 'senha', 'vinculo_fim', 'vinculo_volta']));
CREATE UNIQUE INDEX uq_privacy_erasures_once ON dz23_private.privacy_erasures USING btree (kind, subject_id) WHERE (kind <> ALL (ARRAY['senha', 'vinculo_fim', 'vinculo_volta']));
CREATE UNIQUE INDEX uq_privacy_erasures_access ON dz23_private.privacy_erasures USING btree (subject_id, erased_at, kind) WHERE (kind = ANY (ARRAY['senha', 'vinculo_fim', 'vinculo_volta']));
COMMENT ON TABLE dz23_private.privacy_erasures IS 'SEG-13: o que foi apagado, as senhas trocadas e os vínculos encerrados, para refazer depois de restaurar uma cópia de segurança. Dado pseudonimizado (só identificadores): acesso e prazo em docs/security/politica-de-retencao.md.';

SET LOCAL search_path TO DEFAULT;
