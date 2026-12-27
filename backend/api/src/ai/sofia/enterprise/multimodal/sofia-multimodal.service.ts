import type { SofiaChannelRoute } from '../../orchestrator/index.js';
import type {
  SofiaMediaFetcher,
  SofiaMediaInput,
  SofiaMediaStore,
  SofiaMultimodalAnalysis,
} from './sofia-multimodal.types.js';

/**
 * Prepara a mensagem recebida para a Sofia.
 *
 * F0-B5b (D22): a Sofia da v1 só lê texto. Voz (STT/TTS), visão e leitura de documentos dependiam
 * de provedores que saíram da v1 (OpenAI, Google, servidor de voz local e outros). A mídia
 * recebida continua sendo baixada e guardada para a caixa de entrada, mas não é interpretada:
 * o provedor fica marcado como indisponível e quem decide a resposta é o serviço da Sofia
 * (áudio recebe um pedido amigável para escrever em texto).
 */
export class SofiaMultimodalService {
  constructor(
    private readonly mediaFetcher: SofiaMediaFetcher | undefined,
    private readonly mediaStore: SofiaMediaStore | undefined,
  ) {}

  async analyze(input: SofiaMediaInput, route: SofiaChannelRoute): Promise<SofiaMultimodalAnalysis> {
    if (input.message.type === 'text') {
      return {
        text: input.message.text?.trim() ?? '',
        modality: 'text',
        provider: 'native-text',
        artifacts: {},
      };
    }

    const media = await this.mediaFetcher?.fetch(input);
    if (!media) {
      return {
        text: fallbackText(input.message.type),
        modality: input.message.type === 'unknown' ? 'text' : input.message.type,
        provider: 'media-unavailable',
        artifacts: {},
      };
    }

    const inputMedia = await this.mediaStore?.storeInbound({
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      provider: route.provider,
      messageId: input.message.messageId,
      contactWaId: input.event.contactWaId ?? input.message.from,
      media,
    });
    const artifacts = { ...(inputMedia ? { inputMedia } : {}) };

    if (input.message.type === 'audio') {
      return { text: '', modality: 'audio', provider: 'stt-unavailable', artifacts };
    }

    if (input.message.type === 'image') {
      return {
        text: 'Imagem recebida, mas a leitura automatica nao ficou disponivel.',
        modality: 'image',
        provider: 'vision-unavailable',
        artifacts,
      };
    }

    if (input.message.type === 'document') {
      return {
        text: 'Documento recebido, mas o resumo automatico nao ficou disponivel.',
        modality: 'document',
        provider: 'document-unavailable',
        artifacts,
      };
    }

    // Aqui só chega tipo desconhecido: texto, áudio, imagem e documento já voltaram acima.
    return {
      text: 'Mensagem recebida.',
      modality: 'text',
      provider: 'unknown',
      artifacts,
    };
  }
}

function fallbackText(type: string): string {
  if (type === 'audio') return 'Mensagem de audio recebida.';
  if (type === 'image') return 'Imagem recebida.';
  if (type === 'document') return 'Documento recebido.';
  return 'Mensagem recebida.';
}
