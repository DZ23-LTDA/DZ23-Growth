/**
 * Contrato do agregador do Admin Master.
 *
 * O DZ23 é um produto único: a única origem é o Core. O campo continua literal
 * e obrigatório em cada linha para que nenhuma loja apareça sem dizer de onde veio.
 */

export type PlatformAggregateOrigem = 'core';

/** A origem só é "available" quando a leitura do Core respondeu. */
export type PlatformAggregateAvailability = 'available' | 'not_configured' | 'unavailable';

export const PLATFORM_AGGREGATE_ORIGENS: readonly PlatformAggregateOrigem[] = ['core'];

/** Linha crua vinda do banco, antes da máscara de PII e do agrupamento. */
export type PlatformAggregateRow = {
  readonly origem: PlatformAggregateOrigem;
  readonly id: string;
  readonly tenantId: string | null;
  readonly nome: string;
  readonly vertical: string;
  readonly status: string;
  /** Telefone cru; só sai daqui mascarado por `maskContact`. */
  readonly contatoTelefone: string | null;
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
  /** Sempre mascarado. E-mail e CNPJ não são lidos nem devolvidos. */
  readonly contato: string | null;
  readonly contagens: {
    readonly servicos: number;
    readonly profissionais: number;
  };
};

export type PlatformAggregateProduct = {
  readonly origem: PlatformAggregateOrigem;
  readonly label: string;
  readonly availability: PlatformAggregateAvailability;
  readonly total: number;
  readonly lojas: readonly PlatformAggregateEntry[];
};

export type PlatformAggregateResponse = {
  readonly produtos: readonly PlatformAggregateProduct[];
  readonly meta: {
    readonly geradoEm: string;
    readonly fonte: 'server';
    /** Deixa explícito de onde cada produto saiu e quais filtros já vêm aplicados. */
    readonly filtros: readonly string[];
  };
};
