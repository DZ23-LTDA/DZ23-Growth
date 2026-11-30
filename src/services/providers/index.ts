/**
 * DataProvider selection.
 *
 * Resolves domain services to the official REST API provider.
 * Production must never fall back to local mock data: missing backend
 * endpoints should fail visibly instead of masking integration gaps.
 */

import { API_MODE, ENABLE_LOGS } from "@/config/runtime";
import { RestProvider, type RestProviderShape } from "./RestProvider";

function pickProvider(): RestProviderShape {
  return RestProvider;
}

export const DataProvider = pickProvider();

if (ENABLE_LOGS && import.meta.env.DEV) {
  console.info(`[dz23] DataProvider: ${API_MODE}`);
}

export type DataProviderShape = typeof DataProvider;
