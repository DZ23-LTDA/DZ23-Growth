/**
 * FECHO-W7: atualiza a estatística do Postgres das tabelas que a importação por planilha faz crescer, para o relatório não ficar
 * lento logo depois de uma importação grande. A API só avisa (o papel dela não pode rodar ANALYZE); esta rotina roda com o papel
 * dono das tabelas, que já existe. Não lê nem mostra dado de cliente: só nomes de tabela.
 *
 *   npm run db:estatisticas:importacao               uma vez: tabelas de importação com 500 ou mais linhas mexidas
 *   npm run db:estatisticas:importacao -- --ouvir    fica de pé: a mesma varredura e, depois, a cada importação gravada
 *
 * O modo --ouvir fica DESLIGADO por padrão (nada no projeto o sobe) e não deve ser ligado em produção até existir um papel dedicado:
 * manteria o login de migração conectado o tempo todo. Pendência descrita em docs/database-rls-rollout.md.
 *
 * Conecta em DATABASE_MIGRATION_URL (papel dz23_migrator), FORA do processo da API, que continua sem essa credencial. Rodar de novo
 * não faz mal: ANALYZE não trava leitura nem gravação. Se a conexão cair no modo --ouvir, sai com código 1 (o supervisor sobe
 * de novo e a varredura inicial cobre os avisos perdidos). Encerrada por sinal, sai com 1 se alguma atualização falhou enquanto ouvia.
 * A saída é JSON, sem a URL do banco.
 */
import { Client } from 'pg';

import {
  IMPORT_STATISTICS_CHANNEL, ImportStatisticsRoleError, analyzeImportTables, assertStatisticsRole, createStatisticsQueue, staleImportTables,
} from '../api/src/imports/import-statistics.js';

const MINIMUM_CHANGES = 500;

const say = (data: Record<string, unknown>) => console.log(JSON.stringify(data));

function fail(error: unknown): void {
  const code = error instanceof ImportStatisticsRoleError ? error.code : 'IMPORT_STATISTICS_FAILED';
  const message = error instanceof ImportStatisticsRoleError ? error.message : 'Não foi possível atualizar a estatística do banco (confira o endereço e o papel).';
  console.error(JSON.stringify({ ok: false, code, message }));
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const listen = args.includes('--ouvir');
  const unknown = args.find((argument) => argument !== '--ouvir');
  const url = process.env.DATABASE_MIGRATION_URL?.trim();
  if (unknown || !url) {
    console.error(JSON.stringify({
      ok: false,
      code: unknown ? 'IMPORT_STATISTICS_ARGUMENT' : 'IMPORT_STATISTICS_DATABASE_URL_MISSING',
      message: unknown ? 'Argumento desconhecido (o único aceito é --ouvir).' : 'Defina DATABASE_MIGRATION_URL (papel dz23_migrator).',
    }));
    process.exitCode = 1;
    return;
  }
  const client = new Client({ connectionString: url, application_name: 'dz23-estatisticas-importacao', keepAlive: true });
  let closing = false;
  client.on('error', (error) => { if (!closing) { fail(error); process.exit(1); } });
  await client.connect();
  try {
    await assertStatisticsRole(client);
    const refresh = async (tables: readonly string[]) => {
      const startedAt = Date.now();
      await analyzeImportTables(client, tables);
      say({ ok: true, event: 'import_statistics_refreshed', tables, durationMs: Date.now() - startedAt });
    };
    const queue = createStatisticsQueue(refresh, fail);
    if (listen) {
      client.on('notification', (message) => queue.push(message.payload));
      await client.query(`LISTEN ${IMPORT_STATISTICS_CHANNEL}`);
    }
    await refresh(await staleImportTables(client, MINIMUM_CHANGES));
    if (!listen) return;
    say({ ok: true, event: 'import_statistics_listening' });
    await new Promise<void>((resolve) => { for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => resolve()); });
    await queue.idle();
  } finally {
    closing = true;
    await client.end();
  }
}

main().catch(fail);
