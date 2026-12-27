import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { InboxScope } from '../inbox/index.js';

/*
 * SEG-13: o número que mudou de dono. O que era do dono anterior continua guardado, mas sai do número: o endereço vira
 * `anterior:<troca>:<linha>`, e o evento `conversation.number_changed` diz de quem era (só os cadastros, nunca o número).
 */
export const NUMBER_CHANGED_ACTION = 'conversation.number_changed';
const ARCHIVED = 'anterior:';

export const archivedAddress = (changeId: string, rowId: string): string => `${ARCHIVED}${changeId}:${rowId}`;
export const isArchivedAddress = (address: unknown): boolean => typeof address === 'string' && address.startsWith(ARCHIVED);
export const archivedAddressSql = (address: SQL): SQL => sql`COALESCE(${address} LIKE ${`${ARCHIVED}%`}, false)`;

/** Os cadastros de quem era este endereço; vazio se ele ainda é de quem escreve por ele. */
export const previousOwnersSql = (scope: InboxScope, address: SQL): SQL => sql`ARRAY(SELECT pg_catalog.lower(owner.value) FROM public.inbox_audit_events AS change
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements_text(change.metadata -> 'partyIds') AS owner(value)
   WHERE ${archivedAddressSql(address)} AND change.tenant_id = ${scope.tenantId} AND change.company_id = ${scope.companyId}
     AND change.action = ${NUMBER_CHANGED_ACTION} AND change.metadata ->> 'changeId' = pg_catalog.split_part(${address}, ':', 2))`;
