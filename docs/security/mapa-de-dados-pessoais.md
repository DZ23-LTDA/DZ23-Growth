# Mapa de dados pessoais

Gerado do esquema do banco por `npm run privacidade:mapa` (em `backend`). Não edite à mão: mude a regra em
`backend/api/src/privacy/data-map/personal-data-map.ts` e gere de novo. O teste `seg-mapa-de-dados.integration.test.ts` compara este
arquivo com o banco e reprova coluna nova sem decisão.

São 372 tabelas; 331 guardam dado que identifica ou pode citar uma pessoa. Base legal e prazo são proposta técnica: a
validação é do advogado. Os prazos por classe vêm da matriz de guarda (`matriz-de-guarda.md`).

## Aceite dos termos

- **De quem:** Quem contrata
- **Para quê:** Provar quem aceitou os termos, de onde e quando
- **Base legal:** Exercício de direitos (art. 7º, VI)
- **Guarda:** classe 22 (Origem do aceite dos Termos de Uso e da Política de Privacidade (contratação do DZ23)), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `billing_consent_origins` | Acesso e aparelho: `browser`, `ip_hmac` |

## Contratação e assinatura

- **De quem:** Quem contrata
- **Para quê:** Contratar, cobrar e manter a assinatura do DZ23
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** Sem prazo próprio na matriz de guarda.

| Tabela | O que guarda |
|---|---|
| `billing_customers` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Contato: `email`<br>Texto livre (pode citar pessoas): `metadata`<br>Nome e identificação: `name` |
| `billing_events` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `metadata` |
| `billing_generation_pauses` | Pessoa do sistema (dono do registro ou quem fez): `updated_by` |
| `billing_onboarding_requests` | Nome e identificação: `company_name`, `owner_name`<br>Texto livre (pode citar pessoas): `error_message`, `metadata`<br>Contato: `owner_email`<br>Pessoa do sistema (dono do registro ou quem fez): `profile_onboarding_completed_by`, `user_id` |
| `billing_payment_movements` | Texto livre (pode citar pessoas): `reference` |
| `billing_trial_claims` | Documento: `document_hmac`<br>Contato: `email_hmac`<br>Acesso e aparelho: `origin_hmac` |
| `deployment_plans` | Pessoa do sistema (dono do registro ou quem fez): `applied_by`, `applying_by`, `created_by`, `reviewed_by` |
| `invoice_history` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `licenses` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `payment_attempts` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `plan_features` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `plans` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `subscription_audit` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `metadata` |
| `subscription_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `subscriptions` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `metadata` |

## Entrada e segurança da conta

- **De quem:** Usuários
- **Para quê:** Reconhecer a pessoa, proteger a conta e investigar acesso indevido
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** Sem prazo próprio na matriz de guarda.

| Tabela | O que guarda |
|---|---|
| `account_recovery_codes` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `auth_claim_tokens` | Contato: `accepted_by_email_hash`<br>Nome e identificação: `company_name` |
| `auth_login_attempts` | Contato: `email_hash`<br>Acesso e aparelho: `ip_hash`, `user_agent_hash`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `auth_otp_challenges` | Contato: `email_hash`<br>Acesso e aparelho: `otp_hash` |
| `auth_password_reset_tokens` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `auth_second_factor_deadlines` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `auth_second_factor_key_notices` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `auth_second_factor_requests` | Texto livre (pode citar pessoas): `reason`<br>Pessoa do sistema (dono do registro ou quem fez): `resolved_by`, `user_id` |
| `auth_session_audit_events` | Acesso e aparelho: `ip_hash`, `user_agent_hash`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `auth_sessions` | Acesso e aparelho: `device_label`, `ip_hash`, `previous_refresh_token_hash`, `refresh_token_hash`, `user_agent_hash`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `auth_team_invitations` | Contato: `invited_email_hash`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `external_identities` | Contato: `email_hash`<br>Nome e identificação: `subject_ref` |
| `external_identity_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `google_auth_identities` | Contato: `email`<br>Nome e identificação: `subject`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `passkey_challenges` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `user_credentials` | Acesso e aparelho: `password_hash`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `user_passkeys` | Acesso e aparelho: `credential_id`, `public_key`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `user_totp` | Acesso e aparelho: `recovery_codes_hash`, `secret_encrypted`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `user_totp_challenges` | Acesso e aparelho: `login_context`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |

## Avisos no aparelho

