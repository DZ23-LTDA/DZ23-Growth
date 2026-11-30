# RLS and grant classification snapshot

Runtime catalog captured from production API container build `ca514b5bf73ce1f0300f503a0bc63a1002745885`.

## Live snapshot

- current_user: `dz23_app`
- session_user: `dz23_app`
- session tenant_id: `null`
- session company_id: `null`
- tables: 172
- RLS enabled: 69
- RLS forced: 69
- policyless tables: 103

## Table-by-table snapshot

| Table | Scope guess | RLS | Forced | Policies | Grants for dz23_app |
|---|---|---:|---:|---:|---|
| `agent_execution_audit` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `agent_tool_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `agent_tool_grants` | agent/op | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `agent_tool_kill_switches` | agent/op | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `agent_tool_limits` | agent/op | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `agent_tool_operations` | agent/op | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `ai_memory_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `apple_auth_identities` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `auth_claim_tokens` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `auth_login_attempts` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `auth_otp_challenges` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `auth_password_reset_tokens` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `auth_session_audit_events` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `auth_sessions` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `auth_team_invitations` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `automation_audit_events` | audit/log | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `billing_customers` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `billing_events` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `billing_onboarding_requests` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `business_unit_memberships` | tenant/company-core | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `business_units` | tenant/company-core | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `campaign_actions` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `campaign_recipients` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `channel_routing` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `companies` | tenant/company-core | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `company_memberships` | tenant/company-core | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `company_settings` | tenant/company-core | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `deployment_plans` | manual-review | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `developer_api_key_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `developer_api_keys` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `document_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `document_shares` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `document_upload_sessions` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `evolution_tenant_instances` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `external_access_grants` | integration | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `external_identities` | integration | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `external_identity_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `external_sessions` | integration | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `feature_flags` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `fiscal_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `fiscal_documents` | pos/fiscal | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `fiscal_provider_preference_audit` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `fiscal_received_product_imports` | pos/fiscal | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `google_auth_identities` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `integration_connection_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `integration_connections` | integration | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `integration_oauth_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `integration_oauth_grants` | integration | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `integration_oauth_states` | integration | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `inventory_stock_balances` | inventory | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `inventory_stock_movements` | inventory | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `invoice_history` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `licenses` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `mercado_pago_webhook_events` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `mobile_push_tokens` | manual-review | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `monetizze_webhook_events` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `observability_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `observability_incidents` | observability | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `observability_integration_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `observability_integrations` | observability | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `observability_metric_snapshots` | observability | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `operational_onboarding_audit_events` | audit/log | yes | yes | 1 | INSERT:dz23_app, SELECT:dz23_app |
| `passkey_challenges` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `payment_attempts` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `plan_features` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `plans` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `pos_cash_movements` | pos/fiscal | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `pos_cash_registers` | pos/fiscal | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `pos_finalize_idempotency` | pos/fiscal | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `pos_finance_ledger_entries` | pos/fiscal | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `pos_sale_integration_outbox` | pos/fiscal | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `pos_sale_items` | pos/fiscal | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `pos_sale_payments` | pos/fiscal | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `pos_sales` | pos/fiscal | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `privacy_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `privacy_erasure_requests` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `provider_webhook_evidence` | manual-review | no | no | 0 | INSERT:dz23_app |
| `push_subscriptions` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `scheduler_leases` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `schema_migrations` | system | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `secret_rotation_attestations` | manual-review | no | no | 0 | INSERT:dz23_app, SELECT:dz23_app |
| `secret_rotation_provider_verification_components` | manual-review | no | no | 0 | SELECT:dz23_app |
| `secret_rotation_provider_verifications` | manual-review | no | no | 0 | SELECT:dz23_app |
| `signature_evidence` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `signing_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `signing_envelopes` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `signing_participants` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `signing_templates` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `sofia_conversation_log` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `sofia_forget_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `sofia_forget_idempotency_records` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `sofia_human_queue` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `sofia_response_evaluations` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `storage_audit_events` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `subscription_audit` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `subscription_items` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `subscriptions` | billing/finance | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `telephony_call_actions` | telephony | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `telephony_call_evidence` | telephony | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `telephony_calls` | telephony | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `telephony_webhook_events` | telephony | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tenant_asset_audit_events` | tenant/company-core | yes | yes | 1 | INSERT:dz23_app, SELECT:dz23_app |
| `tenant_assets` | tenant/company-core | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tenant_branding` | tenant/company-core | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tenant_branding_audit_events` | tenant/company-core | yes | yes | 1 | INSERT:dz23_app, SELECT:dz23_app |
| `tenant_documents` | tenant/company-core | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tenant_memberships` | tenant/company-core | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tenants` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tracking_audit_events` | audit/log | yes | yes | 2 | INSERT:dz23_app, SELECT:dz23_app |
| `tracking_commands` | tracking | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tracking_devices` | tracking | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tracking_events` | tracking | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tracking_geofences` | tracking | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tracking_positions` | tracking | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tracking_trips` | tracking | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `tracking_webhook_receipts` | tracking | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `usage_counters` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `user_credentials` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `user_passkeys` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `users` | identity/auth | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `webhook_events` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `whatsapp_channel_preference_audit` | audit/log | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `workspace_activity_events` | workspace/canonical | yes | yes | 2 | SELECT:dz23_app |
| `workspace_records` | workspace/canonical | yes | yes | 1 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |
| `workspaces` | manual-review | no | no | 0 | DELETE:dz23_app, INSERT:dz23_app, SELECT:dz23_app, UPDATE:dz23_app |

## Notes

- This snapshot is a live catalog measurement, not a claim that policyless tables are safe.
- Policyless rows remain to be audited at the application layer, especially for tables whose scope is inferred only from naming and current route contracts.
- The `dz23_app` role currently has full CRUD grants on most tables, with narrower read-only or insert-only grants on audit and attestation tables.