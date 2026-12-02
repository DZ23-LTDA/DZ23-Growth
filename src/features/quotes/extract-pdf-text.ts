/**
 * F2-G9 — só para teste: tira o texto visível de um PDF gerado com `pdf-lib` (fontes padrão,
 * codificação WinAnsi). Lê os fluxos de conteúdo de cada página, junta os textos `<hex> Tj` e
 * `(texto) Tj` na ordem em que foram desenhados e devolve uma linha por operação de texto.
 */
import { PDFArray, PDFDocument, PDFRawStream, decodePDFRawStream, type PDFObject } from "pdf-lib";

/** WinAnsi difere do Latin-1 só na faixa 0x80–0x9F; estes são os que o gerador pode usar. */
const WIN_ANSI_HIGH: Record<number, string> = {
  0x80: "€", 0x85: "…", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—",
};

function decodeHex(hex: string): string {
  let text = "";
  for (let index = 0; index + 1 < hex.length; index += 2) {
    const code = Number.parseInt(hex.slice(index, index + 2), 16);
    text += WIN_ANSI_HIGH[code] ?? String.fromCharCode(code);
  }
  return text;
}

function streamText(bytes: Uint8Array): string[] {
  const source = new TextDecoder("latin1").decode(bytes);
  const lines: string[] = [];
  for (const match of source.matchAll(/<([0-9A-Fa-f]*)>\s*Tj|\(((?:\\.|[^\\)])*)\)\s*Tj/gu)) {
    if (match[1] !== undefined) lines.push(decodeHex(match[1]));
    else if (match[2] !== undefined) lines.push(match[2].replace(/\\(.)/gu, "$1"));
  }
  return lines;
}

export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const pdf = await PDFDocument.load(bytes);
  const lines: string[] = [];
  for (const page of pdf.getPages()) {
    const contents = page.node.Contents();
    const streams: PDFObject[] = [];
    if (contents instanceof PDFArray) {
      for (let index = 0; index < contents.size(); index += 1) {
        const item = contents.lookup(index);
        if (item) streams.push(item);
      }
    } else if (contents) {
      streams.push(contents);
    }
    for (const stream of streams) {
      if (stream instanceof PDFRawStream) lines.push(...streamText(decodePDFRawStream(stream).decode()));
    }
  }
  return lines.join("\n");
}