- **De quem:** Usuários
- **Para quê:** Entregar os avisos que a pessoa ligou
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** Até a pessoa desligar o aviso ou o aparelho deixar de responder.

| Tabela | O que guarda |
|---|---|
| `push_subscriptions` | Acesso e aparelho: `auth_secret`, `endpoint`, `p256dh`, `user_agent`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |

## Direitos do titular

- **De quem:** Titulares que fizeram pedido
- **Para quê:** Atender o pedido e provar que foi atendido
- **Base legal:** Obrigação legal (art. 7º, II)
- **Guarda:** Prazo da classe gravada em cada registro.

| Tabela | O que guarda |
|---|---|
| `privacy_audit_events` | Texto livre (pode citar pessoas): `metadata`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `privacy_erase_doubts` | Pessoa do sistema (dono do registro ou quem fez): `decided_by`<br>Texto livre (pode citar pessoas): `reason`<br>Nome e identificação: `sofia_ids` |
| `privacy_erase_jobs` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Nome e identificação: `party_ids`<br>Texto livre (pode citar pessoas): `response` |
| `privacy_erase_suspensions` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `decided_by`<br>Texto livre (pode citar pessoas): `decision_reason` |
| `privacy_erasure_requests` | Texto livre (pode citar pessoas): `reason`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `privacy_legal_hold_links` | Texto livre (pode citar pessoas): `value` |
| `privacy_legal_holds` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `released_by`, `updated_by`<br>Texto livre (pode citar pessoas): `reason`, `reference` |
| `privacy_purge_runs` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `privacy_retention_policies` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `validated_by` |
| `privacy_retention_records` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Documento: `retained_document_value`<br>Nome e identificação: `retained_name` |
| `privacy_subject_requests` | Pessoa do sistema (dono do registro ou quem fez): `completed_by`, `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `details`, `response`<br>Nome e identificação: `requester_name` |

## Pessoas (clientes e fornecedores)

- **De quem:** Clientes, fornecedores e vendedores
- **Para quê:** Cadastro de quem compra, vende ou representa a empresa
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** classe 7 (Dado cadastral (pessoa e contato)), o maior prazo dos registros ligados.

| Tabela | O que guarda |
|---|---|
| `parties` | Nome e identificação: `birth_date`, `name`, `trade_name`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by`<br>Documento: `document_value`, `foreign_tax_id`, `municipal_registration`, `state_registration`<br>Contato: `email`, `mobile`, `phone`<br>Texto livre (pode citar pessoas): `notes`, `search_text` |
| `party_addresses` | Endereço: `city`, `complement`, `district`, `postal_code`, `state`, `street`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `party_contacts` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Contato: `email`, `phone`<br>Nome e identificação: `name` |
| `salespeople` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`, `user_id`<br>Contato: `email`<br>Nome e identificação: `name` |

## Crédito

- **De quem:** Clientes
- **Para quê:** Avaliar o risco antes de vender a prazo
- **Base legal:** Proteção do crédito (art. 7º, X)
- **Guarda:** Sem prazo próprio na matriz de guarda.

| Tabela | O que guarda |
|---|---|
| `credit_checks` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `requested_by`, `updated_by` |

## Atendimento

- **De quem:** Contatos e atendentes
- **Para quê:** Conversar com o cliente e distribuir o atendimento
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** Sem prazo próprio na matriz de guarda.

| Tabela | O que guarda |
|---|---|
| `evolution_tenant_instances` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `inbox_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Texto livre (pode citar pessoas): `metadata` |
| `inbox_contacts` | Nome e identificação: `display_name`<br>Contato: `email`, `phone`<br>Pessoa do sistema (dono do registro ou quem fez): `private_to` |
| `inbox_conversations` | Pessoa do sistema (dono do registro ou quem fez): `assignee_actor_id`, `private_to`<br>Nome e identificação: `contact_id`, `customer_name`<br>Contato: `provider_conversation_id`<br>Texto livre (pode citar pessoas): `search_text` |
| `inbox_labels` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `inbox_macros` | Texto livre (pode citar pessoas): `body`, `title`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `inbox_messages` | Pessoa do sistema (dono do registro ou quem fez): `author_actor_id`, `private_to`<br>Texto livre (pode citar pessoas): `body`, `mentions` |
| `inbox_number_changes` | Pessoa do sistema (dono do registro ou quem fez): `changed_by`, `undone_by`<br>Texto livre (pode citar pessoas): `restore` |
| `inbox_team_members` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `whatsapp_channel_preference_audit` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |

