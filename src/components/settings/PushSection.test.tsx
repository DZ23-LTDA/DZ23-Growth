import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PushSection } from "./PushSection";

vi.mock("@/components/notifications/PushNotificationsCard", () => ({
  PushNotificationsCard: () => <div data-testid="push-device-contract" />,
}));

describe("PushSection", () => {
  it("describes the real device registration and test contract", () => {
    render(<PushSection />);

    expect(screen.getByText("Notificações Push")).toBeInTheDocument();
    expect(screen.getByText(/confirme a entrega Web Push pelo servidor DZ23/i)).toBeInTheDocument();
    expect(screen.getByText(/só aparece como registrado depois que o backend/i)).toBeInTheDocument();
    expect(screen.getByText(/regras automáticas por evento serão exibidas apenas quando houver contrato/i)).toBeInTheDocument();
  });
});
