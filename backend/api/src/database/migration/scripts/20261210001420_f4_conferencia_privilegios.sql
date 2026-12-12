-- F4-FIX-O8 (item 10): conferência de privilégios refeita. `pg_catalog.has_table_privilege(papel, tabela, 'SELECT,INSERT')`
-- é verdadeiro com QUALQUER um dos privilégios da lista: as conferências finais das migrações F4 que EXIGIAM privilégio com
-- lista separada por vírgula (`IF NOT has_table_privilege('dz23_app', ..., 'SELECT,INSERT')`) deixavam passar a falta de
-- INSERT (ou de UPDATE). Para PROIBIR (`IF has_table_privilege(papel, ..., 'DELETE,TRUNCATE,...')`) a lista está certa
-- ("algum deles" já é falha) e fica como está. Migração para a frente; roda na transação do motor, como dz23_migrator.
-- SÓ CONFERE: não cria, não muda nem apaga objeto, dado ou privilégio. Falha fechada (RAISE EXCEPTION) se faltar algo.
--
--   1. Para cada tabela cuja conferência original exigia privilégio com lista (20261210000550, 000600, 000620, 000660, 000700,
--      000720, 000730, 000750, 000800, 001100, 001220, 001310, 001360, 001370, 001400 e 001401), dz23_app precisa ter CADA
--      privilégio, conferido um por vez (AND).
--   2. A 20261210001345_f4_fix_guarda_eventos.sql não tinha bloco final de conferência: confere aqui a coluna que ela criou
--      (fiscal_document_events.provider_sequence integer NULL, a CHECK de 1 a 1000) e o privilégio de coluna que ela herda
--      (dz23_app lê e insere; não atualiza: a linha do tempo é só-inserção).
--
-- Errata (F4-FIX-O8, item 10): o cabeçalho da 20261210001360_f4_emissao_automatica.sql diz "6 funções de gatilho", mas ela
-- cria 4 (dz23_private.f4_standing_approval_stamp, f4_auto_issue_settings_guard, f4_auto_issue_pending_guard e
-- f4_certificate_removal_stamp; o bloco final dela confere exatamente essas 4). Aquele arquivo não é editado: o checksum do
-- motor (schema_migrations) cobre o texto inteiro, comentário incluído, e mudar o comentário faria
-- MIGRATION_CHECKSUM_MISMATCH em todo banco que já a aplicou.
--
-- Reversão manual: scripts/down/20261210001420_f4_conferencia_privilegios.sql (no-op documentado: nada a desfazer).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_conferencia_privilegios_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$f4_conferencia_privilegios_role$;

