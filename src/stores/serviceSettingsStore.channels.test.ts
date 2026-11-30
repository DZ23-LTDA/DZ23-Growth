import { describe, expect, it } from "vitest";

import { sanitizeServiceChannels, useServiceSettingsStore } from "@/stores/serviceSettingsStore";

// F0-B6 (DEC-44): a caixa de entrada da v1 só atende por WhatsApp e chat web. Configurações salvas
// antes (no navegador ou no servidor) com canais removidos não podem voltar para a tela nem para a API.
// F0-E1: nomes sintéticos (nenhum canal real): o que importa é não ser WhatsApp nem Chat.
const removidos = ["canal_removido_x", "canal_removido_y"];

describe("canais da caixa de entrada", () => {
  it("o padrão só tem WhatsApp e Chat", () => {
    const state = useServiceSettingsStore.getState();
    expect(state.channels.map((item) => item.channel)).toEqual(["WhatsApp", "Chat"]);
    expect(Object.keys(state.sla).some((key) => removidos.some((canal) => key.startsWith(`${canal}:`)))).toBe(false);
  });

  it("descarta canais removidos de configurações antigas", () => {
    const antigo = {
      channels: [
        { channel: "WhatsApp", enabled: true, sectorId: null },
        { channel: removidos[0], enabled: true, sectorId: null },
        { channel: removidos[1], enabled: false, sectorId: "s1" },
      ],
      sectors: [{ id: "s1", name: "Vendas", memberIds: [], channels: ["Chat", removidos[1]] }],
    };
    const limpo = sanitizeServiceChannels(antigo as unknown as { channels: unknown[]; sectors: unknown[] });
    expect(limpo.channels).toEqual([{ channel: "WhatsApp", enabled: true, sectorId: null }]);
    expect(limpo.sectors).toEqual([{ id: "s1", name: "Vendas", memberIds: [], channels: ["Chat"] }]);
  });

  // F0-B7: configuração antiga ou corrompida (null, tipo errado, item nulo) não derruba a tela.
  it("aguenta null e tipos errados sem lançar", () => {
    const sanitize = sanitizeServiceChannels as (value: unknown) => Record<string, unknown>;
    expect(() => sanitize(null)).not.toThrow();
    expect(() => sanitize(undefined)).not.toThrow();
    const limpo = sanitize({
      channels: [null, { channel: "Chat", enabled: true, sectorId: null }, "WhatsApp"],
      sectors: [null, { id: "s2", name: "Suporte", memberIds: [], channels: null }, { id: "s3", name: "X", memberIds: [], channels: "Chat" }],
    });
    expect(limpo.channels).toEqual([{ channel: "Chat", enabled: true, sectorId: null }]);
    expect(limpo.sectors).toEqual([
      { id: "s2", name: "Suporte", memberIds: [], channels: [] },
      { id: "s3", name: "X", memberIds: [], channels: [] },
    ]);
    expect(sanitize({ channels: { WhatsApp: true } }).channels).toEqual([]);
  });

  // F0-B8: memberIds só sobrevive como lista de textos; qualquer outra coisa vira [].
  it("memberIds de setor salvo inválido vira lista de textos", () => {
    const sanitize = sanitizeServiceChannels as (value: unknown) => { sectors: Array<{ id: string; memberIds: unknown }> };
    const limpo = sanitize({
      sectors: [
        { id: "a", name: "A", memberIds: null, channels: [] },
        { id: "b", name: "B", channels: [] },
        { id: "c", name: "C", memberIds: "m1", channels: [] },
        { id: "d", name: "D", memberIds: { 0: "m1" }, channels: [] },
        { id: "e", name: "E", memberIds: ["m1", 2, null, { id: "m3" }, "m4"], channels: [] },
      ],
    });
    expect(limpo.sectors.map((sector) => [sector.id, sector.memberIds])).toEqual([
      ["a", []],
      ["b", []],
      ["c", []],
      ["d", []],
      ["e", ["m1", "m4"]],
    ]);
  });

  it("reidratar estado da versão atual também limpa memberIds e canais", () => {
    const merge = useServiceSettingsStore.persist.getOptions().merge;
    expect(merge).toBeTypeOf("function");
    const current = useServiceSettingsStore.getState();
    const merged = merge!(
      { sectors: [{ id: "x", name: "X", memberIds: "m1", channels: ["Chat", removidos[0]] }] },
      current,
    ) as typeof current;
    expect(merged.sectors).toEqual([{ id: "x", name: "X", memberIds: [], channels: ["Chat"] }]);
    expect(typeof merged.setChannel).toBe("function");
  });

  // F0-E1 (auditoria da B8): channels/sectors null não sobrevivem pelo `...value`; somem do objeto
  // limpo e, ao reidratar, ficam os padrões da tela.
  it("channels e sectors null (ou não lista) não sobrevivem e a reidratação mantém os padrões", () => {
    const sanitize = sanitizeServiceChannels as (value: unknown) => Record<string, unknown>;
    const limpo = sanitize({ channels: null, sectors: null, macros: [] });
    expect(limpo).toEqual({ macros: [] });
    expect("channels" in limpo).toBe(false);
    expect("sectors" in limpo).toBe(false);
    const merge = useServiceSettingsStore.persist.getOptions().merge!;
    const current = useServiceSettingsStore.getState();
    const merged = merge({ channels: null, sectors: null }, current) as typeof current;
    expect(merged.channels).toEqual(current.channels);
    expect(merged.sectors).toEqual(current.sectors);
  });
});
