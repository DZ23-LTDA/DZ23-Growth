import { describe, expect, it } from "vitest";

import { nextUnreadCount, normalizeUnreadCount } from "./inboxUnread";

describe("inbox unread counter", () => {
  it("preserves explicit unread counters from workspace records", () => {
    expect(normalizeUnreadCount(4, true)).toBe(4);
  });

  it("falls back to the legacy unread boolean when a count is missing", () => {
    expect(normalizeUnreadCount(undefined, true)).toBe(1);
    expect(normalizeUnreadCount(undefined, false)).toBe(0);
  });

  it("keeps manual mark-unread actions visible even without a stored count", () => {
    expect(nextUnreadCount(true, 0)).toBe(1);
    expect(nextUnreadCount(false, 5)).toBe(0);
  });
});
