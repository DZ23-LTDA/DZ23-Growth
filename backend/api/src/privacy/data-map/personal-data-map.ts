import { retentionPolicy } from '../retention/retention-policy.js';

import type { RetentionPolicyClass } from '../retention/retention-policy.js';

/**
 * Mapa de dados pessoais: o que o banco guarda de pessoas, para quê, com que base e por quanto tempo. As colunas saem do catálogo do
 * Postgres; aqui mora só o que o catálogo não sabe. Coluna de texto que nenhuma regra reconhece, e tabela com dado de pessoa sem
 * finalidade escrita, reprovam a conferência: quem cria a coluna decide, na mesma mudança, se ela guarda dado de alguém.
 */
export interface CatalogColumn { table: string; column: string; type: string }

export const DATA_CATEGORIES = {
  identificacao: 'Nome e identificação',
  documento: 'Documento',
  contato: 'Contato',
  endereco: 'Endereço',
  financeiro: 'Financeiro',
  acesso: 'Acesso e aparelho',
  texto_livre: 'Texto livre (pode citar pessoas)',
  equipe: 'Pessoa do sistema (dono do registro ou quem fez)',
} as const;
export type DataCategory = keyof typeof DATA_CATEGORIES;

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/u));

/** O nome da coluna basta. Vale antes das regras de coluna técnica. */
const PERSONAL: Readonly<Record<DataCategory, ReadonlySet<string>>> = {
  identificacao: words(`owner_name contact_name customer_name requester_name signer_name retained_name decision_name counterparty_name beneficiary_name display_name
    trade_name legal_name issuer_name company_name external_account_label birth_date root_subject subject subject_ref payer party_ids vendor sofia_ids contact_id`),
  documento: words(`cpf cnpj document document_value document_hmac document_number counterparty_document beneficiary_document signer_document retained_document_value acquirer_document acquirer_cnpj
    issuer_cnpj recipient_cnpj carrier_cnpj foreign_tax_id state_registration municipal_registration renavam plate rntrc owner_rntrc`),
  contato: words(`email email_hash email_hmac owner_email accountant_email invited_email_hash accepted_by_email_hash phone mobile website contact_wa_id provider_conversation_id recipient_mask recipient_masked
    recipient_hash main_terminal`),
  endereco: words('address address_number street number_address complement district neighborhood city postal_code state'),
  financeiro: words(`account_number branch card_last4 linha_digitavel barcode pix_copia_cola authorization_payload provider_accounts extracted_description match_text
    fitid authorization_code provider_request provider_response`),
  acesso: words(`browser user_agent user_agent_hash ip_hash ip_hmac ip_allowlist source_ip_hash decision_ip_hash origin_hmac device_label endpoint token p256dh auth_secret credential_id public_key
    password_hash otp_hash secret_encrypted recovery_codes_hash login_context attempted_agent_id_hash refresh_token_hash previous_refresh_token_hash`),
  texto_livre: words(`notes note fiscal_notes internal_notes observations additional_info description reason cancel_reason message message_text body answer_text decision_comment decision_reason
    resolution_note resolution_reason reverse_reason undo_reason undone_reason correction_reason approval_note reported_issue diagnosis equipment_description explanation correction_text justification lost_reason title details changes summary snapshot data
    raw normalized search_text metadata payload result_payload original response file_name filename file_label mentions ignore_reason close_reason failure_message failure_reason error_message rejection_message reason_message
    restore reference terms commit_result template filters definition value lines result`),
  equipe: words(`actor_id user_id owner_id owner_user_id origin_owner_id operator private_to responded_by approver_id assignee_actor_id author_actor_id professional_member_id technician_member_id vendor_member_id
    recipient_user_id evaluator_id actor_user_id`),
};
const TEAM = /_by$/u;

