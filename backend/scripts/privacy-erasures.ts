import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ErasureLogError, readErasureLog } from '../api/src/privacy/retention/erasure-log.js';
import { ADD_PHRASE, accessGap, addKnownErasures, beginReplay, databaseClock, declareRestored, defaultReplayTools, describeOnlyInDatabase, everyPasswordDoubtful, exportErasures, futureDate, logRefusal, recoveryState, releaseDatabase, replayErasures, startedAfterStop, stoppedTooEarly, storedErasures, uncoveredReason, undeclaredWindow } from '../api/src/privacy/retention/erasure-replay.js';
import { companiesWithoutAdmin } from '../api/src/privacy/retention/restored-access.js';

import type { ErasureLog, ErasureLogHead } from '../api/src/privacy/retention/erasure-log.js';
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
 *   npm run privacy:erasures -- reaplicar --arquivo <caminho> --parou-em <data e hora em que o sistema parou de gravar> [--janela-conferida "<nome>" [--ultima-exportacao <hora do registro>]] [--acrescentar "<frase>"] [--banco-em-uso "<frase>"]
 *     depois de restaurar uma cópia e aplicar as migrações, com o sistema fechado ao público: refaz os apagamentos e confere um a um. O acesso que a
 *     cópia trouxe (chave de acesso, sessão, código de recuperação, chave de API, convite e link) volta suspenso ou encerrado, e cada um refaz o seu.
 *     `--banco-em-uso`, com a mesma frase de --primeira-vez, mantém o acesso: só quando nada voltou de cópia
 *   npm run privacy:erasures -- exportar --arquivo <caminho> --retomar "<a mesma frase>"
 *     volta a exportar depois de a rotina ficar parada mais de uma hora
 *   npm run privacy:erasures -- restaurado
 *     a primeira coisa depois de toda restauração, inteira ou parcial: o banco passa a esperar por `reaplicar`
 *
 * Só `reaplicar` libera um banco restaurado: até lá, exportar e encerrar recusam, e a Administração Master mostra um alerta.
 * O arquivo leva a identidade do sistema que o exportou: vazio, de outro sistema ou com menos apagamentos do que o banco conhece é recusado antes
 * de gravar qualquer linha.
 * Código de saída: 0, pode liberar; 2, NÃO libere (a resposta diz o que falta); 1, erro ou arquivo incompleto: também não libere.
 * O registro só cobre a parada se foi encerrado com o sistema parado. A data, que é a do banco, só confere se o encerramento é o desta parada.
 * `--parou-em` não pode ser anterior a um apagamento que o registro ou o banco conhece. `--acrescentar` mostra número, tipo e data do que entrou; a
 * recusa que o pede mostra antes.
 * `--janela-conferida`: sem isso, quem opera declara que conferiu, por fora, os pedidos feitos entre a última exportação e a parada.
 * Junto dos apagamentos vai o que mudou no acesso de cada pessoa (senha, vínculo, papel, perfil e aplicativo): `reaplicar` o encerra de novo, e
 * `acessosEncerrados` diz quantos de cada. Sem registro, com um parado mais de uma hora
 * antes da parada, ou com uma cópia de antes de o sistema anotar isso, todas as senhas caem, e cada pessoa cria a sua pelo e-mail.
 *
 * PRIVACY_ERASURE_LOG_KEY (32 caracteres ou mais) assina o registro; em produção é obrigatória. A chave não vai para o arquivo.
 * Usa DATABASE_MIGRATION_URL e, para reaplicar, também o ambiente normal da API (banco, arquivos e memória da Sofia).
 */
/** Depois da conferência de que há registro, ou de um começar. */
type LogWithHead = ErasureLog & { head: ErasureLogHead };
type Command = { action: 'exportar' | 'conferir' | 'reaplicar' | 'restaurado'; path: string; closing?: true; firstTime?: string; resumed?: string; adding?: string; lastExport?: string; inUse?: string; stoppedAt?: Date; windowCheckedBy?: string };

export const FIRST_TIME_PHRASE = 'este banco está em uso e nenhuma cópia restaurada nele ficou sem refazer';
/** Terminal de servidor nem sempre tem acento. */
const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();

