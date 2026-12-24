import type { MediaReaderPort } from './media-reader.port.js';

/**
 * F7-C4: leitor de mentira para teste e demonstração. Não enxerga imagem nem ouve áudio: devolve o texto que o teste escreveu depois da
 * marca, dentro do próprio arquivo. Não prova qualidade de leitura, preço, prazo nem contrato de provedor nenhum.
 */
export const SIMULATED_MEDIA_MARK = 'SIMULADOR-DZ23-MIDIA:';

export function createSimulatedMediaReader(): MediaReaderPort {
  return {
    provider: 'simulador',
    simulated: true,
    async read({ content }, signal) {
      signal.throwIfAborted();
      const at = content.indexOf(SIMULATED_MEDIA_MARK);
      const text = at < 0 ? '' : content.subarray(at + SIMULATED_MEDIA_MARK.length, at + 20_000).toString('utf8');
      if (text.startsWith('#falha')) throw new Error('SIMULATED_MEDIA_READER_FAILURE');
      return { lines: text.split('\n').filter((line) => line.trim() !== '') };
    },
  };
}