/** `name`, `code` e afins só dizem algo de uma pessoa nestas tabelas. */
const PERSONAL_IN: Readonly<Record<string, ReadonlySet<string>>> = {
  name: words('users parties party_contacts salespeople billing_customers transport_drivers transport_service_parties companies tenants company_establishments inbox_contacts'),
};
/** Mesmo nome, outro assunto: nestas tabelas a coluna não é de pessoa. */
const NOT_PERSONAL_IN: Readonly<Record<string, ReadonlySet<string>>> = {
  state: words('inbox_channel_health fiscal_correction_letters fiscal_number_voids fiscal_settlement_links card_reconciliation_matches pos_offline_sales'),
  subject: words('fiscal_certificates'),
  document_number: words('fin_documents fiscal_sale_note_marks'),
  display_name: words('channel_routing'),
  endpoint: words('observability_integrations'),
  description: words('fiscal_reference_codes catalog_items'),
  search_text: words('fiscal_reference_codes catalog_items'),
  title: words('privacy_retention_policies'),
  value: words('index_rates'),
};

/** Colunas que não falam de pessoa. Nome novo que não caia aqui nem acima pede uma decisão. */
const TECHNICAL = new RegExp(`(?:${[
  '_id', '_ids', '_key', '_keys', '_hash', '_sha256', '_hmac', '_digest', '_fingerprint', '_status', '_state', '_kind', '_type', '_types', '_mode', '_code', '_codes', '_version', '_policy', '_class', '_ibge', '_uf', '_ref',
  '_envelope', '_source', '_scope', '_format', '_rule', '_method', '_environment', '_ppm', '_group', '_groups', '_algorithm', '_act', '_article', '_url', '_model', '_models', '_provider', '_providers', '_frequency', '_on', '_date', '_nsu', '_of', '_token',
].join('|')})$`, 'u');
const TECHNICAL_NAMES = words(`id action actions activated_modules adjusted adjustment_index after_month after_period applies_to attention_reason attributes authority availability base basis billing_reason brand brand_name bucket business_branch
  business_hours business_subtype cargo_ncm cargo_product cargo_quantities cargo_unit cclass cclasstrib cest cfop cfop_export cfop_internal cfop_interstate challenge channel channels check_number class_description closed_through cnae cnae_secondary
  code collection_name color column_map commission_tax_base company_slug comparison competence component_manifest confirmed_items conflicts consumer contract_competence country country_bacen counts crt csosn cst cst_ibs_cbs ctribnac currency cursor decision decline_reason
  direction discount_until effect emitter_role environment equipment_serial errors event event_marker expected finance_outcome fingerprint fiscal_operation_nature fiscal_provider_override foreign_tax_id_absence_reason format formula frequency from_through field
  gtin held_event ibs_cbs_regime identity_check ind_op input installments instance_name institution_name insurance integration intent interval invoice_supplier_regime issuer item_label items jobs kept_lines key kind kit_components kit_pricing label last_reason layout lease_owner legal_basis legal_nature limits
  loading_cities manifestation_deadline marketplace_site masked_token match menu_pinned meter_serial method migration mime modal mode model models module month name nbs next_interval ncm decided_holds niche_package not_migrated nsu number operation operation_nature
  opted_out_via origin os_service outcome ownership payment_terms pending_operation period_from period_to permission permissions pis_cofins_regime plan platform prefix primary_color priority project proof protocol provider
  purchase_unit purpose qdrant_collection queue queues quote_footer reasons receipt_signature received recommendation redirect_uri reference_fact refusal regime replaces_reference resolution resource retention_until risk_band role roles
  route_ufs rule rules scenarios scheduled_for scope scopes segment sensitivity serial_number series service service_code_lc116 service_description service_settings services severity sha256 shown_text skip_reason sku slug source
  source_commit source_document_file source_domain source_entity split_reference status status_after status_before suspended_reason sync_cursor tags taker target tax_base tax_regime taxes taxpayer_indicator tenant_slug time_zone timezone
  through_month to_through tool_name transports treatment trigger txid type uf unavailable_modules undo_result unit valid_from valid_to valid_until value_origin visibility warning warnings whatsapp_template_language whatsapp_template_name`);
