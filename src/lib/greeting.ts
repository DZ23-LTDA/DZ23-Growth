/**
 * Shared because it was written twice: the dashboard computed it from the hour
 * and the operational overview hardcoded "Bom dia", so the same screen could
 * greet the same person two different ways.
 */
export function greetingForHour(hour: number): string {
  // In pt-BR the small hours are still "boa noite". "Bom dia" at 00:52 is the
  // first line on the screen and reads as a bug.
  if (hour < 5) return "Boa noite";
  if (hour < 12) return "Bom dia";
  if (hour < 18) return "Boa tarde";
  return "Boa noite";
}
