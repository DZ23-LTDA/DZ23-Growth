-- Desfaz a 20261202000400_f2_pessoas.sql (F2-B1). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202000400_f2_pessoas.sql  COMMIT;
-- Depois apague a linha 20261202000400_f2_pessoas.sql de schema_migrations.
--
-- Só desfaz com as tabelas VAZIAS (inclusive cadastros excluídos logicamente ou anonimizados): com
-- qualquer pessoa gravada, recusa (DZ23_PARTIES_NOT_EMPTY) e nada muda — apagar levaria cadastro de
-- cliente/fornecedor e o mínimo legal guardado. Filhos saem antes da pessoa; DROP TABLE leva junto
-- políticas, índices e gatilhos; as funções saem depois.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_pessoas_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_PESSOAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.parties) OR EXISTS (SELECT 1 FROM public.party_addresses) OR EXISTS (SELECT 1 FROM public.party_contacts) THEN
    RAISE EXCEPTION 'DZ23_PARTIES_NOT_EMPTY'
      USING HINT = 'Há cadastros de pessoas; desfazer apagaria clientes, fornecedores e o mínimo legal guardado.';
  END IF;
END
$f2_pessoas_down$;

DROP TABLE public.party_contacts;
DROP TABLE public.party_addresses;
DROP TABLE public.parties;
DROP FUNCTION dz23_private.set_party_search_text();
DROP FUNCTION dz23_private.party_row_guard();
DROP FUNCTION dz23_private.party_search_text(text, text, text, text, text, text, text);

SET LOCAL search_path TO DEFAULT;
