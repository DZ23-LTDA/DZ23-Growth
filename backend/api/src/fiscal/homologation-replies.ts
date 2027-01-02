/**
 * Os retornos da homologação oficial que abrem a emissão em produção, lidos uma vez na partida.
 *
 * O repositório é público: nele só há o resumo (SHA-256) de cada retorno. O arquivo da autoridade, com a chave, o CNPJ e o protocolo, fica na
 * pasta privada `FISCAL_RETORNOS_HOMOLOGACAO_DIR`, um `.xml` por nota aprovada, com qualquer nome. Sem a pasta ou sem o arquivo certo o
 * servidor sobe, a produção fica fechada e o log diz o que falta: nunca a chave, o CNPJ, o protocolo, o resumo, o nome do arquivo nem a pasta.
 * Passo a passo: `docs/operacao/roteiro-producao-fiscal.md`. A conferência é de `release-gates/official-proof.ts`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { proveProductionGates } from './release-gates/index.js';

import type { OfficialReply, ReleaseGates } from './release-gates/index.js';

/** Uma nota autorizada tem poucas centenas de KB; acima disto não é um retorno. */
const MAX_BYTES = 1_048_576;

type Log = Record<'info' | 'warn', (payload: Record<string, unknown>, message: string) => void>;

function insideRepository(directory: string): boolean {
  for (let at = resolve(directory); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true;
    if (dirname(at) === at) return false;
  }
}

/** `problem`: o que impediu a leitura de tudo, sem nome nem conteúdo. */
export function readHomologationReplies(directory: string | undefined): { replies: readonly OfficialReply[]; problem: string | null } {
  if (!directory) return { replies: [], problem: 'a pasta dos retornos não está configurada (FISCAL_RETORNOS_HOMOLOGACAO_DIR)' };
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => /\.xml$/iu.test(name)).sort();
  } catch {
    return { replies: [], problem: 'não foi possível ler a pasta dos retornos (FISCAL_RETORNOS_HOMOLOGACAO_DIR)' };
  }
  if (insideRepository(directory)) return { replies: [], problem: 'a pasta dos retornos tem de ficar fora do repositório' };
  if (names.length === 0) return { replies: [], problem: 'a pasta dos retornos não tem nenhum arquivo .xml' };
  const replies: OfficialReply[] = [];
  for (const name of names) {
    try {
      const file = statSync(join(directory, name));
      if (!file.isFile() || file.size > MAX_BYTES) continue;
      const bytes = readFileSync(join(directory, name));
      replies.push({ digest: createHash('sha256').update(bytes).digest('hex'), text: bytes.toString('utf8') });
    } catch {
      // Conta como arquivo que não foi lido.
    }
  }
  const unread = names.length - replies.length;
  return { replies, problem: unread === 0 ? null : `${unread} arquivo(s) .xml da pasta não pôde ser lido (sem permissão ou maior que 1 MB)` };
}

/** Confere a trava com os retornos da pasta e diz no log, linha a linha, o que falta. Todo programa que usa a trava chama na partida. */
export function startProductionGates(directory: string | undefined, log: Log, prove: (replies: readonly OfficialReply[]) => ReleaseGates = proveProductionGates): void {
  const { replies, problem } = readHomologationReplies(directory);
  const gates = prove(replies);
  for (const { at, model, taxpayer, missing } of gates.unproven) {
    log.warn({ event: 'fiscal.producao_fechada', linha: at, modelo: model, contribuinte: taxpayer }, `emissão em produção fechada nesta linha: ${[missing, problem].filter(Boolean).join('; ')}`);
  }
  const opened = [...gates.releases, ...gates.lateReleases].filter((line) => line.production !== null).length;
  log.info({ event: 'fiscal.producao_conferida', retornos: replies.length, linhasAbertas: opened, linhasFechadas: gates.unproven.length },
    opened + gates.unproven.length === 0 ? 'emissão em produção fechada: nenhuma linha do arquivo de liberação pede produção' : 'retornos da homologação conferidos');
}
