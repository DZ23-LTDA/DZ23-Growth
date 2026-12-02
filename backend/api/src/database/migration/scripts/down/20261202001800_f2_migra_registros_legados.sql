-- Desfaz a 20261202001800_f2_migra_registros_legados.sql (F2-E3). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202001800_f2_migra_registros_legados.sql  COMMIT;
-- Depois apague a linha 20261202001800_f2_migra_registros_legados.sql de schema_migrations.
--
-- Apaga SÓ o que a migração copiou (legacy_source = 'workspace') ou criou sozinha (categorias, funil
-- padrão e etapas com created_by = 'system:migracao-f2-e3') e tira a marca data.__migratedTo dos
-- registros antigos — que nunca foram apagados e voltam a ser a fonte. Linha criada pelo app nunca
-- sai daqui.
--
-- Recusa (DZ23_F2_MIGRA_LEGADOS_DOWN_EM_USO) e nada muda se o que foi migrado já está em uso no
-- domínio novo: orçamento migrado com histórico de estado, parcela, conversão ou oportunidade
-- ligada; oportunidade migrada com histórico de etapa (só-inserção, não sai); contrato migrado com
-- item, cobrança ou reajuste; pessoa, item ou vendedor migrado referenciado por linha que não veio
-- da migração. Qualquer outra referência que escape da conferência derruba o DELETE pela FK e a
-- transação inteira volta.
--
-- A numeração (document_sequences) não volta: só avança, para nunca repetir número já emitido.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_migra_legados_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_document_events ev JOIN public.sales_documents d ON d.id = ev.document_id AND d.tenant_id = ev.tenant_id AND d.company_id = ev.company_id
              WHERE d.legacy_source = 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_document_installments i JOIN public.sales_documents d ON d.id = i.document_id AND d.tenant_id = i.tenant_id AND d.company_id = i.company_id
              WHERE d.legacy_source = 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_documents s JOIN public.sales_documents d ON d.id = s.source_document_id AND d.tenant_id = s.tenant_id AND d.company_id = s.company_id
              WHERE d.legacy_source = 'workspace')
     OR EXISTS (SELECT 1 FROM public.crm_stage_history h JOIN public.crm_opportunities o ON o.id = h.opportunity_id AND o.tenant_id = h.tenant_id AND o.company_id = h.company_id
              WHERE o.legacy_source = 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_documents s JOIN public.crm_opportunities o ON o.id = s.opportunity_id AND o.tenant_id = s.tenant_id AND o.company_id = s.company_id
              WHERE o.legacy_source = 'workspace' AND s.legacy_source IS DISTINCT FROM 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_contract_items i JOIN public.sales_contracts c ON c.id = i.contract_id AND c.tenant_id = i.tenant_id AND c.company_id = i.company_id
              WHERE c.legacy_source = 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_contract_billings b JOIN public.sales_contracts c ON c.id = b.contract_id AND c.tenant_id = b.tenant_id AND c.company_id = b.company_id
              WHERE c.legacy_source = 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_contract_adjustments a JOIN public.sales_contracts c ON c.id = a.contract_id AND c.tenant_id = a.tenant_id AND c.company_id = a.company_id
              WHERE c.legacy_source = 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_documents s JOIN public.parties p ON p.id = s.party_id AND p.tenant_id = s.tenant_id AND p.company_id = s.company_id
              WHERE p.legacy_source = 'workspace' AND s.legacy_source IS DISTINCT FROM 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_contracts s JOIN public.parties p ON p.id = s.party_id AND p.tenant_id = s.tenant_id AND p.company_id = s.company_id
              WHERE p.legacy_source = 'workspace' AND s.legacy_source IS DISTINCT FROM 'workspace')
     OR EXISTS (SELECT 1 FROM public.crm_opportunities s JOIN public.parties p ON p.id = s.party_id AND p.tenant_id = s.tenant_id AND p.company_id = s.company_id
              WHERE p.legacy_source = 'workspace' AND s.legacy_source IS DISTINCT FROM 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_document_items s JOIN public.catalog_items i ON i.id = s.item_id AND i.tenant_id = s.tenant_id AND i.company_id = s.company_id
                  JOIN public.sales_documents d ON d.id = s.document_id AND d.tenant_id = s.tenant_id AND d.company_id = s.company_id
              WHERE i.legacy_source = 'workspace' AND d.legacy_source IS DISTINCT FROM 'workspace')
     OR EXISTS (SELECT 1 FROM public.sales_documents s JOIN public.salespeople p ON p.id = s.salesperson_id AND p.tenant_id = s.tenant_id AND p.company_id = s.company_id
              WHERE p.legacy_source = 'workspace' AND s.legacy_source IS DISTINCT FROM 'workspace')
     OR EXISTS (SELECT 1 FROM public.catalog_kit_components k JOIN public.catalog_items i ON i.id = k.component_item_id AND i.tenant_id = k.tenant_id AND i.company_id = k.company_id
                  JOIN public.catalog_items kit ON kit.id = k.kit_item_id AND kit.tenant_id = k.tenant_id AND kit.company_id = k.company_id
              WHERE i.legacy_source = 'workspace' AND kit.legacy_source IS DISTINCT FROM 'workspace')
     OR EXISTS (SELECT 1 FROM public.price_list_items l JOIN public.catalog_items i ON i.id = l.item_id AND i.tenant_id = l.tenant_id AND i.company_id = l.company_id
              WHERE i.legacy_source = 'workspace')
     OR EXISTS (SELECT 1 FROM public.commission_rules r JOIN public.catalog_items i ON i.id = r.item_id AND i.tenant_id = r.tenant_id AND i.company_id = r.company_id
              WHERE i.legacy_source = 'workspace' AND r.legacy_source IS DISTINCT FROM 'workspace') THEN
    RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_DOWN_EM_USO'
      USING HINT = 'O que foi migrado já é usado no domínio novo; desfazer apagaria histórico, venda ou contrato do usuário.';
  END IF;