export async function runPrivacyErasuresCommand(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2), tools?: (database: DatabaseService) => ReplayTools): Promise<number> {
  const command = readCommand(argv);
  if (!command) {
    return failure('PRIVACY_ERASURES_USAGE', 'Uso: restaurado; ou exportar|conferir|reaplicar --arquivo <caminho>; exportar aceita --encerrar, com o sistema parado, --primeira-vez "<frase>", para começar um registro, ou --retomar "<frase>", depois de a rotina ficar parada; reaplicar pede também --parou-em <data e hora ISO com fuso> e aceita --janela-conferida "<nome, com 3 a 60 letras>", com --ultima-exportacao quando o registro é antigo, --acrescentar "<frase>" quando o banco sabe mais que o último registro, e --banco-em-uso "<frase>" quando nada voltou de cópia.');
  }
  if (command.resumed !== undefined && plain(command.resumed) !== plain(FIRST_TIME_PHRASE)) {
    return failure('PRIVACY_ERASURES_RESUME_NOT_CONFIRMED', `Para voltar a exportar, confirme por escrito: --retomar "${FIRST_TIME_PHRASE}". Se o banco voltou de uma cópia e ainda não foi refeito, não confirme: rode reaplicar com o último registro. Nada foi gravado.`);
  }
  if (command.adding !== undefined && plain(command.adding) !== plain(ADD_PHRASE)) {
    return failure('PRIVACY_ERASURES_ADD_NOT_CONFIRMED', `Para acrescentar ao registro o que só o banco conhece, confirme por escrito: --acrescentar "${ADD_PHRASE}". Nada foi gravado.`);
  }
  if (command.inUse !== undefined && plain(command.inUse) !== plain(FIRST_TIME_PHRASE)) {
    return failure('PRIVACY_ERASURES_IN_USE_NOT_CONFIRMED', `Para manter o acesso como está, confirme por escrito: --banco-em-uso "${FIRST_TIME_PHRASE}". Se o banco, ou parte dele, voltou de uma cópia, não confirme: repita sem isso. Nada foi gravado.`);
  }
  if (command.firstTime !== undefined && plain(command.firstTime) !== plain(FIRST_TIME_PHRASE)) {
    return failure('PRIVACY_ERASURES_FIRST_TIME_NOT_CONFIRMED', `Para começar um registro, confirme por escrito: --primeira-vez "${FIRST_TIME_PHRASE}". Se o banco voltou de uma cópia e ainda não foi refeito, não comece: traga o registro anterior. Nada foi gravado.`);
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
    if (command.action === 'restaurado') {
      await declareRestored(admin);
      return answer(0, { estado: await recoveryState(admin) });
    }
    if (command.action === 'exportar') {
      const { added, head } = await exportErasures(admin, command.path, { ...(key ? { key } : {}), ...(command.closing ? { closing: true } : {}), ...(command.firstTime === undefined ? {} : { firstTime: true }), ...(command.resumed === undefined ? {} : { resumed: true }) });
      return answer(0, { exportados: added, total: head.count, ultimo: head.sequence, em: head.exportedAt, encerrado: head.closed === true });
    }
    let log = await readErasureLog(command.path, key);
    // Sem registro só há a palavra de quem conferiu por fora: as três confirmações juntas.
    const without = log.head === null && command.adding !== undefined && command.lastExport === 'nunca';
    if (log.head === null && !without) return failure('ERASURE_LOG_MISSING', 'Não há registro de apagamentos neste caminho. Procure nas cópias de fora do servidor. Se ele não existe mais, ou nunca existiu, confira por fora, desde a cópia, os apagamentos pedidos, as senhas trocadas, quem saiu de alguma empresa, quem mudou de papel e quem trocou o aplicativo autenticador, e siga "Sem registro nenhum" em docs/disaster-recovery-runbook.md.');
    const now = await databaseClock(admin);
    // Antes de juntar, quem opera vê o que só o banco sabe; não se aplica a registro que não é deste sistema.
    const why = async (motivo: string) => ({ motivo, ...(motivo.includes('--acrescentar') ? { soNoBanco: await describeOnlyInDatabase(admin, log.entries) } : {}) });
    if (command.action === 'conferir') {
      const { entries, head } = log as LogWithHead;
      const refusal = await logRefusal(admin, log) ?? futureDate(head, now);
      const stored = await storedErasures(admin, entries);
      const state = await recoveryState(admin);
      return answer(stored.length === 0 && !refusal && state === 'liberado' ? 0 : 2, { estado: state, ...(refusal ? await why(refusal) : {}), total: entries.length, exportadoEm: head.exportedAt, encerrado: head.closed === true, aindaGuardados: stored.map(({ kind, companyId, subjectId }) => ({ kind, companyId, subjectId })) });
    }
    const config = ConfigService.fromEnv(env);
    database = new DatabaseService(config);
    // Sem banco os serviços cairiam na versão em memória, que aqui não faria nada.
    if ((await database.health()).status !== 'connected') return failure('DATABASE_UNAVAILABLE', 'O banco da API não respondeu. Nada foi refeito.');
    // Antes de gravar qualquer linha: registro vazio, de outro sistema, mais antigo que a cópia ou com data que não vale não refaz nada.
    const refusal = (log.head && (startedAfterStop(log.head, command.stoppedAt!) ?? (command.windowCheckedBy ? undeclaredWindow(log.head, command.stoppedAt!, command.lastExport) : futureDate(log.head, now)) ?? await logRefusal(admin, log, command.adding !== undefined))) ?? await stoppedTooEarly(admin, log, command.stoppedAt!, now);
    if (refusal) return answer(2, { liberado: false, estado: await recoveryState(admin), total: log.entries.length, ...await why(refusal) });
    const added = command.adding === undefined ? null : await describeOnlyInDatabase(admin, log.entries);
    if (added) log = await addKnownErasures(admin, command.path, log, command.stoppedAt!, key);
    const { entries, head } = log as LogWithHead;
    // Sem prova do que mudou depois da cópia, nenhuma senha dela vale. Só quando alguém já respondeu pela janela: antes disso ainda pode aparecer um registro melhor.
    const gap = await accessGap(admin, head);
    const doubt = command.windowCheckedBy && command.inUse === undefined ? await everyPasswordDoubtful(admin, head, command.stoppedAt!, now) : null;
    const access = await beginReplay(admin, head, command.inUse !== undefined, doubt !== null);
    const report = await replayErasures(admin, database, tools?.(database) ?? defaultReplayTools(database, config, (event) => console.error(JSON.stringify(event))), entries);
    const uncovered = command.windowCheckedBy ? null : uncoveredReason(head, command.stoppedAt!, now) ?? gap;
    const proven = report.pending.length === 0 && report.unfinishedJobs === 0 && uncovered === null;
    const released = proven && await releaseDatabase(admin, head);
    const orphans = command.inUse === undefined ? await companiesWithoutAdmin(admin, entries) : [];
    return answer(released ? 0 : 2, {
      liberado: released, estado: await recoveryState(admin), total: report.total, ...(added ? { acrescentados: added } : {}), vieramDeVolta: report.restored, refeitos: report.redone, ...(Object.keys(report.access).length > 0 ? { acessosEncerrados: report.access } : {}), pendentes: report.pending, tarefasPorTerminar: report.unfinishedJobs, ...(access ? { acessoSuspenso: access.suspended } : {}), ...(doubt === null ? {} : { todasAsSenhas: { encerradas: access?.passwords ?? 0, provasDeEmailPedidas: access?.proofs ?? 0, motivo: doubt } }),
      ...(orphans.length > 0 ? { empresasSemAdministrador: orphans } : {}),
      ...(uncovered === null ? {} : { janela: `${uncovered} Confira por fora os apagamentos feitos, as senhas trocadas, quem saiu de alguma empresa, quem mudou de papel e quem trocou o aplicativo autenticador até a parada (${command.stoppedAt!.toISOString()}) e repita com --janela-conferida "<seu nome>".` }),
      ...(command.windowCheckedBy ? { janelaConferidaPor: command.windowCheckedBy } : {}),
    });
  } catch (error) {
    if (error instanceof ErasureLogError) return failure(error.code, error.message);
    const code = (error as { code?: unknown }).code;
    if (code === '42P01' || code === '42703') return failure('PRIVACY_ERASURES_MIGRATION_REQUIRED', 'A cópia é de antes do registro que fica fora do banco. Aplique as migrações e repita.');
    return failure('PRIVACY_ERASURES_FAILED', `Não concluído (${typeof code === 'string' ? code : error instanceof Error ? error.name : 'erro'}). Não libere o sistema; corrija e repita.`);
  } finally {
    await admin.end().catch(() => undefined);
    await database?.shutdown();
  }
}

