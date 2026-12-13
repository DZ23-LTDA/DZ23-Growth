/** Chaves do React Query do gás canalizado, sempre com a empresa na 2ª posição e sob `["fiscal-gas", empresa]`. */
export const gasKeys = {
  all: (companyId: string) => ["fiscal-gas", companyId] as const,
  units: (companyId: string) => ["fiscal-gas", companyId, "units"] as const,
  readings: (companyId: string, unitId: string) => ["fiscal-gas", companyId, "readings", unitId] as const,
};
