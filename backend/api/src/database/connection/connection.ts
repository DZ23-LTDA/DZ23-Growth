import { sql } from 'drizzle-orm';

import type { DatabaseClient } from './client.js';

export async function pingDatabase(client: DatabaseClient): Promise<void> {
  await client.execute(sql`select 1`);
}
