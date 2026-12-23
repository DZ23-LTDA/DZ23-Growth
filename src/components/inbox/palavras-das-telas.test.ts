import { readdirSync, readFileSync } from "node:fs";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * PONTOS-W2 (item 6): vigia das palavras. Lê o texto que a pessoa vê nas telas de conversas e da Sofia
 * (texto entre as marcas, atributos de texto, avisos e textos montados) e reprova termo técnico ou em inglês.
 */
const FILES = [
  ...readdirSync("src/components/inbox").filter((name) => /\.tsx?$/u.test(name) && !/\.test\./u.test(name)).map((name) => `src/components/inbox/${name}`),
  "src/components/agents/AgentOperationsDialog.tsx",
  "src/components/agents/agent-labels.ts",
  "src/ai/sofia/suggestions.ts",
  "src/pages/InboxPage.tsx",
  "src/pages/SofiaAiPage.tsx",
  "src/pages/SofiaApprovalsPage.tsx",
  "src/pages/AgentsPage.tsx",
  "src/pages/WhatsappPage.tsx",
];
const BANNED = /(?<![\p{L}\p{N}_])(LLM|RAG|STT|TTS|SLA|CSAT|NPS|KB|API|backend|deploy|runtime|provider|provedor(?:es)?|workspace|kill switch|macros?|follow-up|webhooks?|logs?|inst[âa]ncia|evolution|escopo|enfileirada|lead|tenant|status:|nao|numero|verificacao|codigo|restricao)(?![\p{L}\p{N}_])/iu;
/** Propriedades e atributos que são código, não texto da tela. */
const CODE_ATTRIBUTES = new Set(["className", "id", "to", "href", "key", "value", "name", "type", "variant", "size", "htmlFor", "role", "rel", "target", "src", "tone", "formKey", "status", "kind"]);

const name = (node: ts.Node | undefined) => (node && (ts.isIdentifier(node) || ts.isStringLiteral(node)) ? node.text : "");
/** Texto que é só código: endereço, classe, identificador sem espaço nem maiúscula inicial. */
const looksLikeCode = (text: string) => !/[\s]/u.test(text) && !/^\p{Lu}/u.test(text);

function isCode(node: ts.Node): boolean {
  for (let current = node; current.parent; current = current.parent) {
    const parent = current.parent;
    if (ts.isImportDeclaration(parent) || ts.isLiteralTypeNode(parent) || ts.isElementAccessExpression(parent)) return true;
    if (ts.isJsxAttribute(parent)) return CODE_ATTRIBUTES.has(parent.name.getText()) || parent.name.getText().startsWith("data-");
    if (ts.isPropertyAssignment(parent) && (parent.name === current || CODE_ATTRIBUTES.has(name(parent.name)))) return true;
    if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind)) return true;
    if (ts.isNewExpression(parent) && name(parent.expression) === "Error") return true;
    if (ts.isStatement(parent) || ts.isJsxExpression(parent)) return false;
  }
  return false;
}

export function visibleTexts(source: string): string[] {
  const file = ts.createSourceFile("tela.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const texts: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) texts.push(node.text.trim());
    else if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && !isCode(node) && !looksLikeCode(node.text)) texts.push(node.text.trim());
    ts.forEachChild(node, visit);
  };
  visit(file);
  return texts.filter(Boolean);
}

describe("palavras das telas de conversas e da Sofia", () => {
  it.each(FILES)("%s não mostra termo técnico nem em inglês", (path) => {
    expect(visibleTexts(readFileSync(path, "utf8")).filter((text) => BANNED.test(text))).toEqual([]);
  });

  it("pega texto, atributo, aviso e texto montado, e não confunde com código", () => {
    const seen = visibleTexts('import x from "./runtime"; const a = <p title="Provider ativo" className="kill switch">Kill switch {`SLA ${x}`}</p>; toast("Macro criada"); if (s === "API nova") call("provider");');
    expect(seen.filter((text) => BANNED.test(text))).toEqual(["Provider ativo", "Kill switch", "SLA", "Macro criada"]);
    expect(visibleTexts('const b = <p>Laboratório, capital e diálogo</p>;').filter((text) => BANNED.test(text))).toEqual([]);
  });
});
