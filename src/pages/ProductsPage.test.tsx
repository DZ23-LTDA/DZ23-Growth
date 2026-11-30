import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { extractNfeAccessKey } from "@/services/fiscal.service";
import { ProductMobileList } from "./ProductsPage";

describe("extractNfeAccessKey", () => {
  it("reads the 44 digit key from plain text and a SEFAZ QR URL", () => {
    const key = "35190712345678000123550010000012341000012345";
    expect(extractNfeAccessKey(key)).toBe(key);
    expect(extractNfeAccessKey(`https://sefaz.example/qrcode?p=${key}|2|1|token`)).toBe(key);
  });

  it("rejects text without exactly one 44 digit access key", () => {
    expect(extractNfeAccessKey("123456")).toBeUndefined();
  });
});

describe("ProductMobileList", () => {
  it("identifies services without presenting a fictitious stock balance", () => {
    render(<ProductMobileList products={[{
      id: "service-1", name: "Instalação", sku: "SERV-001", category: "Serviços", price: 80,
      stock: 0, active: true, catalogType: "service",
    }]} onEdit={vi.fn()} onDelete={vi.fn()} />);

    expect(screen.getByText("Serviço")).toBeInTheDocument();
    expect(screen.queryByText("Estoque")).not.toBeInTheDocument();
  });
});
