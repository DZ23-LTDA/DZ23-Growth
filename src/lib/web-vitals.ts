import { onCLS, onINP, onLCP, type Metric } from "web-vitals";

import { API_URL } from "@/config/runtime";

/**
 * Medição de Core Web Vitals no navegador de quem visita.
 *
 * LCP, CLS e INP não existem no servidor: descrevem o que a pessoa viveu na
 * tela dela. O INP em particular só pode ser observado em campo — nenhuma
 * medição de laboratório o produz. O CrUX seria a outra fonte, mas depende de
 * volume de tráfego e de chave de API do Google.
 *
 * O que isto NÃO faz, de propósito:
 *
 *  - não grava cookie nem nada em armazenamento local;
 *  - não gera identificador de visitante — quem volta amanhã não é reconhecido;
 *  - não envia URL completa, referenciador, IP, tela, fonte de tráfego nem
 *    qualquer coisa que sirva para reconhecer alguém;
 *  - não atrasa carregamento: o envio usa `sendBeacon`, que o navegador
 *    despacha fora do caminho crítico, e só quando a aba sai de vista.
 *
 * Por isso não há banner de consentimento: não há dado pessoal envolvido.
 */

const ENDERECO = "/api/public/web-vitals";

/** Só estas rotas são reportadas por nome; o resto vira "outra" no servidor. */
const ROTAS_PUBLICAS = new Set(["/", "/termos", "/privacidade", "/excluir-conta"]);

type ConexaoDoNavegador = { effectiveType?: string };

function tipoDeConexao(): string | undefined {
  const conexao = (navigator as Navigator & { connection?: ConexaoDoNavegador }).connection;
  return conexao?.effectiveType;
}

function ehMovel(): boolean | undefined {
  // `matchMedia` não existe em todo contexto de execução, e medir desempenho
  // não pode ser motivo para lançar exceção dentro da página do visitante.
  try {
    return window.matchMedia?.("(max-width: 767px)").matches;
  } catch {
    return undefined;
  }
}

function enviar(metrica: Metric): void {
  try {
    enviarMedicao(metrica);
  } catch {
    // Medição é efeito secundário. Nenhuma falha aqui pode chegar ao visitante.
  }
}

function enviarMedicao(metrica: Metric): void {
  const movel = ehMovel();
  const corpo = JSON.stringify({
    metrica: metrica.name,
    valor: metrica.value,
    avaliacao: metrica.rating,
    rota: ROTAS_PUBLICAS.has(window.location.pathname) ? window.location.pathname : "outra",
    ...(tipoDeConexao() ? { tipoDeConexao: tipoDeConexao() } : {}),
    ...(movel === undefined ? {} : { eMovel: movel }),
  });

  // `runtime` é a fonte única de configuração: o projeto proíbe ler
  // `import.meta.env` fora dela, para não haver duas verdades sobre o ambiente.
  const url = `${API_URL || ""}${ENDERECO}`;

  // `sendBeacon` sobrevive ao fechamento da aba, que é justamente quando o INP
  // final fica conhecido. `fetch` seria cancelado nesse momento.
  if (navigator.sendBeacon?.(url, new Blob([corpo], { type: "application/json" }))) return;

  void fetch(url, { method: "POST", body: corpo, headers: { "content-type": "application/json" }, keepalive: true })
    .catch(() => undefined);
}

/**
 * A pré-renderização roda um navegador de verdade contra um servidor local
 * durante o build. Sem esta guarda, cada build mandaria métricas da máquina de
 * quem compila para dentro dos dados de produção — números que não vieram de
 * visitante nenhum e que estragariam a mediana.
 */
function ehAmbienteDeVisitante(): boolean {
  const host = window.location.hostname;
  return host !== "127.0.0.1" && host !== "localhost" && host !== "0.0.0.0" && !host.endsWith(".local");
}

let jaIniciado = false;

export function medirWebVitals(): void {
  if (jaIniciado || typeof window === "undefined" || !ehAmbienteDeVisitante()) return;
  jaIniciado = true;

  onLCP(enviar);
  onCLS(enviar);
  onINP(enviar);
}
