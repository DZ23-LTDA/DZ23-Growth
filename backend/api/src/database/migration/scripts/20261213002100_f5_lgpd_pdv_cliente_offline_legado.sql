-- FIX-O15C (R4-B-03 da revisão independente 4, LGPD): o corpo guardado da venda offline (pos_offline_sales.payload) guardava o campo
-- cliente como o aparelho mandou. A FIX-O14C limpou só a venda ACEITA; a recusada por outro motivo (cartão, forma de pagamento,
-- desconto, turno desconhecido...) e o vínculo com a venda online ainda gravavam o texto digitado (nome, CPF). O código novo só grava
-- no corpo o id de uma pessoa da empresa (minúsculo) ou nulo, em qualquer desfecho.
--
-- Esta migração trata o LEGADO (linhas gravadas antes da correção): em payload.clientId, tudo o que NÃO é o id (UUID) de uma pessoa
-- da MESMA empresa vira nulo. O id válido fica como está (a LGPD do titular, 20261213001800/002000, casa a venda offline por esse id);
-- nada mais do corpo muda (itens, pagamentos, impressão digital, conflitos, motivo e datas ficam como estão: guarda legal).
--
-- Como o corpo é imutável (trigger trg_pos_offline_sales_guard, que só abre exceção para a observação dentro da função da LGPD), a
-- limpeza desliga esse trigger SÓ nesta transação, no mesmo bloco, e o religa antes do fim (falha fechada se não voltar a 'O').
-- Roda na transação do motor, como dz23_migrator (dono da tabela; a política do migrador vê todas as empresas). Nenhuma tabela nova;
-- RLS ENABLE + FORCE e GRANTs de dz23_app não mudam (conferido no fim). Nenhuma função nova.
--
-- lock_timeout curto: DISABLE/ENABLE TRIGGER pega trava de tabela; com fila, falha rápido em vez de parar a API.
-- Reversão manual (não restaura o texto apagado de propósito): scripts/down/20261213002100_f5_lgpd_pdv_cliente_offline_legado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5_lgpd_offline_legado$
DECLARE
  v_cleaned bigint;
  v_bad bigint;
  v_enabled "char";
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.pos_offline_sales') IS NULL
     OR pg_catalog.to_regclass('public.parties') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                     WHERE tgrelid = 'public.pos_offline_sales'::pg_catalog.regclass AND tgname = 'trg_pos_offline_sales_guard' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_DEPENDENCY_MISSING'
      USING HINT = 'As migrações 20261213001000 (sincronização offline) e a de pessoas precisam estar aplicadas.';
  END IF;

  ALTER TABLE public.pos_offline_sales DISABLE TRIGGER trg_pos_offline_sales_guard;

  UPDATE public.pos_offline_sales AS o
     SET payload = pg_catalog.jsonb_set(o.payload, '{clientId}', 'null'::pg_catalog.jsonb, false)
   WHERE pg_catalog.jsonb_typeof(o.payload -> 'clientId') <> 'null'
     AND NOT (
       pg_catalog.jsonb_typeof(o.payload -> 'clientId') = 'string'
       AND pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       -- O CASE repete a forma de UUID antes do cast: a ordem de avaliação do AND não é garantida pelo planejador, e um texto
       -- livre (nome, CPF) nunca pode chegar ao ::uuid (derrubaria a migração com "invalid input syntax for type uuid").
       AND EXISTS (SELECT 1 FROM public.parties AS p
                    WHERE p.tenant_id = o.tenant_id AND p.company_id = o.company_id
                      AND p.id = CASE
                                   WHEN pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                   THEN pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId'))::pg_catalog.uuid
                                 END)
     );
  GET DIAGNOSTICS v_cleaned = ROW_COUNT;

  ALTER TABLE public.pos_offline_sales ENABLE TRIGGER trg_pos_offline_sales_guard;

  SELECT t.tgenabled INTO v_enabled FROM pg_catalog.pg_trigger AS t
   WHERE t.tgrelid = 'public.pos_offline_sales'::pg_catalog.regclass AND t.tgname = 'trg_pos_offline_sales_guard';
  IF v_enabled IS DISTINCT FROM 'O' THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_CHECK:trigger';
  END IF;
  -- Nada de texto livre ficou no cliente do corpo guardado (só nulo ou UUID) e a tabela segue protegida.
  SELECT pg_catalog.count(*) INTO v_bad FROM public.pos_offline_sales AS o
   WHERE pg_catalog.jsonb_typeof(o.payload -> 'clientId') NOT IN ('null', 'string');
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_CHECK:tipo';
  END IF;
  SELECT pg_catalog.count(*) INTO v_bad FROM public.pos_offline_sales AS o
   WHERE pg_catalog.jsonb_typeof(o.payload -> 'clientId') = 'string'
     AND pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_CHECK:texto';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'public.pos_offline_sales'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity)
     OR pg_catalog.has_table_privilege('public', 'public.pos_offline_sales', 'SELECT')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.pos_offline_sales', 'payload', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_CHECK:rls';
  END IF;
  RAISE NOTICE 'DZ23_F5_LGPD_OFFLINE_LEGADO: % linha(s) com texto de cliente limpas', v_cleaned;
END
$f5_lgpd_offline_legado$;

SET LOCAL search_path TO DEFAULT;
