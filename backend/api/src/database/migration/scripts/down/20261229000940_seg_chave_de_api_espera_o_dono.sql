-- Reversão manual da 20261229000940 (não roda no motor). Tira a marca da chave que espera o dono; chaves, segredos e auditoria ficam como estão.
-- Recusa se alguma chave ainda espera: sem a marca, qualquer administrador a religaria. Antes: volte o código da API para a versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_chave_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_CHAVE_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.developer_api_keys AS k WHERE k.recovery_suspended_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_SEG_CHAVE_DOWN_DATA' USING HINT = 'Há chave suspensa à espera do dono. Peça a decisão dele ou corrija para a frente.';
  END IF;
END
$seg_chave_down$;

ALTER TABLE public.developer_api_keys DROP CONSTRAINT developer_api_keys_recovery_check;
ALTER TABLE public.developer_api_keys DROP COLUMN recovery_suspended_at;

SET LOCAL search_path TO DEFAULT;
