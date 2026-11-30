export function normalizeUnreadCount(value: unknown, unread: boolean): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }

  return unread ? 1 : 0;
}

export function nextUnreadCount(unread: boolean, current: unknown): number {
  if (!unread) return 0;

  return Math.max(1, normalizeUnreadCount(current, true));
}
