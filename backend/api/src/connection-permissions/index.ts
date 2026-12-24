/** F7-K2: o que cada conexão pode. O despacho (K3) e a guarda da operação (K4) usam `checkConnection`, `reserveUsage` e `settleUsage`. */
export { insertConnection, isConnectionPaused, isMcpResource } from './connection-permissions.repository.js';
export type { NewConnection } from './connection-permissions.repository.js';
export { ConnectionPermissionsService, KEY_TEXT, TRUTH_TEXT, chosenPairs, connectionOptions, nextPermission } from './connection-permissions.service.js';
export type { ConnectionViewer } from './connection-permissions.service.js';
export {
  checkUse, choiceOf, connectionAllows, groupOfPair, groupOptions, isConnectionPair, knownPairs, limitReason, newsFor, offeredPairs, pairOf, pairsForChoice, usageOf, withdrawnGroups,
} from './policy.js';
export type { GroupOption } from './policy.js';
export { companySettingsBody, connectionChoiceBody, permissionsBody } from './schema.js';
export type { CompanySettingsInput, ConnectionChoiceInput, PermissionsInput } from './schema.js';
export * from './types.js';
export { checkConnection, reserveUsage, settleUsage } from './usage.js';
export type { ConnectionRef, Reservation, ReservationInput, UsageOutcome } from './usage.js';
