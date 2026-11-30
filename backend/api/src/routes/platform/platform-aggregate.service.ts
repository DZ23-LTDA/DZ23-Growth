import {
  PLATFORM_AGGREGATE_ORIGENS,
} from './platform-aggregate.types.js';

import type {
  PlatformAggregateEntry,
  PlatformAggregateOrigem,
  PlatformAggregateProduct,
  PlatformAggregateResponse,
  PlatformAggregateRow,
  PlatformAggregateAvailability,
} from './platform-aggregate.types.js';

const PRODUCT_LABELS: Readonly<Record<PlatformAggregateOrigem, string>> = {
  core: 'Core',
};

/**
 * Filtros que já vêm aplicados pelos objetos concedidos.
 *
 * Ficam na resposta porque um agregador que mostra só parte do mundo e não diz
 * qual parte é pior do que um agregador vazio.
 */
const APPLIED_FILTERS: readonly string[] = [
  'core: dz23_api.tenants (todas as organizações do Core)',
];

export type PlatformAggregateOptions = {
  readonly geradoEm: string;
  readonly availability: Readonly<Record<PlatformAggregateOrigem, PlatformAggregateAvailability>>;
};

/** Agrupa as linhas por origem e devolve o contrato do endpoint. */
export function toPlatformAggregate(
  rows: readonly PlatformAggregateRow[],
  options: PlatformAggregateOptions,
): PlatformAggregateResponse {
  const byOrigin = new Map<PlatformAggregateOrigem, PlatformAggregateEntry[]>();
  for (const origem of PLATFORM_AGGREGATE_ORIGENS) byOrigin.set(origem, []);

  for (const row of rows) {
    byOrigin.get(row.origem)?.push({
      origem: row.origem,
      id: row.id,
      tenantId: row.tenantId,
      nome: row.nome,
      vertical: row.vertical,
      status: row.status,
      contato: maskContact(row.contatoTelefone),
      contagens: {
        servicos: row.servicos,
        profissionais: row.profissionais,
      },
    });
  }

  const produtos: PlatformAggregateProduct[] = PLATFORM_AGGREGATE_ORIGENS.map((origem) => {
    const lojas = byOrigin.get(origem) ?? [];
    return {
      origem,
      label: PRODUCT_LABELS[origem],
      availability: options.availability[origem],
      total: lojas.length,
      lojas,
    };
  });

  return {
    produtos,
    meta: {
      geradoEm: options.geradoEm,
      fonte: 'server',
      filtros: APPLIED_FILTERS,
    },
  };
}

/**
 * Mascara telefone mantendo apenas os dois últimos dígitos.
 *
 * O Admin Master precisa reconhecer a loja, não falar com o cliente dela. E-mail
 * e CNPJ não são lidos da projeção, então não há o que vazar.
 */
export function maskContact(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;

  const digits = raw.replace(/\D/gu, '');
  if (digits.length === 0) return null;
  if (digits.length < 4) return '•••';

  const suffix = digits.slice(-2);
  return digits.length >= 10 ? `(**) *****-**${suffix}` : `••••${suffix}`;
}
