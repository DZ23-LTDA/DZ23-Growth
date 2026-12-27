import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';

import { DrizzleSofiaMediaRegistry } from '../api/src/ai/sofia/enterprise/multimodal/media-registry.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { REMOVABLE_KINDS, findOrphans, readKey, removeOrphans } from '../api/src/storage/orphans/storage-orphans.js';
import { StorageService } from '../api/src/storage/index.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CitedObject, StoredObjectKey } from '../api/src/storage/orphans/storage-orphans.js';

/*
 * Arquivos guardados que nenhuma linha do banco conhece (docs/security/politica-de-retencao.md).
 *
 *   npm run storage:orphans -- listar --arquivo <caminho>
 *     grava a lista no caminho, que não pode existir ainda, e mostra só as quantidades; não apaga nada. O arquivo antigo da Sofia que uma conversa
 *     ainda cita não entra na lista (`emConversa`) e ganha a linha de dono que faltava (`ganharamDono`)
 *   npm run storage:orphans -- apagar --arquivo <caminho> --confirmo <quantidade>
 *     apaga os da lista que continuam sem dono e fora de conversa, com a lista feita há 24 horas ou mais; `--confirmo` é a quantidade que a lista mostrou
 *
 * A lista pode trazer nome de arquivo de cliente: apague-a no fim. Usa DATABASE_MIGRATION_URL e o ambiente normal da API.
 * Código de saída: 0, feito; 2, sobrou algum (em conversa, processo aberto ou falha do armazenamento); 1, erro, e nada foi apagado.
 */
const MIN_AGE_HOURS = 24;
type OrphanList = { listedAt: string; bucket: string; keys: string[] };
type Tools = { storage: Pick<StorageService, 'listObjects' | 'getObject' | 'deleteObject' | 'getConfig'> };

const removable = (object: StoredObjectKey): boolean => (REMOVABLE_KINDS as readonly string[]).includes(object.kind);

export async function runStorageOrphansCommand(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2), tools?: Tools): Promise<number> {
  const [action, flag, path, confirm, count, ...extra] = argv;
  const usable = flag === '--arquivo' && Boolean(path) && extra.length === 0
    && ((action === 'listar' && confirm === undefined) || (action === 'apagar' && confirm === '--confirmo' && /^[1-9]\d*$/u.test(count ?? '')));
  if (!usable) return failure('STORAGE_ORPHANS_USAGE', 'Uso: listar --arquivo <caminho novo>; apagar --arquivo <lista> --confirmo <quantidade da lista>.');
  const url = env.DATABASE_MIGRATION_URL?.trim();
  if (!url) return failure('DATABASE_MIGRATION_URL_REQUIRED', 'Rode no ambiente da API, com DATABASE_MIGRATION_URL.');
  const admin = new Client({ connectionString: url, application_name: 'dz23-storage-orphans' });
  try {
    await admin.connect();
    const storage = tools?.storage ?? new StorageService(ConfigService.fromEnv(env));
    const now = (await admin.query<{ now: Date }>('SELECT pg_catalog.clock_timestamp() AS now')).rows[0]!.now;
    const { bucket } = storage.getConfig();
    if (action === 'listar') {
      const { objects, orphans, cited, unknown } = await findOrphans(admin, storage);
      const adopted = await adoptCited(admin, storage, cited);
      const keys = orphans.filter(removable).map(({ key }) => key);
      await writeFile(path!, `${JSON.stringify({ listedAt: now.toISOString(), bucket, keys } satisfies OrphanList)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      const perKind = Object.fromEntries([...new Set(orphans.map(({ kind }) => kind))].sort().map((kind) => [kind, orphans.filter((orphan) => orphan.kind === kind).length]));
      return answer(0, { arquivos: objects, semDono: orphans.length, emConversa: cited.length, ganharamDono: adopted, porTipo: perKind, podemSair: keys.length, naoReconhecidos: unknown });
    }
    const list = JSON.parse(await readFile(path!, 'utf8')) as OrphanList;
    const listed = Array.isArray(list.keys) ? list.keys.map((key) => (typeof key === 'string' ? readKey(key) : null)) : [];
    if (list.bucket !== bucket || listed.some((object) => object === null || !removable(object))) return failure('STORAGE_ORPHANS_LIST_INVALID', 'Esta lista não é deste armazenamento ou foi alterada. Nada foi apagado.');
    if (listed.length !== Number(count)) return failure('STORAGE_ORPHANS_NOT_CONFIRMED', `A lista tem ${listed.length} arquivo(s). Confira e repita com --confirmo ${listed.length}. Nada foi apagado.`);
    // Um envio pode ter gravado o arquivo e ainda não a linha: um dia depois, não mais.
    if (!(Date.parse(list.listedAt) <= now.getTime() - MIN_AGE_HOURS * 3_600_000)) return failure('STORAGE_ORPHANS_TOO_RECENT', `A lista precisa ter ${MIN_AGE_HOURS} horas ou mais. Nada foi apagado.`);
    const { removed, ownedNow, inConversation, held, failed } = await removeOrphans(admin, storage, listed as StoredObjectKey[]);
    return answer(inConversation + held + failed === 0 ? 0 : 2, { apagados: removed, agoraTemDono: ownedNow, emConversa: inConversation, presosPorProcesso: held, falharam: failed });
  } catch (error) {
    const { code } = (error ?? {}) as { code?: unknown };
    return failure('STORAGE_ORPHANS_FAILED', code === 'EEXIST' ? 'O caminho da lista já existe. Escolha outro.' : `Não concluído (${typeof code === 'string' ? code : error instanceof Error ? error.name : 'erro'}).`);
  } finally {
    await admin.end().catch(() => undefined);
  }
}

/** O arquivo citado ganha dono: passa a sair com a mensagem, com a conversa e no pedido do titular. O que não der continua protegido pela citação. */
async function adoptCited(admin: Client, storage: Tools['storage'], cited: readonly CitedObject[]): Promise<number> {
  const registry = new DrizzleSofiaMediaRegistry({ withTenantScope: (scope, work) => drizzle(admin).transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('dz23.tenant_id', ${scope.tenantId}, true), set_config('dz23.company_id', ${scope.companyId}, true)`);
    return work(tx as unknown as DatabaseTransaction);
  }) });
  let adopted = 0;
  for (const { origin, ...object } of cited) {
    if (!origin) continue;
    const body = await storage.getObject(object.key).then((stored) => stored.body, () => null);
    const { tenantId, companyId } = object;
    const { provider, messageId, contactWaId, ...file } = origin;
    if (body === null || body.byteLength === 0) continue;
    // Uma que falhe não interrompe a lista: a diferença entre `emConversa` e `ganharamDono` mostra quantas ficaram.
    if (await registry.adopt({ tenantId, companyId, provider, messageId, contactWaId }, { ...file, objectKey: object.key, bytes: body }).catch(() => false)) adopted += 1;
  }
  return adopted;
}

function answer(code: number, value: Record<string, unknown>): number {
  console.log(JSON.stringify({ success: code === 0, ...value }, null, 2));
  return code;
}

function failure(code: string, message: string): 1 {
  console.error(JSON.stringify({ success: false, code, message }, null, 2));
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exit(await runStorageOrphansCommand());
