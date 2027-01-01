import type { Client, Pool } from 'pg';

/** Só para banco descartável de teste: liga ou desliga, pelo papel da migração, a confirmação da eliminação definitiva guardada no banco. */
export async function confirmPrivacyPurge(admin: Pick<Client, 'query'> | Pick<Pool, 'query'>, on: boolean): Promise<void> {
  await (admin as Pick<Client, 'query'>).query(
    'UPDATE dz23_private.privacy_purge_confirmation SET real_mode = $1, matrix_ratified = $1, confirmed_by = $2, confirmed_at = $3',
    on ? [true, 'teste automático', new Date()] : [false, null, null],
  );
}
