import { ProviderDataPolicyError, providerDataPolicy } from '../safety/index.js';
import { createSimulatedMediaReader } from './media-reader.simulator.js';

import type { DeclaredDocumentKind, ProviderPurpose } from '../safety/index.js';
import type { SofiaMediaReaderSetting } from './extraction-env.js';
import type { MediaType } from './local-readers.js';

/**
 * F7-C4 (REQ-F7-017 e 065): a única porta por onde foto e áudio podem sair do servidor. Devolve só as linhas de texto lidas: quem
 * transforma em campo é a regra (`field-validators.ts`), e tudo o que vem daqui fica para a pessoa conferir.
 */
export type MediaKind = 'foto' | 'audio';
export type MediaReadInput = { media: MediaKind; type: MediaType; content: Buffer };

export interface MediaReaderPort {
  readonly provider: string;
  readonly simulated: boolean;
  read(input: MediaReadInput, signal: AbortSignal): Promise<{ lines: string[] }>;
}

export const MEDIA_READ_TIMEOUT_MS = 30_000;

export function mediaReaderFor(setting: SofiaMediaReaderSetting): MediaReaderPort | null {
  return setting === 'simulador' ? createSimulatedMediaReader() : null;
}

export type ExternalReadingRefusal = 'sem_leitor' | 'tipo_nao_informado' | 'documento_bancario' | 'sem_autorizacao' | 'provedor_nao_autorizado';
export type ExternalReadingDecision = { allowed: true } | { allowed: false; reason: ExternalReadingRefusal };

/**
 * R-F7-09 e R-F7-16: documento bancário nunca sai; sem o tipo declarado, também não; e a pessoa autoriza a cada envio. A regra do tipo é
 * a da política de dados (`providerDataPolicy`), a mesma para foto e áudio. O simulador só dispensa a lista de provedores.
 */
export function externalReadingDecision(input: { reader: MediaReaderPort | null; media: MediaKind; documentKind: DeclaredDocumentKind | null; authorized: boolean }): ExternalReadingDecision {
  const { reader } = input;
  if (!reader) return { allowed: false, reason: 'sem_leitor' };
  const purposes: ProviderPurpose[] = input.media === 'audio' ? ['leitura_de_foto', 'transcricao'] : ['leitura_de_foto'];
  for (const purpose of purposes) {
    try {
      providerDataPolicy({ purpose, provider: reader.provider, fields: [], ...(input.documentKind ? { documentKind: input.documentKind } : {}) });
    } catch (error) {
      if (!(error instanceof ProviderDataPolicyError)) throw error;
      if (error.code === 'SOFIA_PROVIDER_DOCUMENT_REFUSED') return { allowed: false, reason: 'documento_bancario' };
      if (error.code === 'SOFIA_PROVIDER_DOCUMENT_KIND_REQUIRED') return { allowed: false, reason: 'tipo_nao_informado' };
      if (error.code !== 'SOFIA_PROVIDER_NOT_ALLOWED' || !reader.simulated) return { allowed: false, reason: 'provedor_nao_autorizado' };
    }
  }
  return input.authorized ? { allowed: true } : { allowed: false, reason: 'sem_autorizacao' };
}
