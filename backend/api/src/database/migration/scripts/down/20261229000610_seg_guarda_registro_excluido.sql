-- Reversão manual da 20261229000610 (não roda no motor). Tira só a classe 21 da matriz de guarda; nenhum registro da empresa muda.
-- Antes: volte o código da API para a versão anterior, que não tem a classe.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_excluido_down$
DECLARE
  v_removed integer;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_REGISTRO_EXCLUIDO_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  ALTER TABLE public.privacy_retention_policies DISABLE TRIGGER trg_privacy_retention_policies_append_only;
  DELETE FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'registro_excluido';
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  ALTER TABLE public.privacy_retention_policies ENABLE TRIGGER trg_privacy_retention_policies_append_only;
  IF v_removed <> 1 THEN
    RAISE EXCEPTION 'DZ23_SEG_REGISTRO_EXCLUIDO_DOWN_CHECK' USING HINT = 'A classe 21 não está como a 20261229000610 deixou; reverta antes a migração mais nova.';
  END IF;
END
$seg_excluido_down$;

SET LOCAL search_path TO DEFAULT;
