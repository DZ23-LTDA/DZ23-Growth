import { describe, expect, it } from "vitest";

import { IMPORT_SOURCES as BACKEND_SOURCES, IMPORT_TARGETS as BACKEND_TARGETS } from "../../../backend/api/src/imports/import.types";
import { templateColumns } from "../../../backend/api/src/imports/templates";

import { IMPORT_SOURCES, IMPORT_TARGETS, type ImportSourceId } from "./api";
import { ERP_SOURCES, fieldOptions, sourcesFor } from "./fields";

/**
 * F2-G7 — a tela espelha o contrato da importação (E1/E2): destinos, origens, campos do modelo
 * DZ23 com rótulo e obrigatoriedade, e os campos extras de cada origem já com rótulo. Se o
 * backend mudar, este teste reprova antes de a tela oferecer um campo que o servidor recusa.
 */
interface BackendSourceDefinition {
  id: ImportSourceId;
  targets: readonly string[];
  layouts: Partial<Record<string, { auxiliary?: ReadonlyArray<{ field: string; label: string }> }>>;
}

/**
 * As origens (E2) moram junto de tipos do servidor (banco, Fastify) que o typecheck do front não
 * conhece: o módulo é carregado em tempo de teste por caminho montado, sem entrar no `tsgo`.
 */
async function backendSources(): Promise<readonly BackendSourceDefinition[]> {
  const path = ["..", "..", "..", "backend", "api", "src", "imports", "sources", "detect-source"].join("/");
  const mod = (await import(/* @vite-ignore */ path)) as { IMPORT_SOURCE_DEFINITIONS: readonly BackendSourceDefinition[] };
  return mod.IMPORT_SOURCE_DEFINITIONS;
}

describe("campos da importação = contrato do backend (E1/E2)", () => {
  it("destinos e origens iguais", () => {
    expect([...IMPORT_TARGETS]).toEqual([...BACKEND_TARGETS]);
    expect([...IMPORT_SOURCES]).toEqual([...BACKEND_SOURCES]);
  });

  it("campos do modelo DZ23 por destino (campo, rótulo, obrigatório)", () => {
    for (const target of BACKEND_TARGETS) {
      const expected = templateColumns(target).map((column) => ({ field: column.field, label: column.label, required: column.required === true }));
      expect(fieldOptions(target, "dz23").map(({ field, label, required }) => ({ field, label, required }))).toEqual(expected);
    }
  });

  it("cada ERP: os mesmos destinos e os campos extras com o rótulo do backend", async () => {
    const IMPORT_SOURCE_DEFINITIONS = await backendSources();
    expect(ERP_SOURCES).toEqual(IMPORT_SOURCE_DEFINITIONS.map((definition) => definition.id));
    for (const definition of IMPORT_SOURCE_DEFINITIONS) {
      for (const target of BACKEND_TARGETS) {
        expect(sourcesFor(target).includes(definition.id), `${definition.id}/${target}`).toBe(definition.targets.includes(target));
        if (!definition.targets.includes(target)) continue;
        const auxiliary = definition.layouts[target]?.auxiliary ?? [];
        const extras = fieldOptions(target, definition.id).filter((option) => option.extra);
        expect(extras.map(({ field, label }) => ({ field, label }))).toEqual(auxiliary.map(({ field, label }) => ({ field, label })));
      }
    }
  });
});