## Sofia e agentes

- **De quem:** Contatos e usuários
- **Para quê:** Responder e executar o que foi pedido, com trilha do que a inteligência artificial fez
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** Sem prazo próprio na matriz de guarda.

| Tabela | O que guarda |
|---|---|
| `agent_execution_audit` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Acesso e aparelho: `attempted_agent_id_hash` |
| `agent_tool_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `agent_tool_grants` | Pessoa do sistema (dono do registro ou quem fez): `granted_by`, `revoked_by` |
| `agent_tool_kill_switches` | Pessoa do sistema (dono do registro ou quem fez): `changed_by`<br>Texto livre (pode citar pessoas): `reason` |
| `agent_tool_limits` | Pessoa do sistema (dono do registro ou quem fez): `updated_by` |
| `agent_tool_operations` | Pessoa do sistema (dono do registro ou quem fez): `approved_by`, `requested_by`<br>Texto livre (pode citar pessoas): `explanation` |
| `ai_memory_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `sofia_conversation_log` | Contato: `contact_wa_id` |
| `sofia_forget_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `sofia_forget_idempotency_records` | Texto livre (pode citar pessoas): `result_payload`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `sofia_human_queue` | Nome e identificação: `contact_name`<br>Contato: `contact_wa_id`<br>Texto livre (pode citar pessoas): `message_text`, `reason` |
| `sofia_media_files` | Contato: `contact_wa_id` |
| `sofia_response_evaluations` | Nome e identificação: `contact_id`<br>Pessoa do sistema (dono do registro ou quem fez): `evaluator_id`<br>Texto livre (pode citar pessoas): `note` |

## Contratos

- **De quem:** Clientes
- **Para quê:** Cobrança recorrente contratada
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** classe 6 (Contrato (venda recorrente) e mandato do Pix Automático), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `fin_pix_mandate_notices` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `message` |
| `fin_pix_mandates` | Financeiro: `authorization_payload`<br>Texto livre (pode citar pessoas): `cancel_reason`, `failure_message`<br>Pessoa do sistema (dono do registro ou quem fez): `cancelled_by`, `created_by`, `updated_by` |
| `recurring_billing_runs` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `sales_contract_adjustments` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `decided_by`, `updated_by`<br>Texto livre (pode citar pessoas): `note` |
| `sales_contract_billings` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `sales_contract_hand_charges` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `sales_contract_held_months` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `terms` |
| `sales_contract_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `description` |
| `sales_contracts` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `notes`, `search_text`, `terms` |

## Vendas e oportunidades

- **De quem:** Clientes e vendedores
- **Para quê:** Orçar, vender e pagar comissão
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** classe 1 (Título financeiro (a pagar/receber) e parcelas), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `catalog_categories` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `catalog_item_variants` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `catalog_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by` |
| `catalog_kit_components` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `commission_entries` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by` |
| `commission_payout_lines` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `commission_payouts` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by` |
| `commission_rules` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `crm_opportunities` | Nome e identificação: `contact_name`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `lost_reason`, `notes`, `search_text`, `title` |
| `crm_pipelines` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `crm_stage_history` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `crm_stages` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `price_list_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `price_lists` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `quote_share_email_sends` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Contato: `recipient_hash`, `recipient_masked` |
| `quote_share_links` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `decision_comment`<br>Acesso e aparelho: `decision_ip_hash`<br>Nome e identificação: `decision_name` |
| `sales_document_events` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `reason` |
| `sales_document_installments` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `sales_document_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `description` |
| `sales_documents` | Pessoa do sistema (dono do registro ou quem fez): `approved_discount_by`, `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `fiscal_notes`, `internal_notes`, `notes`, `search_text` |
| `sales_receivable_links` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `sales_settings` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |

## Extrato e banco

- **De quem:** Quem pagou ou recebeu
- **Para quê:** Conferir o extrato com os títulos
- **Base legal:** Obrigação legal (art. 7º, II)
- **Guarda:** classe 3 (Extrato bancário (linhas e arquivo importado)), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `card_acquirer_files` | Documento: `acquirer_document`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `file_name` |
| `card_acquirer_lines` | Documento: `acquirer_document`<br>Financeiro: `authorization_code`, `card_last4`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `card_reconciliation_matches` | Pessoa do sistema (dono do registro ou quem fez): `confirmed_by`, `created_by`, `undone_by`, `updated_by`<br>Texto livre (pode citar pessoas): `undo_reason` |
| `fin_bank_accounts` | Financeiro: `account_number`, `branch`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_bank_connection_accounts` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `unlinked_by`, `updated_by` |
| `fin_bank_connections` | Pessoa do sistema (dono do registro ou quem fez): `consent_granted_by`, `consent_revoked_by`, `created_by`, `updated_by`<br>Financeiro: `provider_accounts` |
| `fin_bank_transactions` | Documento: `counterparty_document`<br>Nome e identificação: `counterparty_name`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `description`, `search_text`<br>Financeiro: `fitid` |
| `fin_reconciliation_rules` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Financeiro: `match_text` |
| `fin_reconciliation_undos` | Texto livre (pode citar pessoas): `reason`<br>Pessoa do sistema (dono do registro ou quem fez): `undone_by` |
| `fin_reconciliations` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `note` |
| `fin_statement_imports` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `file_name` |
| `fin_statement_pdf_batches` | Pessoa do sistema (dono do registro ou quem fez): `concluded_by`, `created_by`, `reviewed_by`<br>Texto livre (pode citar pessoas): `file_label` |
| `fin_statement_pdf_lines` | Texto livre (pode citar pessoas): `description`<br>Documento: `document`<br>Financeiro: `extracted_description`<br>Pessoa do sistema (dono do registro ou quem fez): `updated_by` |

