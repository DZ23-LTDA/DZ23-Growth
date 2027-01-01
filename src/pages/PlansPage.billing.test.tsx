import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { normalizeAuthSession } from "@/services/auth/auth-mappers";
import type { User } from "@/types/auth";

import { PlansPage } from "./PlansPage";

const state = vi.hoisted(() => ({ user: null as unknown }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Alfa" } } }) }));
vi.mock("@/components/billing", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/components/billing")>()), PausedGenerationCard: () => <p>cartão de geração pausada</p> }));
vi.mock("@/features/billing/useSubscription", () => ({
  useSubscription: () => ({
    subscription: { planId: "starter", status: "active", cycle: "monthly", seats: 1, invoices: [], usage: {} },
    loading: false, licenseState: "active", licenseStatus: null, licenseError: null, features: [], limits: {}, billingPlans: [],
    reconcilePayment: vi.fn(), createPortalSession: vi.fn(),
  }),
}));

/** A sessão como o servidor responde; é ele quem diz quem administra a cobrança. */
const signedIn = (effectiveRole: string, permissions: string[]): User => normalizeAuthSession({
  effectiveRole, permissions, user: { id: "u1", email: "pessoa@example.com" }, companies: [{ companyId: "empresa-a", name: "Alfa" }],
}).user;

beforeEach(() => { state.user = null; });

describe("Planos: quem administra a cobrança", () => {
  it("quem criou a conta vê o portal e o cartão de geração pausada", () => {
    state.user = signedIn("tenant_owner", ["company:read", "billing:read", "billing:manage"]);
    renderWithClient(<PlansPage />, "/planos");
    expect(screen.getByText("cartão de geração pausada")).toBeInTheDocument();
    expect(screen.queryByText(/só para quem administra a assinatura/u)).toBeNull();
  });

  it("sem a permissão do servidor, não vê, seja qual for o papel", () => {
    state.user = signedIn("tenant_owner", ["company:read", "billing:read"]);
    renderWithClient(<PlansPage />, "/planos");
    expect(screen.queryByText("cartão de geração pausada")).toBeNull();
    expect(screen.getByText(/só para quem administra a assinatura/u)).toBeInTheDocument();
  });
});
