export {
  TerminalService,
  idempotentTerminalId,
  inMemoryTerminalBackend,
  postgresTerminalBackend,
  toTerminal,
} from './terminal.service.js';
export { InMemoryTerminalRepository, PostgresTerminalRepository, isTerminalId, translateTerminalError } from './terminal.repository.js';
export {
  RESERVED_TERMINAL_CODE,
  TERMINAL_CODE,
  TERMINAL_ERROR_CODES,
  TerminalError,
  terminalErrorStatus,
} from './terminal.types.js';

export type {
  InMemoryTerminalBackend,
  TerminalActorContext,
  TerminalAuditWriter,
  TerminalBackend,
  TerminalCreated,
} from './terminal.service.js';
export type { InMemoryTerminalOptions, TerminalRepository, TerminalSeed } from './terminal.repository.js';
export type {
  PosTerminal,
  TerminalEditable,
  TerminalErrorCode,
  TerminalInput,
  TerminalNewRow,
  TerminalPatch,
  TerminalRow,
  TerminalScope,
} from './terminal.types.js';
