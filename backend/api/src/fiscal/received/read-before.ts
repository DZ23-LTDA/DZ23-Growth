/**
 * Lê de um terceiro ANTES de abrir a transação que vai usar o resultado. A falha só aparece para quem de fato precisar dele: a nota que não
 * existe, a repetição do mesmo pedido e a regra que recusa respondem como antes, mesmo com o armazenamento fora do ar.
 */
export async function readBefore<T>(read: () => Promise<T>): Promise<() => T> {
  try {
    const value = await read();
    return () => value;
  } catch (error) {
    return () => { throw error; };
  }
}
