const CHUNK_RELOAD_PREFIX = "dz23.chunk-reload:";

export function isLazyModuleLoadError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /ChunkLoadError|Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/iu.test(message);
}

export async function loadLazyModule<T>(loader: () => Promise<T>): Promise<T> {
  const recoveryKey = getRecoveryKey();

  try {
    const module = await loader();
    clearRecoveryAttempt(recoveryKey);
    return module;
  } catch (error) {
    if (shouldReloadForRecovery(error, recoveryKey)) {
      window.sessionStorage.setItem(recoveryKey, "1");
      window.location.reload();
    }
    throw error;
  }
}

function getRecoveryKey(): string {
  if (typeof window === "undefined") return CHUNK_RELOAD_PREFIX;
  return `${CHUNK_RELOAD_PREFIX}${window.location.pathname}${window.location.search}`;
}

function shouldReloadForRecovery(error: unknown, recoveryKey: string): boolean {
  if (typeof window === "undefined" || !isLazyModuleLoadError(error)) return false;
  try {
    return window.sessionStorage.getItem(recoveryKey) !== "1";
  } catch {
    return false;
  }
}

function clearRecoveryAttempt(recoveryKey: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(recoveryKey);
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
}
