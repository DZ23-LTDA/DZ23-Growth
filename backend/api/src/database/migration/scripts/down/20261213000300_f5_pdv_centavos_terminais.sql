-- Desfaz a 20261213000300_f5_pdv_centavos_terminais.sql (F5-D1). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213000300_f5_pdv_centavos_terminais.sql  COMMIT;
-- Depois apague a linha 20261213000300_f5_pdv_centavos_terminais.sql de schema_migrations e volte o código
-- (backend/api/src/pos/terminals, plugins/pos-terminals.ts, o fragmento f5-pdv-terminais e as colunas novas de pos.schema.ts).
--
-- As colunas antigas em reais nunca saíram: o down só tira as colunas em centavos (iguais às antigas × 100, conferido
-- antes), o troco, o terminal do turno, as tabelas novas e os gatilhos; volta o CHECK de status sem 'fechando', o padrão 0
-- de pos_sale_items.discount e os dois índices "um caixa aberto por unidade/empresa".
--
-- RECUSA (nada muda) fora de transação explícita (DZ23_F5_PDV_DOWN_NOT_IN_TRANSACTION, FIX-F5-O1) e quando o down
-- perderia dado ou quebraria os índices antigos:
--   DZ23_F5_PDV_DOWN_TURNO_EM_FECHAMENTO  — há turno 'fechando' (o CHECK antigo não aceita): cancele o fechamento antes;
--   DZ23_F5_PDV_DOWN_DOIS_TURNOS_ABERTOS  — há unidade (ou empresa sem unidade) com dois turnos abertos em terminais
--                                           diferentes: feche os excedentes antes (os índices antigos não aceitam);
--   DZ23_F5_PDV_DOWN_HAS_ROWS             — há eventos ou fechamentos do turno, configuração do PDV fora do padrão,
--                                           terminal cadastrado/alterado pela API, troco gravado diferente do inferido,
--                                           ou centavos diferentes de reais × 100: exporte e trate antes.
-- Só rode antes de qualquer migração que dependa desta (D3, D4, D6 e seguintes); com elas aplicadas, os DROP falham pelas
-- FKs e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o psql sem
-- BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa transação
-- explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5d1_down$
BEGIN
  -- FIX-F5-O1: fora de transação explícita cada comando se confirmaria sozinho e um erro no meio deixaria o FORCE RLS
  -- desligado; recusa ANTES de mudar qualquer coisa.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000300_f5_pdv_centavos_terminais.sql  depois  COMMIT;';
  END IF;

-- As conferências precisam ver todas as empresas: FORCE desligado só nesta transação (religado no fim).
ALTER TABLE public.pos_cash_registers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_cash_movements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sales NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_items NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_payments NO FORCE ROW LEVEL SECURITY;

DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.pos_cash_registers AS register WHERE register.status = 'fechando';
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_DOWN_TURNO_EM_FECHAMENTO:%', v_rows
      USING HINT = 'Há turno em fechamento; cancele o fechamento (ou feche o turno) antes de desfazer a migração.';
  END IF;

  SELECT pg_catalog.count(*) INTO v_rows
    FROM (SELECT register.tenant_id, register.company_id, register.business_unit_id
            FROM public.pos_cash_registers AS register
           WHERE register.status = 'aberto' AND register.closed_at IS NULL AND register.deleted_at IS NULL
           GROUP BY register.tenant_id, register.company_id, register.business_unit_id
          HAVING pg_catalog.count(*) > 1) AS duplicated;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_DOWN_DOIS_TURNOS_ABERTOS:%', v_rows
      USING HINT = 'Há unidade (ou empresa sem unidade) com mais de um turno aberto em terminais diferentes; feche os excedentes antes: os índices antigos aceitam um só.';
  END IF;

  SELECT (SELECT pg_catalog.count(*) FROM public.pos_shift_events)
       + (SELECT pg_catalog.count(*) FROM public.pos_shift_closing_lines)
       + (SELECT pg_catalog.count(*) FROM public.pos_settings AS settings
           WHERE settings.offline_sales_enabled OR settings.blind_closing OR settings.scale_label_format IS NOT NULL OR settings.card_fee_ppm IS NOT NULL)
       + (SELECT pg_catalog.count(*) FROM public.pos_terminals AS terminal
           WHERE NOT terminal.is_legacy_default
              OR terminal.updated_by IS DISTINCT FROM terminal.created_by
              OR terminal.created_by NOT IN ('system:migracao-f5-d1', 'system:pdv-caixa-1'))
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há eventos/fechamentos de turno, configuração do PDV ou terminais cadastrados pela API; o down apagaria esse dado. Exporte e trate antes.';
  END IF;

  -- Troco gravado que o down não refaz (diferente do inferido pela up) e centavos que não batem com os reais.
  SELECT (SELECT pg_catalog.count(*)
            FROM public.pos_sales AS sale
            LEFT JOIN (SELECT payment.sale_id, pg_catalog.sum(payment.amount_cents)::bigint AS paid_cents,
                              COALESCE(pg_catalog.sum(payment.amount_cents) FILTER (WHERE payment.method = 'dinheiro'), 0)::bigint AS cash_cents
                         FROM public.pos_sale_payments AS payment GROUP BY payment.sale_id) AS paid ON paid.sale_id = sale.id
           -- Mesma regra da up (ADR-0008 §2.3, FIX-F5-O1): min(max(0, Σ pagamentos − total), Σ dinheiro recebido).
           WHERE sale.change_cents <> CASE WHEN paid.cash_cents > 0 AND paid.paid_cents > sale.total_cents THEN LEAST(paid.paid_cents - sale.total_cents, paid.cash_cents) ELSE 0 END)
       + (SELECT pg_catalog.count(*) FROM public.pos_cash_registers AS r
           WHERE r.initial_amount * 100 IS DISTINCT FROM r.initial_amount_cents OR r.expected_amount * 100 IS DISTINCT FROM r.expected_amount_cents
              OR r.informed_amount * 100 IS DISTINCT FROM r.informed_amount_cents OR r.difference * 100 IS DISTINCT FROM r.difference_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_cash_movements AS m WHERE m.amount * 100 IS DISTINCT FROM m.amount_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_sales AS s
           WHERE s.discount * 100 IS DISTINCT FROM s.discount_cents OR s.subtotal * 100 IS DISTINCT FROM s.subtotal_cents OR s.total * 100 IS DISTINCT FROM s.total_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_sale_items AS i
           WHERE i.unit_price * 100 IS DISTINCT FROM i.unit_price_cents OR i.discount * 100 IS DISTINCT FROM i.discount_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_sale_payments AS p WHERE p.amount * 100 IS DISTINCT FROM p.amount_cents)
       + (SELECT pg_catalog.count(*) FROM public.pos_finance_ledger_entries AS e WHERE e.amount * 100 IS DISTINCT FROM e.amount_cents)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há troco gravado diferente do inferido ou centavos diferentes de reais × 100; o down perderia esse dado. Exporte e trate antes.';
  END IF;
END;

-- Gatilhos e funções da convivência e do terminal.
DROP TRIGGER trg_pos_cash_registers_terminal ON public.pos_cash_registers;
DROP TRIGGER trg_pos_cash_registers_money_sync ON public.pos_cash_registers;
DROP TRIGGER trg_pos_cash_movements_money_sync ON public.pos_cash_movements;
DROP TRIGGER trg_pos_sales_money_sync ON public.pos_sales;
DROP TRIGGER trg_pos_sale_items_money_sync ON public.pos_sale_items;
DROP TRIGGER trg_pos_sale_payments_money_sync ON public.pos_sale_payments;
DROP TRIGGER trg_pos_finance_ledger_entries_money_sync ON public.pos_finance_ledger_entries;
DROP FUNCTION dz23_private.f5_pos_register_terminal();
DROP FUNCTION dz23_private.f5_pos_money_columns_sync();

