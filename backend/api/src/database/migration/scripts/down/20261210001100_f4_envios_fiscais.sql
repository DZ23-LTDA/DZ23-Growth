-- Desfaz a 20261210001100_f4_envios_fiscais.sql (F4-G2). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001100_f4_envios_fiscais.sql  COMMIT;
-- Depois apague a linha 20261210001100_f4_envios_fiscais.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/delivery, plugins/fiscal-delivery.ts e o fragmento f4-envio-fiscal).
--
-- RECUSA (DZ23_F4_ENVIOS_FISCAIS_DOWN_HAS_ROWS) enquanto houver envio registrado (histórico de quem recebeu a nota fiscal) ou
-- exportação em andamento/pronta, e (DZ23_F4_ENVIOS_FISCAIS_DOWN_HAS_SETTINGS) enquanto houver configuração de envio
-- automático gravada (o dono a refaria à mão). Os pacotes ZIP no armazenamento nunca são apagados por aqui.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4g2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4g2_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4g2_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_deliveries) + (SELECT pg_catalog.count(*) FROM public.fiscal_batch_exports) INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há envio ou exportação registrados; o down apagaria o histórico. Nada foi desfeito.';
  END IF;
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fiscal_delivery_settings;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_DOWN_HAS_SETTINGS:%', v_rows
      USING HINT = 'Há configuração de envio automático gravada. Nada foi desfeito.';
  END IF;
END
$f4g2_down_data$;

DROP TABLE public.fiscal_deliveries;
DROP TABLE public.fiscal_batch_exports;
DROP TABLE public.fiscal_delivery_settings;
DROP FUNCTION dz23_private.f4_fiscal_delivery_stamp();
DROP FUNCTION dz23_private.f4_fiscal_export_guard();

SET LOCAL search_path TO DEFAULT;
