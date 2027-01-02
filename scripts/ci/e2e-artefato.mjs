#!/usr/bin/env node
/** Passo do CI antes do envio: só foto PNG e resumo em texto sem segredo. Achou outra coisa: apaga e reprova (nada sobe). */
import { conferirPasta, PASTA } from './artefato-regras.mjs';

const problemas = conferirPasta(process.argv[2] ?? PASTA);
for (const problema of problemas) console.error(`apagado antes do envio: ${problema}`);
process.exit(problemas.length > 0 ? 1 : 0);
