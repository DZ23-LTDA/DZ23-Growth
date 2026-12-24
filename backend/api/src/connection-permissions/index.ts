/** F7-K2: o que cada conexão pode. Quem reserva e acerta o limite é o despacho (K3); a guarda da operação (K4) só chama o despacho. */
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
export { checkConnection, readOperationState, reserveUsage, settleUsage } from './usage.js';
export type { ConnectionRef, Reservation, OperationState, ReservationInput, UsageOutcome } from './usage.js';
