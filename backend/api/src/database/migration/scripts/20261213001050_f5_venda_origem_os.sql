-- F5-E4 (REQ-F5-088, 089, 090): faturar a ordem de serviço pela venda. Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Só acrescenta:
--
--   1. public.sales_documents: o CHECK de origem ganha 'ordem_servico' (a lista de SALES_ORIGINS do TypeScript).
--   2. public.sales_documents.service_order_id (uuid, nulo): a OS faturada. FK composta (tenant_id, company_id, service_order_id)
--      para a OS da MESMA empresa; CHECK do par — origem 'ordem_servico' ⇔ service_order_id preenchido, e só em venda; índice
--      único parcial "uma venda viva por OS" (venda cancelada libera, como o uq_sales_documents_source da F2). Sem GRANT de
--      UPDATE na coluna: a ligação com a OS não muda depois de gravada (o dz23_app já tem SELECT e INSERT na tabela inteira).
--   3. public.service_order_requests: o CHECK de operation ganha 'bill' (a chave de repetição do faturar, idempotencyKey).
--
-- Tabela com dado (sales_documents): a coluna nova é nula (só metadado); CHECK e FK entram NOT VALID e são validados em
-- seguida (o VALIDATE lê a tabela com SHARE UPDATE EXCLUSIVE — não bloqueia leitura nem escrita das vendas). O índice
-- único parcial NÃO é CONCURRENTLY (o motor roda na transação): ele só guarda as linhas com service_order_id preenchido —
-- nenhuma antes desta migração —, e a varredura de criação é única e curta para o porte das empresas da F5; com
-- lock_timeout de 5 s, se a tabela estiver ocupada a migração desiste inteira (runbook: rodar fora do pico). RLS da tabela
-- de vendas não muda (já ENABLE + FORCE da F2); a conferência final confere isso, os privilégios da coluna e as restrições.
-- Reversão: scripts/down/20261213001050_f5_venda_origem_os.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5e4_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.sales_documents', 'public.service_orders', 'public.service_order_requests'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações 20261202000700 (vendas), 20261213000350 (ordens de serviço) e 20261213000850 (execução da OS) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'service_order_requests_operation_check'
                   AND pg_catalog.pg_get_constraintdef(oid) LIKE '%part_return%') THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_DEPENDENCY_MISSING:%', '20261213000850'
      USING HINT = 'A migração 20261213000850 (execução da OS) precisa estar aplicada.';
  END IF;
END
$f5e4_role$;

-- 1. Origem ordem_servico -------------------------------------------------------------------------------------------

ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_origin_check;
ALTER TABLE public.sales_documents ADD CONSTRAINT sales_documents_origin_check
  CHECK (origin IN ('manual', 'pdv', 'contrato', 'funil', 'importacao', 'ordem_servico')) NOT VALID;
ALTER TABLE public.sales_documents VALIDATE CONSTRAINT sales_documents_origin_check;

-- 2. A OS faturada pela venda ---------------------------------------------------------------------------------------

ALTER TABLE public.sales_documents ADD COLUMN service_order_id uuid;
ALTER TABLE public.sales_documents ADD CONSTRAINT sales_documents_service_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id)
  REFERENCES public.service_orders (tenant_id, company_id, id) NOT VALID;
ALTER TABLE public.sales_documents VALIDATE CONSTRAINT sales_documents_service_order_fkey;
ALTER TABLE public.sales_documents ADD CONSTRAINT sales_documents_service_order_check
  CHECK (((origin = 'ordem_servico'::text) = (service_order_id IS NOT NULL)) AND ((service_order_id IS NULL) OR (kind = 'venda'::text))) NOT VALID;
ALTER TABLE public.sales_documents VALIDATE CONSTRAINT sales_documents_service_order_check;

CREATE UNIQUE INDEX uq_sales_documents_service_order ON public.sales_documents USING btree (tenant_id, company_id, service_order_id)
  WHERE ((service_order_id IS NOT NULL) AND (status <> ALL (ARRAY['cancelado'::text, 'cancelada'::text])));

COMMENT ON COLUMN public.sales_documents.service_order_id IS
  'F5-E4: ordem de serviço faturada por esta venda (origem ordem_servico). Uma venda viva por OS (uq_sales_documents_service_order); não muda depois de gravada.';

-- 3. Faturar na chave de repetição da OS ------------------------------------------------------------------------------

ALTER TABLE public.service_order_requests DROP CONSTRAINT service_order_requests_operation_check;
ALTER TABLE public.service_order_requests ADD CONSTRAINT service_order_requests_operation_check
  CHECK (operation = ANY (ARRAY['open'::text, 'transition'::text, 'cancel'::text, 'accept'::text, 'photo'::text, 'checklist'::text,
                                'schedule'::text, 'labor_start'::text, 'labor_stop'::text, 'labor_manual'::text, 'labor_cancel'::text,
                                'part_return'::text, 'bill'::text]));

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ------------------------------------------------
DO $f5e4_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_definer text;
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.sales_documents'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_RLS_MISSING:sales_documents';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'sales_documents_origin_check' AND convalidated
                   AND pg_catalog.pg_get_constraintdef(oid) LIKE '%ordem_servico%')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'sales_documents_service_order_fkey' AND contype = 'f' AND convalidated)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'sales_documents_service_order_check' AND contype = 'c' AND convalidated)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i WHERE i.indexrelid = pg_catalog.to_regclass('public.uq_sales_documents_service_order') AND i.indisunique AND i.indisvalid)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'service_order_requests_operation_check'
                      AND pg_catalog.pg_get_constraintdef(oid) LIKE '%bill%') THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_CONSTRAINT_MISSING';
  END IF;
  -- dz23_app lê e grava a coluna na criação da venda; nunca a altera (sem UPDATE na coluna).
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.sales_documents', 'service_order_id', 'SELECT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.sales_documents', 'service_order_id', 'INSERT')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.sales_documents', 'service_order_id', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.sales_documents', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_PRIVILEGE:dz23_app:service_order_id';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_column_privilege(v_role, 'public.sales_documents', 'service_order_id', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_PRIVILEGE:%:service_order_id', v_role;
    END IF;
  END LOOP;
  -- Toda função com privilégio de dono nos esquemas da aplicação continua com dono dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_definer
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_definer IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_DEFINER_OWNER:%', v_definer;
  END IF;
END
$f5e4_check$;

SET LOCAL search_path TO DEFAULT;