/** Número, data com hora, sim ou não: sozinhos não identificam ninguém e não pedem decisão. */
const TEXT_LIKE = /^(?:text|character|varchar|uuid|json|jsonb|bytea|inet|cidr|citext|date|ARRAY)/iu;

export type ColumnKind = DataCategory | 'tecnica' | 'sem_decisao';

export function classifyColumn({ table, column, type }: CatalogColumn): ColumnKind {
  if (!TEXT_LIKE.test(type)) return 'tecnica';
  if (!NOT_PERSONAL_IN[column]?.has(table)) {
    for (const [category, names] of Object.entries(PERSONAL) as Array<[DataCategory, ReadonlySet<string>]>) if (names.has(column)) return category;
    if (PERSONAL_IN[column]?.has(table)) return 'identificacao';
  }
  if (TEAM.test(column)) return 'equipe';
  if (TECHNICAL.test(column) || TECHNICAL_NAMES.has(column) || NOT_PERSONAL_IN[column]?.has(table)) return 'tecnica';
  return 'sem_decisao';
}

/** Bases legais da LGPD (arts. 7º e 10), do modo como cada área as usa. Proposta técnica: a validação é do advogado. */
const BASIS = {
  contrato: 'Execução de contrato (art. 7º, V)',
  obrigacao: 'Obrigação legal (art. 7º, II)',
  direitos: 'Exercício de direitos (art. 7º, VI)',
  legitimo: 'Legítimo interesse (art. 7º, IX)',
  credito: 'Proteção do crédito (art. 7º, X)',
} as const;

interface Area { name: string; tables: RegExp; people: string; purpose: string; basis: keyof typeof BASIS; retention: RetentionPolicyClass | string }

/** Sem prazo escrito na matriz: aparece assim no mapa, para ninguém supor um prazo que não existe. */
const NO_TERM = 'Sem prazo próprio na matriz de guarda';