-- Histórico e configurações (vazios ou no padrão, conferido acima).
DROP TABLE public.pos_shift_closing_lines;
DROP TABLE public.pos_shift_events;
-- FIX-F5-O1: a chave única que a FK composta do evento exigia no movimento de caixa sai depois da tabela de eventos.
ALTER TABLE public.pos_cash_movements DROP CONSTRAINT pos_cash_movements_tenant_company_id_key;
DROP FUNCTION dz23_private.f5_pos_shift_child_scope();
DROP FUNCTION dz23_private.f5_pos_reject_mutation();
DROP TABLE public.pos_settings;
DROP FUNCTION dz23_private.f5_pos_settings_guard();

-- Turno: índices antigos de volta (conferido acima que cabem), CHECK sem 'fechando', colunas novas fora.
DROP INDEX public.uq_pos_cash_registers_one_open_per_terminal;
DROP INDEX public.idx_pos_cash_registers_terminal_opened;
CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_company_legacy ON public.pos_cash_registers USING btree (tenant_id, company_id) WHERE ((business_unit_id IS NULL) AND (status = 'aberto'::text) AND (closed_at IS NULL) AND (deleted_at IS NULL));
CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_unit ON public.pos_cash_registers USING btree (tenant_id, company_id, business_unit_id) WHERE ((business_unit_id IS NOT NULL) AND (status = 'aberto'::text) AND (closed_at IS NULL) AND (deleted_at IS NULL));
ALTER TABLE public.pos_cash_registers DROP CONSTRAINT pos_cash_registers_terminal_fkey;
ALTER TABLE public.pos_cash_registers DROP CONSTRAINT pos_cash_registers_tenant_company_id_key;
ALTER TABLE public.pos_cash_registers DROP CONSTRAINT pos_cash_registers_version_check;
ALTER TABLE public.pos_cash_registers DROP CONSTRAINT pos_cash_registers_status_check;
ALTER TABLE public.pos_cash_registers
  ADD CONSTRAINT pos_cash_registers_status_check CHECK ((status = ANY (ARRAY['aberto'::text, 'fechado'::text, 'divergente'::text])));
ALTER TABLE public.pos_cash_registers
  DROP COLUMN terminal_id,
  DROP COLUMN initial_amount_cents,
  DROP COLUMN expected_amount_cents,
  DROP COLUMN informed_amount_cents,
  DROP COLUMN difference_cents,
  DROP COLUMN version;
COMMENT ON TABLE public.pos_cash_registers IS NULL;

-- Junção F5 onda 1: a FK do depósito padrão (para public.inventory_locations, da B1) sai antes da tabela.
ALTER TABLE public.pos_terminals DROP CONSTRAINT pos_terminals_default_location_fkey;
DROP TABLE public.pos_terminals;
DROP FUNCTION dz23_private.f5_pos_terminals_guard();

-- Dinheiro: só as colunas em centavos saem (as em reais sempre estiveram aqui, iguais).
ALTER TABLE public.pos_cash_movements DROP COLUMN amount_cents;
ALTER TABLE public.pos_sales
  DROP COLUMN discount_cents,
  DROP COLUMN subtotal_cents,
  DROP COLUMN total_cents,
  DROP COLUMN change_cents;
ALTER TABLE public.pos_sale_items
  DROP COLUMN unit_price_cents,
  DROP COLUMN discount_cents;
ALTER TABLE public.pos_sale_items ALTER COLUMN discount SET DEFAULT 0;
ALTER TABLE public.pos_sale_payments DROP COLUMN amount_cents;
ALTER TABLE public.pos_finance_ledger_entries DROP COLUMN amount_cents;

DELETE FROM public.legacy_migration_reports WHERE migration = '20261213000300';

ALTER TABLE public.pos_cash_registers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_cash_movements FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sales FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_items FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_payments FORCE ROW LEVEL SECURITY;
END
$f5d1_down$;

SET LOCAL search_path TO DEFAULT;
