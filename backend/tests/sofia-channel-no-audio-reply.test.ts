import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

// F0-B6 (auditoria DeepSeek da B5b): a Sofia da v1 não gera voz, então os adaptadores de canal não
// têm mais caminho de envio de áudio gerado (audioUrl). Mídia recebida continua guardada na conversa.
const arquivos = [
  '../api/src/ai/sofia/channels/sofia-channel.adapters.ts',
  '../api/src/ai/sofia/channels/sofia-channel.types.ts',
  '../../src/services/sofia-api-client.ts',
];

describe('canais da Sofia sem resposta em áudio', () => {
  it.each(arquivos)('%s não tem audioUrl nem envio de áudio gerado', (arquivo) => {
    const texto = readFileSync(path.resolve(__dirname, arquivo), 'utf8');
    expect(texto).not.toMatch(/audioUrl/);
    expect(texto).not.toMatch(/sendWhatsAppAudio|sendAudioMessage/);
  });
});
