-- Migração para a frente, na transação do motor. Não altera dado.
--
-- public.pos_sale_items.kit_components: a composição do kit na hora da venda do caixa, [{"productId", "factor4"}], em décimos de milésimo.
--   Sem ela, a margem de um mês passado mudaria quando alguém mudasse o kit. Nula no que não é kit e na venda anterior a esta migração:
--   nessa, os relatórios usam a composição de hoje e dizem que a margem é aproximada.
-- public.sales_document_events.kept_lines: no evento de estoque completado depois da venda, o que a pessoa escolheu não mexer,
--   '<linha da venda>:<produto>'. Nas outras vendas a composição já está nas saídas gravadas.
-- Mesmas tabelas, mesmas políticas e mesmos privilégios. Colunas nulas e sem valor padrão: não reescrevem as tabelas, e a versão anterior da
-- API continua gravando sem elas.
--
-- Reversão manual: scripts/down/20261228000360_r27_composicao_do_kit_na_venda.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27_kit_na_venda_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_KIT_NA_VENDA_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$r27_kit_na_venda_role$;

ALTER TABLE public.pos_sale_items ADD COLUMN kit_components jsonb,
  ADD CONSTRAINT pos_sale_items_kit_components_check CHECK (kit_components IS NULL OR pg_catalog.jsonb_typeof(kit_components) = 'array');
ALTER TABLE public.sales_document_events ADD COLUMN kept_lines text[];
COMMENT ON COLUMN public.pos_sale_items.kit_components IS 'R27 (PEND-330): composição do kit na hora da venda, [{productId, factor4}]; nula no que não é kit e na venda anterior à coluna.';
COMMENT ON COLUMN public.sales_document_events.kept_lines IS 'R27 (PEND-330): o que a pessoa escolheu não mexer ao completar o estoque, <linha da venda>:<produto>.';

SET LOCAL search_path TO DEFAULT;
