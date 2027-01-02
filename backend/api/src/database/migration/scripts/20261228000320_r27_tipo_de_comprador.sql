-- R27-B6 (P9, R-R27-B6-02): o cadastro diz se o cliente é órgão público e de qual ente. Vazio = ninguém respondeu: nada muda para quem já está
-- cadastrado, e a pergunta só aparece quando o nome lembra órgão público. Só pessoa jurídica tem o campo.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só acrescenta a coluna.
-- Reversão manual: scripts/down/20261228000320_r27_tipo_de_comprador.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27p9_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_TIPO_DE_COMPRADOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL THEN
    RAISE EXCEPTION 'DZ23_R27_TIPO_DE_COMPRADOR_DEPENDENCY_MISSING';
  END IF;
END
$r27p9_role$;

ALTER TABLE public.parties
    ADD COLUMN buyer_type text,
    ADD CONSTRAINT parties_buyer_type_check CHECK ((buyer_type IS NULL) OR ((kind = 'pj'::text) AND (buyer_type = ANY (ARRAY['particular'::text,
      'uniao'::text, 'estado'::text, 'distrito_federal'::text, 'municipio'::text, 'consorcio_publico'::text, 'comite_gestor'::text]))));
COMMENT ON COLUMN public.parties.buyer_type IS 'R27 (P9): particular ou o ente público a que o cliente pertence; vazio = não respondido.';

DO $r27p9_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'parties_buyer_type_check' AND convalidated
                   AND conrelid = 'public.parties'::pg_catalog.regclass)
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.parties', 'buyer_type', 'SELECT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.parties', 'buyer_type', 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.parties', 'buyer_type', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_R27_TIPO_DE_COMPRADOR_CHECK';
  END IF;
END
$r27p9_check$;

SET LOCAL search_path TO DEFAULT;
