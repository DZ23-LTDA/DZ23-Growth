-- Reversão manual da 20261229000680 (não roda no motor). Recusa se há troca registrada: ela deixaria de poder ser desfeita.
-- Antes: volte o código da API para a versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_troca_de_numero_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_TROCA_DE_NUMERO_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inbox_number_changes) THEN
    RAISE EXCEPTION 'DZ23_SEG_TROCA_DE_NUMERO_DOWN_DATA' USING HINT = 'Há troca de número registrada. Corrija para a frente.';
  END IF;
END
$seg_troca_de_numero_down$;

DROP TABLE public.inbox_number_changes;

SET LOCAL search_path TO DEFAULT;
