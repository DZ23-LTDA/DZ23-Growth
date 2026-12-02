/**
 * F2-B5: credencial SINTÉTICA do simulador local da Serasa (scripts/simuladores/serasa-simulador.ts).
 * Não é segredo: só vale em loopback e fora de produção (o env recusa CREDIT_PROVIDER=simulador em
 * produção). Usada quando SERASA_CLIENT_ID/SERASA_CLIENT_SECRET não vêm no modo simulador.
 */
export const SERASA_SIMULATOR_DEFAULT_CLIENT_ID = 'dz23-simulador';
export const SERASA_SIMULATOR_DEFAULT_CLIENT_SECRET = 'dz23-simulador';
