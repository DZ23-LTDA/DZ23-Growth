import { readFileSync } from 'node:fs';

import type { Client } from 'pg';

/*
 * As migrações da fila de envios (001840, 001845 e 001850) são mais novas que as da origem na trilha e trocam a mesma guarda do limite.
 * Quem prova a volta de uma migração mais antiga desfaz estas antes e refaz depois, na ordem da operação real.
 * Só dentro de uma transação que o teste desfaz: a fila é esvaziada, porque a volta recusa com envio gravado.
 */
const scripts = new URL('../../api/src/database/migration/scripts/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, scripts), 'utf8');
const NAMES = ['20270101001840_f7_envios_para_fora.sql', '20270101001845_f7_envios_pendencias.sql', '20270101001850_f7_envios_de_nota.sql'] as const;

export async function undoOutsideSends(admin: Client): Promise<void> {
  await admin.query('DELETE FROM public.outside_sends');
  for (const name of [...NAMES].reverse()) await admin.query(read(`down/${name}`));
}

export async function redoOutsideSends(admin: Client): Promise<void> {
  for (const name of NAMES) await admin.query(read(name));
}
