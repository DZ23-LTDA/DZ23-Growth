-- Reversão MANUAL da F4-M1 (20261210000620_f4_prestacoes_transporte.sql). Rodar como dz23_migrator, numa transação.
-- Recusa (DOWN_HAS_ROWS) se houver qualquer prestação, lista ou configuração gravada: a prestação é a origem de CT-e
-- (documento fiscal com guarda legal) e o histórico por versão não pode sumir calado. Sem linhas, apaga as 6 tabelas e
-- as 2 funções da migração; não toca em fiscal_documents, parties nem company_establishments.

SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m1_down$
DECLARE
  v_table text;
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_MIGRATION_ROLE:%', CURRENT_USER;
  END IF;
  FOREACH v_table IN ARRAY ARRAY['transport_service_documents', 'transport_service_deliveries', 'transport_service_components',
                                 'transport_service_parties', 'transport_carrier_settings', 'transport_services'] LOOP
    IF pg_catalog.to_regclass('public.' || v_table) IS NOT NULL THEN
      EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I', v_table) INTO v_count;
      IF v_count > 0 THEN
        RAISE EXCEPTION 'DOWN_HAS_ROWS:%:%', v_table, v_count
          USING HINT = 'Há prestações de transporte gravadas; a reversão não apaga dado fiscal.';
      END IF;
    END IF;
  END LOOP;
END
$f4m1_down$;

DROP TABLE IF EXISTS public.transport_service_documents;
DROP TABLE IF EXISTS public.transport_service_deliveries;
DROP TABLE IF EXISTS public.transport_service_components;
DROP TABLE IF EXISTS public.transport_service_parties;
DROP TABLE IF EXISTS public.transport_carrier_settings;
DROP TABLE IF EXISTS public.transport_services;
DROP FUNCTION IF EXISTS dz23_private.f4_transport_service_child_guard();
DROP FUNCTION IF EXISTS dz23_private.f4_transport_service_guard();

SET LOCAL search_path TO DEFAULT;
