import ts from 'typescript';

/**
 * Acha, num arquivo de código, as datas de vigência escritas à mão. Lê a árvore do programa (comentário não conta) e reconhece a data em
 * qualquer forma que já se usou para decidir: o dia, a véspera (`> '2027-02-28'`), o mês e o anterior (`'2027-03'`, `> '2027-02'`, `'202703'`), o
 * ano (`>= 2027`, `> 2026`, `new Date(2027, 2, 1)`), o dia sem o ano (`` `${ano}-03-01` ``) e por extenso. Cada vez que a data aparece conta.
 */
export interface RuleDates {
  /** AAAA-MM-DD de cada começo e fim de vigência. */
  days: ReadonlySet<string>;
  /** Começo da cobrança: dele contam também o dia sem o ano e o texto "a partir de 2027". */
  chargeSince: string;
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const two = (value: string | number) => String(value).padStart(2, '0');
const ORDER = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken]);
const eveOf = (day: string) => new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10);

export function createLooseDates({ days, chargeSince }: RuleDates): (path: string, text: string) => string[] {
  const firstYear = Number(chargeSince.slice(0, 4));
  const watched = new Set([...days].flatMap((day) => (Number(day.slice(0, 4)) >= firstYear ? [day, eveOf(day)] : [day])));
  /** Ano, mês e véspera só contam do ano da cobrança em diante: antes disso são datas comuns do sistema. */
  const years = new Set([...days].map((day) => day.slice(0, 4)).filter((year) => Number(year) >= firstYear));
  const months = new Set([...days].filter((day) => Number(day.slice(0, 4)) >= firstYear).map((day) => day.slice(0, 7)));
  /** Comparar com o último mês ou o último ano de antes é a mesma decisão. */
  months.add(eveOf(`${chargeSince.slice(0, 7)}-01`).slice(0, 7));
  const lastYear = String(firstYear - 1);
  const noYear = [chargeSince, eveOf(chargeSince)].map((day) => day.slice(5));

  const ofText = (text: string): string[] => {
    const found: string[] = [];
    const day = (year: string, month: string | number, date: string) => found.push(`${year}-${two(month)}-${two(date)}`);
    for (const match of text.matchAll(/(?<![\d-])(20\d{2})([-/])(\d{2})\2(\d{2})(?![\d-])/gu)) day(match[1]!, match[3]!, match[4]!);
    for (const match of text.matchAll(/(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/gu)) day(match[1]!, match[2]!, match[3]!);
    for (const match of text.matchAll(/(?<![\d/.])(\d{1,2})([/.])(\d{1,2})\2(20\d{2}|\d{2})(?![\d/]|\.\d)/gu)) day(match[4]!.length === 2 ? `20${match[4]}` : match[4]!, match[3]!, match[1]!);
    for (const match of text.matchAll(/(?<!\d)(\d{1,2})\s?[º°]?\s+de\s+([a-zç]+)\s+de\s+(20\d{2})(?!\d)/giu)) day(match[3]!, MONTHS.indexOf(match[2]!.toLowerCase()) + 1, match[1]!);
    const loose = found.filter((value) => watched.has(value));
    const month = (year: string, value: string | number) => { if (months.has(`${year}-${two(value)}`)) loose.push(`${year}-${two(value)}`); };
    for (const match of text.matchAll(/(?<![\d-])(20\d{2})-?(\d{2})(?![\d-])/gu)) month(match[1]!, match[2]!);
    for (const match of text.matchAll(/(?<![\d/])(\d{1,2})\/(20\d{2})(?![\d/])/gu)) month(match[2]!, match[1]!);
    for (const match of text.matchAll(/(?<!\d\s?[º°]?\s+de\s+)(?<![a-zç])([a-zç]+)(?:\s+de\s+|\/)(20\d{2})(?!\d)/giu)) month(match[2]!, MONTHS.indexOf(match[1]!.toLowerCase()) + 1);
    if (years.has(text.trim())) loose.push(text.trim());
    if (noYear.some((value) => text.startsWith(`-${value}`) || text === value)) loose.push('dia sem ano');
    for (const match of text.matchAll(/(?:\b(?:a partir de|desde)\s+(20\d{2})\b(?![-/])|\bde\s+(20\d{2})\s+em diante)/giu)) if (years.has((match[1] ?? match[2])!)) loose.push((match[1] ?? match[2])!);
    return loose;
  };

  return (path, text) => {
    if (path.endsWith('.sql')) {
      const code = text.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/--.*$/gmu, ' ');
      return [...ofText(code), ...[...code.matchAll(/([<>]=?|=|\bBETWEEN\b|\bIN\s*\()\s*'?(20\d{2})(?![\d-])/giu)].filter((match) => years.has(match[2]!) || (/[<>]/u.test(match[1]!) && match[2] === lastYear)).map((match) => match[2]!)];
    }
    const loose: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) loose.push(...ofText(node.text));
      else if (ts.isNumericLiteral(node) && years.has(node.text)) loose.push(node.text);
      else if (ts.isNumericLiteral(node)) loose.push(...ofText(node.text));
      else if (ts.isBinaryExpression(node) && ORDER.has(node.operatorToken.kind)) {
        for (const side of [node.left, node.right]) if ((ts.isNumericLiteral(side) || ts.isStringLiteralLike(side)) && side.text === lastYear) loose.push(lastYear);
      } else if (ts.isRegularExpressionLiteral(node)) loose.push(...ofText(node.text.replace(/\\/gu, '')));
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, /x$/u.test(path) ? ts.ScriptKind.TSX : /\.[cm]?js$/u.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS));
    return loose;
  };
}