## Razão e contabilidade

- **De quem:** Equipe
- **Para quê:** Escrituração da empresa
- **Base legal:** Obrigação legal (art. 7º, II)
- **Guarda:** classe 2 (Baixas, estornos, razão e transferências), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `accounting_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`, `created_by`<br>Texto livre (pode citar pessoas): `payload` |
| `fin_ledger_entries` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `description` |

## Financeiro

- **De quem:** Clientes, fornecedores e equipe
- **Para quê:** Contas a pagar e a receber, cobranças e pagamentos
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** classe 1 (Título financeiro (a pagar/receber) e parcelas), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `fin_allocations` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fin_approval_policies` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_categories` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `search_text` |
| `fin_category_closed_groups` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fin_charge_payment_rechecks` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_charges` | Financeiro: `barcode`, `linha_digitavel`, `pix_copia_cola`<br>Texto livre (pode citar pessoas): `cancel_reason`, `description`, `failure_message`, `terms`<br>Pessoa do sistema (dono do registro ou quem fez): `cancelled_by`, `created_by`, `updated_by`<br>Nome e identificação: `payer` |
| `fin_cost_centers` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_dda_boletos` | Documento: `beneficiary_document`<br>Nome e identificação: `beneficiary_name`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `decided_by`, `updated_by`<br>Texto livre (pode citar pessoas): `ignore_reason`<br>Financeiro: `linha_digitavel` |
| `fin_document_attachments` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `file_name` |
| `fin_documents` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `description`, `notes`, `search_text` |
| `fin_dre_closed_layouts` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `lines` |
| `fin_dre_layouts` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_dre_lines` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_dunning_dispatches` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_dunning_messages` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_dunning_policies` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_dunning_steps` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_installments` | Texto livre (pode citar pessoas): `cancel_reason`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by` |
| `fin_late_facts` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `resolved_by`<br>Texto livre (pode citar pessoas): `resolution_note` |
| `fin_party_dunning_prefs` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `reason` |
| `fin_payment_approvals` | Pessoa do sistema (dono do registro ou quem fez): `approver_id`<br>Texto livre (pode citar pessoas): `reason` |
| `fin_payment_batch_items` | Texto livre (pode citar pessoas): `cancel_reason`, `failure_reason`<br>Pessoa do sistema (dono do registro ou quem fez): `cancelled_by`, `created_by`, `updated_by` |
| `fin_payment_batches` | Texto livre (pode citar pessoas): `cancel_reason`, `description`<br>Pessoa do sistema (dono do registro ou quem fez): `cancelled_by`, `created_by`, `items_updated_by`, `sent_by`, `submitted_by`, `updated_by` |
| `fin_period_lock_events` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `fin_period_locks` | Pessoa do sistema (dono do registro ou quem fez): `updated_by` |
| `fin_pix_webhook_hooks` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `revoked_by`, `updated_by` |
| `fin_recurrence_runs` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fin_recurrences` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `description`, `template` |
| `fin_refund_notices` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fin_renegotiation_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fin_renegotiations` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `fin_settings` | Pessoa do sistema (dono do registro ou quem fez): `updated_by` |
| `fin_settlements` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `fin_transfers` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `description`, `reason` |
| `fin_unapplied_payments` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `resolved_by`, `updated_by`<br>Texto livre (pode citar pessoas): `reason`, `resolution_note` |