END
$f2_migra_legados_down$;

-- A conferência de totais da C2 fica adiada enquanto linhas e documentos saem (no meio do caminho o
-- documento ainda existe sem linhas) e dispara depois que os dois saíram (documento ausente: passa).
SET CONSTRAINTS public.trg_sales_documents_reconcile, public.trg_sales_document_items_reconcile, public.trg_sales_document_installments_reconcile DEFERRED;

-- Linhas de orçamento migrado: a guarda da C2 recusa mexer em documento travado (convertido,
-- expirado, recusado) até para o dono; desligada só durante este DELETE.
ALTER TABLE public.sales_document_items DISABLE TRIGGER trg_sales_document_items_guard;
DELETE FROM public.sales_document_items i
 WHERE EXISTS (SELECT 1 FROM public.sales_documents d
                WHERE d.id = i.document_id AND d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.legacy_source = 'workspace');
DELETE FROM public.crm_opportunities o WHERE o.legacy_source = 'workspace';
DELETE FROM public.sales_documents d WHERE d.legacy_source = 'workspace';
-- Com evento adiado pendente o ALTER TABLE é recusado (55006): dispara agora.
SET CONSTRAINTS public.trg_sales_documents_reconcile, public.trg_sales_document_items_reconcile, public.trg_sales_document_installments_reconcile IMMEDIATE;
ALTER TABLE public.sales_document_items ENABLE TRIGGER trg_sales_document_items_guard;
SET CONSTRAINTS public.trg_sales_documents_reconcile, public.trg_sales_document_items_reconcile, public.trg_sales_document_installments_reconcile DEFERRED;

DELETE FROM public.sales_contracts c WHERE c.legacy_source = 'workspace';
DELETE FROM public.commission_rules c WHERE c.legacy_source = 'workspace';
DELETE FROM public.salespeople s WHERE s.legacy_source = 'workspace';
-- Componentes dos kits migrados saem antes (a FK do componente é conferida no fim do comando, antes
-- da cascata do kit); variações saem junto com o item (ON DELETE CASCADE da B2).
DELETE FROM public.catalog_kit_components k
 WHERE EXISTS (SELECT 1 FROM public.catalog_items i
                WHERE i.id = k.kit_item_id AND i.tenant_id = k.tenant_id AND i.company_id = k.company_id AND i.legacy_source = 'workspace');
