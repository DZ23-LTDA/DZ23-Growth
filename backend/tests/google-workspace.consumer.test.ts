import { describe, expect, it, vi } from "vitest";

import {
  GoogleWorkspaceConsumer,
  GoogleWorkspaceError,
} from "../api/src/integration-oauth/google-workspace.consumer.js";

const accessToken = "google-access-token-for-customer-tenant";

describe("GoogleWorkspaceConsumer calendar operations", () => {
  it("lists a bounded, paginated calendar event page", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({
      items: [{
        id: "event_01",
        status: "confirmed",
        summary: "Reunião comercial",
        description: "Não retornar attendees ou dados extras",
        start: {
          dateTime: "2026-07-25T14:00:00-03:00",
          timeZone: "America/Sao_Paulo",
        },
        end: {
          dateTime: "2026-07-25T15:00:00-03:00",
          timeZone: "America/Sao_Paulo",
        },
        attendees: [{ email: "private@example.com" }],
      }],
      nextPageToken: "next_calendar_page",
    }));
    const consumer = new GoogleWorkspaceConsumer({ fetch: fetcher });

    const result = await consumer.listCalendarEvents(accessToken, {
      limit: 25,
      timeMin: "2026-07-01T00:00:00-03:00",
      timeMax: "2026-08-01T00:00:00-03:00",
    });

    expect(result).toEqual({
      items: [{
        id: "event_01",
        status: "confirmed",
        title: "Reunião comercial",
        description: "Não retornar attendees ou dados extras",
        startAt: "2026-07-25T14:00:00-03:00",
        endAt: "2026-07-25T15:00:00-03:00",
        timeZone: "America/Sao_Paulo",
      }],
      nextPageToken: "next_calendar_page",
    });
    expect(JSON.stringify(result)).not.toContain("private@example.com");
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(String(url)).toContain(
      "https://www.googleapis.com/calendar/v3/calendars/primary/events?",
    );
    expect(String(url)).toContain("maxResults=25");
    expect(init).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: expect.objectContaining({
        authorization: `Bearer ${accessToken}`,
      }),
    });
  });

  it("creates an event from the canonical route payload", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({
      id: "created_event",
      status: "confirmed",
      summary: "Demonstração DZ23",
      start: {
        dateTime: "2026-07-28T10:00:00-03:00",
        timeZone: "America/Sao_Paulo",
      },
      end: {
        dateTime: "2026-07-28T11:00:00-03:00",
        timeZone: "America/Sao_Paulo",
      },
    }));
    const consumer = new GoogleWorkspaceConsumer({ fetch: fetcher });

    const result = await consumer.createCalendarEvent(accessToken, {
      title: "Demonstração DZ23",
      startAt: "2026-07-28T10:00:00-03:00",
      endAt: "2026-07-28T11:00:00-03:00",
      timeZone: "America/Sao_Paulo",
      attendees: ["cliente@example.com"],
    });

    expect(result).toMatchObject({
      id: "created_event",
      title: "Demonstração DZ23",
    });
    const [, init] = fetcher.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      summary: "Demonstração DZ23",
      start: {
        dateTime: "2026-07-28T10:00:00-03:00",
        timeZone: "America/Sao_Paulo",
      },
      end: {
        dateTime: "2026-07-28T11:00:00-03:00",
        timeZone: "America/Sao_Paulo",
      },
      attendees: [{ email: "cliente@example.com" }],
    });
  });

  it("rejects invalid ranges before calling Google", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const consumer = new GoogleWorkspaceConsumer({ fetch: fetcher });

    await expect(consumer.createCalendarEvent(accessToken, {
      title: "Intervalo inválido",
      startAt: "2026-07-28T12:00:00-03:00",
      endAt: "2026-07-28T11:00:00-03:00",
    })).rejects.toMatchObject({
      code: "GOOGLE_WORKSPACE_INPUT_INVALID",
      statusCode: 400,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("GoogleWorkspaceConsumer v1 scope", () => {
  it("exposes only calendar operations (no Gmail or Drive)", () => {
    const consumer = new GoogleWorkspaceConsumer({ fetch: vi.fn() }) as unknown as Record<string, unknown>;
    for (const retired of ["listGmailMessages", "listGmailThreads", "sendGmailMessage", "listDriveFiles", "createDriveFolder", "uploadDriveFile"]) {
      expect(consumer[retired]).toBeUndefined();
    }
  });
});

describe("GoogleWorkspaceConsumer transport safety", () => {
  it("sanitizes Google errors instead of exposing the provider payload", async () => {
    const consumer = new GoogleWorkspaceConsumer({
      fetch: vi.fn(async () => Response.json({
        error: {
          code: 403,
          message: "Sensitive provider details and account identity",
          errors: [{ reason: "insufficientPermissions" }],
        },
      }, { status: 403 })),
    });

    const error = await consumer.listCalendarEvents(accessToken, { limit: 10 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GoogleWorkspaceError);
    expect(error).toMatchObject({
      code: "GOOGLE_WORKSPACE_PERMISSION_DENIED",
      statusCode: 409,
      message: "The connected Google account does not grant the required permission.",
    });
    expect(String((error as Error).message)).not.toContain("Sensitive provider");
  });

  it("enforces request timeout and redirect:error", async () => {
    const fetcher = vi.fn<typeof fetch>((_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      }),
    );
    const consumer = new GoogleWorkspaceConsumer({
      fetch: fetcher,
      timeoutMs: 5,
    });

    await expect(consumer.listCalendarEvents(accessToken, { limit: 10 }))
      .rejects.toMatchObject({
        code: "GOOGLE_WORKSPACE_TIMEOUT",
        statusCode: 504,
      });
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
  });

  it("rejects responses larger than the configured safety limit", async () => {
    const consumer = new GoogleWorkspaceConsumer({
      fetch: vi.fn(async () => new Response("{}", {
        headers: { "content-length": String(1024 * 1024 + 1) },
      })),
    });

    await expect(consumer.listCalendarEvents(accessToken, { limit: 10 }))
      .rejects.toMatchObject({ code: "GOOGLE_WORKSPACE_RESPONSE_TOO_LARGE" });
  });
});
