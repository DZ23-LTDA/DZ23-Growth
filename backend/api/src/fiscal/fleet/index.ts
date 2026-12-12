/**
 * F4-M3 (adendo DEC-69, REQ-F4-109): frota do MDF-e — veículos e condutores por empresa (RLS). Rotas em
 * `plugins/fiscal-fleet.ts`; o manifesto (`fiscal/manifest/*`) lê veículos e condutores daqui.
 */
export * from './fleet.types.js';
export * from './fleet.repository.js';
export * from './vehicle.service.js';
export * from './driver.service.js';
