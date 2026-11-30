/**
 * @deprecated Import from `@/config/runtime` instead.
 * Kept as a thin shim so legacy callers keep working during migration.
 */
import { runtime } from "@/config/runtime";

const publicEnv = {
  appName: runtime.APP_NAME,
  apiUrl: runtime.API_URL,
  mockMode: runtime.USE_MOCKS,
  apiMode: runtime.API_MODE,
};

export type PublicEnv = typeof publicEnv;

export function getPublicEnv(): PublicEnv {
  return publicEnv;
}
