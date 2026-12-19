/**
 * F5-D6 (ADR-0008 §2.7): invólucro próprio do IndexedDB do PDV. Banco `dz23-pdv` com três stores:
 *   - `catalogo`: um registro por empresa (`scopeKey` = `tenantId:companyId`) com os produtos vendáveis e a hora em que foi salvo;
 *   - `fila`: uma venda por registro (`id` = `scopeKey:clientSaleId`, índice `scopeKey`);
 *   - `estado`: chave/valor (`deviceId`, o turno da empresa, a chave da venda offline da empresa).
 * Sem criptografia (não há chave segura no navegador; o cache é dado operacional — risco registrado na ADR). Nunca: dado de
 * cartão, senha ou token.
 */
export const POS_DB_NAME = "dz23-pdv";
export const POS_DB_VERSION = 1;

export type PosStoreName = "catalogo" | "fila" | "estado";

export interface PosDb {
  get<T>(store: PosStoreName, key: IDBValidKey): Promise<T | undefined>;
  put<T>(store: PosStoreName, value: T): Promise<void>;
  putMany<T>(store: PosStoreName, values: readonly T[]): Promise<void>;
  delete(store: PosStoreName, key: IDBValidKey): Promise<void>;
  all<T>(store: PosStoreName): Promise<T[]>;
  /** Registros de uma empresa (índice `scopeKey`). */
  byScope<T>(store: "fila", scopeKey: string): Promise<T[]>;
  clear(store: PosStoreName): Promise<void>;
  close(): void;
}

const KEY_PATHS: Record<PosStoreName, string> = { catalogo: "scopeKey", fila: "id", estado: "key" };

function promised<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Falha no IndexedDB do caixa."));
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Falha no IndexedDB do caixa."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Gravação no IndexedDB do caixa cancelada."));
  });
}

function wrap(database: IDBDatabase): PosDb {
  const read = async <T>(store: PosStoreName, work: (objects: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const transaction = database.transaction(store, "readonly");
    const result = await promised(work(transaction.objectStore(store)));
    await done(transaction);
    return result;
  };
  const write = async (store: PosStoreName, work: (objects: IDBObjectStore) => void): Promise<void> => {
    const transaction = database.transaction(store, "readwrite");
    work(transaction.objectStore(store));
    await done(transaction);
  };
  return {
    get: <T>(store: PosStoreName, key: IDBValidKey) => read<T | undefined>(store, (objects) => objects.get(key) as IDBRequest<T | undefined>),
    put: (store, value) => write(store, (objects) => { objects.put(value); }),
    putMany: (store, values) => write(store, (objects) => { for (const value of values) objects.put(value); }),
    delete: (store, key) => write(store, (objects) => { objects.delete(key); }),
    all: <T>(store: PosStoreName) => read<T[]>(store, (objects) => objects.getAll() as IDBRequest<T[]>),
    byScope: <T>(store: "fila", scopeKey: string) => read<T[]>(store, (objects) => objects.index("scopeKey").getAll(scopeKey) as IDBRequest<T[]>),
    clear: (store) => write(store, (objects) => { objects.clear(); }),
    close: () => database.close(),
  };
}

/** Abre (e cria na primeira vez) o banco do PDV. `factory` permite o `fake-indexeddb` nos testes. */
export function openPosDb(factory: IDBFactory | undefined = globalThis.indexedDB): Promise<PosDb> {
  if (!factory) return Promise.reject(new Error("Este navegador não tem IndexedDB: a venda offline não está disponível nele."));
  return new Promise((resolve, reject) => {
    const request = factory.open(POS_DB_NAME, POS_DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const store of ["catalogo", "fila", "estado"] as const) {
        if (database.objectStoreNames.contains(store)) continue;
        const created = database.createObjectStore(store, { keyPath: KEY_PATHS[store] });
        if (store === "fila") created.createIndex("scopeKey", "scopeKey", { unique: false });
      }
    };
    request.onsuccess = () => resolve(wrap(request.result));
    request.onerror = () => reject(request.error ?? new Error("Não foi possível abrir o IndexedDB do caixa."));
    request.onblocked = () => reject(new Error("O IndexedDB do caixa está em uso por uma versão antiga em outra aba. Feche as outras abas do caixa."));
  });
}

let shared: Promise<PosDb> | null = null;

/** O banco do PDV desta aba (aberto uma vez). */
export function getPosDb(): Promise<PosDb> {
  shared ??= openPosDb().catch((error: unknown) => {
    shared = null;
    throw error;
  });
  return shared;
}

/** Fecha o banco desta aba (sair, troca de inquilino e testes). */
export function closePosDb(): void {
  const current = shared;
  shared = null;
  void current?.then((db) => db.close()).catch(() => undefined);
}

export function scopeKeyOf(scope: { tenantId: string; companyId: string }): string {
  return `${scope.tenantId}:${scope.companyId}`;
}
