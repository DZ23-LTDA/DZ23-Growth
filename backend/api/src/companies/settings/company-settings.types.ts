import type { DatabaseTransaction } from '../../database/index.js';
import type { BusinessBranch, BusinessSubtype } from '../../../../shared/src/business-branch.js';
import type { MenuModuleId } from '../../../../shared/src/menu-modules.js';

export type BranchSource = 'cnae' | 'manual';

/** Estado do primeiro uso (F1-A4; F2 grava as missões dispensadas e o lote de demonstração). */
export type CompanyOnboardingState = {
  dismissedMissions?: string[];
  demoBatchId?: string | null;
};

export type CompanySettings = {
  id?: string;
  tenantId: string;
  companyId: string;
  cnpj?: string;
  legalName?: string;
  tradeName?: string;
  stateRegistration?: string;
  municipalRegistration?: string;
  taxRegime?: string;
  legalNature?: string;
  cnae?: string;
  registrationStatus?: string;
  segment?: string;
  phone?: string;
  email?: string;
  website?: string;
  address?: string;
  addressNumber?: string;
  complement?: string;
  neighborhood?: string;
  postalCode?: string;
  city?: string;
  municipalityCode?: string;
  state?: string;
  country?: string;
  businessHours?: string;
  whatsappOutboundProvider?: 'meta_whatsapp' | 'evolution';
  fiscalProvider?: 'focus_nfe';
  inboxMode?: 'sofia' | 'human' | 'hybrid';
  serviceSettings?: Record<string, unknown>;
  businessBranch?: BusinessBranch;
  businessSubtype?: BusinessSubtype;
  branchSource?: BranchSource;
  branchConfirmedAt?: string;
  cnaeSecondary?: string[];
  onboardingState?: CompanyOnboardingState;
  /**
   * F3-FUSO: fuso de negócio da empresa (nome IANA, ex.: America/Manaus), gravado em `public.companies.timezone`.
   * Vale para "hoje", atraso e vencimento, janela da régua e hora do worker. Padrão America/Sao_Paulo.
   */
  businessTimezone?: string;
  /**
   * F3-FIX10: itens que a empresa fixou no menu principal (ids de módulo, `company_settings.menu_pinned`). Vale para
   * todas as pessoas e aparelhos da empresa (antes ficava no localStorage do navegador).
   */
  menuPinned?: MenuModuleId[];
  createdBy?: string;
  updatedBy?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type CompanySettingsPatch = Partial<Pick<
  CompanySettings,
  | 'cnpj'
  | 'legalName'
  | 'tradeName'
  | 'stateRegistration'
  | 'municipalRegistration'
  | 'taxRegime'
  | 'legalNature'
  | 'cnae'
  | 'registrationStatus'
  | 'segment'
  | 'phone'
  | 'email'
  | 'website'
  | 'address'
  | 'addressNumber'
  | 'complement'
  | 'neighborhood'
  | 'postalCode'
  | 'city'
  | 'municipalityCode'
  | 'state'
  | 'country'
  | 'businessHours'
  | 'whatsappOutboundProvider'
  | 'fiscalProvider'
  | 'inboxMode'
  | 'serviceSettings'
  | 'businessTimezone'
  | 'menuPinned'
>> & {
  businessBranch?: BusinessBranch;
  /** null limpa o subtipo. */
  businessSubtype?: BusinessSubtype | null;
  branchSource?: BranchSource;
};

/**
 * O que o serviço grava de fato: o patch validado, com o subtipo resolvido contra o ramo e a data
 * de confirmação do servidor (o cliente não escreve branchConfirmedAt).
 */
export type CompanySettingsWritePatch = CompanySettingsPatch & {
  branchConfirmedAt?: string;
};

export type CompanySettingsLookup = {
  tenantId: string;
  companyId: string;
};

export type CompanySettingsUpsertInput = CompanySettingsLookup & {
  patch: CompanySettingsWritePatch;
  actorId: string;
  /**
   * F1-D3: roda na MESMA transação da gravação (depois dela, antes do COMMIT); erro aqui desfaz
   * tudo. `before` é o que estava gravado (ausente na primeira gravação). Em memória, roda antes
   * de aplicar a mudança e sem transação.
   */
  afterWrite?: (change: { before?: CompanySettings; after: CompanySettings }, transaction?: DatabaseTransaction) => Promise<void>;
};
