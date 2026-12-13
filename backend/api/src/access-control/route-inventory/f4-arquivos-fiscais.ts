import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-G1: arquivos fiscais guardados pelo DZ23 (XML autorizado, XML de eventos e PDF). Decide pelo perfil ANTES de
 * qualquer leitura (preValidation): perfil sem `fiscal: ver` recebe 403 ACCESS_*.
 *   - listar os arquivos da nota e pedir o link de download: fiscal: ver — "só os seus" (vendedor) pelo DONO DA
 *     OPERAÇÃO DE ORIGEM; arquivo de nota de outra pessoa ou de outra empresa → 404;
 *   - o link é uma URL assinada curta (300 s padrão, até 900 s); o caminho do objeto nunca sai do servidor.
 * Gravar arquivo não tem rota: só o servidor guarda (emissão, eventos e a rotina `arquivo-fiscal-pendente`).
 */
const VIEW = 'F4-G1: arquivo guardado pelo DZ23 (não pelo provedor); "só os seus" pelo dono da operação de origem; nota de outro → 404.';

export const fiscalFilesRouteAccess: RouteAccessFragment = {
  name: 'f4-arquivos-fiscais',
  routes: {
    'GET /api/fiscal/v2/documents/:id/files': deny([['fiscal', 'view']], VIEW),
    'GET /api/fiscal/v2/files/:fileId/download': deny([['fiscal', 'view']], `${VIEW} URL assinada curta (300 s padrão, até 900 s).`),
  },
};
