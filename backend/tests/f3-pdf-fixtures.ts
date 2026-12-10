/*
 * F3-PDF: extratos em PDF SINTÉTICOS para os testes (nenhum dado real, nenhuma marca de banco). O gerador escreve
 * um PDF 1.4 mínimo à mão (Helvetica padrão, WinAnsi, um objeto de texto por célula, tabela xref com os
 * deslocamentos certos), então o texto sai com a posição de cada célula — como num extrato exportado pelo
 * internet banking. Três leiautes comuns no Brasil:
 *   - A `valor-cd`: Data | Histórico | Documento | Valor com C/D | Saldo (linha do saldo anterior e do saldo final);
 *   - B `credito-debito`: Data | Lançamento | Dcto. | Crédito | Débito | Saldo (colunas separadas, débito com "-");
 *   - C `agrupado-por-dia`: dia como título ("03 NOV 2026"), lançamento com "+ R$" / "- R$", saldo inicial e final.
 * Variantes: soma que não bate, linhas duvidosas, sem texto (só desenho), protegido por senha, páginas demais,
 * JavaScript embutido, leiaute desconhecido e lixo.
 */
export type PdfCell = readonly [x: number, y: number, text: string];
export type PdfPage = readonly PdfCell[];

function escapePdfText(text: string): string {
  return text.replace(/\\/gu, '\\\\').replace(/\(/gu, '\\(').replace(/\)/gu, '\\)');
}

export interface SyntheticPdfOptions {
  /** Dicionário /Encrypt (Standard, R2) com senha de usuário que não é vazia: o leitor pede senha. */
  encrypted?: boolean;
  /** Página só com desenho (linhas), sem texto: como um PDF escaneado. */
  drawingsOnly?: boolean;
  /** Ação de abertura com JavaScript (o leitor não pode executar nada). */
  javascript?: boolean;
}

