/** Chaves do React Query do cadastro da NFCom, sempre com a empresa na 2ª posição e sob `["fiscal-telecom", empresa]`. */
export const telecomKeys = {
  all: (companyId: string) => ["fiscal-telecom", companyId] as const,
  profiles: (companyId: string) => ["fiscal-telecom", companyId, "profiles"] as const,
  subscribers: (companyId: string) => ["fiscal-telecom", companyId, "subscribers"] as const,
};
