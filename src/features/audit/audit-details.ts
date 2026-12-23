import type { InstantZone } from "@/lib/instante";
import { describeChange, fieldLabel, historySentence, type AuditChanges } from "@/features/audit/audit-format";

/**
 * F1-FIX5 — o servidor nunca grava dado pessoal na trilha: o campo aparece como
 * `["[dado pessoal]","[dado pessoal]"]` (mudou, sem o valor). E, para quem não vê a área do evento,
 * a listagem devolve `changes: null` e `restricted: true`. Aqui ficam as frases da tela para os dois
 * casos, sem mostrar o marcador como se fosse um valor.
 */
export const AUDIT_PERSONAL_DATA_MARKER = "[dado pessoal]";
export const AUDIT_RESTRICTED_DETAILS = "Detalhes restritos ao seu perfil";
/** FIX-O15A (R4-B-04): a quantidade do estoque não sai durante a contagem cega para quem não aprova inventário. */
export const AUDIT_BLIND_COUNT_DETAILS = "Quantidade oculta (contagem cega)";

function isPersonalPair([before, after]: [unknown, unknown]): boolean {
  return before === AUDIT_PERSONAL_DATA_MARKER || after === AUDIT_PERSONAL_DATA_MARKER;
}

/**
 * Uma linha por campo alterado; dado pessoal vira "E-mail alterado (dado pessoal, …)". Dentro da
 * frase "Ana alterou …" (`inSentence`), sai sem o "alterado" repetido.
 */
export function describeAuditChanges(changes: AuditChanges | null | undefined, zone: InstantZone, options: { inSentence?: boolean } = {}): string[] {
  if (!changes) return [];
  const personalSuffix = options.inSentence ? "" : " alterado";
  return Object.entries(changes).map(([key, pair]) => (isPersonalPair(pair)
    ? `${fieldLabel(key)}${personalSuffix} (dado pessoal, o valor não fica na auditoria)`
    : describeChange(key, pair, zone)));
}

/** Frase do histórico do registro, com dado pessoal e evento restrito tratados. */
export function recordHistorySentence(
  event: { action: string; summary: string; changes: AuditChanges | null; restricted?: boolean },
  who: string,
  zone: InstantZone,
): string {
  if (event.restricted) {
    const verb = event.action === "record.create" ? "criou" : event.action === "record.delete" ? "excluiu" : "alterou";
    return `${who} ${verb} o registro (detalhes restritos ao seu perfil)`;
  }
  if (event.action === "record.update") {
    const lines = describeAuditChanges(event.changes, zone, { inSentence: true });
    if (lines.length > 0) return `${who} alterou ${lines.join("; ")}`;
  }
  return historySentence(event, who, zone);
}
