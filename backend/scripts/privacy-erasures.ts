import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ErasureLogError, readErasureLog } from '../api/src/privacy/retention/erasure-log.js';
import { admitReplay, databaseClock, defaultReplayTools, exportErasures, futureDate, logRefusal, replayErasures, startedAfterStop, storedErasures, uncoveredReason } from '../api/src/privacy/retention/erasure-replay.js';

import type { ReplayTools } from '../api/src/privacy/retention/erasure-replay.js';

/*
 * O registro dos apagamentos fora do banco, para uma cópia de segurança restaurada não trazer de volta o que foi apagado
 * (docs/security/politica-de-retencao.md, "Cópias de segurança"; docs/disaster-recovery-runbook.md).
 *
 *   npm run privacy:erasures -- exportar --arquivo <caminho>
 *     acrescenta ao arquivo o que foi apagado desde a última vez; roda a cada 5 minutos e o arquivo fica fora do servidor do banco
 *   npm run privacy:erasures -- exportar --arquivo <caminho novo> --primeira-vez "<frase>"
 *     começa um registro num banco que já tem apagamentos. A frase, escrita por quem opera, é FIRST_TIME_PHRASE; nunca num banco restaurado
 *   npm run privacy:erasures -- exportar --arquivo <caminho> --encerrar
 *     a última exportação antes de uma parada, com o sistema já fechado e a exportação automática desligada: anota que o registro está completo
 *   npm run privacy:erasures -- conferir --arquivo <caminho>
 *     confere o arquivo e diz o que a base ainda guarda do que já foi apagado; não muda nada
 *   npm run privacy:erasures -- reaplicar --arquivo <caminho> --parou-em <data e hora em que o sistema parou de gravar> [--janela-conferida "<nome>"]
 *     depois de restaurar uma cópia e aplicar as migrações, com o sistema fechado ao público: refaz os apagamentos e confere um a um
 *
 * O arquivo leva a identidade do sistema que o exportou: vazio, de outro sistema ou com menos apagamentos do que o banco conhece é recusado antes
 * de gravar qualquer linha.
 * Código de saída: 0, pode liberar; 2, NÃO libere (a resposta diz o que falta); 1, erro ou arquivo incompleto: também não libere.
 * O registro só cobre a parada se foi encerrado com o sistema parado. A data, que é a do banco, só confere se o encerramento é o desta parada.
 * `--janela-conferida`: sem isso, quem opera declara que conferiu, por fora, os pedidos feitos entre a última exportação e a parada.
 *
 * PRIVACY_ERASURE_LOG_KEY (32 caracteres ou mais) assina o registro; em produção é obrigatória. A chave não vai para o arquivo.
 * Usa DATABASE_MIGRATION_URL e, para reaplicar, também o ambiente normal da API (banco, arquivos e memória da Sofia).
 */
type Command = { action: 'exportar' | 'conferir' | 'reaplicar'; path: string; closing?: true; firstTime?: string; stoppedAt?: Date; windowCheckedBy?: string };

export const FIRST_TIME_PHRASE = 'este banco está em uso e não veio de uma cópia';
/** Terminal de servidor nem sempre tem acento. */
const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();

