import { describe, expect, it, vi } from "vitest";

import { pagePath, readAllPages } from "./all-pages";

describe("lista lida por páginas", () => {
  it("junta todas as páginas na ordem e não repete o registro que mudou de lugar", async () => {
    const pages = [
      { data: [{ id: "a" }, { id: "b" }], meta: { hasMore: true } },
      { data: [{ id: "b" }, { id: "c" }], meta: { hasMore: false } },
    ];
    const read = vi.fn(async (page: number) => pages[page - 1]!);
    expect(await readAllPages(read)).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("registro que sobe para o começo durante a leitura aparece, qualquer que seja ele, a hora e o tamanho da página", async () => {
    for (let size = 1; size <= 5; size += 1) {
      for (let moved = 0; moved < 9; moved += 1) {
        for (let moment = 1; moment <= Math.ceil(9 / size); moment += 1) {
          const list = Array.from({ length: 9 }, (_, id) => ({ id: String(id) }));
          let reads = 0;
          const found = await readAllPages(async (page) => {
            const data = list.slice((page - 1) * size, page * size);
            const meta = { hasMore: page * size < list.length };
            reads += 1;
            if (reads === moment) list.unshift(...list.splice(list.findIndex(({ id }) => id === String(moved)), 1));
            return { data, meta };
          });
          expect(found.map(({ id }) => id).sort(), `de ${size}, ${moved} na leitura ${moment}`).toEqual(list.map(({ id }) => id).sort());
        }
      }
    }
  });

  it("para na primeira quando não há outra, com ou sem meta", async () => {
    const read = vi.fn(async () => ({ data: [{ id: "a" }] }));
    expect(await readAllPages(read)).toEqual([{ id: "a" }]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("mantém o endereço da primeira página", () => {
    expect([pagePath("/x", 1), pagePath("/x", 2), pagePath("/x?companyId=1", 3)]).toEqual(["/x", "/x?page=2", "/x?companyId=1&page=3"]);
  });
});
