import type { InboxMessage, InboxThread } from "@/stores/inboxStore";

export function canonicalWhatsAppId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;

  const [user, domain] = trimmed.split("@", 2);
  if (domain && domain.toLowerCase() !== "s.whatsapp.net") return trimmed.toLowerCase();

  const digits = user?.replace(/\D/g, "");
  return digits && digits.length >= 8 ? digits : trimmed.toLowerCase();
}

function tagValue(thread: InboxThread, prefix: string): string | undefined {
  return thread.tags.find((tag) => tag.startsWith(prefix))?.slice(prefix.length).trim() || undefined;
}

function mergeMessages(threads: InboxThread[]): InboxMessage[] {
  const messages = new Map<string, InboxMessage>();
  for (const thread of threads) {
    for (const message of thread.messages) messages.set(message.id, message);
  }
  return [...messages.values()].sort((left, right) => left.at.localeCompare(right.at));
}

export function consolidateWhatsAppThreads(threads: InboxThread[]): InboxThread[] {
  const groups = new Map<string, InboxThread[]>();
  const passthrough: InboxThread[] = [];

  for (const thread of threads) {
    if (thread.channel !== "WhatsApp") {
      passthrough.push(thread);
      continue;
    }
    const id = canonicalWhatsAppId(tagValue(thread, "wa:"));
    if (!id) {
      passthrough.push(thread);
      continue;
    }
    const key = `${tagValue(thread, "provider:") ?? "whatsapp"}:${tagValue(thread, "channel:") ?? "default"}:${id}`;
    groups.set(key, [...(groups.get(key) ?? []), thread]);
  }

  const consolidated = [...groups.values()].map((matches) => {
    const ordered = [...matches].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    const primary = ordered[0]!;
    const canonicalId = canonicalWhatsAppId(tagValue(primary, "wa:"));
    const messages = mergeMessages(matches);
    return {
      ...primary,
      tags: canonicalId
        ? [`wa:${canonicalId}`, ...primary.tags.filter((tag) => !tag.startsWith("wa:"))]
        : primary.tags,
      messages,
      unread: matches.some((thread) => thread.unread),
      unreadCount: matches.reduce((total, thread) => total + (thread.unreadCount ?? (thread.unread ? 1 : 0)), 0),
      createdAt: matches.map((thread) => thread.createdAt).sort()[0] ?? primary.createdAt,
      updatedAt: messages.at(-1)?.at ?? primary.updatedAt,
    };
  });

  return [...passthrough, ...consolidated].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}
