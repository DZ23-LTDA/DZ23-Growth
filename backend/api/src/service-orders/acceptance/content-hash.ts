/**
 * F5-E1: SHA-256 do conteúdo canônico da OS no aceite (decisão 15 do plano). Cobre itens (com o depósito de cada peça),
 * total, equipamento, defeito relatado, diagnóstico, checklist e ids das fotos, o cliente (pelo id do cadastro, nunca o
 * nome) e o id e o número da OS (o hash não serve para outra OS). NÃO cobre nome nem documento de quem assina nem o nome
 * do cliente (a anonimização LGPD não muda o hash) nem horários.
 *
 * JSON canônico: chaves de objeto em ordem (código de ponto), sem espaço; listas em ordem fixa — itens por id, checklist
 * por (modelo, chave), fotos por id — para que a ordem de leitura do banco não mude o hash. Versão dentro do JSON.
 * FIX-F5-O1: versão 2 (entraram cliente, defeito relatado e depósito das peças); não havia aceite real na versão 1.
 */
import { createHash } from 'node:crypto';

import type { ServiceOrderContent } from '../service-order.types.js';

export const SERVICE_ORDER_CONTENT_HASH_VERSION = 2;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function canonicalize(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('conteúdo canônico com número não finito');
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object') {
    const result: { [key: string]: Json } = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) result[key] = canonicalize(child);
    }
    return result;
  }
  throw new RangeError('conteúdo canônico com tipo não suportado');
}

/** JSON com as chaves em ordem e sem espaços. */
export function canonicalServiceOrderJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

const byText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** O conteúdo com as listas na ordem canônica. */
export function normalizeServiceOrderContent(content: ServiceOrderContent): ServiceOrderContent {
  return {
    orderId: content.orderId,
    number: content.number,
    customerPartyId: content.customerPartyId,
    reportedIssue: content.reportedIssue,
    equipment: content.equipment ? { description: content.equipment.description, serial: content.equipment.serial } : null,
    diagnosis: content.diagnosis,
    items: [...content.items].map((item) => ({
      id: item.id, kind: item.kind, productId: item.productId, description: item.description, qtyMilli: item.qtyMilli,
      unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, totalCents: item.totalCents, locationId: item.locationId,
    })).sort((left, right) => byText(left.id, right.id)),
    totalCents: content.totalCents,
    checklist: [...content.checklist].map((entry) => ({ templateId: entry.templateId, itemKey: entry.itemKey, type: entry.type, value: entry.value }))
      .sort((left, right) => byText(left.templateId, right.templateId) || byText(left.itemKey, right.itemKey)),
    photoIds: [...content.photoIds].sort(byText),
  };
}

export function serviceOrderContentSha256(content: ServiceOrderContent): string {
  const canonical = canonicalServiceOrderJson({ version: SERVICE_ORDER_CONTENT_HASH_VERSION, ...normalizeServiceOrderContent(content) });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
