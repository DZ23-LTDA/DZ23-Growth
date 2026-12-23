/**
 * FIX-REV-E: edição de uma tabela de preço que outra pessoa pode ter mudado com a tela aberta. Só vai o que a pessoa mudou desde que abriu;
 * nos preços, a mudança dela é aplicada sobre a tabela como está agora, e o que ela não mexeu fica como a outra pessoa deixou.
 */
import type { ChangedByOthersRow, ChangedRow } from "@/components/ds/ChangedMeanwhile";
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

/**
 * O formulário depois de reler: o que a pessoa mudou continua como ela digitou; o resto passa a mostrar o que vale agora. Daqui em
 * diante a comparação é com a tabela relida, então nada que a outra pessoa pôs é desfeito por um campo parado no valor antigo.
 */
export function rebasedBody(typed: PriceListBody, opened: PriceList, current: PriceList): PriceListBody & { items: PriceListItem[] } {
  const header: Header = { ...headerOf(current), ...changedHeader(typed, opened) };
  let items = current.items;
  if (typed.kind === "fixa" && changedItems(typed.items ?? [], opened.items).size > 0) {
    if (current.kind === "fixa") items = mergedItems(typed.items ?? [], opened, current) ?? items;
    else {
      // A outra pessoa trocou a tabela para percentual: os preços digitados só existem com preço fixo, e o aviso mostra a troca.
      Object.assign(header, { kind: "fixa", adjustmentBp: null });
      items = typed.items ?? [];
    }
  }
  return {
    name: header.name,
    kind: header.kind,
    ...(header.adjustmentBp === null ? {} : { adjustmentBp: header.adjustmentBp }),
    appliesTo: header.appliesTo,
    ...(header.validFrom ? { validFrom: header.validFrom } : {}),
    ...(header.validTo ? { validTo: header.validTo } : {}),
    active: header.active,
    items,
  };
}

interface DifferenceTexts {
  itemName: (item: Pick<PriceListItem, "itemId" | "variantId">) => string;
  appliesTo: Record<PriceList["appliesTo"], string>;
  validity: (from: string | undefined, to: string | undefined) => string;
}

const priceText = (item: PriceListItem | null | undefined) => (item ? formatBRL(fromCents(item.priceCents)) : "fora da tabela");

function itemOfKey(key: string): Pick<PriceListItem, "itemId" | "variantId"> {
  const [itemId, variantId] = key.split(":") as [string, string];
  return { itemId, ...(variantId ? { variantId } : {}) };
}

/** Os dados da tabela em texto, com os campos que cada linha cobre. */
function headerTexts(texts: DifferenceTexts): Array<{ keys: Array<keyof PriceListPatch>; label: string; read: (list: PriceListBody | PriceList) => string }> {
  return [
    { keys: ["name"], label: "Nome", read: (list) => list.name },
    { keys: ["kind", "adjustmentBp"], label: "Tipo", read: (list) => (list.kind === "percentual" ? `percentual, ${formatPercent(list.adjustmentBp ?? 0)}` : "preço fixo por item") },
    { keys: ["appliesTo"], label: "Vale para", read: (list) => texts.appliesTo[list.appliesTo] },
    { keys: ["validFrom", "validTo"], label: "Validade", read: (list) => texts.validity(list.validFrom, list.validTo) },
    { keys: ["active"], label: "Tabela ativa", read: (list) => (list.active ? "sim" : "não") },
  ];
}

/** O que vai mudar na tabela de AGORA se a pessoa salvar o que digitou (só o que ela mexeu). */
export function priceListDifferences(current: PriceList, opened: PriceList, typed: PriceListBody, texts: DifferenceTexts): ChangedRow[] {
  const rows: ChangedRow[] = [];
  const header = changedHeader(typed, opened) ?? {};
  for (const { keys, label, read } of headerTexts(texts)) {
    const [now, wanted] = [read(current), read(typed)];
    if (keys.some((key) => key in header) && now !== wanted) rows.push({ label, now, typed: wanted });
  }
  const now = new Map(current.items.map((item) => [keyOf(item), item]));
  for (const [key, item] of typed.kind === "fixa" ? changedItems(typed.items ?? [], opened.items) : []) {
    if (priceText(now.get(key)) !== priceText(item)) rows.push({ label: texts.itemName(itemOfKey(key)), now: priceText(now.get(key)), typed: priceText(item) });
  }
  return rows;
}

/** O que a outra pessoa mudou desde que a tela foi aberta e que quem está na tela não tocou, item por item. */
export function changedByOthers(current: PriceList, opened: PriceList, typed: PriceListBody, texts: DifferenceTexts): ChangedByOthersRow[] {
  const rows: ChangedByOthersRow[] = [];
  const mine = changedHeader(typed, opened) ?? {};
  for (const { keys, label, read } of headerTexts(texts)) {
    const [now, before] = [read(current), read(opened)];
    if (!keys.some((key) => key in mine) && now !== before) rows.push({ label, now, before });
  }
  if (current.kind !== "fixa" || typed.kind !== "fixa") return rows;
  const touched = changedItems(typed.items ?? [], opened.items);
  const before = new Map(opened.items.map((item) => [keyOf(item), item]));
  for (const [key, item] of changedItems(current.items, opened.items)) {
    if (!touched.has(key)) rows.push({ label: texts.itemName(itemOfKey(key)), now: priceText(item), before: priceText(before.get(key)) });
  }
  return rows;
}
