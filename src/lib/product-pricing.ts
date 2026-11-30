import type { Product } from "@/types/sofia";

export function effectiveProductPrice(product: Product, now = new Date()): number {
  const promotion = product.promotion;
  if (!promotion || promotion.status !== "ativa") return product.price;
  const startsAt = Date.parse(promotion.startsAt);
  const endsAt = Date.parse(promotion.endsAt);
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || now.getTime() < startsAt || now.getTime() >= endsAt) return product.price;
  return promotion.price;
}

export function hasActivePromotion(product: Product, now = new Date()): boolean {
  return effectiveProductPrice(product, now) !== product.price;
}
