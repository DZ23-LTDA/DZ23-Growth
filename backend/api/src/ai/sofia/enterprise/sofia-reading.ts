import { findCustomerByChannelPhone } from '../../../commercial-context/channel-customer.js';
import { searchCommercialContext } from '../../../commercial-context/commercial-context.js';
import { isPreviousOwnerRecord } from '../../../omnichannel/previous-owner.js';
import { readSources } from '../memory/sofia-memory-marks.js';

import type { EffectiveAccess } from '../../../access-control/access.types.js';
import type { CommercialContextInput, CommercialContextItem, CommercialContextReaders } from '../../../commercial-context/commercial-context.js';
import type { Party } from '../../../parties/parties.types.js';
import type {
  WorkspaceRecordData, WorkspaceRecordListInput, WorkspaceRecordListResult, WorkspaceRecordResource, WorkspaceRecordsRepository,
} from '../../../workspace-records/index.js';
import type { AiMemoryMetadata } from '../../memory/index.js';

/** O que a Sofia recebe para guardar conversa e tarefa; quem lê é só `SofiaReading`. */
export type SofiaRecords = WorkspaceRecordsRepository;
export type SofiaRecordWriter = Pick<WorkspaceRecordsRepository, 'create' | 'update' | 'delete'>;

type Scope = { tenantId: string; companyId: string };

/** O registro vem de quem tinha o número antes de ele mudar de dono? E a mensagem? */
export type SofiaPreviousOwnerCheck = (scope: Scope, messageId: string) => Promise<boolean>;

/**
 * SEG-13: a leitura da Sofia. Conversa, mensagem, tarefa, cadastro e memória só chegam a ela por aqui, no chat do cliente, no da equipe
 * e no resumo do painel, e o corte por dono do número é só este: entra o que é do dono de hoje. O histórico separado continua guardado e
 * a equipe o vê na conversa, identificado; desfeita a troca, ele volta a ser do número e volta a entrar. Ferramenta nova usa esta classe
 * (o vigia `seg13-sofia-leitura-unica` confere).
 */
export class SofiaReading {
  constructor(
    private readonly records?: Pick<WorkspaceRecordsRepository, 'list' | 'get'>,
    private readonly commercial?: CommercialContextReaders,
    private readonly fromPreviousOwner?: SofiaPreviousOwnerCheck,
  ) {}

  /** O corte vai na consulta, antes do limite, e é conferido no resultado. */
  async list(input: WorkspaceRecordListInput): Promise<WorkspaceRecordListResult> {
    if (!this.records) return { items: [], total: 0, page: input.page, pageSize: input.pageSize };
    const result = await this.records.list({ ...input, currentOwnerOnly: true });
    return { ...result, items: result.items.filter((record) => !isPreviousOwnerRecord(record)) };
  }

  async get(input: Scope & { resource: WorkspaceRecordResource; id: string }): Promise<WorkspaceRecordData | undefined> {
    const record = await this.records?.get(input);
    return record && !isPreviousOwnerRecord(record) ? record : undefined;
  }

  /** Cadastros, produtos, oportunidades e contratos; o telefone que mudou de dono não aparece nem encontra ninguém. */
  async searchCommercial(input: CommercialContextInput): Promise<CommercialContextItem[]> {
    return this.commercial ? searchCommercialContext(this.commercial, input) : [];
  }

  async customerOfNumber(input: { scope: Scope; actorId: string; access: EffectiveAccess; contactId: string }): Promise<Party | null> {
    return this.commercial ? findCustomerByChannelPhone(this.commercial, input) : null;
  }

  async isCurrentMessage(scope: Scope, messageId: string): Promise<boolean> {
    return !this.fromPreviousOwner || !await this.fromPreviousOwner(scope, messageId);
  }

  /**
   * A lembrança de uma conversa da equipe leva de onde veio o que foi usado (`sourceMark`). Ela volta enquanto tudo ainda estiver aqui e
   * for do dono de hoje. A que usou conversa ou tarefa e não diz qual fica fora.
   */
  async isCurrentMemory(scope: Scope, metadata: AiMemoryMetadata, requires: readonly string[]): Promise<boolean> {
    const sources = readSources(metadata);
    if (!sources) return !requires.some((resource) => resource === 'inbox' || resource === 'tasks');
    for (const source of sources) {
      const current = source.kind === 'message' ? await this.isCurrentMessage(scope, source.id) : await this.get({ ...scope, resource: source.kind, id: source.id }) !== undefined;
      if (!current) return false;
    }
    return true;
  }
}

/** Campos que o painel conta ou compara; nenhum diz quem é a pessoa nem o que ela escreveu. */
const COUNTED = ['id', 'recordType', 'type', 'status', 'createdAt', 'updatedAt', 'dueAt', 'dueDate', 'deadline', 'slaDueAt', 'assignedTo', 'assignee', 'responsibleId', 'owner', 'channel', 'channelType', 'provider', '__demo'] as const;

/**
 * Os registros que o painel manda resumir. Os números têm de bater com os da tela, então o histórico separado continua contado, mas vai
 * sem nome, número nem texto.
 */
export function forSummary(records: readonly WorkspaceRecordData[]): WorkspaceRecordData[] {
  return records.map((record) => {
    if (!isPreviousOwnerRecord(record)) return record;
    const messages = Array.isArray(record.messages) ? record.messages as WorkspaceRecordData[] : [];
    return {
      ...Object.fromEntries(COUNTED.filter((key) => record[key] !== undefined).map((key) => [key, record[key]])),
      title: 'Histórico separado',
      messages: messages.map(({ author, at, createdAt }) => ({ author, at, createdAt })),
    } as WorkspaceRecordData;
  });
}
