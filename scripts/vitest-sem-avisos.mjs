#!/usr/bin/env node
// F0-D9b (A26): executor do vitest do front que FALHA com qualquer aviso na saída (act, React,
// Node/localStorage, stderr de teste). É o que `npm test` e `npm run test:coverage` (este dentro de
// `frontend:validate`) rodam: a suíte inteira roda uma vez só e o mesmo processo decide passar
// ou falhar. A saída do vitest é repassada ao vivo e conferida no fim.
//   node scripts/vitest-sem-avisos.mjs run [--coverage] [arquivos...]
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encontrarAvisos } from './lib/vitest-avisos.mjs';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vitest = path.join(RAIZ, 'node_modules', 'vitest', 'vitest.mjs');
const argumentos = process.argv.slice(2);
// O vitest 4 troca sozinho para o reporter "agent" quando roda dentro de agente de IA (variáveis
// AI_AGENT/CLAUDECODE...), e esse reporter ESCONDE o console de teste que passou: o aviso some da
// saída e o gate passaria sem ver nada. O reporter padrão é fixado aqui e o modo silencioso é
// desligado. F0-D9b (auditoria Qwen): um --reporter vindo de fora também esconderia o console,
// então é recusado em vez de respeitado.
if (argumentos.some((arg) => arg.startsWith('--reporter') || arg === '--silent' || arg.startsWith('--silent='))) {
  console.error('vitest-sem-avisos: --reporter e --silent não são aceitos (o gate precisa ver o console).');
  process.exit(2);
}
const comando = [...(argumentos.length ? argumentos : ['run']), '--reporter=default', '--silent=false'];

const filho = spawn(process.execPath, [vitest, ...comando], {
  cwd: RAIZ,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
});

let saida = '';
filho.stdout.on('data', (pedaco) => { saida += pedaco; process.stdout.write(pedaco); });
filho.stderr.on('data', (pedaco) => { saida += pedaco; process.stderr.write(pedaco); });

filho.on('error', (erro) => {
  console.error(`[vitest-sem-avisos] não foi possível iniciar o vitest: ${erro.message}`);
  process.exit(1);
});

filho.on('close', (codigo, sinal) => {
  const avisos = encontrarAvisos(saida);
  if (avisos.length > 0) {
    console.error(`\n[vitest-sem-avisos] FALHA: ${avisos.length} aviso(s) na saída do vitest:`);
    for (const { id, linha } of avisos.slice(0, 30)) console.error(`  [${id}] ${linha}`);
  }
  if (codigo !== 0) {
    console.error(`[vitest-sem-avisos] vitest terminou com código ${codigo ?? `sinal ${sinal}`}`);
    process.exit(codigo || 1);
  }
  if (avisos.length > 0) process.exit(1);
  console.log('[vitest-sem-avisos] OK: 0 avisos na saída do vitest');
});
