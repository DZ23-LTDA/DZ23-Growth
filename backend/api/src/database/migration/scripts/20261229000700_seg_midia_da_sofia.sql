-- SEG-13: cada arquivo que um cliente manda à Sofia passa a ter dono no banco. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Nenhum dado existente muda.
--
-- O arquivo em si é uma linha de public.tenant_assets (empresa, tamanho, situação), como os outros. public.sofia_media_files diz de qual mensagem
-- e de qual contato ele é e até quando pode ficar: é por ela que o apagamento da mensagem, da conversa ou a pedido do titular o encontra. A
-- linha nasce antes do arquivo e some quando ele é apagado, junto com o contato.
--
-- Reversão manual: scripts/down/20261229000700_seg_midia_da_sofia.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_midia_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_MIDIA_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_midia_role$;

CREATE TABLE public.sofia_media_files (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    provider text NOT NULL,
    message_id text NOT NULL,
    contact_wa_id text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    keep_until timestamp with time zone NOT NULL,
    CONSTRAINT sofia_media_files_pkey PRIMARY KEY (id),
    CONSTRAINT sofia_media_files_message_key UNIQUE (tenant_id, company_id, provider, message_id),
    CONSTRAINT sofia_media_files_asset_fkey FOREIGN KEY (tenant_id, company_id, id) REFERENCES public.tenant_assets(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT sofia_media_files_origin_check CHECK (pg_catalog.char_length(provider) BETWEEN 1 AND 60 AND pg_catalog.char_length(message_id) BETWEEN 1 AND 500
      AND pg_catalog.char_length(contact_wa_id) BETWEEN 1 AND 300),
    CONSTRAINT sofia_media_files_keep_check CHECK (keep_until > created_at)
);
COMMENT ON TABLE public.sofia_media_files IS 'SEG-13: de qual mensagem e contato é o arquivo recebido pela Sofia (id = tenant_assets.id); some com o arquivo.';
CREATE INDEX sofia_media_files_message_idx ON public.sofia_media_files USING btree (tenant_id, company_id, message_id);
CREATE INDEX sofia_media_files_keep_idx ON public.sofia_media_files USING btree (tenant_id, company_id, keep_until);

ALTER TABLE public.sofia_media_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_media_files FORCE ROW LEVEL SECURITY;
CREATE POLICY sofia_media_files_app_select ON public.sofia_media_files FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sofia_media_files_app_insert ON public.sofia_media_files FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sofia_media_files_app_update ON public.sofia_media_files FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sofia_media_files_migrator ON public.sofia_media_files TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.sofia_media_files FROM PUBLIC;
REVOKE ALL ON TABLE public.sofia_media_files FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sofia_media_files TO dz23_app;
-- Só o endereço muda, quando o número muda de dono.
GRANT UPDATE (contact_wa_id) ON TABLE public.sofia_media_files TO dz23_app;

CREATE FUNCTION dz23_private.forget_sofia_media_origin() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $forget$
BEGIN
  DELETE FROM public.sofia_media_files AS media WHERE media.tenant_id = NEW.tenant_id AND media.company_id = NEW.company_id AND media.id = NEW.id;
  RETURN NULL;
END;
$forget$;
ALTER FUNCTION dz23_private.forget_sofia_media_origin() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.forget_sofia_media_origin() FROM PUBLIC;
CREATE TRIGGER trg_tenant_assets_forget_sofia_media AFTER UPDATE OF status ON public.tenant_assets
  FOR EACH ROW WHEN (NEW.status = 'deleted') EXECUTE FUNCTION dz23_private.forget_sofia_media_origin();

-- Conferência final: isolamento por empresa ligado, e só a API com acesso.
DO $seg_midia_check$
BEGIN
  IF NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.sofia_media_files'::regclass) THEN
    RAISE EXCEPTION 'DZ23_SEG_MIDIA_RLS_MISSING';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.sofia_media_files', 'DELETE')
     OR pg_catalog.has_table_privilege('dz23_scheduler', 'public.sofia_media_files', 'SELECT')
     OR pg_catalog.has_table_privilege('dz23_rotation_verifier', 'public.sofia_media_files', 'SELECT')
     OR pg_catalog.has_table_privilege('dz23_omnichannel_worker', 'public.sofia_media_files', 'SELECT')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.forget_sofia_media_origin()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_SEG_MIDIA_EXPOSED';
  END IF;
END
$seg_midia_check$;

SET LOCAL search_path TO DEFAULT;