const AREAS: readonly Area[] = [
  { name: 'Aceite dos termos', tables: /^billing_consent_origins$/u, people: 'Quem contrata', purpose: 'Provar quem aceitou os termos, de onde e quando', basis: 'direitos', retention: 'aceite_termos' },
  { name: 'Contratação e assinatura', tables: /^(?:billing_|subscription|invoice_history|payment_attempts|licenses|deployment_plans|plans$|plan_)/u, people: 'Quem contrata', purpose: 'Contratar, cobrar e manter a assinatura do DZ23', basis: 'contrato', retention: NO_TERM },
  { name: 'Entrada e segurança da conta', tables: /^(?:account_|auth_|user|apple_auth|google_auth|passkey_|external_(?:identit|session|access))/u, people: 'Usuários', purpose: 'Reconhecer a pessoa, proteger a conta e investigar acesso indevido', basis: 'contrato', retention: NO_TERM },
  { name: 'Avisos no aparelho', tables: /^push_subscriptions$/u, people: 'Usuários', purpose: 'Entregar os avisos que a pessoa ligou', basis: 'contrato', retention: 'Até a pessoa desligar o aviso ou o aparelho deixar de responder' },
  { name: 'Direitos do titular', tables: /^privacy_/u, people: 'Titulares que fizeram pedido', purpose: 'Atender o pedido e provar que foi atendido', basis: 'obrigacao', retention: 'Prazo da classe gravada em cada registro' },
  { name: 'Pessoas (clientes e fornecedores)', tables: /^(?:part(?:y|ies)|salespeople$)/u, people: 'Clientes, fornecedores e vendedores', purpose: 'Cadastro de quem compra, vende ou representa a empresa', basis: 'contrato', retention: 'cadastro' },
  { name: 'Crédito', tables: /^credit_checks$/u, people: 'Clientes', purpose: 'Avaliar o risco antes de vender a prazo', basis: 'credito', retention: NO_TERM },
  { name: 'Atendimento', tables: /^(?:inbox_|channel_routing|evolution_|whatsapp_)/u, people: 'Contatos e atendentes', purpose: 'Conversar com o cliente e distribuir o atendimento', basis: 'contrato', retention: NO_TERM },
  { name: 'Sofia e agentes', tables: /^(?:sofia_|agent_|ai_)/u, people: 'Contatos e usuários', purpose: 'Responder e executar o que foi pedido, com trilha do que a inteligência artificial fez', basis: 'contrato', retention: NO_TERM },
  { name: 'Contratos', tables: /^(?:sales_contract|recurring_billing|fin_pix_mandate)/u, people: 'Clientes', purpose: 'Cobrança recorrente contratada', basis: 'contrato', retention: 'contrato' },
  { name: 'Vendas e oportunidades', tables: /^(?:sales_|crm_|quote_share|commission|price_list|catalog_|index_rates)/u, people: 'Clientes e vendedores', purpose: 'Orçar, vender e pagar comissão', basis: 'contrato', retention: 'titulo' },
  { name: 'Extrato e banco', tables: /^(?:fin_(?:bank|statement|reconciliation)|card_)/u, people: 'Quem pagou ou recebeu', purpose: 'Conferir o extrato com os títulos', basis: 'obrigacao', retention: 'extrato' },
  { name: 'Razão e contabilidade', tables: /^(?:fin_ledger_entries|accounting_)/u, people: 'Equipe', purpose: 'Escrituração da empresa', basis: 'obrigacao', retention: 'razao' },
  { name: 'Financeiro', tables: /^fin_/u, people: 'Clientes, fornecedores e equipe', purpose: 'Contas a pagar e a receber, cobranças e pagamentos', basis: 'contrato', retention: 'titulo' },
  { name: 'Notas e transporte', tables: /^(?:fiscal_|transport_)/u, people: 'Destinatários, remetentes, motoristas e equipe', purpose: 'Emitir, receber e guardar documento fiscal', basis: 'obrigacao', retention: 'nota_fiscal' },
  { name: 'Ordem de serviço e agenda', tables: /^(?:service_order|appointment|professional_)/u, people: 'Clientes e técnicos', purpose: 'Marcar, executar e provar o serviço', basis: 'contrato', retention: 'ordem_servico' },
  { name: 'Estoque e compras', tables: /^(?:inventory_|purchase_|production_)/u, people: 'Equipe', purpose: 'Saber quem comprou, recebeu e movimentou', basis: 'legitimo', retention: 'titulo' },
  { name: 'Caixa', tables: /^pos_/u, people: 'Clientes e operadores', purpose: 'Vender no balcão e fechar o turno', basis: 'contrato', retention: 'titulo' },
  { name: 'Arquivos', tables: /^(?:document_|tenant_(?:document|asset)|storage_)/u, people: 'Quem enviou e quem é citado no arquivo', purpose: 'Guardar e compartilhar os arquivos da empresa', basis: 'contrato', retention: NO_TERM },
  { name: 'Relatórios', tables: /^report_/u, people: 'Equipe', purpose: 'Gerar e enviar relatório a quem foi autorizado', basis: 'legitimo', retention: 'exportacao_relatorio' },
  { name: 'Importação de planilha', tables: /^(?:data_import_|legacy_migration)/u, people: 'Pessoas da planilha enviada', purpose: 'Trazer os cadastros da empresa', basis: 'contrato', retention: NO_TERM },
  { name: 'Trilha de auditoria', tables: /^(?:audit_trail|.*_audit(?:_events)?|workspace_activity_events|platform_stopped_work_retries|secret_rotation_.*)$/u, people: 'Equipe', purpose: 'Saber quem fez o quê', basis: 'legitimo', retention: 'auditoria' },
  { name: 'Avisos de provedores e operação', tables: /^(?:provider_|webhook_events|observability_|integration_|email_delivery|scheduler_|feature_flags|usage_counters|developer_)/u, people: 'Equipe e quem paga', purpose: 'Ligar os serviços externos e investigar falha', basis: 'legitimo', retention: 'aviso_provedor' },
  { name: 'Empresa e equipe', tables: /^(?:compan|tenant|business_unit|workspace|access_profile|operational_onboarding)/u, people: 'Donos e equipe', purpose: 'Identificar a empresa e dar acesso a cada pessoa', basis: 'contrato', retention: NO_TERM },
];

