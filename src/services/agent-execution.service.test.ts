import { describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { agentExecutionService } from "./agent-execution.service";

vi.mock("@/lib/api", () => ({ api: { post: vi.fn() } }));

describe("agentExecutionService", () => {
  it("calls the authenticated real execution contract without retrying POST", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({
      data: { executionId: "execution-1", status: "completed", response: "Resposta real", provider: "ollama" },
    });

    await expect(agentExecutionService.test("agent/a", "Olá")).resolves.toMatchObject({
      status: "completed", response: "Resposta real", provider: "ollama",
    });
    expect(api.post).toHaveBeenCalledWith(
      "/api/agents/agent%2Fa/test",
      { message: "Olá" },
      { retry: false, skipGlobalErrorHandler: true },
    );
  });
});