export async function runPrivacyErasuresCommand(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2), tools?: (database: DatabaseService) => ReplayTools): Promise<number> {
  const command = readCommand(argv);
  if (!command) {
    return failure('PRIVACY_ERASURES_USAGE', 'Uso: exportar|conferir|reaplicar --arquivo <caminho>; exportar aceita --encerrar, com o sistema parado, ou --primeira-vez "<frase>", para começar um registro; reaplicar pede também --parou-em <data e hora ISO com fuso> e aceita --janela-conferida "<nome, com 3 a 60 letras>".');
  }
  if (command.firstTime !== undefined && plain(command.firstTime) !== plain(FIRST_TIME_PHRASE)) {
    return failure('PRIVACY_ERASURES_FIRST_TIME_NOT_CONFIRMED', `Para começar um registro, confirme por escrito: --primeira-vez "${FIRST_TIME_PHRASE}". Se o banco veio de uma cópia, não comece: traga o registro anterior. Nada foi gravado.`);
  }
  const key = env.PRIVACY_ERASURE_LOG_KEY?.trim() || undefined;
  if (key === undefined ? env.NODE_ENV === 'production' : key.length < 32 || key.startsWith('placeholder')) {
    return failure('PRIVACY_ERASURE_LOG_KEY_REQUIRED', 'Falta a chave que assina o registro: PRIVACY_ERASURE_LOG_KEY, com 32 caracteres ou mais. Nada foi lido nem gravado.');
  }
  const url = env.DATABASE_MIGRATION_URL?.trim();
  if (!url) return failure('DATABASE_MIGRATION_URL_REQUIRED', 'Rode no ambiente da API, com DATABASE_MIGRATION_URL.');
  const admin = new Client({ connectionString: url, application_name: 'dz23-privacy-erasures' });
  let database: DatabaseService | undefined;
  try {
    await admin.connect();
    if (command.action === 'exportar') {
      const { added, head } = await exportErasures(admin, command.path, { ...(key ? { key } : {}), ...(command.closing ? { closing: true } : {}), ...(command.firstTime === undefined ? {} : { firstTime: true }) });
      return answer(0, { exportados: added, total: head.count, ultimo: head.sequence, em: head.exportedAt, encerrado: head.closed === true });
    }
    const { entries, head } = await readErasureLog(command.path, key);
    if (!head) return failure('ERASURE_LOG_MISSING', 'Não há registro de apagamentos neste caminho. Sem ele não dá para saber o que a cópia trouxe de volta: não libere o sistema.');
    const now = await databaseClock(admin);
    if (command.action === 'conferir') {
      const refusal = await logRefusal(admin, { entries, head }) ?? futureDate(head, now);
      const stored = await storedErasures(admin, entries);
      return answer(stored.length === 0 && !refusal ? 0 : 2, { ...(refusal ? { motivo: refusal } : {}), total: entries.length, exportadoEm: head.exportedAt, encerrado: head.closed === true, aindaGuardados: stored.map(({ kind, companyId, subjectId }) => ({ kind, companyId, subjectId })) });
    }
    const config = ConfigService.fromEnv(env);
    database = new DatabaseService(config);
    // Sem banco os serviços cairiam na versão em memória, que aqui não faria nada.
    if ((await database.health()).status !== 'connected') return failure('DATABASE_UNAVAILABLE', 'O banco da API não respondeu. Nada foi refeito.');
    // Antes de gravar qualquer linha: registro vazio, de outro sistema, mais antigo que a cópia ou com data que não vale não refaz nada.
    const refusal = startedAfterStop(head, command.stoppedAt!) ?? (command.windowCheckedBy ? null : futureDate(head, now)) ?? await admitReplay(admin, { entries, head });
    if (refusal) return answer(2, { liberado: false, total: entries.length, motivo: refusal });
    const report = await replayErasures(admin, database, tools?.(database) ?? defaultReplayTools(database, config, (event) => console.error(JSON.stringify(event))), entries);
    const uncovered = command.windowCheckedBy ? null : uncoveredReason(head, command.stoppedAt!, now);
    const released = report.pending.length === 0 && report.unfinishedJobs === 0 && uncovered === null;
    return answer(released ? 0 : 2, {
      liberado: released, total: report.total, vieramDeVolta: report.restored, refeitos: report.redone, pendentes: report.pending, tarefasPorTerminar: report.unfinishedJobs,
      ...(uncovered === null ? {} : { janela: `${uncovered} Confira por fora os apagamentos feitos até a parada (${command.stoppedAt!.toISOString()}) e repita com --janela-conferida "<seu nome>".` }),
      ...(command.windowCheckedBy ? { janelaConferidaPor: command.windowCheckedBy } : {}),
    });
  } catch (error) {
    if (error instanceof ErasureLogError) return failure(error.code, error.message);
    const code = (error as { code?: unknown }).code;
    if (code === '42P01') return failure('PRIVACY_ERASURES_MIGRATION_REQUIRED', 'A cópia é de antes do registro de apagamentos. Aplique as migrações e repita.');
    return failure('PRIVACY_ERASURES_FAILED', `Não concluído (${typeof code === 'string' ? code : error instanceof Error ? error.name : 'erro'}). Não libere o sistema; corrija e repita.`);
  } finally {
    await admin.end().catch(() => undefined);
    await database?.shutdown();
  }
}

function readCommand([action, ...given]: string[]): Command | null {
  if (action !== 'exportar' && action !== 'conferir' && action !== 'reaplicar') return null;
  const closing = action === 'exportar' && given.at(-1) === '--encerrar';
  const rest = closing ? given.slice(0, -1) : given;
  const options = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const [flag, value] = [rest[index]!, rest[index + 1]?.trim()];
    if (!value || !['--arquivo', '--parou-em', '--janela-conferida', '--primeira-vez'].includes(flag) || options.has(flag)) return null;
    options.set(flag, value);
  }
  const path = options.get('--arquivo');
  if (!path) return null;
  const firstTime = options.get('--primeira-vez');
  // Começar e encerrar são passos separados.
  if (firstTime !== undefined) return action === 'exportar' && options.size === 2 && !closing ? { action, path, firstTime } : null;
  if (action !== 'reaplicar') return options.size === 1 ? { action, path, ...(closing ? { closing } : {}) } : null;
  const stopped = options.get('--parou-em') ?? '';
  const name = options.get('--janela-conferida');
  // Com fuso: sem ele a hora do servidor decidiria até onde o registro precisa ir.
  if (!/T.*(Z|[+-]\d{2}:\d{2})$/u.test(stopped) || Number.isNaN(Date.parse(stopped)) || (name !== undefined && (name.length < 3 || name.length > 60))) return null;
  return { action, path, stoppedAt: new Date(stopped), ...(name ? { windowCheckedBy: name } : {}) };
}

function answer(code: number, value: Record<string, unknown>): number {
  console.log(JSON.stringify({ success: code === 0, ...value }, null, 2));
  return code;
}

function failure(code: string, message: string): 1 {
  console.error(JSON.stringify({ success: false, code, message }, null, 2));
  return 1;
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  process.exit(await runPrivacyErasuresCommand());
}
