/**
 * CheckoutRepository - frontend integration for the backend billing checkout.
 *
 * The frontend never creates provider payments, never stores provider secret keys,
 * and never processes payment webhooks.
 */

import { isAutomaticCheckoutPlan } from "@/features/billing/checkoutEligibility";
import { ApiError } from "@/lib/http/ApiError";
import { BillingApiClient } from "@/services/billing/billing-api-client";
import type {
  CheckoutSessionRequest,
  CheckoutSessionResponse,
  PublicCheckoutSessionRequest,
  TrialVerificationResponse,
} from "@/types/checkout";

export interface CheckoutRepository {
  createSession(req: CheckoutSessionRequest): Promise<CheckoutSessionResponse>;
  createPublicSession(req: PublicCheckoutSessionRequest): Promise<CheckoutSessionResponse>;
  requestTrialCode(req: { ownerEmail: string; document: string }): Promise<TrialVerificationResponse>;
}

class RestCheckoutRepository implements CheckoutRepository {
  async createSession(req: CheckoutSessionRequest): Promise<CheckoutSessionResponse> {
    try {
      return await BillingApiClient.createCheckoutSession(req);
    } catch (error) {
      if (error instanceof Error && error.message === "CHECKOUT_INVALID_RESPONSE") {
        throw error;
      }

      if (error instanceof ApiError) {
        if (error.code === "network" || error.code === "timeout" || error.code === "not_found") {
          throw new Error("CHECKOUT_UNAVAILABLE");
        }
        throw error;
      }

      throw new Error("CHECKOUT_UNAVAILABLE");
    }
  }

  async requestTrialCode(req: { ownerEmail: string; document: string }): Promise<TrialVerificationResponse> {
    try {
      return await BillingApiClient.requestTrialVerification(req);
    } catch (error) {
      if (error instanceof ApiError && error.code !== "network" && error.code !== "timeout" && error.code !== "not_found") throw error;
      throw new Error("CHECKOUT_UNAVAILABLE");
    }
  }

  async createPublicSession(req: PublicCheckoutSessionRequest): Promise<CheckoutSessionResponse> {
    if (!isAutomaticCheckoutPlan(req.planCode)) {
      throw new Error("CHECKOUT_INVALID_PLAN");
    }
    try {
      return await BillingApiClient.createPublicCheckoutSession(req);
    } catch (error) {
      if (error instanceof Error && error.message === "CHECKOUT_INVALID_RESPONSE") {
        throw error;
      }

      if (error instanceof ApiError) {
        if (error.code === "network" || error.code === "timeout" || error.code === "not_found") {
          throw new Error("CHECKOUT_UNAVAILABLE");
        }
        throw error;
      }

      throw new Error("CHECKOUT_UNAVAILABLE");
    }
  }
}

let instance: CheckoutRepository | null = null;

export function getCheckoutRepository(): CheckoutRepository {
  if (instance) return instance;

  instance = new RestCheckoutRepository();

  return instance;
}
