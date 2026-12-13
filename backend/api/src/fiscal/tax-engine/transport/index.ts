/**
 * F4-M2 (REQ-F4-108; adendo DEC-69, Parte M): ICMS da prestação de transporte (LC 87/1996, arts. 11, II, "a", 12, V e 13,
 * III; Resolução do Senado 22/1989) e IBS/CBS do CT-e, CT-e OS e CT-e Simplificado (LC 214/2025; NT CT-e 2025.001 v1.14b),
 * reusando as funções da C3 e da C4. A porta `createTransportTaxPort` liga o cálculo ao compositor do CT-e da M1.
 */
export * from './transport-place.js';
export * from './transport-cst.js';
export * from './transport-tax.js';
export * from './transport-preview.service.js';
