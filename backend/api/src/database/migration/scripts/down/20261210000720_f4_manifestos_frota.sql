-- Reversão MANUAL da F4-M3 (20261210000720_f4_manifestos_frota.sql). Rodar como dz23_migrator, numa transação.
-- Recusa (DOWN_HAS_ROWS) se houver qualquer veículo, condutor, manifesto, lista ou alerta gravado: o manifesto é a origem
-- de MDF-e (documento fiscal com guarda legal), o condutor é dado pessoal com guarda da H5 e o histórico por versão não
-- pode sumir calado. Sem linhas, apaga as 8 tabelas e as 8 funções da migração; não toca em fiscal_documents, parties
-- nem company_establishments.

SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m3_down$
DECLARE
  v_table text;
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_MIGRATION_ROLE:%', CURRENT_USER;
  END IF;
  FOREACH v_table IN ARRAY ARRAY['fiscal_manifest_open_alerts', 'fiscal_manifest_contractors', 'fiscal_manifest_drivers', 'fiscal_manifest_trailers',
                                 'fiscal_manifest_unloadings', 'fiscal_manifests', 'transport_drivers', 'transport_vehicles'] LOOP
    IF pg_catalog.to_regclass('public.' || v_table) IS NOT NULL THEN
      EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I', v_table) INTO v_count;
      IF v_count > 0 THEN
        RAISE EXCEPTION 'DOWN_HAS_ROWS:%:%', v_table, v_count
          USING HINT = 'Há manifestos, frota ou alertas gravados; a reversão não apaga dado fiscal nem dado pessoal.';
      END IF;
    END IF;
  END LOOP;
END
$f4m3_down$;

DROP TABLE IF EXISTS public.fiscal_manifest_open_alerts;
DROP TABLE IF EXISTS public.fiscal_manifest_contractors;
DROP TABLE IF EXISTS public.fiscal_manifest_drivers;
DROP TABLE IF EXISTS public.fiscal_manifest_trailers;
DROP TABLE IF EXISTS public.fiscal_manifest_unloadings;
DROP TABLE IF EXISTS public.fiscal_manifests;
DROP TABLE IF EXISTS public.transport_drivers;
DROP TABLE IF EXISTS public.transport_vehicles;
DROP FUNCTION IF EXISTS dz23_private.f4_fiscal_manifest_child_guard();
DROP FUNCTION IF EXISTS dz23_private.f4_fiscal_manifest_guard();
DROP FUNCTION IF EXISTS dz23_private.f4_transport_driver_guard();
DROP FUNCTION IF EXISTS dz23_private.f4_transport_vehicle_guard();
DROP FUNCTION IF EXISTS dz23_private.f4_cities_of_uf(text[], text, integer, integer);
DROP FUNCTION IF EXISTS dz23_private.f4_access_keys_are_valid(text[], text);
DROP FUNCTION IF EXISTS dz23_private.f4_cpf_is_valid(text);
DROP FUNCTION IF EXISTS dz23_private.f4_uf_ibge(text);

SET LOCAL search_path TO DEFAULT;
