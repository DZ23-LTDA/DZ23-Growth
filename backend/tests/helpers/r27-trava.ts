import { readFileSync } from 'node:fs';

import { createReleaseGates } from '../../api/src/fiscal/release-gates/index.js';

const file = JSON.parse(readFileSync(new URL('../../data/liberacao-fiscal/reforma-2027.json', import.meta.url), 'utf8')) as Record<string, unknown>;

/** A trava sem nenhuma linha para operação de 2027: o que a loja vive enquanto a nota dela não está liberada. */
export const TRAVA_FECHADA = createReleaseGates({ ...file, liberacoes: [] });