## Notas e transporte

- **De quem:** Destinatários, remetentes, motoristas e equipe
- **Para quê:** Emitir, receber e guardar documento fiscal
- **Base legal:** Obrigação legal (art. 7º, II)
- **Guarda:** classe 5 (Nota fiscal (F4)), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `fiscal_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Texto livre (pode citar pessoas): `reference` |
| `fiscal_authority_divergences` | Pessoa do sistema (dono do registro ou quem fez): `reviewed_by` |
| `fiscal_auto_issue_pendings` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `resolved_by`<br>Texto livre (pode citar pessoas): `message` |
| `fiscal_auto_issue_settings` | Pessoa do sistema (dono do registro ou quem fez): `enabled_by`, `updated_by` |
| `fiscal_batch_exports` | Pessoa do sistema (dono do registro ou quem fez): `requested_by` |
| `fiscal_certificate_expiry_alerts` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_certificate_removal_intents` | Texto livre (pode citar pessoas): `reason`<br>Pessoa do sistema (dono do registro ou quem fez): `requested_by` |
| `fiscal_certificate_removals` | Texto livre (pode citar pessoas): `reason`<br>Pessoa do sistema (dono do registro ou quem fez): `removed_by` |
| `fiscal_certificates` | Documento: `cnpj`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Nome e identificação: `root_subject` |
| `fiscal_company_tax_rules` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `superseded_by`, `validated_by`<br>Texto livre (pode citar pessoas): `notes` |
| `fiscal_content_declaration_items` | Texto livre (pode citar pessoas): `additional_info`, `description` |
| `fiscal_content_declarations` | Texto livre (pode citar pessoas): `additional_info`<br>Documento: `carrier_cnpj`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fiscal_correction_letters` | Texto livre (pode citar pessoas): `changes`, `correction_text`, `rejection_message`<br>Pessoa do sistema (dono do registro ou quem fez): `requested_by` |
| `fiscal_deliveries` | Contato: `recipient_hash`, `recipient_mask`<br>Pessoa do sistema (dono do registro ou quem fez): `requested_by` |
| `fiscal_delivery_settings` | Contato: `accountant_email`<br>Pessoa do sistema (dono do registro ou quem fez): `updated_by` |
| `fiscal_document_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Texto livre (pode citar pessoas): `message`, `result` |
| `fiscal_document_files` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_document_origins` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_documents` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `origin_owner_id`<br>Financeiro: `provider_request`, `provider_response`<br>Texto livre (pode citar pessoas): `reference`, `rejection_message`, `search_text` |
| `fiscal_establishment_secrets` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fiscal_gas_readings` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_gas_units` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fiscal_manifest_contractors` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_manifest_dfe_inclusions` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_manifest_drivers` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_manifest_trailers` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_manifest_unloadings` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_manifests` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by` |
| `fiscal_nfcom_product_profiles` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `fiscal_nfcom_subscribers` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Contato: `main_terminal` |
| `fiscal_number_voids` | Texto livre (pode citar pessoas): `justification`, `rejection_message`<br>Pessoa do sistema (dono do registro ou quem fez): `requested_by` |
| `fiscal_operation_rules` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `superseded_by`, `validated_by` |
| `fiscal_price_compositions` | Texto livre (pode citar pessoas): `correction_reason`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_profile_versions` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `superseded_by`<br>Texto livre (pode citar pessoas): `reason` |
| `fiscal_provider_preference_audit` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `fiscal_quota_refunds` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `reason` |
| `fiscal_received_documents` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Documento: `issuer_cnpj`, `recipient_cnpj`<br>Nome e identificação: `issuer_name` |
| `fiscal_received_manifestation_alerts` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `fiscal_received_manifestations` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Texto livre (pode citar pessoas): `justification`, `rejection_message`, `result` |
| `fiscal_received_product_imports` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `result` |
| `fiscal_received_settings` | Pessoa do sistema (dono do registro ou quem fez): `decided_by` |
| `fiscal_reference_loads` | Pessoa do sistema (dono do registro ou quem fez): `loaded_by` |
| `fiscal_return_holds` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `fiscal_return_requests` | Endereço: `complement`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_user_id`<br>Texto livre (pode citar pessoas): `lines`, `original` |
| `fiscal_sale_note_marks` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `undone_by`<br>Texto livre (pode citar pessoas): `reason`, `undone_reason` |
| `fiscal_settlement_links` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `reason` |
| `fiscal_standing_approval_revocations` | Texto livre (pode citar pessoas): `reason`<br>Pessoa do sistema (dono do registro ou quem fez): `revoked_by` |
| `fiscal_standing_approvals` | Pessoa do sistema (dono do registro ou quem fez): `approved_by` |
| `fiscal_tax_calculations` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `result` |
| `fiscal_tax_rules` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `validated_by`<br>Texto livre (pode citar pessoas): `notes` |
| `transport_carrier_settings` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Documento: `rntrc` |
| `transport_drivers` | Documento: `cpf`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Nome e identificação: `name` |
| `transport_service_components` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `transport_service_deliveries` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `transport_service_documents` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `transport_service_parties` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `transport_services` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by` |
| `transport_vehicles` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Documento: `owner_rntrc`, `plate`, `renavam` |

