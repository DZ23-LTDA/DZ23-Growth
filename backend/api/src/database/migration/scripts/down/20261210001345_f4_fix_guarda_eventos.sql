-- Desfaz a 20261210001345_f4_fix_guarda_eventos.sql (F4-FIX-O7, item 1). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001345_f4_fix_guarda_eventos.sql  COMMIT;
-- Depois apague a linha 20261210001345_f4_fix_guarda_eventos.sql de schema_migrations e volte o código (eventos e arquivo).
--
-- RECUSA (DZ23_F4_FIX_GUARDA_EVENTOS_DOWN_HAS_ROWS) enquanto algum evento tiver o número do emissor gravado: a linha do
-- tempo é só-inserção e sem ele a rotina do arquivo fiscal não sabe qual XML de evento baixar.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_fix_guarda_eventos_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_GUARDA_EVENTOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_fix_guarda_eventos_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4_fix_guarda_eventos_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_document_events WHERE provider_sequence IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_GUARDA_EVENTOS_DOWN_HAS_ROWS'
      USING HINT = 'Há evento com o número do emissor gravado. Não desfaça esta migração.';
  END IF;
END
$f4_fix_guarda_eventos_down_data$;

ALTER TABLE public.fiscal_document_events
  DROP CONSTRAINT fiscal_document_events_provider_sequence_check;

ALTER TABLE public.fiscal_document_events
  DROP COLUMN provider_sequence;

SET LOCAL search_path TO DEFAULT;
