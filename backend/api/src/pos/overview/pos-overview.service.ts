import { OFFLINE_UNUSUAL_DAYS } from '../offline-sync/offline-sync.types.js';

/**
 * F5-H3 (REQ-F5-110): visão agregada do caixa para o Início e o sino. Só leitura: nenhum número do caixa é calculado no navegador.
 *
 *   - turnos abertos (abertos ou em fechamento, não apagados) e, entre eles, os abertos há MAIS de 14 h, com as horas de cada um;
 *   - vendas offline com pendência (`pendencia_estoque` ou `recusada`, ainda sem resolver);
 *   - SEG-13: vendas offline abaixo da alçada de desconto à espera de aprovação, e as fora do normal dos últimos 7 dias, só para quem pode aprovar vendas.
 *
 * "Só os seus" (operador de caixa, vendedor): só os turnos que a pessoa abriu e as vendas offline do turno dela. Unidade de negócio: a
 * lista da sessão vai SEMPRE como lista (vazia = só registros sem unidade; nunca "sem filtro"). O leitor roda numa transação da empresa.
 */
export const LONG_OPEN_SHIFT_HOURS = 14;
/** Quantos turnos longos a visão lista (o `count` é o total). */
export const LONG_OPEN_SHIFT_ITEMS = 5;

const HOUR_MS = 3_600_000;

export type PosOverviewScope = { tenantId: string; companyId: string; businessUnitIds: readonly string[] };

export interface PosOverviewShift {
  id: string;
  terminalId: string | null;
  terminalName: string | null;
  operator: string;
  openedAt: string;
}

/** O que o banco conta (o leitor já filtrou por empresa, unidade e "só os seus"). */
export interface PosOverviewData {
  openCount: number;
  /** Turnos abertos com `opened_at < longOpenBefore` (MAIS de 14 h; exatamente 14 h não conta). */
  longOpenCount: number;
  /** Os mais antigos entre os longos, em ordem (`opened_at`, `id`), até `itemLimit`. */
  longOpen: PosOverviewShift[];
  offlinePendingCount: number;
  /** Só quando a consulta pede (`approvals`). */
  offlineApprovalCount?: number;
  offlineUnusualCount?: number;
}

export interface PosOverviewQuery {
  /** Pessoa que abriu o turno ("só os seus"); `null` = a empresa inteira. */
  ownerId: string | null;
  /** Instante (ISO) a partir do qual o turno aberto não é "longo": agora − 14 h. */
  longOpenBefore: string;
  itemLimit: number;
  /** Contar também as vendas offline à espera de aprovação e as fora do normal recebidas desde `unusualSince` (ISO). */
  approvals?: { unusualSince: string };
}

export interface PosOverviewReader {
  read(scope: PosOverviewScope, query: PosOverviewQuery): Promise<PosOverviewData>;
}

export interface PosOverviewLongShift extends PosOverviewShift {
  /** Horas inteiras desde a abertura (arredondadas para baixo), contadas no servidor. */
  hoursOpen: number;
}

export interface PosOverview {
  generatedAt: string;
  openShifts: {
    count: number;
    longOpen: { thresholdHours: number; count: number; items: PosOverviewLongShift[] };
  };
  offlinePending: { count: number };
  /** Ausente para quem não pode aprovar vendas. */
  offlineApprovals?: { count: number };
  /** Vendas sem internet fora do normal dos últimos 7 dias; ausente para quem não pode aprovar vendas. */
  offlineUnusual?: { count: number };
}

export class PosOverviewService {
  private readonly now: () => Date;
  private readonly reader: PosOverviewReader;

  constructor(options: { reader: PosOverviewReader; now?: () => Date }) {
    this.reader = options.reader;
    this.now = options.now ?? (() => new Date());
  }

  async overview(scope: PosOverviewScope, options: { ownerId: string | null; approvals?: boolean }): Promise<PosOverview> {
    const now = this.now();
    const longOpenBefore = new Date(now.getTime() - LONG_OPEN_SHIFT_HOURS * HOUR_MS).toISOString();
    // Unidades SEMPRE como lista (cópia ordenada): lista vazia nunca vira "sem filtro".
    const units = [...new Set(scope.businessUnitIds)].sort();
    const data = await this.reader.read({ ...scope, businessUnitIds: units }, { ownerId: options.ownerId, longOpenBefore, itemLimit: LONG_OPEN_SHIFT_ITEMS,
      ...(options.approvals ? { approvals: { unusualSince: new Date(now.getTime() - OFFLINE_UNUSUAL_DAYS * 24 * HOUR_MS).toISOString() } } : {}) });
    return {
      generatedAt: now.toISOString(),
      openShifts: {
        count: data.openCount,
        longOpen: {
          thresholdHours: LONG_OPEN_SHIFT_HOURS,
          count: data.longOpenCount,
          items: data.longOpen.map((shift) => ({ ...shift, hoursOpen: Math.max(0, Math.floor((now.getTime() - Date.parse(shift.openedAt)) / HOUR_MS)) })),
        },
      },
      offlinePending: { count: data.offlinePendingCount },
      ...(options.approvals ? { offlineApprovals: { count: data.offlineApprovalCount ?? 0 }, offlineUnusual: { count: data.offlineUnusualCount ?? 0 } } : {}),
    };
  }
}
