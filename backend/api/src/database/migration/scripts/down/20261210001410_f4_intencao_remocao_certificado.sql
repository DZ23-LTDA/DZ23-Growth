-- Desfaz a 20261210001410_f4_intencao_remocao_certificado.sql (F4-FIX-O8, item 7). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001410_f4_intencao_remocao_certificado.sql  COMMIT;
-- Depois apague a linha 20261210001410_f4_intencao_remocao_certificado.sql de schema_migrations e volte o código
-- (fiscal/certificates: findRemovalIntent/insertRemovalIntent, estado removal_pending e a guarda da emissão).
--
-- RECUSA (DZ23_F4_INTENCAO_REMOCAO_DOWN_HAS_ROWS) enquanto houver QUALQUER intenção gravada: ela é a prova de que a remoção
-- foi pedida (e de que o emissor pode já ter apagado o arquivo); o down apagaria esse histórico e voltaria a liberar a
-- emissão com um certificado que talvez não exista mais no emissor. A tabela da conclusão (fiscal_certificate_removals) não
-- é tocada.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_intencao_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_intencao_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4_intencao_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fiscal_certificate_removal_intents;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_INTENCAO_REMOCAO_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há intenção de remover certificado gravada; o down apagaria o histórico. Nada foi desfeito.';
  END IF;
END
$f4_intencao_down_data$;

DROP TABLE public.fiscal_certificate_removal_intents;
DROP FUNCTION dz23_private.f4_certificate_removal_intent_stamp();

SET LOCAL search_path TO DEFAULT;