## Ordem de serviço e agenda

- **De quem:** Clientes e técnicos
- **Para quê:** Marcar, executar e provar o serviço
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** classe 19 (Ordem de serviço (fotos e traço da assinatura do cliente)), 60 meses.

| Tabela | O que guarda |
|---|---|
| `appointment_requests` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `appointments` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `professional_member_id`, `updated_by`<br>Texto livre (pode citar pessoas): `notes`, `title` |
| `professional_time_off` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `professional_member_id`<br>Texto livre (pode citar pessoas): `reason` |
| `professional_working_hours` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `professional_member_id`, `updated_by` |
| `service_order_acceptances` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Documento: `signer_document`<br>Nome e identificação: `signer_name` |
| `service_order_attachments` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `purged_by`, `removed_by` |
| `service_order_checklist_answers` | Texto livre (pode citar pessoas): `answer_text`<br>Pessoa do sistema (dono do registro ou quem fez): `answered_by` |
| `service_order_checklist_templates` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `service_order_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Texto livre (pode citar pessoas): `reason` |
| `service_order_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `description` |
| `service_order_labor_entries` | Pessoa do sistema (dono do registro ou quem fez): `approved_by`, `created_by`, `technician_member_id`, `updated_by`<br>Texto livre (pode citar pessoas): `cancel_reason` |
| `service_order_part_movements` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `service_order_requests` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `service_order_settings` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `service_orders` | Texto livre (pode citar pessoas): `cancel_reason`, `diagnosis`, `equipment_description`, `reported_issue`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `technician_member_id`, `updated_by`, `vendor_member_id` |

## Estoque e compras

- **De quem:** Equipe
- **Para quê:** Saber quem comprou, recebeu e movimentou
- **Base legal:** Legítimo interesse (art. 7º, IX)
- **Guarda:** classe 1 (Título financeiro (a pagar/receber) e parcelas), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `inventory_bills_of_materials` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `notes` |
| `inventory_blocks` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `inventory_bom_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `inventory_count_items` | Pessoa do sistema (dono do registro ou quem fez): `counted_by`, `created_by` |
| `inventory_counts` | Pessoa do sistema (dono do registro ou quem fez): `approved_by`, `cancelled_by`, `closed_by`, `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `cancel_reason`, `reason` |
| `inventory_item_stock` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `inventory_location_balances` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `inventory_locations` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `inventory_lot_expiry_alerts` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `inventory_lots` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `inventory_reservations` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `reason` |
| `inventory_settings` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `inventory_stock_balances` | Pessoa do sistema (dono do registro ou quem fez): `updated_by` |
| `inventory_stock_movements` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `inventory_transfer_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `inventory_transfers` | Texto livre (pode citar pessoas): `cancel_reason`, `reason`<br>Pessoa do sistema (dono do registro ou quem fez): `cancelled_by`, `completed_by`, `created_by`, `updated_by` |
| `production_order_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `production_orders` | Texto livre (pode citar pessoas): `cancel_reason`, `reason`, `reverse_reason`<br>Pessoa do sistema (dono do registro ou quem fez): `cancelled_by`, `completed_by`, `created_by`, `reversed_by`, `updated_by` |
| `purchase_approval_rules` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `purchase_cost_alerts` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `purchase_note_receipt_dismissals` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `purchase_order_events` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `details` |
| `purchase_order_lines` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `description` |
| `purchase_orders` | Pessoa do sistema (dono do registro ou quem fez): `approved_by`, `cancelled_by`, `created_by`, `submitted_by`, `updated_by`<br>Texto livre (pode citar pessoas): `cancel_reason`, `notes` |
| `purchase_quotation_items` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `purchase_quotation_proposals` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `purchase_quotation_suppliers` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `responded_by`<br>Texto livre (pode citar pessoas): `terms` |
| `purchase_quotations` | Texto livre (pode citar pessoas): `cancel_reason`, `notes`<br>Pessoa do sistema (dono do registro ou quem fez): `closed_by`, `created_by`, `updated_by` |
| `purchase_receipt_divergences` | Pessoa do sistema (dono do registro ou quem fez): `accepted_by`, `created_by` |
| `purchase_receipt_line_reform_taxes` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `purchase_receipt_lines` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `purchase_receipts` | Texto livre (pode citar pessoas): `cancel_reason`<br>Pessoa do sistema (dono do registro ou quem fez): `cancelled_by`, `confirmed_by`, `created_by`, `updated_by` |
| `purchase_return_lines` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `purchase_returns` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `purchase_supplier_product_links` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `purchase_xml_entries` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |

## Caixa

- **De quem:** Clientes e operadores
- **Para quê:** Vender no balcão e fechar o turno
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** classe 1 (Título financeiro (a pagar/receber) e parcelas), até 31/12 do 5º ano depois do fato.

| Tabela | O que guarda |
|---|---|
| `pos_card_transactions` | Documento: `acquirer_cnpj`<br>Financeiro: `authorization_code`, `card_last4`<br>Texto livre (pode citar pessoas): `cancel_reason`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `pos_cash_movements` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `operator`<br>Texto livre (pode citar pessoas): `reason` |
| `pos_cash_registers` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `operator`, `updated_by`<br>Texto livre (pode citar pessoas): `notes` |
| `pos_devices` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `deactivated_by`, `updated_by` |
| `pos_finalize_idempotency` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `pos_finance_ledger_entries` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `pos_offline_sales` | Pessoa do sistema (dono do registro ou quem fez): `approval_decided_by`, `created_by`, `resolved_by`, `updated_by`<br>Texto livre (pode citar pessoas): `approval_note`, `payload`, `reason_message` |
| `pos_sale_integration_outbox` | Texto livre (pode citar pessoas): `payload` |
| `pos_sale_sales_sync` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `pos_sales` | Texto livre (pode citar pessoas): `cancel_reason`, `observations`<br>Pessoa do sistema (dono do registro ou quem fez): `canceled_by`, `created_by`, `updated_by`<br>Nome e identificação: `vendor` |
| `pos_settings` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `pos_shift_closing_lines` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `justification` |
| `pos_shift_events` | Pessoa do sistema (dono do registro ou quem fez): `approved_by`, `created_by`<br>Texto livre (pode citar pessoas): `payload`, `reason` |
| `pos_terminals` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |

## Arquivos

- **De quem:** Quem enviou e quem é citado no arquivo
- **Para quê:** Guardar e compartilhar os arquivos da empresa
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** Sem prazo próprio na matriz de guarda.

| Tabela | O que guarda |
|---|---|
| `document_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `document_shares` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `document_upload_sessions` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `filename` |
| `storage_audit_events` | Texto livre (pode citar pessoas): `filename`<br>Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `tenant_asset_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `tenant_assets` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `filename` |
| `tenant_documents` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `filename` |

## Relatórios

- **De quem:** Equipe
- **Para quê:** Gerar e enviar relatório a quem foi autorizado
- **Base legal:** Legítimo interesse (art. 7º, IX)
- **Guarda:** classe 20 (Exportação de relatório (arquivo transitório)), 7 dias.

| Tabela | O que guarda |
|---|---|
| `report_definition_versions` | Pessoa do sistema (dono do registro ou quem fez): `created_by`<br>Texto livre (pode citar pessoas): `definition` |
| `report_definitions` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `definition`, `description` |
| `report_deliveries` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `recipient_user_id`<br>Texto livre (pode citar pessoas): `reason` |
| `report_delivery_reservations` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `recipient_user_id` |
| `report_exports` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `requested_by`, `updated_by`<br>Texto livre (pode citar pessoas): `filters` |
| `report_saved_views` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `filters` |
| `report_schedule_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`, `created_by`<br>Texto livre (pode citar pessoas): `reason` |
| `report_schedule_recipients` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `user_id` |
| `report_schedules` | Pessoa do sistema (dono do registro ou quem fez): `authorized_by`, `created_by`, `owner_id`, `updated_by`<br>Texto livre (pode citar pessoas): `filters` |

