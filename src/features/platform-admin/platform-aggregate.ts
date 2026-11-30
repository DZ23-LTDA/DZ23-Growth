/**
 * Contrato do agregador do Admin Master no frontend. O DZ23 é um produto único:
 * a única origem é o Core.
 *
 * `origem` é obrigatória em todo nível: sem ela o dado não é de produto nenhum e
 * o Admin Master voltaria a ser cego. O parser abaixo existe para que isso seja
 * garantido na fronteira, não na boa vontade de quem renderiza — a API pode
 * mudar, e um campo ausente não pode virar `undefined` silencioso numa tabela.
 */

export const PLATFORM_AGGREGATE_ORIGENS = ["core"] as const;

export type PlatformAggregateOrigem = (typeof PLATFORM_AGGREGATE_ORIGENS)[number];
export type PlatformAggregateAvailability = "available" | "not_configured" | "unavailable";

export const PLATFORM_AGGREGATE_LABELS: Readonly<Record<PlatformAggregateOrigem, string>> = {
  core: "Core",
};

export type PlatformAggregateCounts = {
  readonly servicos: number;
  readonly profissionais: number;
};

export type PlatformAggregateEntry = {
  readonly origem: PlatformAggregateOrigem;
  readonly id: string;
  readonly tenantId: string | null;
  readonly nome: string;
  readonly vertical: string;
  readonly status: string;
  /** Já mascarado pelo backend. E-mail e CNPJ não existem neste contrato. */
  readonly contato: string | null;
  readonly contagens: PlatformAggregateCounts;
};

export type PlatformAggregateProduct = {
  readonly origem: PlatformAggregateOrigem;
  readonly label: string;
  readonly availability: PlatformAggregateAvailability;
  readonly total: number;
  readonly lojas: readonly PlatformAggregateEntry[];
};

export type PlatformAggregate = {
  readonly produtos: readonly PlatformAggregateProduct[];
  readonly meta: {
    readonly geradoEm: string;
    readonly fonte: string;
    readonly filtros: readonly string[];
  };
};

export class PlatformAggregateContractError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PlatformAggregateContractError";
  }
}

const ORIGEM_SET = new Set<string>(PLATFORM_AGGREGATE_ORIGENS);

function fail(reason: string): never {
  throw new PlatformAggregateContractError(
    "PLATFORM_AGGREGATE_INVALID_RESPONSE",
    `PLATFORM_AGGREGATE_INVALID_RESPONSE: ${reason}`,
  );
}

function isOrigem(value: unknown): value is PlatformAggregateOrigem {
  return typeof value === "string" && ORIGEM_SET.has(value);
}

function isAvailability(value: unknown): value is PlatformAggregateAvailability {
  return value === "available" || value === "not_configured" || value === "unavailable";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toCount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`${field} não é uma contagem válida`);
  }
  return Math.trunc(value);
}

function toText(value: unknown, field: string): string {
  if (typeof value !== "string") fail(`${field} não é texto`);
  return value;
}

function toNullableText(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return toText(value, field);
}

/**
 * Valida e normaliza a resposta de `GET /api/platform/aggregate`.
 *
 * Qualquer linha sem `origem`, ou com origem diferente do produto que a contém,
 * derruba a resposta inteira: é melhor a tela mostrar erro do que mostrar dado
 * de produto que ninguém sabe qual é.
 */
export function parsePlatformAggregate(payload: unknown): PlatformAggregate {
  if (!isRecord(payload)) fail("resposta não é objeto");

  const produtosRaw = payload.produtos;
  if (!Array.isArray(produtosRaw)) fail("produtos não é lista");

  const produtos: PlatformAggregateProduct[] = produtosRaw.map((produtoRaw) => {
    if (!isRecord(produtoRaw)) fail("produto não é objeto");

    const origem = produtoRaw.origem;
    if (!isOrigem(origem)) fail("produto sem origem válida");

    const label = typeof produtoRaw.label === "string"
      ? produtoRaw.label
      : PLATFORM_AGGREGATE_LABELS[origem];
    if (!isAvailability(produtoRaw.availability)) fail(`produto ${origem} sem disponibilidade válida`);

    const lojasRaw = produtoRaw.lojas;
    if (!Array.isArray(lojasRaw)) fail(`lojas de ${origem} não é lista`);

    const lojas: PlatformAggregateEntry[] = lojasRaw.map((lojaRaw) => {
      if (!isRecord(lojaRaw)) fail(`loja de ${origem} não é objeto`);

      const lojaOrigem = lojaRaw.origem;
      if (!isOrigem(lojaOrigem)) fail(`loja de ${origem} sem origem válida`);
      if (lojaOrigem !== origem) fail(`loja de ${origem} declara origem ${lojaOrigem}`);

      const contagens = lojaRaw.contagens;
      if (!isRecord(contagens)) fail(`loja ${origem} sem contagens`);

      return {
        origem: lojaOrigem,
        id: toText(lojaRaw.id, "id"),
        tenantId: toNullableText(lojaRaw.tenantId, "tenantId"),
        nome: toText(lojaRaw.nome, "nome"),
        vertical: toText(lojaRaw.vertical, "vertical"),
        status: toText(lojaRaw.status, "status"),
        contato: toNullableText(lojaRaw.contato, "contato"),
        contagens: {
          servicos: toCount(contagens.servicos, "contagens.servicos"),
          profissionais: toCount(contagens.profissionais, "contagens.profissionais"),
        },
      };
    });

    const total = typeof produtoRaw.total === "number" ? Math.trunc(produtoRaw.total) : lojas.length;
    if (total !== lojas.length) fail(`total de ${origem} não confere com as lojas`);

    return { origem, label, availability: produtoRaw.availability, total, lojas };
  });

  const metaRaw = payload.meta;
  if (!isRecord(metaRaw)) fail("meta ausente");

  const filtrosRaw = metaRaw.filtros;
  const filtros = Array.isArray(filtrosRaw)
    ? filtrosRaw.filter((item): item is string => typeof item === "string")
    : [];

  return {
    produtos,
    meta: {
      geradoEm: toText(metaRaw.geradoEm, "meta.geradoEm"),
      fonte: typeof metaRaw.fonte === "string" ? metaRaw.fonte : "server",
      filtros,
    },
  };
}

/**
 * Extrai o código de erro que veio da API ou do parser.
 *
 * O `ApiError` do app carrega o código do servidor em `details.serverCode`; o
 * parser acima lança um erro com `.code` próprio. A tela precisa distinguir
 * "fonte indisponível" (503) de "sem permissão" (403) e de falha genérica.
 */
export function platformAggregateErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;

  const details = (error as { details?: unknown }).details;
  if (details && typeof details === "object") {
    const serverCode = (details as { serverCode?: unknown }).serverCode;
    if (typeof serverCode === "string" && serverCode.length > 0) return serverCode;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}
