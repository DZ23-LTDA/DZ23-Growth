import { z } from "zod";

// v1 (F0-B5): Google Workspace covers login and calendar only (no Gmail/Drive).
const CALENDAR_API_ORIGIN = "https://www.googleapis.com";
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const GOOGLE_PAGE_TOKEN = z.string().min(1).max(2_048);
const GOOGLE_RESOURCE_ID = z.string().min(1).max(512).regex(/^[A-Za-z0-9._~-]+$/);
const ACCESS_TOKEN = z.string().min(8).max(64 * 1024).regex(/^[\x21-\x7E]+$/);
const EMAIL_ADDRESS = z.string().trim().email().max(320);

const calendarListInputSchema = z.object({
  calendarId: z.string().trim().min(1).max(1_024).default("primary"),
  limit: z.number().int().min(1).max(250).default(50),
  pageToken: GOOGLE_PAGE_TOKEN.optional(),
  timeMin: z.string().datetime({ offset: true }).optional(),
  timeMax: z.string().datetime({ offset: true }).optional(),
  query: z.string().trim().min(1).max(512).optional(),
  singleEvents: z.boolean().default(true),
}).strict().refine(
  ({ timeMin, timeMax }) => !timeMin || !timeMax || Date.parse(timeMin) < Date.parse(timeMax),
  { message: "Calendar timeMin must be earlier than timeMax." },
);

const calendarCreateInputSchema = z.object({
  calendarId: z.string().trim().min(1).max(1_024).default("primary"),
  title: z.string().trim().min(1).max(1_024),
  description: z.string().max(8_192).optional(),
  location: z.string().trim().min(1).max(1_024).optional(),
  startAt: z.string().datetime({ offset: true }),
  endAt: z.string().datetime({ offset: true }),
  timeZone: z.string().trim().min(1).max(100).optional(),
  attendees: z.array(EMAIL_ADDRESS).max(50).optional(),
  sendUpdates: z.enum(["all", "externalOnly", "none"]).default("none"),
}).strict().refine(
  ({ startAt, endAt }) => Date.parse(startAt) < Date.parse(endAt),
  { message: "Calendar event start must be earlier than its end." },
);

const calendarEventSchema = z.object({
  id: GOOGLE_RESOURCE_ID,
  status: z.string().max(64).optional(),
  htmlLink: z.string().url().max(2_048).optional(),
  summary: z.string().max(1_024).optional(),
  description: z.string().max(8_192).optional(),
  location: z.string().max(1_024).optional(),
  start: z.object({
    dateTime: z.string().optional(),
    date: z.string().optional(),
    timeZone: z.string().optional(),
  }).passthrough(),
  end: z.object({
    dateTime: z.string().optional(),
    date: z.string().optional(),
    timeZone: z.string().optional(),
  }).passthrough(),
}).passthrough();

export type GoogleWorkspaceFailureCode =
  | "GOOGLE_WORKSPACE_INPUT_INVALID"
  | "GOOGLE_WORKSPACE_TIMEOUT"
  | "GOOGLE_WORKSPACE_UNREACHABLE"
  | "GOOGLE_WORKSPACE_CREDENTIAL_REJECTED"
  | "GOOGLE_WORKSPACE_PERMISSION_DENIED"
  | "GOOGLE_WORKSPACE_RATE_LIMITED"
  | "GOOGLE_WORKSPACE_REQUEST_REJECTED"
  | "GOOGLE_WORKSPACE_RESPONSE_TOO_LARGE"
  | "GOOGLE_WORKSPACE_RESPONSE_INVALID";

export class GoogleWorkspaceError extends Error {
  constructor(
    readonly code: GoogleWorkspaceFailureCode,
    message: string,
    readonly statusCode: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GoogleWorkspaceError";
  }
}

export interface GoogleCalendarEventSummary {
  id: string;
  title?: string;
  startAt?: string;
  endAt?: string;
  timeZone?: string;
  status?: string;
  htmlLink?: string;
  description?: string;
  location?: string;
}

export interface GoogleCalendarEventPage {
  items: GoogleCalendarEventSummary[];
  nextPageToken?: string;
}

export interface GoogleWorkspaceConsumerOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type JsonRecord = Record<string, unknown>;