/** Monta o PDF (bytes em latin1/WinAnsi, como o Helvetica padrão espera). */
export function syntheticPdf(pages: readonly PdfPage[], options: SyntheticPdfOptions = {}): Buffer {
  const objects: string[] = [];
  const add = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesId = objects.length + 1 + pages.length * 2;
  const pageIds: number[] = [];
  for (const cells of pages) {
    const ops = options.drawingsOnly
      ? '0.5 w 40 700 m 550 700 l S 40 650 m 550 650 l S 40 600 m 550 600 l S'
      : cells.map(([x, y, text]) => `BT /F1 9 Tf ${x} ${y} Td (${escapePdfText(text)}) Tj ET`).join('\n');
    const length = Buffer.byteLength(ops, 'latin1');
    const content = add(`<< /Length ${length} >>\nstream\n${ops}\nendstream`);
    pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  add(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  const script = options.javascript ? add("<< /S /JavaScript /JS (globalThis.__dz23PdfPwned = true; app.alert\\('x'\\);) >>") : null;
  const catalog = add(`<< /Type /Catalog /Pages ${pagesId} 0 R${script ? ` /OpenAction ${script} 0 R` : ''} >>`);
  const encrypt = options.encrypted
    ? add(`<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${'11'.repeat(32)}> /U <${'22'.repeat(32)}> >>`)
    : null;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  const trailerExtra = encrypt ? ` /Encrypt ${encrypt} 0 R /ID [<${'ab'.repeat(16)}> <${'ab'.repeat(16)}>]` : '';
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${trailerExtra} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Linha da tabela: células (x, texto) na mesma altura. */
function row(y: number, cells: ReadonlyArray<readonly [number, string]>): PdfCell[] {
  return cells.filter(([, text]) => text !== '').map(([x, text]) => [x, y, text] as const);
}

// ---------------------------------------------------------------------------------------------------------
// Leiaute A (`valor-cd`): saldo anterior 10.000,00 C; +1.500,00; -320,45; -45,90; saldo final 11.133,65 C.
// ---------------------------------------------------------------------------------------------------------
export const LAYOUT_A_EXPECTED = {
  layout: 'valor-cd',
  periodFrom: '2026-11-01',
  periodTo: '2026-11-30',
  openingBalanceCents: 1_000_000n,
  closingBalanceCents: 1_113_365n,
  lines: [
    { postedOn: '2026-11-03', amountCents: 150_000n, description: 'PIX RECEBIDO CLIENTE EXEMPLO LTDA', document: '000123' },
    { postedOn: '2026-11-05', amountCents: -32_045n, description: 'PAGAMENTO DE BOLETO', document: '000124' },
    { postedOn: '2026-11-10', amountCents: -4_590n, description: 'TARIFA PACOTE DE SERVIÇOS', document: null },
  ],
} as const;

const A_COLUMNS = { date: 40, history: 100, document: 330, value: 410, balance: 490 } as const;

function layoutAHeader(): PdfCell[] {
  return [
    ...row(800, [[40, 'EXTRATO DE CONTA CORRENTE']]),
    ...row(786, [[40, 'Agência: 1234-5   Conta: 98765-4']]),
    ...row(772, [[40, 'Período: 01/11/2026 a 30/11/2026']]),
    ...row(740, [[A_COLUMNS.date, 'Data'], [A_COLUMNS.history, 'Histórico'], [A_COLUMNS.document, 'Documento'], [A_COLUMNS.value, 'Valor R$'], [A_COLUMNS.balance, 'Saldo R$']]),
  ];
}

function aRow(y: number, date: string, history: string, document: string, value: string, balance: string): PdfCell[] {
  return row(y, [[A_COLUMNS.date, date], [A_COLUMNS.history, history], [A_COLUMNS.document, document], [A_COLUMNS.value, value], [A_COLUMNS.balance, balance]]);
}

export function layoutAPdf(options: { closing?: string; javascript?: boolean } = {}): Buffer {
  return syntheticPdf([[
    ...layoutAHeader(),
    ...aRow(724, '31/10/2026', 'SALDO ANTERIOR', '', '', '10.000,00 C'),
    ...aRow(710, '03/11/2026', 'PIX RECEBIDO', '000123', '1.500,00 C', '11.500,00 C'),
    ...row(698, [[A_COLUMNS.history, 'CLIENTE EXEMPLO LTDA']]),
    ...aRow(684, '05/11/2026', 'PAGAMENTO DE BOLETO', '000124', '320,45 D', ''),
    ...aRow(670, '10/11/2026', 'TARIFA PACOTE DE SERVIÇOS', '', '45,90 D', '11.133,65 C'),
    ...aRow(650, '30/11/2026', 'SALDO', '', '', options.closing ?? '11.133,65 C'),
  ]], options.javascript ? { javascript: true } : {});
}

/**
 * Leiaute A com linhas duvidosas: valor sem C/D (sinal incerto), data fora do período, linha com saldo que não fecha
 * e valor ilegível. As três primeiras linhas são as boas do leiaute A (linhas 4–7 são as duvidosas).
 */
export function layoutADoubtfulPdf(): Buffer {
  return syntheticPdf([[
    ...layoutAHeader(),
    ...aRow(724, '31/10/2026', 'SALDO ANTERIOR', '', '', '10.000,00 C'),
    ...aRow(710, '03/11/2026', 'PIX RECEBIDO', '000123', '1.500,00 C', '11.500,00 C'),
    ...row(698, [[A_COLUMNS.history, 'CLIENTE EXEMPLO LTDA']]),
    ...aRow(684, '05/11/2026', 'PAGAMENTO DE BOLETO', '000124', '320,45 D', ''),
    ...aRow(670, '10/11/2026', 'TARIFA PACOTE DE SERVIÇOS', '', '45,90 D', '11.133,65 C'),
    ...aRow(656, '12/11/2026', 'DEPOSITO EM ESPECIE', '', '99,90', ''),
    ...aRow(642, '15/12/2026', 'ESTORNO DE TARIFA', '', '10,00 C', ''),
    ...aRow(628, '17/11/2026', 'RENDIMENTO', '', '1,00 C', '99.999,99 C'),
    ...aRow(614, '18/11/2026', 'TRANSFERENCIA ENVIADA', '000125', '1.2.3,4 D', ''),
    ...aRow(594, '30/11/2026', 'SALDO', '', '', '11.233,55 C'),
  ]]);
}

// ---------------------------------------------------------------------------------------------------------
// Leiaute B (`credito-debito`): saldo anterior 2.000,00; +800,00; -250,00 (duas vezes, iguais); +3,21; final 2.303,21.
// ---------------------------------------------------------------------------------------------------------
export const LAYOUT_B_EXPECTED = {
  layout: 'credito-debito',
  periodFrom: '2026-11-01',
  periodTo: '2026-11-30',
  openingBalanceCents: 200_000n,
  closingBalanceCents: 230_321n,
  lines: [
    { postedOn: '2026-11-02', amountCents: 80_000n, description: 'TED RECEBIDA FORNECEDOR EXEMPLO', document: '7788' },
    { postedOn: '2026-11-04', amountCents: -25_000n, description: 'PAGTO ELETRON COBRANCA', document: null },
    { postedOn: '2026-11-04', amountCents: -25_000n, description: 'PAGTO ELETRON COBRANCA', document: null },
    { postedOn: '2026-11-20', amountCents: 321n, description: 'RENDIMENTO APLIC AUTOMATICA', document: null },
  ],
} as const;

const B_COLUMNS = { date: 40, history: 100, document: 300, credit: 360, debit: 430, balance: 500 } as const;

function bRow(y: number, date: string, history: string, document: string, credit: string, debit: string, balance: string): PdfCell[] {
  return row(y, [[B_COLUMNS.date, date], [B_COLUMNS.history, history], [B_COLUMNS.document, document], [B_COLUMNS.credit + 6, credit], [B_COLUMNS.debit + 4, debit],
    [B_COLUMNS.balance, balance]]);
}

export function layoutBPdf(): Buffer {
  return syntheticPdf([[
    ...row(800, [[40, 'Extrato Mensal - Conta Corrente']]),
    ...row(786, [[40, 'Ag 0001  Cc 55555-0']]),
    ...row(772, [[40, 'Extrato de 01/11/2026 até 30/11/2026']]),
    ...row(740, [[B_COLUMNS.date, 'Data'], [B_COLUMNS.history, 'Lançamento'], [B_COLUMNS.document, 'Dcto.'], [B_COLUMNS.credit, 'Crédito (R$)'],
      [B_COLUMNS.debit, 'Débito (R$)'], [B_COLUMNS.balance, 'Saldo (R$)']]),
    ...bRow(724, '01/11/2026', 'SALDO ANTERIOR', '', '', '', '2.000,00'),
    ...bRow(710, '02/11/2026', 'TED RECEBIDA FORNECEDOR EXEMPLO', '7788', '800,00', '', '2.800,00'),
    ...bRow(696, '04/11/2026', 'PAGTO ELETRON COBRANCA', '', '', '-250,00', ''),
    ...bRow(682, '04/11/2026', 'PAGTO ELETRON COBRANCA', '', '', '-250,00', '2.300,00'),
    ...bRow(668, '20/11/2026', 'RENDIMENTO APLIC AUTOMATICA', '', '3,21', '', '2.303,21'),
    ...bRow(648, '30/11/2026', 'SALDO FINAL', '', '', '', '2.303,21'),
  ]]);
}

// ---------------------------------------------------------------------------------------------------------
// Leiaute C (`agrupado-por-dia`): saldo inicial 500,00; +1.000,00; -23,50; -476,50; saldo final 1.000,00. Duas páginas.
// ---------------------------------------------------------------------------------------------------------
export const LAYOUT_C_EXPECTED = {
  layout: 'agrupado-por-dia',
  periodFrom: '2026-11-01',
  periodTo: '2026-11-30',
  openingBalanceCents: 50_000n,
  closingBalanceCents: 100_000n,
  lines: [
    { postedOn: '2026-11-03', amountCents: 100_000n, description: 'Transferência recebida pelo Pix MARIA EXEMPLO', document: null },
    { postedOn: '2026-11-03', amountCents: -2_350n, description: 'Compra no débito PADARIA EXEMPLO', document: null },
    { postedOn: '2026-11-15', amountCents: -47_650n, description: 'Pagamento de fatura', document: null },
  ],
} as const;

export function layoutCPdf(): Buffer {
  return syntheticPdf([
    [
      ...row(800, [[40, 'Extrato da conta']]),
      ...row(786, [[40, 'Movimentações de 01 NOV 2026 a 30 NOV 2026']]),
      ...row(760, [[40, 'Saldo inicial'], [460, 'R$ 500,00']]),
      ...row(730, [[40, '03 NOV 2026']]),
      ...row(714, [[40, 'Transferência recebida pelo Pix'], [250, 'MARIA EXEMPLO'], [460, '+ R$ 1.000,00']]),
      ...row(700, [[40, 'Compra no débito'], [250, 'PADARIA EXEMPLO'], [460, '- R$ 23,50']]),
    ],
    [
      ...row(800, [[40, '15 NOV 2026']]),
      ...row(784, [[40, 'Pagamento de fatura'], [460, '- R$ 476,50']]),
      ...row(750, [[40, 'Saldo final'], [460, 'R$ 1.000,00']]),
    ],
  ]);
}

// ---------------------------------------------------------------------------------------------------------
// Recusas.
// ---------------------------------------------------------------------------------------------------------
export const scannedPdf = (): Buffer => syntheticPdf([[]], { drawingsOnly: true });
export const passwordPdf = (): Buffer => syntheticPdf([[[40, 800, 'Extrato protegido']]], { encrypted: true });
export const unknownLayoutPdf = (): Buffer => syntheticPdf([[[40, 800, 'Relatório de vendas do mês'], [40, 780, 'Produto'], [200, 780, 'Quantidade']]]);
export const tooManyPagesPdf = (pages: number): Buffer => syntheticPdf(Array.from({ length: pages }, (_unused, index) => [[40, 800, `Página ${index + 1}`] as const]));
export const brokenPdf = (): Buffer => Buffer.from('%PDF-1.4\nisto não é um PDF de verdade\n%%EOF\n', 'latin1');
