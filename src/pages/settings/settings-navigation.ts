export function normalizeSettingsSection<T extends string>(
  value: unknown,
  validSections: ReadonlySet<string>,
  defaultSection: T,
): T {
  const migratedValue = value === "sessoes"
    ? "seguranca"
    : value === "push" || value === "webhooks"
      ? "notificacoes"
      : value;

  return typeof migratedValue === "string" && validSections.has(migratedValue)
    ? migratedValue as T
    : defaultSection;
}
