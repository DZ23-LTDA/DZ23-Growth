-- Desfaz a 20261210000625_f4_declaracao_de_conteudo.sql (F4-M4). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000625_f4_declaracao_de_conteudo.sql  COMMIT;
-- Depois apague a linha 20261210000625_f4_declaracao_de_conteudo.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/dce, plugins/fiscal-dce.ts e o fragmento route-inventory/f4-dce.ts).
--
-- RECUSA (DZ23_F4_DCE_DOWN_HAS_ROWS) enquanto houver declaração gravada: ela é a prova do que foi declarado em cada DC-e
-- (e a up não a refaz). RECUSA também (DZ23_F4_DCE_DOWN_HAS_DOCUMENTS) enquanto existir documento fiscal v2 de origem
-- 'declaracao_conteudo': apagar a declaração deixaria a nota sem origem. Exporte e trate antes.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m4_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4m4_down_role$;

-- O migrador tem as políticas *_migrator (USING true): a contagem vê todas as empresas.
DO $f4m4_down_data$
DECLARE
  v_rows bigint;
  v_documents bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fiscal_content_declarations;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há declaração de conteúdo gravada; o down apagaria a prova do que foi declarado. Exporte e trate antes.';
  END IF;
  SELECT pg_catalog.count(*) INTO v_documents FROM public.fiscal_documents WHERE origin_kind = 'declaracao_conteudo';
  IF v_documents > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_DCE_DOWN_HAS_DOCUMENTS:%', v_documents
      USING HINT = 'Há documento fiscal v2 com origem em declaração de conteúdo; o down o deixaria sem origem.';
  END IF;
END
$f4m4_down_data$;

-- DROP TABLE leva junto gatilhos, políticas e índices; depois as funções.
DROP TABLE public.fiscal_content_declaration_items;
DROP TABLE public.fiscal_content_declarations;
DROP FUNCTION dz23_private.f4_dce_totals_check();
DROP FUNCTION dz23_private.f4_dce_guard();

SET LOCAL search_path TO DEFAULT;
