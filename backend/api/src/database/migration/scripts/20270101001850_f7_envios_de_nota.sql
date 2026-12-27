-- F7-FILA-EXTERNA, bloco b (PEND-268): a fila outside_sends passa a aceitar os eventos da nota (cancelar, corrigir, inutilizar e manifestar).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Tabela, funções e acessos são os da 001840: só a lista de tipos muda.
-- Reversão manual: scripts/down/20270101001850_f7_envios_de_nota.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7envnota$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ENVNOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.outside_sends') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_ENVNOTA_DEPENDENCY_MISSING:%', 'outside_sends';
  END IF;
END
$f7envnota$;

ALTER TABLE public.outside_sends DROP CONSTRAINT outside_sends_kind_check;
ALTER TABLE public.outside_sends ADD CONSTRAINT outside_sends_kind_check CHECK (kind = ANY (ARRAY['cobranca_gerar'::text, 'cobranca_cancelar'::text, 'cobranca_reemitir'::text, 'cobranca_consultar'::text,
  'nota_cancelar'::text, 'nota_corrigir'::text, 'nota_inutilizar'::text, 'nota_manifestar'::text]));

SET LOCAL search_path TO DEFAULT;
