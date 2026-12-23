/**
 * FIX-REV-E: edição de uma tabela de preço que outra pessoa pode ter mudado com a tela aberta. Só vai o que a pessoa mudou desde que abriu;
 * nos preços, a mudança dela é aplicada sobre a tabela como está agora, e o que ela não mexeu fica como a outra pessoa deixou.
 */
import type { ChangedRow } from "@/components/ds/ChangedMeanwhile";
import { formatBRL, fromCents } from "@/lib/money";

import { formatPercent, type PriceList, type PriceListBody, type PriceListItem, type PriceListPatch } from "./api";

type Header = Required<Omit<PriceListPatch, "version">>;

const keyOf = (item: Pick<PriceListItem, "itemId" | "variantId">) => `${item.itemId}:${item.variantId ?? ""}`;

function headerOf(list: PriceListBody | PriceList): Header {
  return {
    name: list.name,
    kind: list.kind,
    adjustmentBp: list.adjustmentBp ?? null,
    appliesTo: list.appliesTo,
    validFrom: list.validFrom ?? null,
    validTo: list.validTo ?? null,
    active: list.active,
  };
}

/** Só os dados da tabela que a pessoa mudou; tipo e ajuste vão juntos (um depende do outro). `null` = nenhum. */
export function changedHeader(typed: PriceListBody, opened: PriceList): PriceListPatch | null {
  const [next, before] = [headerOf(typed), headerOf(opened)];
  const keys = (Object.keys(next) as Array<keyof Header>).filter((key) => next[key] !== before[key]);
  if (keys.length === 0) return null;
  const sent = new Set(keys);
  if (sent.has("kind") || sent.has("adjustmentBp")) sent.add("kind").add("adjustmentBp");
  return Object.fromEntries(Object.entries(next).filter(([key]) => sent.has(key as keyof Header))) as PriceListPatch;
}

/** Os preços que a pessoa mudou, pôs ou tirou (`null`) desde que abriu a tabela. */
function changedItems(typed: readonly PriceListItem[], opened: readonly PriceListItem[]): Map<string, PriceListItem | null> {
  const before = new Map(opened.map((item) => [keyOf(item), item]));
  const changes = new Map<string, PriceListItem | null>();
  for (const item of typed) if (before.get(keyOf(item))?.priceCents !== item.priceCents) changes.set(keyOf(item), item);
  const kept = new Set(typed.map(keyOf));
  for (const key of before.keys()) if (!kept.has(key)) changes.set(key, null);
  return changes;
}

/** A tabela de agora com as mudanças da pessoa por cima. `null` = ela não mexeu nos preços. */
export function mergedItems(typed: readonly PriceListItem[], opened: PriceList, current: PriceList): PriceListItem[] | null {
  const changes = changedItems(typed, opened.items);
  if (changes.size === 0) return null;
  const merged = new Map(current.items.map((item) => [keyOf(item), { itemId: item.itemId, ...(item.variantId ? { variantId: item.variantId } : {}), priceCents: item.priceCents }]));
  for (const [key, item] of changes) {
    if (item) merged.set(key, item);
    else merged.delete(key);
  }
  return [...merged.values()];
}

/** O que vai mudar na tabela de AGORA se a pessoa salvar o que digitou (só o que ela mexeu). */
export function priceListDifferences(current: PriceList, opened: PriceList, typed: PriceListBody, texts: {
  itemName: (item: Pick<PriceListItem, "itemId" | "variantId">) => string;
  appliesTo: Record<PriceList["appliesTo"], string>;
  validity: (from: string | undefined, to: string | undefined) => string;
}): ChangedRow[] {
  const rows: ChangedRow[] = [];
  const header = changedHeader(typed, opened) ?? {};
  const add = (keys: Array<keyof PriceListPatch>, label: string, read: (list: PriceListBody | PriceList) => string) => {
    const [now, wanted] = [read(current), read(typed)];
    if (keys.some((key) => key in header) && now !== wanted) rows.push({ label, now, typed: wanted });
  };
  add(["name"], "Nome", (list) => list.name);
  add(["kind", "adjustmentBp"], "Tipo", (list) => (list.kind === "percentual" ? `percentual, ${formatPercent(list.adjustmentBp ?? 0)}` : "preço fixo por item"));
  add(["appliesTo"], "Vale para", (list) => texts.appliesTo[list.appliesTo]);
  add(["validFrom", "validTo"], "Validade", (list) => texts.validity(list.validFrom, list.validTo));
  add(["active"], "Tabela ativa", (list) => (list.active ? "sim" : "não"));
  const now = new Map(current.items.map((item) => [keyOf(item), item]));
  const price = (item: PriceListItem | null | undefined) => (item ? formatBRL(fromCents(item.priceCents)) : "fora da tabela");
  for (const [key, item] of typed.kind === "fixa" ? changedItems(typed.items ?? [], opened.items) : []) {
    const [itemId, variantId] = key.split(":") as [string, string];
    if (price(now.get(key)) !== price(item)) rows.push({ label: texts.itemName({ itemId, ...(variantId ? { variantId } : {}) }), now: price(now.get(key)), typed: price(item) });
  }
  return rows;
}
