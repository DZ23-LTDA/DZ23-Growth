export const API_LOCAL_E2E: string;

export interface AlvoDoE2E {
  /** VITE_API_URL explícito: a API foi escolhida pelo usuário e não há barreira. */
  explicito: boolean;
  apiUrl: string;
  porta?: number;
  proxy: { server: string; bypass: string } | undefined;
  /** Host do app escolhido em E2E_BASE_URL (fora do loopback) que passa direto pelo ralo. */
  hostsLiberados: string[];
}

export function alvoDoE2E(env?: Record<string, string | undefined>): AlvoDoE2E;
