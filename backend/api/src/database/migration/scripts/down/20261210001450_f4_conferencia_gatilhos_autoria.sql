-- Desfaz a 20261210001450_f4_conferencia_gatilhos_autoria.sql (FIX-O9, item 21). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001450_f4_conferencia_gatilhos_autoria.sql  COMMIT;
-- Depois apague a linha 20261210001450_f4_conferencia_gatilhos_autoria.sql de schema_migrations.
--
-- Volta os dois CHECK de autoria da NFCom ao texto da 20261210001400 (updated_by sem btrim). As conferências da 001450 não
-- criaram nada: não há o que desfazer nelas. Não muda dado (o CHECK antigo aceita tudo o que o novo aceita).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_o9_autoria_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_O9_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_o9_autoria_down_role$;

ALTER TABLE public.fiscal_nfcom_product_profiles DROP CONSTRAINT fiscal_nfcom_product_profiles_text_check;
ALTER TABLE public.fiscal_nfcom_product_profiles
  ADD CONSTRAINT fiscal_nfcom_product_profiles_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
    AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200));
ALTER TABLE public.fiscal_nfcom_subscribers DROP CONSTRAINT fiscal_nfcom_subscribers_text_check;
ALTER TABLE public.fiscal_nfcom_subscribers
  ADD CONSTRAINT fiscal_nfcom_subscribers_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
    AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200));

SET LOCAL search_path TO DEFAULT;
