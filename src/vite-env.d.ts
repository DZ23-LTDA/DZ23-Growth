/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_NAME?: string;
  readonly VITE_API_URL?: string;
  /** Canonical: "mock" | "api". Production must use "api". */
  readonly VITE_API_MODE?: string;
  readonly VITE_ENABLE_CACHE?: string;
  readonly VITE_ENABLE_LOGS?: string;
  readonly VITE_AUTH_TENANT_SLUG?: string;
  readonly VITE_AUTH_COMPANY_SLUG?: string;
  readonly VITE_LOGODEV_PUBLISHABLE_KEY?: string;
  /** Host do Admin Master. Produção: adm.dz23.com.br; no PC: adm.dz23.localhost. */
  readonly VITE_ADMIN_HOST?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
