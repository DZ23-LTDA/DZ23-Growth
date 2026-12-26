/**
 * F7-FIX-K4F: qual comando de transação está num texto SQL. O Postgres aceita comentário e espaço em qualquer lugar, e mais de um comando no mesmo texto;
 * a conta do que a ação gravou só vale se o servidor lê o mesmo que ele. O que fala de transação e não se reconhece volta como `desconhecido`: quem chama recusa.
 */
export type TransactionCommand =
  | { kind: 'begin' | 'commit' | 'rollback' }
  /** `x`, `X` e `"x"` são o mesmo ponto no Postgres; `"X"` é outro. */
  | { kind: 'savepoint' | 'release' | 'rollback_to'; name: string }
  | { kind: 'desconhecido' };

/** Sem nenhuma destas palavras não há o que ler: é o caso de quase todo comando. */
const MENTIONS = /\b(?:begin|start|commit|end|abort|rollback|savepoint|release|prepare)\b/iu;
/**
 * Como o Postgres lê: o comentário de linha acaba em `\n` ou em `\r`, e o `$` no meio de um nome (`a$b$`, `é$b$`) é parte do nome, e não o começo de um
 * texto. Por isso o nome é lido inteiro. O texto `e'...'` continua com as mesmas regras na linha de baixo.
 */
const SPECIAL = /--[^\r\n]*|\/\*|\be'(?:[^'\\]|\\[\s\S]|'')*'(?:\s*[\r\n]\s*'(?:[^'\\]|\\[\s\S]|'')*')*|'(?:[^']|'')*'|"(?:[^"]|"")*"|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*|\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/giu;
const WORD = /^[a-z_\u0080-\uffff]/iu;
const CONTROL = /^(?:begin|start\s+transaction|commit|end|abort|rollback|savepoint|release|prepare\s+transaction)\b/iu;
const END = /^(commit|end|rollback|abort)(?:\s+(?:work|transaction))?(?:\s+and\s+no\s+chain)?$/iu;
const NAME = String.raw`(?:\s+|(?="))("(?:[^"]|"")+"|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*)$`;
const POINTS = [
  ['savepoint', new RegExp(`^savepoint${NAME}`, 'iu')], ['release', new RegExp(`^release(?:\\s+savepoint)?${NAME}`, 'iu')],
  ['rollback_to', new RegExp(`^rollback(?:\\s+(?:work|transaction))?\\s+to(?:\\s+savepoint)?${NAME}`, 'iu')],
] as const;

/** Onde termina o comentário aberto em `start`: no Postgres, um pode estar dentro do outro. */
function afterComment(text: string, start: number): number {
  const mark = /\/\*|\*\//gu;
  mark.lastIndex = start;
  let depth = 0;
  for (let found = mark.exec(text); found; found = mark.exec(text)) {
    depth += found[0] === '/*' ? 1 : -1;
    if (depth === 0) return mark.lastIndex;
  }
  return text.length;
}

/** Os comandos do texto, sem comentário e sem o que está dentro de aspas simples ou de `$$`. */
function statementsOf(text: string): string[] {
  let code = '';
  let at = 0;
  SPECIAL.lastIndex = 0;
  for (let found = SPECIAL.exec(text); found; found = SPECIAL.exec(text)) {
    const [token] = found;
    code += text.slice(at, found.index);
    at = SPECIAL.lastIndex;
    if (token === '/*') at = afterComment(text, found.index);
    else if (!token.endsWith("'") && WORD.test(token)) { code += token; continue; }
    else if (token.startsWith('$')) { const close = text.indexOf(token, at); at = close === -1 ? text.length : close + token.length; }
    // Nome entre aspas fica inteiro; um ponto e vírgula nele não separa comandos.
    code += token.startsWith('"') ? token.replaceAll(';', '\u0000') : token.endsWith("'") ? "''" : ' ';
    SPECIAL.lastIndex = at;
  }
  return (code + text.slice(at)).split(';').map((statement) => statement.trim()).filter((statement) => statement !== '');
}

/** `undefined` = comando comum. */
/** O nome sem aspas perde a maiúscula só de A a Z, como no Postgres: `É` e `é` são dois pontos. */
export function transactionCommand(text: string): TransactionCommand | undefined {
  if (!MENTIONS.test(text)) return undefined;
  const statements = statementsOf(text);
  if (!statements.some((statement) => CONTROL.test(statement))) return undefined;
  if (statements.length > 1) return { kind: 'desconhecido' };
  const only = statements[0]!;
  if (/^(?:begin|start)\b/iu.test(only)) return { kind: 'begin' };
  const end = END.exec(only)?.[1]?.toLowerCase();
  if (end !== undefined) return { kind: end === 'commit' || end === 'end' ? 'commit' : 'rollback' };
  for (const [kind, pattern] of POINTS) {
    const name = pattern.exec(only)?.[1];
    if (name !== undefined) return { kind, name: name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"').replaceAll('\u0000', ';') : name.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase()) };
  }
  return { kind: 'desconhecido' };
}
