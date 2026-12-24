/**
 * F7-FIX-SEG-K3 (SEG-K3-7, PEND-192): o arquivo que uma função devolve fica por pouco tempo no armazenamento privado.
 *
 * Quem guardou apaga depois do prazo. Se o processo cair antes, o recolhimento apaga: roda quando o servidor sobe e a cada 10 minutos. A hora
 * vem primeiro no nome (`tenants/funcao-temporario/<hora>/…`), então uma listagem só, de todas as empresas, traz sempre os mais velhos.
 */
import { ObjectKeyBuilder } from '../storage/objects/object-key-builder.js';
import { sanitizeFilename } from '../storage/objects/filename.js';
import { buildContentDisposition } from '../storage/validation/file-content-validation.js';

import type { FastifyInstance } from 'fastify';
import type { DispatchFileStore } from './dispatcher.js';

const PREFIX = 'tenants/funcao-temporario/';
const FILE_SECONDS = 300;
/** Um minuto de folga depois que o link vence. */
const KEEP_MS = (FILE_SECONDS + 60) * 1_000;
const EVERY_MS = 10 * 60_000;
const PAGE = 1_000;
const MAX_PAGES = 20;
const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\//u;

const stampOf = (now: Date): string => now.toISOString().replace(/[-:]|\.\d+/gu, '');

export function temporaryFiles(app: FastifyInstance): DispatchFileStore {
  const keys = new ObjectKeyBuilder();
  return async ({ tenantId, companyId, name, type, body }) => {
    const built = keys.build({ tenantId, companyId, module: 'funcao-temporario', filename: safeName(name) });
    const key = built.replace(/^tenants\/(.+)\/\d{4}\/\d{2}\/([^/]+)$/u, (_whole, folder: string, file: string) => `${PREFIX}${stampOf(new Date())}/${folder}/${file}`);
    await app.storage.putObject({ key, body, contentType: type });
    const timer = setTimeout(() => {
      app.storage.deleteObject(key).catch((error: unknown) => { app.log.warn({ event: 'function_dispatch_file_cleanup_failed', err: error }, 'arquivo temporário não foi apagado'); });
    }, KEEP_MS);
    timer.unref();
    return { link: await app.storage.createSignedDownloadUrl({ key, ttlSeconds: FILE_SECONDS, contentType: type, contentDisposition: buildContentDisposition(name, 'attachment') }), expiresInSeconds: FILE_SECONDS };
  };
}

/**
 * Apaga o que passou do prazo. Arquivo que não deixa apagar fica para a próxima vez e não segura os outros (SEG2-6): cada página começa
 * depois da última chave da anterior, tenha ela sido apagada ou não.
 */
export async function collectTemporaryFiles(storage: Pick<FastifyInstance['storage'], 'listObjects' | 'deleteObject'>, now: Date): Promise<{ deleted: number; failed: number }> {
  const total = { deleted: 0, failed: 0 };
  let startAfter: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const listed = await storage.listObjects({ prefix: PREFIX, limit: PAGE, ...(startAfter === undefined ? {} : { startAfter }) });
    const old = listed.filter((key) => key.startsWith(PREFIX) && isOld(key.slice(PREFIX.length), now));
    for (const key of old) {
      try {
        await storage.deleteObject(key);
        total.deleted += 1;
      } catch {
        total.failed += 1;
      }
    }
    // Página incompleta ou com arquivo ainda no prazo: não há mais nada velho para buscar agora.
    if (listed.length < PAGE || old.length < listed.length) break;
    startAfter = listed.at(-1);
  }
  return total;
}

function isOld(name: string, now: Date): boolean {
  const [, year, month, day, hour, minute, second] = STAMP.exec(name) ?? [];
  if (!year) return false;
  return now.getTime() - Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) > KEEP_MS;
}

/** Só no servidor que atende a rede. A subida não espera por ele, e armazenamento fora do ar vira aviso no registro. */
export function registerTemporaryFilesCleanup(app: FastifyInstance): void {
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  const collect = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const report = await collectTemporaryFiles(app.storage, new Date());
      if (report.deleted + report.failed > 0) app.log.info({ event: 'function_dispatch_files_collected', ...report }, 'arquivos temporários vencidos recolhidos');
    } catch (error) {
      app.log.warn({ event: 'function_dispatch_files_collect_failed', err: error }, 'não foi possível recolher os arquivos temporários');
    } finally {
      running = false;
    }
  };
  app.addHook('onListen', async () => {
    void collect();
    timer = setInterval(() => { void collect(); }, EVERY_MS);
    timer.unref();
  });
  app.addHook('onClose', async () => { clearInterval(timer); });
}

function safeName(name: string): string {
  try {
    return sanitizeFilename(name);
  } catch {
    return 'arquivo';
  }
}