## Importação de planilha

- **De quem:** Pessoas da planilha enviada
- **Para quê:** Trazer os cadastros da empresa
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** Sem prazo próprio na matriz de guarda.

| Tabela | O que guarda |
|---|---|
| `data_import_batches` | Texto livre (pode citar pessoas): `commit_result`, `file_name`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `data_import_rows` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `normalized`, `raw` |
| `legacy_migration_reports` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |

## Trilha de auditoria

- **De quem:** Equipe
- **Para quê:** Saber quem fez o quê
- **Base legal:** Legítimo interesse (art. 7º, IX)
- **Guarda:** classe 8 (Trilha de auditoria (negócio)), o maior prazo dos registros ligados.

| Tabela | O que guarda |
|---|---|
| `audit_trail` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Texto livre (pode citar pessoas): `changes`, `summary`<br>Acesso e aparelho: `ip_hash` |
| `developer_api_key_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Acesso e aparelho: `source_ip_hash` |
| `integration_connection_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `integration_oauth_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `observability_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `observability_integration_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `operational_onboarding_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `platform_stopped_work_retries` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `secret_rotation_attestations` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `tenant_branding_audit_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `workspace_activity_events` | Pessoa do sistema (dono do registro ou quem fez): `actor_id`<br>Texto livre (pode citar pessoas): `snapshot` |

## Avisos de provedores e operação

- **De quem:** Equipe e quem paga
- **Para quê:** Ligar os serviços externos e investigar falha
- **Base legal:** Legítimo interesse (art. 7º, IX)
- **Guarda:** classe 4 (Corpo bruto do aviso do provedor de cobrança), 180 dias.

| Tabela | O que guarda |
|---|---|
| `developer_api_keys` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `description`<br>Acesso e aparelho: `ip_allowlist` |
| `email_delivery_operations` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `feature_flags` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `integration_oauth_grants` | Nome e identificação: `external_account_label` |
| `integration_oauth_states` | Pessoa do sistema (dono do registro ou quem fez): `actor_id` |
| `observability_incidents` | Texto livre (pode citar pessoas): `message`<br>Pessoa do sistema (dono do registro ou quem fez): `opened_by`, `resolved_by` |
| `observability_metric_snapshots` | Pessoa do sistema (dono do registro ou quem fez): `ingested_by` |
| `provider_health_checks` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `message` |
| `provider_unknown_refunds` | Texto livre (pode citar pessoas): `close_reason`<br>Pessoa do sistema (dono do registro ou quem fez): `closed_by` |
| `usage_counters` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by` |
| `webhook_events` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `resolved_by`<br>Texto livre (pode citar pessoas): `resolution_reason` |

## Empresa e equipe

- **De quem:** Donos e equipe
- **Para quê:** Identificar a empresa e dar acesso a cada pessoa
- **Base legal:** Execução de contrato (art. 7º, V)
- **Guarda:** Sem prazo próprio na matriz de guarda.

| Tabela | O que guarda |
|---|---|
| `business_unit_memberships` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `user_id` |
| `business_units` | Pessoa do sistema (dono do registro ou quem fez): `created_by` |
| `companies` | Nome e identificação: `name` |
| `company_establishments` | Endereço: `address_number`, `complement`, `district`, `postal_code`, `street`<br>Documento: `cnpj`, `municipal_registration`, `state_registration`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Nome e identificação: `name` |
| `company_memberships` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `company_settings` | Endereço: `address`, `address_number`, `city`, `complement`, `neighborhood`, `postal_code`, `state`<br>Documento: `cnpj`, `municipal_registration`, `state_registration`<br>Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Contato: `email`, `phone`, `website`<br>Nome e identificação: `legal_name`, `trade_name` |
| `tenant_branding` | Pessoa do sistema (dono do registro ou quem fez): `updated_by` |
| `tenant_memberships` | Pessoa do sistema (dono do registro ou quem fez): `user_id` |
| `tenants` | Nome e identificação: `name` |
| `workspace_records` | Pessoa do sistema (dono do registro ou quem fez): `created_by`, `updated_by`<br>Texto livre (pode citar pessoas): `data`, `search_text` |
| `workspaces` | Texto livre (pode citar pessoas): `metadata` |
