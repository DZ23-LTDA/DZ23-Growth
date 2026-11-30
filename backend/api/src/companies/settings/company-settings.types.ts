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
>>;

export type CompanySettingsLookup = {
  tenantId: string;
  companyId: string;
};

export type CompanySettingsUpsertInput = CompanySettingsLookup & {
  patch: CompanySettingsPatch;
  actorId: string;
};
