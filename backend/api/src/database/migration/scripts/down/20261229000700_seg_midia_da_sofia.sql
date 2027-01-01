-- Reversão manual da 20261229000700 (não roda no motor). Recusa se há arquivo recebido: ninguém mais saberia de quem ele é.
-- Antes: volte o código da API para a versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_midia_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_MIDIA_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sofia_media_files) THEN
    RAISE EXCEPTION 'DZ23_SEG_MIDIA_DOWN_DATA' USING HINT = 'Há arquivo recebido pela Sofia. Corrija para a frente.';
  END IF;
END
$seg_midia_down$;

DROP TRIGGER trg_tenant_assets_forget_sofia_media ON public.tenant_assets;
DROP FUNCTION dz23_private.forget_sofia_media_origin();
DROP TABLE public.sofia_media_files;

SET LOCAL search_path TO DEFAULT;
