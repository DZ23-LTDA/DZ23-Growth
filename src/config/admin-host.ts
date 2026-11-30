/**
 * Host público do Admin Master em produção (PLANO-MESTRE, D12).
 * F0-B7: constante única, usada pelo app (src/config/runtime.ts) e pelo build (vite.config.ts).
 * Sem `import.meta.env` aqui: o vite.config.ts roda no Node e importa este arquivo.
 */
export const DEFAULT_ADMIN_MASTER_HOST = "adm.dz23.com.br";