function readCommand([action, ...given]: string[]): Command | null {
  if (action === 'restaurado') return given.length === 0 ? { action, path: '' } : null;
  if (action !== 'exportar' && action !== 'conferir' && action !== 'reaplicar') return null;
  const closing = action === 'exportar' && given.at(-1) === '--encerrar';
  const rest = closing ? given.slice(0, -1) : given;
  const options = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const [flag, value] = [rest[index]!, rest[index + 1]?.trim()];
    if (!value || !['--arquivo', '--parou-em', '--janela-conferida', '--ultima-exportacao', '--acrescentar', '--banco-em-uso', '--primeira-vez', '--retomar'].includes(flag) || options.has(flag)) return null;
    options.set(flag, value);
  }
  const path = options.get('--arquivo');
  if (!path) return null;
  const firstTime = options.get('--primeira-vez');
  // Começar e encerrar são passos separados.
  if (firstTime !== undefined) return action === 'exportar' && options.size === 2 && !closing ? { action, path, firstTime } : null;
  const resumed = options.get('--retomar');
  if (resumed !== undefined) return action === 'exportar' && options.size === 2 && !closing ? { action, path, resumed } : null;
  if (action !== 'reaplicar') return options.size === 1 ? { action, path, ...(closing ? { closing } : {}) } : null;
  const stopped = options.get('--parou-em') ?? '';
  const name = options.get('--janela-conferida');
  const lastExport = options.get('--ultima-exportacao');
  // Com fuso: sem ele a hora do servidor decidiria até onde o registro precisa ir.
  if (!/T.*(Z|[+-]\d{2}:\d{2})$/u.test(stopped) || Number.isNaN(Date.parse(stopped)) || (name !== undefined && (name.length < 3 || name.length > 60)) || (lastExport !== undefined && name === undefined)) return null;
  const inUse = options.get('--banco-em-uso');
  return { action, path, stoppedAt: new Date(stopped), ...(inUse ? { inUse } : {}), ...(name ? { windowCheckedBy: name } : {}), ...(lastExport ? { lastExport } : {}), ...(options.has('--acrescentar') ? { adding: options.get('--acrescentar')! } : {}) };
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
