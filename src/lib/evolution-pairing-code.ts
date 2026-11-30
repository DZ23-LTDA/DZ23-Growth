export function normalizeEvolutionPairingCode(value: string | null | undefined): string | null {
  const normalized = value?.trim() ?? "";
  if (!/^[A-Za-z0-9-]{4,32}$/.test(normalized)) return null;
  return normalized;
}
