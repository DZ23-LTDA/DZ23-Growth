-- F5-D3 (ADR-0008 §2.3, §2.6 e §8; plano da F5, tarefa D3): venda do PDV v2 — impressão digital da venda, terminal na venda e
-- os campos de linha que a venda v2 (e a offline da D6) grava. Só acrescenta colunas e restrições; nada é apagado.
--
-- 1. public.pos_finalize_idempotency.fingerprint (text, SHA-256 em hexadecimal minúsculo, nulo nas linhas de antes): a mesma chave
--    com o mesmo conteúdo devolve a venda gravada; com outro conteúdo, 409 POS_IDEMPOTENCY_CONFLICT. SEM índice único novo: os de
--    chave por unidade e por empresa sem unidade já existem (uq_pos_finalize_idempotency_scope_key_unit/_legacy) e a chave
--    derivada `pos-v2:<deviceId>:<clientSaleId>` é única no escopo da venda (ADR-0008 §2.6).
-- 2. public.pos_sales.terminal_id (uuid, FK composta para public.pos_terminals): o terminal em que a venda aconteceu. Backfill: o
--    terminal do turno da venda (`pos_cash_registers.terminal_id`, preenchido pela 20261213000300). O turno continua sendo
--    `pos_sales.register_id` (COMMENT "turno").
-- 3. public.pos_sale_items: price_divergence_cents (bigint, nulo = sem divergência; catálogo − cobrado, por unidade, com sinal),
--    stock_pending (boolean NOT NULL DEFAULT false: venda offline sem saldo fica com pendência de estoque, D6) e lot_id (uuid, FK
--    composta para public.inventory_lots: o lote escolhido, ou o único lote que o FEFO usou na linha).
--
-- Índices: nenhum novo. A FK nova de pos_sales para pos_terminals não pede índice para funcionar (terminal não é apagado: o
-- dz23_app não tem DELETE em pos_terminals); a lista de vendas usa os índices que já existem (turno e criação).
-- RLS: as tabelas antigas do PDV têm FORCE ROW LEVEL SECURITY e políticas sem papel (valem para o dono também): o backfill do
-- terminal desliga o FORCE de pos_sales e pos_cash_registers só dentro desta transação e liga de novo; o bloco final confere.
-- Privilégios: o dz23_app já tem SELECT/INSERT/UPDATE na tabela inteira (as colunas novas entram nesse privilégio); nada muda.
-- lock_timeout curto: falha rápido em vez de parar a API. Reversão: scripts/down/20261213000750_f5_pdv_fingerprint.sql (recusa se
-- alguma venda já tiver impressão digital, divergência de preço, pendência de estoque ou lote gravados).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5d3_role$
DECLARE
  v_table text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['public.pos_finalize_idempotency', 'public.pos_sales', 'public.pos_sale_items', 'public.pos_cash_registers',
                                 'public.pos_terminals', 'public.inventory_lots'] LOOP
    IF pg_catalog.to_regclass(v_table) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_DEPENDENCY_MISSING:%', v_table
        USING HINT = 'As migrações 20261213000200 (F5-B1) e 20261213000300 (F5-D1) precisam estar aplicadas.';
    END IF;
  END LOOP;
END
$f5d3_role$;

-- Trava das quatro tabelas do PDV antes de qualquer mudança (F0-E1b): a venda e o turno esperam a migração terminar.
LOCK TABLE public.pos_finalize_idempotency, public.pos_sales, public.pos_sale_items, public.pos_cash_registers IN ACCESS EXCLUSIVE MODE;

-- 1. Impressão digital da venda.
ALTER TABLE public.pos_finalize_idempotency ADD COLUMN fingerprint text;
ALTER TABLE public.pos_finalize_idempotency
  ADD CONSTRAINT pos_finalize_idempotency_fingerprint_check CHECK ((fingerprint IS NULL) OR (fingerprint ~ '^[0-9a-f]{64}$'::text));
COMMENT ON COLUMN public.pos_finalize_idempotency.fingerprint IS
  'F5-D3 (ADR-0008 §2.6): SHA-256 do conteúdo comercial da venda ("pos-sale-v2:" + JSON canônico; na rota antiga, "pos-sale-legacy:"). Mesma chave + mesma impressão → a venda gravada (replayed); outra impressão → 409 POS_IDEMPOTENCY_CONFLICT. Nulo nas vendas gravadas antes da D3.';

-- 2. Terminal da venda.
ALTER TABLE public.pos_sales ADD COLUMN terminal_id uuid;
ALTER TABLE public.pos_sales
  ADD CONSTRAINT pos_sales_terminal_fkey FOREIGN KEY (tenant_id, company_id, terminal_id)
    REFERENCES public.pos_terminals (tenant_id, company_id, id) ON DELETE RESTRICT;
COMMENT ON COLUMN public.pos_sales.terminal_id IS
  'F5-D3: terminal (ponto de venda) em que a venda aconteceu. Backfill da 20261213000750: o terminal do turno da venda.';
COMMENT ON COLUMN public.pos_sales.register_id IS
  'F5-D3 (ADR-0008 §2.1): turno da venda (uma linha de pos_cash_registers = turno). O nome da coluna fica por compatibilidade.';