-- 1. Privilégios exigidos de dz23_app, um por vez. -------------------------------------------------------------------------
DO $f4_conferencia_privilegios_check$
DECLARE
  v_required constant jsonb := '{
    "fiscal_document_events": ["SELECT", "INSERT"],
    "fiscal_document_files": ["SELECT", "INSERT"],
    "transport_services": ["SELECT", "INSERT"],
    "transport_service_parties": ["SELECT", "INSERT"],
    "transport_service_components": ["SELECT", "INSERT"],
    "transport_service_deliveries": ["SELECT", "INSERT"],
    "transport_service_documents": ["SELECT", "INSERT"],
    "transport_carrier_settings": ["SELECT", "INSERT"],
    "fiscal_correction_letters": ["SELECT", "INSERT", "UPDATE"],
    "fiscal_number_voids": ["SELECT", "INSERT", "UPDATE"],
    "transport_vehicles": ["SELECT", "INSERT"],
    "transport_drivers": ["SELECT", "INSERT"],
    "fiscal_manifests": ["SELECT", "INSERT"],
    "fiscal_manifest_unloadings": ["SELECT", "INSERT"],
    "fiscal_manifest_trailers": ["SELECT", "INSERT"],
    "fiscal_manifest_drivers": ["SELECT", "INSERT"],
    "fiscal_manifest_contractors": ["SELECT", "INSERT"],
    "fiscal_manifest_open_alerts": ["SELECT", "INSERT"],
    "fiscal_manifest_dfe_inclusions": ["SELECT", "INSERT"],
    "fiscal_received_documents": ["SELECT", "INSERT"],
    "fiscal_received_cursors": ["SELECT", "INSERT"],
    "fiscal_received_manifestations": ["SELECT", "INSERT"],
    "fiscal_received_manifestation_alerts": ["SELECT", "INSERT"],
    "fiscal_received_settings": ["SELECT", "INSERT"],
    "fiscal_delivery_settings": ["SELECT", "INSERT"],
    "fiscal_deliveries": ["SELECT", "INSERT"],
    "fiscal_batch_exports": ["SELECT", "INSERT"],
    "fiscal_archive_attempts": ["SELECT", "INSERT", "UPDATE"],
    "fiscal_return_requests": ["SELECT", "INSERT"],
    "fiscal_standing_approvals": ["SELECT", "INSERT"],
    "fiscal_standing_approval_revocations": ["SELECT", "INSERT"],
    "fiscal_auto_issue_settings": ["SELECT", "INSERT"],
    "fiscal_auto_issue_pendings": ["SELECT", "INSERT"],
    "fiscal_certificate_removals": ["SELECT", "INSERT"],
    "fiscal_settlement_links": ["SELECT", "INSERT"],
    "fiscal_nfcom_product_profiles": ["SELECT", "INSERT"],
    "fiscal_nfcom_subscribers": ["SELECT", "INSERT"],
    "fiscal_gas_units": ["SELECT", "INSERT"],
    "fiscal_gas_readings": ["SELECT", "INSERT"]}'::jsonb;
  v_table text;
  v_privilege text;
BEGIN
  FOR v_table IN SELECT pg_catalog.jsonb_object_keys(v_required) LOOP
    IF pg_catalog.to_regclass(pg_catalog.format('public.%I', v_table)) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_DEPENDENCY_MISSING:%', v_table
        USING HINT = 'As migrações F4 até a 20261210001401 precisam estar aplicadas.';
    END IF;
    FOR v_privilege IN SELECT pg_catalog.jsonb_array_elements_text(v_required -> v_table) LOOP
      IF NOT pg_catalog.has_table_privilege('dz23_app', pg_catalog.format('public.%I', v_table), v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_PRIVILEGE:%:dz23_app:%', v_table, v_privilege
          USING HINT = 'O papel da aplicação perdeu um privilégio que a migração F4 da tabela concede.';
      END IF;
    END LOOP;
  END LOOP;

  -- 2. A coluna da 20261210001345 (provider_sequence): integer, nula, CHECK de 1 a 1000, lida e inserida, nunca atualizada.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.fiscal_document_events'::pg_catalog.regclass AND a.attname = 'provider_sequence'
                    AND NOT a.attisdropped AND NOT a.attnotnull AND a.atttypid = 'pg_catalog.int4'::pg_catalog.regtype) THEN
    RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_COLUMN_MISSING:fiscal_document_events.provider_sequence';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS k
                  WHERE k.conrelid = 'public.fiscal_document_events'::pg_catalog.regclass AND k.contype = 'c'
                    AND k.conname = 'fiscal_document_events_provider_sequence_check' AND k.convalidated) THEN
    RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_CHECK_MISSING:fiscal_document_events_provider_sequence_check';
  END IF;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_document_events', 'provider_sequence', 'SELECT') THEN
    RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_PRIVILEGE:fiscal_document_events.provider_sequence:dz23_app:SELECT';
  END IF;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_document_events', 'provider_sequence', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_PRIVILEGE:fiscal_document_events.provider_sequence:dz23_app:INSERT';
  END IF;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_document_events', 'provider_sequence', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_PRIVILEGE:fiscal_document_events.provider_sequence:dz23_app:UPDATE'
      USING HINT = 'A linha do tempo do documento fiscal é só-inserção.';
  END IF;
END
$f4_conferencia_privilegios_check$;

SET LOCAL search_path TO DEFAULT;
