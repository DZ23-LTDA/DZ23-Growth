import type { ContractTemplate, ContractVariable } from "@/types/contract-templates";

/** Substitui {{chave}} pelos valores fornecidos. Chaves ausentes viram [chave]. */
export function renderTemplate(
  template: ContractTemplate,
  values: Record<string, string>,
): { title: string; sections: { id: string; title: string; body: string }[] } {
  const sub = (s: string) =>
    s.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k: string) =>
      values[k]?.trim() ? values[k] : `[${k}]`,
    );

  return {
    title: sub(template.title),
    sections: template.sections.map((sec) => ({
      id: sec.id,
      title: sub(sec.title),
      body: sub(sec.body),
    })),
  };
}

/** Inicializa o mapa de valores a partir dos defaults das variáveis. */
export function initialTemplateValues(vars: ContractVariable[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of vars) out[v.key] = v.default ?? "";
  return out;
}
