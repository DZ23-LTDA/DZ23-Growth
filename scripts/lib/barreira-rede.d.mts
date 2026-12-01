import type { Browser, BrowserContext, BrowserContextOptions, Request, Route } from 'playwright';

export function ehLoopback(hostname: string): boolean;
export const ARGS_SEM_REDE_EXTERNA: readonly string[];
export function argsSemRedeExterna(hostsLiberados?: readonly string[]): string[];

export interface Simulacao {
  atende(pedido: Request): boolean;
  responder(rota: Route): Promise<void>;
}

export interface Barreira {
  cortados: string[];
  simulados: string[];
}

export function instalarBarreira(contexto: BrowserContext, opcoes?: { simulacoes?: Simulacao[] }): Promise<Barreira>;
export function abrirContexto(
  navegador: Browser,
  alvo: { externo: boolean },
  opcoes?: BrowserContextOptions,
  extra?: { simulacoes?: Simulacao[] },
): Promise<{ contexto: BrowserContext; barreira: Barreira | null }>;
