import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

export interface CompanyInfo {
  name: string;
  legalName: string;
  tradeName: string;
  cnpj: string;
  stateRegistration: string;
  municipalRegistration: string;
  taxRegime: string;
  legalNature: string;
  cnae: string;
  registrationStatus: string;
  segment: string;
  phone: string;
  email: string;
  website: string;
  address: string;
  addressNumber: string;
  complement: string;
  neighborhood: string;
  postalCode: string;
  city: string;
  municipalityCode: string;
  state: string;
  country: string;
  businessHours: string;
}

const defaults: CompanyInfo = {
  name: "",
  legalName: "",
  tradeName: "",
  cnpj: "",
  stateRegistration: "",
  municipalRegistration: "",
  taxRegime: "",
  legalNature: "",
  cnae: "",
  registrationStatus: "",
  segment: "",
  phone: "",
  email: "",
  website: "",
  address: "",
  addressNumber: "",
  complement: "",
  neighborhood: "",
  postalCode: "",
  city: "",
  municipalityCode: "",
  state: "",
  country: "",
  businessHours: "",
};

interface State extends CompanyInfo {
  update: (patch: Partial<CompanyInfo>) => void;
  reset: () => void;
}

export const useCompanyStore = create<State>()(
  persist(
    (set) => ({
      ...defaults,
      update: (patch) => set(patch),
      reset: () => set({ ...defaults }),
    }),
    { name: "sofia_os_company", storage: tenantStorage },
  ),
);

registerTenantStore(useCompanyStore);