export class GoogleWorkspaceConsumer {
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: GoogleWorkspaceConsumerOptions = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = parseTimeout(options.timeoutMs);
  }

  async listCalendarEvents(
    accessToken: string,
    input: z.input<typeof calendarListInputSchema>,
  ): Promise<GoogleCalendarEventPage> {
    const token = parseInput(ACCESS_TOKEN, accessToken);
    const value = parseInput(calendarListInputSchema, input);
    const url = googleUrl(
      CALENDAR_API_ORIGIN,
      `/calendar/v3/calendars/${encodeURIComponent(value.calendarId)}/events`,
    );
    url.searchParams.set("maxResults", String(value.limit));
    url.searchParams.set("singleEvents", String(value.singleEvents));
    url.searchParams.set("orderBy", value.singleEvents ? "startTime" : "updated");
    if (value.pageToken) url.searchParams.set("pageToken", value.pageToken);
    if (value.timeMin) url.searchParams.set("timeMin", value.timeMin);
    if (value.timeMax) url.searchParams.set("timeMax", value.timeMax);
    if (value.query) url.searchParams.set("q", value.query);
    const payload = await this.requestJson(token, url, { method: "GET" });
    const parsed = z.object({
      items: z.array(calendarEventSchema).max(250).default([]),
      nextPageToken: GOOGLE_PAGE_TOKEN.optional(),
    }).passthrough().safeParse(payload);
    if (!parsed.success) throw invalidResponse();
    return {
      items: parsed.data.items.map(calendarEventSummary),
      ...(parsed.data.nextPageToken ? { nextPageToken: parsed.data.nextPageToken } : {}),
    };
  }

  async createCalendarEvent(
    accessToken: string,
    input: z.input<typeof calendarCreateInputSchema>,
  ): Promise<GoogleCalendarEventSummary> {
    const token = parseInput(ACCESS_TOKEN, accessToken);
    const value = parseInput(calendarCreateInputSchema, input);
    const url = googleUrl(
      CALENDAR_API_ORIGIN,
      `/calendar/v3/calendars/${encodeURIComponent(value.calendarId)}/events`,
    );
    url.searchParams.set("sendUpdates", value.sendUpdates);
    const payload = await this.requestJson(token, url, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        summary: value.title,
        start: {
          dateTime: value.startAt,
          ...(value.timeZone ? { timeZone: value.timeZone } : {}),
        },
        end: {
          dateTime: value.endAt,
          ...(value.timeZone ? { timeZone: value.timeZone } : {}),
        },
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(value.location ? { location: value.location } : {}),
        ...(value.attendees ? {
          attendees: value.attendees.map((email) => ({ email })),
        } : {}),
      }),
    });
    const parsed = calendarEventSchema.safeParse(payload);
    if (!parsed.success) throw invalidResponse();
    return calendarEventSummary(parsed.data);
  }

  private async requestJson(
    token: string,
    url: URL,
    init: RequestInit,
  ): Promise<JsonRecord> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetcher(url, {
        ...init,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "user-agent": "DZ23-Google-Workspace/1.0",
          ...init.headers,
        },
        redirect: "error",
        signal: timeout,
      });
    } catch (error) {
      throw new GoogleWorkspaceError(
        timeout.aborted ? "GOOGLE_WORKSPACE_TIMEOUT" : "GOOGLE_WORKSPACE_UNREACHABLE",
        timeout.aborted
          ? "Google Workspace did not respond within the allowed time."
          : "Google Workspace could not be reached.",
        timeout.aborted ? 504 : 502,
        { cause: error },
      );
    }
    const payload = await readLimitedJson(response);
    if (!response.ok) throw providerFailure(response.status);
    if (!isRecord(payload)) throw invalidResponse();
    return payload;
  }
}

function calendarEventSummary(
  event: z.output<typeof calendarEventSchema>,
): GoogleCalendarEventSummary {
  const timeZone = event.start.timeZone ?? event.end.timeZone;
  return {
    id: event.id,
    ...(event.summary ? { title: event.summary } : {}),
    ...(event.start.dateTime ? { startAt: event.start.dateTime } : {}),
    ...(event.end.dateTime ? { endAt: event.end.dateTime } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(event.status ? { status: event.status } : {}),
    ...(event.htmlLink ? { htmlLink: event.htmlLink } : {}),
    ...(event.description ? { description: event.description } : {}),
    ...(event.location ? { location: event.location } : {}),
  };
}

function googleUrl(origin: string, path: string): URL {
  return new URL(path, `${origin}/`);
}

function parseInput<S extends z.ZodTypeAny>(
  schema: S,
  value: unknown,
): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw inputError();
  return parsed.data;
}

function inputError(): GoogleWorkspaceError {
  return new GoogleWorkspaceError(
    "GOOGLE_WORKSPACE_INPUT_INVALID",
    "The Google Workspace operation input is invalid.",
    400,
  );
}

function providerFailure(status: number): GoogleWorkspaceError {
  const code = status === 401
    ? "GOOGLE_WORKSPACE_CREDENTIAL_REJECTED"
    : status === 403
      ? "GOOGLE_WORKSPACE_PERMISSION_DENIED"
      : status === 429
        ? "GOOGLE_WORKSPACE_RATE_LIMITED"
        : "GOOGLE_WORKSPACE_REQUEST_REJECTED";
  const message = status === 401
    ? "Google rejected the connected credential."
    : status === 403
      ? "The connected Google account does not grant the required permission."
      : status === 429
        ? "Google Workspace rate limit was reached."
        : "Google Workspace rejected the operation.";
  return new GoogleWorkspaceError(code, message, status === 429 ? 429 : status < 500 ? 409 : 502);
}

function invalidResponse(): GoogleWorkspaceError {
  return new GoogleWorkspaceError(
    "GOOGLE_WORKSPACE_RESPONSE_INVALID",
    "Google Workspace returned an invalid response.",
    502,
  );
}

function responseTooLarge(): GoogleWorkspaceError {
  return new GoogleWorkspaceError(
    "GOOGLE_WORKSPACE_RESPONSE_TOO_LARGE",
    "Google Workspace response exceeded the allowed size.",
    502,
  );
}

async function readLimitedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw responseTooLarge();
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw responseTooLarge();
    }
    chunks.push(chunk.value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    throw invalidResponse();
  }
}

function parseTimeout(value?: number): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1 || value > 60_000) {
    throw inputError();
  }
  return value;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
