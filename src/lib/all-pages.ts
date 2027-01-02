type Page<T> = { data: T[]; meta?: { hasMore?: boolean } };

/**
 * Lê todas as páginas de uma lista, uma de cada vez. Registro que mudou de página no meio aparece uma vez só. Com mais de uma página, volta ao
 * começo até não achar novidade: quem subiu para o topo durante a leitura entra na frente, como está na lista.
 */
export async function readAllPages<T extends { id: string }>(read: (page: number) => Promise<Page<T>>): Promise<T[]> {
  const found = new Map<string, T>();
  const take = (data: T[]): T[] => {
    const fresh = data.filter((item) => !found.has(item.id));
    for (const item of fresh) found.set(item.id, item);
    return fresh;
  };
  let pages = 1;
  for (; ; pages += 1) {
    const { data, meta } = await read(pages);
    take(data);
    if (!meta?.hasMore || data.length === 0) break;
  }
  const all = [...found.values()];
  const risen: T[] = [];
  for (let page = 1; page < pages; page += 1) {
    const fresh = take((await read(page)).data);
    if (fresh.length === 0) break;
    risen.push(...fresh);
  }
  return [...risen, ...all];
}

/** A primeira página é o endereço de sempre; as outras levam `page`. */
export const pagePath = (path: string, page: number): string => (page === 1 ? path : `${path}${path.includes("?") ? "&" : "?"}page=${page}`);
