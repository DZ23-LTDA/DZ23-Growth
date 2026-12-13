-- Desfaz a 20261210000660_f4_carta_de_correcao.sql (F4-E2). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000660_f4_carta_de_correcao.sql  COMMIT;
-- Depois apague a linha 20261210000660_f4_carta_de_correcao.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/events/correction-letter*, plugins/fiscal-correction-letter.ts e o fragmento
-- route-inventory/f4-carta-correcao.ts).
--
-- RECUSA (DZ23_F4_CCE_DOWN_HAS_ROWS) enquanto houver carta gravada: ela é a prova do que foi enviado ao emissor (o texto e a
-- chave de idempotência não estão em outro lugar; a linha do tempo só tem o protocolo). Exporte e trate antes.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4e2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4e2_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4e2_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fiscal_correction_letters;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_CCE_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há carta de correção gravada; o down apagaria o texto e a chave do que foi enviado ao emissor. Exporte e trate antes.';
  END IF;
END
$f4e2_down_data$;

-- DROP TABLE leva junto gatilhos, políticas e índices; depois a função.
DROP TABLE public.fiscal_correction_letters;
DROP FUNCTION dz23_private.f4_correction_letter_guard();

SET LOCAL search_path TO DEFAULT;
