/**
 * Leitura que ajuda o caixa, mas não pode pará-lo: falha ou demora acima do limite → `null`, e quem chama segue sem ela. A leitura que
 * passou do limite termina sozinha e o resultado é descartado; por isso `work` só pode ler.
 */
export async function bestEffort<T>(work: () => Promise<T | null>, timeoutMs = 2_000): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((done) => { timer = setTimeout(() => done(null), timeoutMs); });
  try {
    return await Promise.race([work(), late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}