import type { SecondFactorGate } from '../../api/src/auth/login/login.types.js';

/** F1-FIX1: porta de 2FA explícita dos testes que não exercitam o 2FA (ninguém tem TOTP ligado). */
export const noSecondFactor: SecondFactorGate = { isRequired: async () => false };
