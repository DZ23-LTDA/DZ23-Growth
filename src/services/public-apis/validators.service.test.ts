import { describe, expect, it } from "vitest";
import { validateCnpjFormat, validateCpfFormat } from "./validators.service";

// F1-FIX2 item 2: o validador do front usa a mesma regra do backend (backend/shared/src/cnpj.ts).
describe("validateCnpjFormat", () => {
  it("aceita CNPJ alfanumérico válido, com ou sem máscara e em minúsculas", () => {
    expect(validateCnpjFormat("12ABC34501DE35").valid).toBe(true);
    expect(validateCnpjFormat("12.ABC.345/01DE-35").valid).toBe(true);
    expect(validateCnpjFormat("12.abc.345/01de-35").valid).toBe(true);
  });

  it("continua aceitando o CNPJ numérico", () => {
    expect(validateCnpjFormat("11.222.333/0001-81").valid).toBe(true);
  });

  it("recusa DV errado, tamanho errado e sequência repetida", () => {
    expect(validateCnpjFormat("12.ABC.345/01DE-36").valid).toBe(false);
    expect(validateCnpjFormat("11.222.333/0001-82").valid).toBe(false);
    expect(validateCnpjFormat("12ABC34501DE").valid).toBe(false);
    expect(validateCnpjFormat("00000000000000").valid).toBe(false);
    expect(validateCnpjFormat("").valid).toBe(false);
  });

  it("a mensagem de tamanho serve para o CNPJ numérico e para o alfanumérico", () => {
    const { message } = validateCnpjFormat("12ABC345");
    expect(message).not.toMatch(/14 dígitos/);
    expect(message).toBe("CNPJ deve ter 14 caracteres (números, ou letras e números).");
  });

  it("CPF continua só numérico", () => {
    expect(validateCpfFormat("529.982.247-25").valid).toBe(true);
    expect(validateCpfFormat("52998224A25").valid).toBe(false);
  });
});
