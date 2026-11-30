import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SofiaObservabilityPanel } from "./SofiaObservabilityPanel";

const snapshot = {
  period: { from: "2026-07-01T00:00:00.000Z", to: "2026-07-27T00:00:00.000Z" },
  conversations: { total: 22, inbound: 12, outbound: 10, answered: 10, failures: 1, averageLatencyMs: 850, audio: 4, images: 2, documents: 1 },
  multimodal: {
    audio: 4, images: 2, documents: 1, failures: 1, averageLatencyMs: 480,
    providers: [{ provider: "stt-unavailable", modality: "audio", analyses: 4, failures: 4, averageLatencyMs: 420 }],
  },
  handoffs: { total: 2, pending: 1, resolved: 1 },
  quality: { total: 4, positive: 3, negative: 1, positiveRate: 75, source: "team_evaluation" as const },
  executions: { total: 5, completed: 4, failed: 1, denied: 0, averageDurationMs: 500, providers: [{ provider: "deepseek", model: "deepseek-flash", executions: 5, failures: 1, averageDurationMs: 500 }] },
  costs: {
    toolOperations: 3, toolCostUnits: 7, toolFailures: 0, inputTokens: 1200, outputTokens: 300, totalTokens: 1500, reportedCostUsdMicros: 12500, llmCostStatus: "provider_reported" as const,
    byChannel: [{ channel: "meta_whatsapp", inputTokens: 800, outputTokens: 200, totalTokens: 1000, reportedCostUsdMicros: 9000, costStatus: "provider_reported" as const }],
    byUser: [{ actorId: "user-1", actorName: "Ana", inputTokens: 400, outputTokens: 100, totalTokens: 500, reportedCostUsdMicros: 3500, costStatus: "provider_reported_partial" as const }],
  },
  runtime: {
    checkedAt: "2026-07-27T00:00:00.000Z", enterpriseEnabled: true,
    brain: {
      name: "Cerebrosofia" as const, architecture: "native" as const,
      llm: { configured: true, healthy: true, latencyMs: 12, verified: true, providers: [{ id: "ollama" as const, configured: true, healthy: true, latencyMs: 12, verified: true }] },
      rag: { configured: true, healthy: true, latencyMs: 8 },
    },
    capabilities: [
      { id: "llm" as const, providers: ["deepseek", "ollama"], status: "operational" as const },
      { id: "rag" as const, providers: ["qdrant", "ollama-embeddings"], status: "operational" as const },
    ],
  },
  hasData: true,
};

describe("SofiaObservabilityPanel", () => {
  it("renders only measured operational metrics and identifies untracked monetary cost", () => {
    render(<SofiaObservabilityPanel snapshot={snapshot} loading={false} />);
    expect(screen.getByText("83%")).toBeInTheDocument();
    expect(screen.getByText("850 ms")).toBeInTheDocument();
    expect(screen.getByText("deepseek-flash")).toBeInTheDocument();
    expect(screen.getByText("stt-unavailable")).toBeInTheDocument();
    expect(screen.getByText("Conversar (DeepSeek/Ollama)")).toBeInTheDocument();
    expect(screen.getByText("DeepSeek → Ollama")).toBeInTheDocument();
    expect(screen.queryByText(/Resposta por voz|Voz em tempo real/i)).not.toBeInTheDocument();
    expect(screen.getByText(/US\$\s*0,0125 informado diretamente pelos provedores/i)).toBeInTheDocument();
    expect(screen.getByText("Consumo por canal")).toBeInTheDocument();
    expect(screen.getByText("WhatsApp oficial")).toBeInTheDocument();
    expect(screen.getByText("Consumo por usuário")).toBeInTheDocument();
    expect(screen.getByText("Ana")).toBeInTheDocument();
    expect(screen.getByText("Qualidade avaliada")).toBeInTheDocument();
    expect(screen.getByText("75%")).toBeInTheDocument();
    expect(screen.getByText(/0,0035 \(parcial\)/i)).toBeInTheDocument();
  });

  it("does not fabricate metrics when there are no events", () => {
    render(<SofiaObservabilityPanel snapshot={{ ...snapshot, hasData: false }} loading={false} />);
    expect(screen.getByText("Ainda não há eventos da Sofia")).toBeInTheDocument();
    expect(screen.getByText(/nenhum número é simulado/i)).toBeInTheDocument();
    expect(screen.getByText("Base de conhecimento")).toBeInTheDocument();
    expect(screen.getAllByText("Operacional")).toHaveLength(2);
  });
});