export function areaOf(table: string): Area | undefined {
  return AREAS.find((area) => area.tables.test(table));
}

export interface PersonalDataMap { markdown: string; undecided: string[]; withoutArea: string[] }

export function buildPersonalDataMap(columns: readonly CatalogColumn[]): PersonalDataMap {
  const undecided: string[] = [];
  const byTable = new Map<string, Map<DataCategory, string[]>>();
  for (const column of [...columns].sort((left, right) => (left.table === right.table ? compare(left.column, right.column) : compare(left.table, right.table)))) {
    const kind = classifyColumn(column);
    if (kind === 'sem_decisao') undecided.push(`${column.table}.${column.column}`);
    if (kind === 'sem_decisao' || kind === 'tecnica') continue;
    const categories = byTable.get(column.table) ?? new Map<DataCategory, string[]>();
    categories.set(kind, [...(categories.get(kind) ?? []), column.column]);
    byTable.set(column.table, categories);
  }
  const withoutArea = [...byTable.keys()].filter((table) => !areaOf(table));
  const tables = new Set(columns.map((column) => column.table));
  const lines = [
    '# Mapa de dados pessoais',
    '',
    'Gerado do esquema do banco por `npm run privacidade:mapa` (em `backend`). Não edite à mão: mude a regra em',
    '`backend/api/src/privacy/data-map/personal-data-map.ts` e gere de novo. O teste `seg-mapa-de-dados.integration.test.ts` compara este',
    'arquivo com o banco e reprova coluna nova sem decisão.',
    '',
    `São ${tables.size} tabelas; ${byTable.size} guardam dado que identifica ou pode citar uma pessoa. Base legal e prazo são proposta técnica: a`,
    'validação é do advogado. Os prazos por classe vêm da matriz de guarda (`matriz-de-guarda.md`).',
  ];
  for (const area of AREAS) {
    const own = [...byTable.entries()].filter(([table]) => areaOf(table) === area);
    if (own.length === 0) continue;
    lines.push('', `## ${area.name}`, '', `- **De quem:** ${area.people}`, `- **Para quê:** ${area.purpose}`, `- **Base legal:** ${BASIS[area.basis]}`, `- **Guarda:** ${retentionText(area.retention)}`, '', '| Tabela | O que guarda |', '|---|---|');
    for (const [table, categories] of own) {
      lines.push(`| \`${table}\` | ${[...categories.entries()].map(([category, names]) => `${DATA_CATEGORIES[category]}: ${names.map((name) => `\`${name}\``).join(', ')}`).join('<br>')} |`);
    }
  }
  return { markdown: `${lines.join('\n')}\n`, undecided, withoutArea };
}

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const CLASSES: ReadonlySet<string> = new Set<RetentionPolicyClass>(['titulo', 'razao', 'extrato', 'aviso_provedor', 'nota_fiscal', 'contrato', 'cadastro', 'auditoria', 'log_tecnico', 'ordem_servico', 'exportacao_relatorio', 'registro_excluido', 'aceite_termos']);

function retentionText(retention: string): string {
  if (!CLASSES.has(retention)) return `${retention}.`;
  const policy = retentionPolicy(retention as RetentionPolicyClass);
  const term = policy.amount === null ? 'o maior prazo dos registros ligados' : policy.rule === 'dias' ? `${policy.amount} dias` : policy.rule === 'meses' ? `${policy.amount} meses` : `até 31/12 do ${policy.amount}º ano depois do fato`;
  return `classe ${policy.classNumber} (${policy.title}), ${term}.`;
}
