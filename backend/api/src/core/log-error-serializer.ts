import { maskSensitiveText } from './sensitive-text.js';

/**
 * F0-G (M1 da revisão focada): serializador ÚNICO de erro para log.
 *
 * Um erro de banco (DrizzleQueryError, DatabaseError do pg) carrega a consulta, os PARÂMETROS
 * (texto da mensagem do cliente, telefone, e-mail, CPF/CNPJ) e o `detail`/`where` do Postgres
 * (`Key (email)=(fulano@...)`). O serializador padrão do pino grava tudo isso — e a mensagem do
 * DrizzleQueryError ("Failed query: ...\nparams: ...") e a primeira linha do stack também.
 *
 * Aqui sai só o que serve para diagnóstico sem dado pessoal: tipo, mensagem sanitizada, frames
 * do stack (sem a mensagem), `code`, `constraint`, `table`, `schema`, `column`, `routine`,
 * `statusCode`, `reasonCode` e a causa, pelo mesmo filtro. `query`, `params`, `detail`,
 * `where`, `hint`, `internalQuery` e qualquer outra propriedade ficam de fora.
 *
 * Aplicado no logger do Fastify (serializers `err` e `error`, herdado por todo `request.log`,
 * `app.log` e filhos) e nos loggers próprios dos workers.
 */

const SAFE_FIELDS = ['code', 'constraint', 'table', 'schema', 'column', 'routine', 'statusCode', 'reasonCode'] as const;
const MAX_MESSAGE = 300;
const MAX_CAUSE_DEPTH = 3;

export type SerializedLogError = {
  type: string;
  message: string;
  stack?: string;
  code?: string | number;
  constraint?: string;
  table?: string;
  schema?: string;
  column?: string;
  routine?: string;
  statusCode?: number;
  reasonCode?: string;
  cause?: SerializedLogError | string;
};

export function serializeLogError(value: unknown): unknown {
  return serialize(value, 0);
}

/** Mensagem de erro sem consulta, parâmetros, valores citados pelo Postgres, segredo nem dado pessoal. */
export function sanitizeLogErrorMessage(message: string): string {
  const text = sanitizeErrorText(message);
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text;
}

/** SEG-13: o mesmo filtro, sem corte: serve também ao texto que vai na resposta. */
export function sanitizeErrorText(message: string): string {
  let text = message;
  // DrizzleQueryError: "Failed query: <sql>\nparams: <valores>" — nada disso vai ao log, nem dentro da mensagem de outro erro.
  text = text.replace(/\bFailed query:[\s\S]*$/u, 'Failed query');
  text = text.replace(/\bparams:[\s\S]*$/u, 'params: [redacted]');
  // Postgres cita valores em detail e às vezes na mensagem: Key (email)=(x), ... "valor".
  text = text.replace(/=\([^)]*\)/gu, '=([redacted])');
  text = text.replace(/(input syntax for type [\w ]+|invalid input value for enum [\w.]+): "[^"]*"/gu, '$1: [redacted]');
  return maskSensitiveText(text);
}

function serialize(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') {
    return typeof value === 'string' ? sanitizeLogErrorMessage(value) : value;
  }
  const source = value as Record<string, unknown> & { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown };
  // Subclasse de Error (DrizzleQueryError, DatabaseError do pg) nem sempre ajusta `name`.
  const constructorName = value instanceof Error ? value.constructor.name : '';
  const type = constructorName && constructorName !== 'Error'
    ? constructorName
    : typeof source.name === 'string' && source.name ? source.name : constructorName || 'Object';
  const result: SerializedLogError = {
    type,
    message: typeof source.message === 'string' ? sanitizeLogErrorMessage(source.message) : '',
  };
  if (typeof source.stack === 'string') {
    const frames = source.stack.split('\n').filter((line) => /^\s+at /u.test(line));
    if (frames.length > 0) result.stack = frames.join('\n');
  }
  for (const field of SAFE_FIELDS) {
    const fieldValue = source[field];
    if (typeof fieldValue === 'string' || typeof fieldValue === 'number') {
      (result as Record<string, unknown>)[field] = fieldValue;
    }
  }
  if (source.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    const cause = serialize(source.cause, depth + 1);
    if (cause !== undefined && cause !== null) result.cause = cause as SerializedLogError | string;
  }
  return result;
}
