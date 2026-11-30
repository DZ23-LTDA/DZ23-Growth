import { beforeEach, describe, expect, it, vi } from "vitest";
import { SofiaApiClient } from "./sofia-api-client";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => {
  class ApiError extends Error {
    code?: string;
    requestId?: string;

    constructor(input: { code?: string; message: string; requestId?: string }) {
      super(input.message);
      this.code = input.code;
      this.requestId = input.requestId;
    }
  }

  return {
    ApiError,
    api: {
      post: vi.fn(),
    },
  };
});

const postMock = vi.mocked(api.post);

describe("SofiaApiClient", () => {
  beforeEach(() => {
    postMock.mockReset();
  });

  it("sends authenticated chat requests to the native Sofia endpoint", async () => {
    postMock.mockResolvedValueOnce({
      success: true,
      data: {
        status: "queued",
        provider: "native",
        channelProvider: "web_chat",
        dispatchedMessages: 1,
        replies: [{ messageId: "reply-1", text: "Resposta real da Sofia" }],
      },
    });

    const result = await SofiaApiClient.chat({ text: "Ola" });

    expect(postMock).toHaveBeenCalledWith(
      "/api/sofia/chat",
      { type: "text", text: "Ola" },
      { retry: false, skipGlobalErrorHandler: true },
    );
    expect(result.replies[0]?.text).toBe("Resposta real da Sofia");
  });

  it("normalizes missing replies to an empty list", async () => {
    postMock.mockResolvedValueOnce({
      success: true,
      data: {
        status: "skipped",
        provider: "native",
        channelProvider: "web_chat",
        dispatchedMessages: 0,
      },
    });

    const result = await SofiaApiClient.chat({ text: "Duplicado" });

    expect(result.replies).toEqual([]);
  });

  it("sends conversational history so follow-up questions keep their context", async () => {
    postMock.mockResolvedValueOnce({
      success: true,
      data: { status: "queued", provider: "native", channelProvider: "web_chat", dispatchedMessages: 1, replies: [] },
    });

    await SofiaApiClient.chat({
      text: "Qual deles voce recomenda?",
      history: [
        { role: "user", content: "Compare os planos Professional e Business." },
        { role: "assistant", content: "O Professional atende equipes menores; o Business amplia os limites." },
      ],
    });

    expect(postMock).toHaveBeenCalledWith(
      "/api/sofia/chat",
      {
        type: "text",
        text: "Qual deles voce recomenda?",
        history: [
          { role: "user", content: "Compare os planos Professional e Business." },
          { role: "assistant", content: "O Professional atende equipes menores; o Business amplia os limites." },
        ],
      },
      { retry: false, skipGlobalErrorHandler: true },
    );
  });

  it("throws sanitized envelope errors", async () => {
    postMock.mockResolvedValueOnce({
      success: false,
      error: { code: "SOFIA_UNAVAILABLE", message: "Sofia indisponivel" },
      requestId: "req-1",
    });

    await expect(SofiaApiClient.chat({ text: "teste" })).rejects.toThrow("Sofia indisponivel");
  });
});