DELETE FROM public.catalog_items i WHERE i.legacy_source = 'workspace';
DELETE FROM public.catalog_categories c
 WHERE c.created_by = 'system:migracao-f2-e3'
   AND NOT EXISTS (SELECT 1 FROM public.catalog_items i WHERE i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.category_id = c.id)
   AND NOT EXISTS (SELECT 1 FROM public.catalog_categories k WHERE k.tenant_id = c.tenant_id AND k.company_id = c.company_id AND k.parent_id = c.id)
   AND NOT EXISTS (SELECT 1 FROM public.commission_rules r WHERE r.tenant_id = c.tenant_id AND r.company_id = c.company_id AND r.category_id = c.id);
-- Funil padrão criado pela migração, só se nenhuma oportunidade ficou nele.
DELETE FROM public.crm_stages s
 WHERE s.created_by = 'system:migracao-f2-e3'
   AND NOT EXISTS (SELECT 1 FROM public.crm_opportunities o WHERE o.tenant_id = s.tenant_id AND o.company_id = s.company_id AND o.pipeline_id = s.pipeline_id);
DELETE FROM public.crm_pipelines p
 WHERE p.created_by = 'system:migracao-f2-e3'
   AND NOT EXISTS (SELECT 1 FROM public.crm_stages s WHERE s.tenant_id = p.tenant_id AND s.company_id = p.company_id AND s.pipeline_id = p.id);
-- Endereços e contatos saem junto com a pessoa (ON DELETE CASCADE da B1).
DELETE FROM public.parties p WHERE p.legacy_source = 'workspace';

-- A marca sai do registro antigo sem virar evento na linha do tempo.
ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
UPDATE public.workspace_records w
   SET data = w.data - '__migratedTo'
 WHERE w.resource IN ('contacts', 'products', 'pos-commission-rules', 'deals', 'pos-quotes', 'contracts') AND w.data ? '__migratedTo';
-- O UPDATE nos produtos enfileira o gatilho adiado de estoque (o estoque não muda): dispara antes do ALTER.
SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;
SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;

DROP FUNCTION dz23_private.f2_sync_legacy_records(text, text);
DROP FUNCTION dz23_private.f2_e3_sync_contracts(text, text);
DROP FUNCTION dz23_private.f2_e3_sync_quotes(text, text);
DROP FUNCTION dz23_private.f2_e3_sync_deals(text, text);
DROP FUNCTION dz23_private.f2_e3_sync_commission_rules(text, text);
DROP FUNCTION dz23_private.f2_e3_sync_products(text, text);
DROP FUNCTION dz23_private.f2_e3_sync_contacts(text, text);
DROP FUNCTION dz23_private.f2_e3_category(text, text, text);
DROP FUNCTION dz23_private.f2_e3_bump_sequence(text, text, text);
DROP FUNCTION dz23_private.f2_e3_next_number(text, text, text);
DROP FUNCTION dz23_private.f2_e3_mark(text, text, text, uuid, text);
DROP FUNCTION dz23_private.f2_e3_cnpj(text);
DROP FUNCTION dz23_private.f2_e3_cpf(text);
DROP FUNCTION dz23_private.f2_e3_crm_id(text, text, text, text);
DROP FUNCTION dz23_private.f2_e3_seed_uuid(text);
DROP FUNCTION dz23_private.f2_e3_uuid(text);
DROP FUNCTION dz23_private.f2_e3_date(jsonb);
DROP FUNCTION dz23_private.f2_e3_money(jsonb);
DROP FUNCTION dz23_private.f2_e3_decimal(jsonb);
DROP FUNCTION dz23_private.f2_e3_text(jsonb, integer);

SET LOCAL search_path TO DEFAULT;
