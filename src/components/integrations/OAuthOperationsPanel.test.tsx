import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OAuthOperationsPanel } from "@/components/integrations/OAuthOperationsPanel";
import * as operations from "@/services/oauth-operations.service";

vi.mock("@/services/oauth-operations.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/oauth-operations.service")>();
  return {
    ...original,
    useOAuthCalendarEvents: vi.fn(),
    useCreateOAuthCalendarEvent: vi.fn(),
  };
});

const mocked = vi.mocked(operations);
const query = {
  data: { items: [] },
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
};
const mutation = {
  mutateAsync: vi.fn(),
  isPending: false,
};

describe("OAuthOperationsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.useOAuthCalendarEvents.mockReturnValue(query as unknown as ReturnType<typeof operations.useOAuthCalendarEvents>);
    mocked.useCreateOAuthCalendarEvent.mockReturnValue(mutation as unknown as ReturnType<typeof operations.useCreateOAuthCalendarEvent>);
  });

  it("does not expose operational actions before authorization", () => {
    const { container } = render(
      <OAuthOperationsPanel providerId="google_workspace" connected={false} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(mocked.useOAuthCalendarEvents).not.toHaveBeenCalled();
  });

  // F0-B7 (auditoria da B6): o providerId era ignorado e qualquer provedor via a agenda do Google.
  it("F0-B7: provider sem operações não mostra nada", () => {
    const { container } = render(<OAuthOperationsPanel providerId={"provedor_sem_operacao" as never} connected />);
    expect(container).toBeEmptyDOMElement();
    expect(mocked.useOAuthCalendarEvents).not.toHaveBeenCalled();
  });

  it("renders only the Google Agenda workspace for Google Workspace (no Gmail or Drive)", () => {
    render(<OAuthOperationsPanel providerId="google_workspace" connected />);
    expect(screen.getByText("Operar Google Agenda")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enviar e-mail" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enviar arquivo" })).not.toBeInTheDocument();
  });
});
