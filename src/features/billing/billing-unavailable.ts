import { ApiError } from "@/lib/http/ApiError";

/** GET /api/billing/plans respondeu 503: a contratação online está fora agora (A05). */
export function isBillingUnavailableError(error: unknown): boolean {
  return error instanceof ApiError && error.httpStatus === 503;
}