ALTER TABLE public.pos_sales NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_cash_registers NO FORCE ROW LEVEL SECURITY;
-- F0-E1b: com RLS ainda no caminho a conferência dá erro em vez de esconder linhas do migrador.
SELECT pg_catalog.set_config('row_security', 'off', true);
UPDATE public.pos_sales AS sale
   SET terminal_id = register.terminal_id
  FROM public.pos_cash_registers AS register
 WHERE register.id = sale.register_id
   AND register.tenant_id = sale.tenant_id
   AND register.company_id = sale.company_id
   AND register.terminal_id IS NOT NULL
   AND sale.terminal_id IS NULL;
-- Conferência do backfill ANTES de religar o FORCE (com o FORCE ligado, a política esconderia as linhas do migrador).
DO $f5d3_backfill$
DECLARE
  v_count bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_count
    FROM public.pos_sales AS sale JOIN public.pos_cash_registers AS register
      ON register.id = sale.register_id AND register.tenant_id = sale.tenant_id AND register.company_id = sale.company_id
   WHERE sale.terminal_id IS DISTINCT FROM register.terminal_id AND register.terminal_id IS NOT NULL;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_CHECK:backfill do terminal da venda (% venda(s) sem o terminal do turno)', v_count;
  END IF;
END
$f5d3_backfill$;
ALTER TABLE public.pos_sales FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_cash_registers FORCE ROW LEVEL SECURITY;
-- De volta ao padrão: as restrições abaixo (FK do lote em pos_sale_items, com FORCE) conferem as linhas pelo caminho normal.
SELECT pg_catalog.set_config('row_security', 'on', true);

-- 3. Campos da linha da venda.
ALTER TABLE public.pos_sale_items ADD COLUMN price_divergence_cents bigint;
ALTER TABLE public.pos_sale_items
  ADD CONSTRAINT pos_sale_items_price_divergence_check CHECK ((price_divergence_cents IS NULL) OR (price_divergence_cents <> 0));
ALTER TABLE public.pos_sale_items ADD COLUMN stock_pending boolean DEFAULT false NOT NULL;
ALTER TABLE public.pos_sale_items ADD COLUMN lot_id uuid;
ALTER TABLE public.pos_sale_items
  ADD CONSTRAINT pos_sale_items_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id)
    REFERENCES public.inventory_lots (tenant_id, company_id, id) ON DELETE RESTRICT;
COMMENT ON COLUMN public.pos_sale_items.price_divergence_cents IS
  'F5-D3 (ADR-0008 §2.8): preço do catálogo − preço cobrado, por unidade, em centavos, com sinal. Nulo = cobrado igual ao catálogo. Na venda online o preço tem de bater; a divergência é gravada na venda offline (D6), em que vale o cobrado.';
COMMENT ON COLUMN public.pos_sale_items.stock_pending IS
  'F5-D3 (ADR-0008 §2.8): a linha ficou sem baixa de estoque (venda offline sem saldo, D6). Nunca vira saldo negativo; a pendência fica no documento do PDV, fora do razão.';
COMMENT ON COLUMN public.pos_sale_items.lot_id IS
  'F5-D3: lote escolhido na linha ou o único lote que o FEFO usou (nulo quando o produto não controla lote ou o FEFO repartiu entre lotes: os lotes ficam no razão).';

-- Conferência final (falha fechada): colunas, restrições e o FORCE das tabelas antigas de volta.
DO $f5d3_check$
DECLARE
  v_pair text[];
BEGIN
  FOREACH v_pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['pos_finalize_idempotency', 'fingerprint'], ARRAY['pos_sales', 'terminal_id'], ARRAY['pos_sale_items', 'price_divergence_cents'],
    ARRAY['pos_sale_items', 'stock_pending'], ARRAY['pos_sale_items', 'lot_id']] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS attribute
                    WHERE attribute.attrelid = pg_catalog.to_regclass('public.' || v_pair[1]) AND attribute.attname = v_pair[2] AND NOT attribute.attisdropped) THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_CHECK:%', v_pair[1] || '.' || v_pair[2];
    END IF;
  END LOOP;
  FOREACH v_pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['pos_finalize_idempotency', 'pos_finalize_idempotency_fingerprint_check'], ARRAY['pos_sales', 'pos_sales_terminal_fkey'],
    ARRAY['pos_sale_items', 'pos_sale_items_price_divergence_check'], ARRAY['pos_sale_items', 'pos_sale_items_lot_fkey']] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
                    WHERE constraint_row.conrelid = pg_catalog.to_regclass('public.' || v_pair[1]) AND constraint_row.conname = v_pair[2]) THEN
      RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_CHECK:%', v_pair[2];
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class AS class_row
              WHERE class_row.oid IN ('public.pos_sales'::regclass, 'public.pos_cash_registers'::regclass, 'public.pos_sale_items'::regclass,
                                      'public.pos_finalize_idempotency'::regclass)
                AND NOT (class_row.relrowsecurity AND class_row.relforcerowsecurity)) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_CHECK:%', 'RLS ENABLE + FORCE nas tabelas do PDV';
  END IF;
END
$f5d3_check$;

SET LOCAL search_path TO DEFAULT;
