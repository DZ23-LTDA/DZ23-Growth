import { describe, expect, it } from "vitest";
import { effectiveProductPrice } from "@/lib/product-pricing";

const product = { id:"p",name:"Produto",category:"Geral",price:100,stock:1,sku:"P1",active:true,promotion:{label:"Oferta",price:75,startsAt:"2026-08-01T00:00:00Z",endsAt:"2026-08-10T00:00:00Z",status:"ativa" as const} };

describe("effectiveProductPrice", () => {
  it("applies the promotion only inside its configured interval", () => {
    expect(effectiveProductPrice(product, new Date("2026-08-05T12:00:00Z"))).toBe(75);
    expect(effectiveProductPrice(product, new Date("2026-08-10T00:00:00Z"))).toBe(100);
  });
});
