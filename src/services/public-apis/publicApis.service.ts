// Orquestrador — descreve as APIs públicas disponíveis e ping de status.
import { fetchWithTimeout } from "@/lib/publicApiCache";
import type { PublicApiStatus } from "@/types/publicApis";

interface Probe {
  id: PublicApiStatus["id"];
  label: string;
  description: string;
  url: string;
}

const PROBES: Probe[] = [
  { id: "viacep", label: "ViaCEP", description: "CEP brasileiro", url: "https://viacep.com.br/ws/01001000/json/" },
  { id: "brasilapi", label: "BrasilAPI", description: "CEP, CNPJ, Bancos, DDD, Feriados", url: "https://brasilapi.com.br/api/banks/v1" },
  { id: "opencep", label: "OpenCEP", description: "CEP (fallback)", url: "https://opencep.com/v1/01001000" },
  { id: "bcb", label: "Banco Central (SGS)", description: "Selic, IPCA", url: "https://api.bcb.gov.br/dados/serie/bcdata.sgs.432/dados/ultimos/1?formato=json" },
  { id: "ibge", label: "IBGE", description: "Estados e municípios", url: "https://servicodados.ibge.gov.br/api/v1/localidades/estados" },
  { id: "awesomeapi", label: "AwesomeAPI", description: "Cotações de moedas", url: "https://economia.awesomeapi.com.br/last/USD-BRL" },
  { id: "open-meteo", label: "Open-Meteo", description: "Clima sem chave", url: "https://api.open-meteo.com/v1/forecast?latitude=-23.55&longitude=-46.63&current_weather=true" },
];

export async function probeAllPublicApis(): Promise<PublicApiStatus[]> {
  const out = await Promise.all(
    PROBES.map(async (p) => {
      const start = performance.now();
      const res = await fetchWithTimeout(p.url, {}, 5000);
      const latency = Math.round(performance.now() - start);
      return {
        id: p.id,
        label: p.label,
        description: p.description,
        ok: !!res?.ok,
        lastCheckedAt: new Date().toISOString(),
        latencyMs: latency,
      } satisfies PublicApiStatus;
    }),
  );
  return out;
}

export function listKnownPublicApis(): PublicApiStatus[] {
  return PROBES.map((p) => ({ id: p.id, label: p.label, description: p.description, ok: null }));
}
