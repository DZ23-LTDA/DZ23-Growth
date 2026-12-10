import { describe, expect, it } from "vitest";

import { SEARCH_TYPE_LABELS, searchTypeLabel } from "./command-palette-model";
import type { SearchRecordType } from "@/services/search.service";
import { SEARCH_TYPES } from "../../../backend/api/src/search/search-text";

/**
 * F2-I4: os tipos novos da busca (F2-I1) ganham rótulo próprio na paleta: fornecedor e oportunidade
 * (funil). `sale` agora é o documento de venda (`/dashboard/vendas?documento=`), não mais a
 * oportunidade do recurso antigo `deals`.
 */
describe("rótulos dos tipos da busca na paleta (F2-I4)", () => {
  it("fornecedor, oportunidade e venda têm rótulos próprios", () => {
    expect(searchTypeLabel("supplier").label).toBe("Fornecedor");
    expect(searchTypeLabel("opportunity").label).toBe("Oportunidade");
    expect(searchTypeLabel("sale").label).toBe("Venda");
  });

  it("F3-I8: o título do financeiro aparece como 'Título' na paleta", () => {
    expect(searchTypeLabel("finance").label).toBe("Título");
  });

  it("todo tipo que o servidor devolve tem rótulo (nenhum cai em \"Registro\")", () => {
    for (const type of SEARCH_TYPES) {
      expect(SEARCH_TYPE_LABELS[type as SearchRecordType], type).toBeDefined();
    }
  });
});
