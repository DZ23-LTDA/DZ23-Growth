import type { Client } from 'pg';

/**
 * FIX-F5-O2 (item 9): a guarda "fora de transação" dos `down/` da F5 (000100 a 000450) não depende mais do relógio. O
 * primeiro comando do arquivo marca a transação (`txid_current()` numa configuração LOCAL); o `DO` da guarda confere que
 * continua NA MESMA transação. O psql sem BEGIN (cada comando na sua transação) perde a marca → recusa antes de mudar
 * qualquer coisa. Arquivo inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela) é uma transação só → passa.
 */
export const F5_DOWN_MARKER = "SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);";

/** A condição da guarda (no primeiro DO do arquivo, antes de qualquer mudança). */
export const F5_DOWN_GUARD = "IF pg_catalog.txid_current_if_assigned() IS NULL\n     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN";

/** O down como o psql sem BEGIN o roda: o marcador numa transação (confirmada) e o resto noutra. Devolve a recusa. */
export async function runDownStatementByStatement(client: Client, downSql: string): Promise<Error & { code?: string }> {
  const at = downSql.indexOf(F5_DOWN_MARKER);
  if (at < 0) throw new Error('down sem o marcador de transação do FIX-F5-O2');
  await client.query(downSql.slice(0, at + F5_DOWN_MARKER.length));
  try {
    await client.query(downSql.slice(at + F5_DOWN_MARKER.length));
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('o down rodou fora de transação sem recusar');
}

/** Letra, dígito, `_` ou `$` (inclusive acentuadas): o que pode vir dentro de um identificador sem aspas. */
const IDENTIFIER_CHAR = /[\p{L}\p{N}_$]/u;

/**
 * FIX-F5-O3 (M2): separa o arquivo em comandos como o psql faz (`;` fora de aspas simples, de identificador entre aspas,
 * de literal com dólar e de comentário). Comentários de linha ficam no comando seguinte (o banco ignora). FIX-F5-O3b (B5):
 * como o analisador do Postgres — comentário de bloco `/* … *\/` (aninhado, com `;` dentro), literal `E'…'` com `\'`
 * escapado, e `$` só abre literal com dólar fora de identificador (`a$b$c` é um nome, não um literal).
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let index = 0;
  const previousIsIdentifier = () => index > 0 && IDENTIFIER_CHAR.test(sql[index - 1]!);
  while (index < sql.length) {
    const char = sql[index]!;
    if (char === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index);
      index = end < 0 ? sql.length : end + 1;
    } else if (char === '/' && sql[index + 1] === '*') {
      let depth = 1;
      index += 2;
      while (depth > 0) {
        if (index >= sql.length) throw new Error('comentário /* sem fechamento no SQL');
        if (sql[index] === '/' && sql[index + 1] === '*') {
          depth += 1;
          index += 2;
        } else if (sql[index] === '*' && sql[index + 1] === '/') {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
    } else if (char === "'" && (sql[index - 1] === 'E' || sql[index - 1] === 'e') && !(index > 1 && IDENTIFIER_CHAR.test(sql[index - 2]!))) {
      // Literal com escape (E'…'): `\x` pula o caractere seguinte; `''` continua o literal.
      index += 1;
      for (;;) {
        if (index >= sql.length) throw new Error('aspas sem fechamento no SQL');
        if (sql[index] === '\\') index += 2;
        else if (sql[index] === "'" && sql[index + 1] === "'") index += 2;
        else if (sql[index] === "'") break;
        else index += 1;
      }
      index += 1;
    } else if (char === "'" || char === '"') {
      index = sql.indexOf(char, index + 1);
      if (index < 0) throw new Error('aspas sem fechamento no SQL');
      index += 1;
    } else if (char === '$' && !previousIsIdentifier()) {
      const tag = /^\$[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*\$|^\$\$/u.exec(sql.slice(index))?.[0];
      if (!tag) {
        index += 1;
      } else {
        const end = sql.indexOf(tag, index + tag.length);
        if (end < 0) throw new Error(`literal ${tag} sem fechamento no SQL`);
        index = end + tag.length;
      }
    } else if (char === ';') {
      statements.push(sql.slice(start, index + 1));
      index += 1;
      start = index;
    } else {
      index += 1;
    }
  }
  if (sql.slice(start).replace(/--[^\n]*/gu, '').trim() !== '') statements.push(sql.slice(start));
  return statements.filter((statement) => statement.replace(/--[^\n]*/gu, '').trim() !== '');
}

/**
 * FIX-F5-O3 (M2): o down como o `psql -f` SEM `ON_ERROR_STOP` e sem BEGIN o roda — cada comando na sua própria transação
 * (autocommit) e um erro NÃO para os seguintes. Devolve os erros na ordem (a conexão fica sem transação aberta).
 */
export async function runDownAutocommitEachStatement(client: Client, downSql: string): Promise<Array<Error & { code?: string }>> {
  const errors: Array<Error & { code?: string }> = [];
  for (const statement of splitSqlStatements(downSql)) {
    try {
      await client.query(statement);
    } catch (error) {
      errors.push(error as Error & { code?: string });
    }
  }
  return errors;
}

/**
 * O down inteiro numa MENSAGEM só, com BEGIN no começo e ROLLBACK no fim (nada fica gravado). Devolve o erro (ou `null`) e
 * deixa a conexão sem transação aberta.
 */
export async function runDownInSingleMessage(client: Client, downSql: string): Promise<(Error & { code?: string }) | null> {
  try {
    await client.query(`BEGIN;\n${downSql}\nROLLBACK;`);
    return null;
  } catch (error) {
    await client.query('ROLLBACK');
    return error as Error & { code?: string };
  }
}
