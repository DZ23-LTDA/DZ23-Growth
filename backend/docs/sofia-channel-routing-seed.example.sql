-- Example only. Do not run in production without replacing placeholders
-- with approved tenant/company identifiers and without an explicit migration
-- approval step.

INSERT INTO channel_routing (
  id,
  provider,
  channel_key,
  display_name,
  tenant_id,
  company_id,
  project,
  qdrant_collection,
  auto_reply_enabled,
  status,
  created_at,
  updated_at
) VALUES (
  '00000000-0000-0000-0000-000000000101',
  'meta_whatsapp',
  '<META_PHONE_NUMBER_ID>',
  'DZ23 Oficial',
  '<DZ23_TENANT_ID>',
  '<DZ23_COMPANY_ID>',
  'dz23',
  '<DZ23_QDRANT_COLLECTION>',
  true,
  'active',
  now(),
  now()
), (
  '00000000-0000-0000-0000-000000000102',
  'evolution',
  '<EVOLUTION_INSTANCE_NAME>',
  'Evolution Test',
  '<EVOLUTION_TEST_TENANT_ID>',
  '<EVOLUTION_TEST_COMPANY_ID>',
  'dz23',
  '<EVOLUTION_TEST_QDRANT_COLLECTION>',
  true,
  'active',
  now(),
  now()
)
ON CONFLICT DO NOTHING;
