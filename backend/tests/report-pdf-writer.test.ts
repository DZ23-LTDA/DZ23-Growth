import { createHash } from 'node:crypto';

import { extractText, getDocumentProxy } from 'unpdf';
import { describe, expect, it } from 'vitest';

import { reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { formatPdfCell, pdfInputOf, toWinAnsiText, writePdf } from '../api/src/reports/export/pdf-writer.js';
import { createPurchasesReport } from '../api/src/reports/library/purchases.report.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { ExportDocument } from '../api/src/reports/export/export-files.js';
import type { PdfReportInput } from '../api/src/reports/export/pdf-writer.js';
import type { PurchasesReader, PurchasesReaderQuery } from '../api/src/reports/library/purchases.reader.js';

/*
 * F6-E2 (REQ-F6-015): exportação em PDF. O texto é lido de volta com `unpdf` (pdf.js) e a disposição é conferida pela
 * posição de cada trecho: nada fora das margens e nada por cima de outro texto na mesma linha. Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const SUPPLIER = 'a0000000-0000-4000-8000-00000000000a';
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const LIMITACAO = 'Emissão do pedido = aprovação; entradas e devoluções pela data da confirmação; tudo no fuso da empresa.';

const executor: ReportReadExecutor = {
  async run(_input, work) {
    return work({ tx: {} as unknown as DatabaseTransaction, dataAsOf: AS_OF });
  },
};

/** Leitor do cenário fechado da C1: pedido 100000, entradas 50000, devolvido 10000, líquido 40000, em aberto 50000. */
function leitorDeCompras(razaoCents = 40000): PurchasesReader {
  const chave = (q: PurchasesReaderQuery) => (q.groupBy === 'total' ? '' : SUPPLIER);
  return {
    orders: async (_tx, q) => [{ key: chave(q), ordersIssued: 1, orderValueCents: 100000 }],
    entries: async (_tx, q) => [{ key: chave(q), cents: 50000 }],
    returns: async (_tx, q) => [{ key: chave(q), cents: 10000 }],
    openLines: async (_tx, q) => [{ key: chave(q), lineTotalCents: 50000, qtyMilli: 5000, receivedQtyMilli: 0 }],
    ledgerNet: async () => razaoCents,
    labels: async () => new Map([[SUPPLIER, 'Fornecedor SINTETICO A']]),
  };
}

/** O documento como a D2 o monta (`documentOf`), com os totais que a junção da E2 acrescenta. */
async function documentoDeCompras(razaoCents?: number): Promise<ExportDocument & { totals: Record<string, number | null> }> {
  const scope = reportScopeOf({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', actorId: 'dono-1', access: OWNER, memberBusinessUnitIds: [],
    timeZone: 'America/Sao_Paulo', now: NOW,
  });
  const result = await runReport(createPurchasesReport(leitorDeCompras(razaoCents)), scope,
    { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21' }, { executor, now: () => NOW });
  return {
    title: result.title, reportKey: result.reportKey, period: result.period, timeZone: result.timeZone, generatedAt: result.generatedAt,
    dataAsOf: result.dataAsOf, partial: result.partial, restricted: result.restricted,
    columns: result.columns.map(({ key, label, kind }) => ({ key, label, kind })), rows: result.rows.map((row) => ({ ...row })),
    totals: result.totals, reconciliation: result.reconciliation, limitations: result.limitations,
  };
}

const EMPRESA = { companyName: 'Empresa SINTETICO A' };
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const emLinha = (text: string) => text.replace(/\s+/gu, ' ');

async function paginas(bytes: Uint8Array): Promise<string[]> {
  const { text } = await extractText(new Uint8Array(bytes), { mergePages: false });
  return text.map(emLinha);
}
const textoDe = async (bytes: Uint8Array) => (await paginas(bytes)).join(' ');

type Trecho = { page: number; str: string; x: number; y: number; width: number };

async function trechos(bytes: Uint8Array): Promise<{ items: Trecho[]; sizes: Array<[number, number]> }> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const items: Trecho[] = [];
  const sizes: Array<[number, number]> = [];
  for (let number = 1; number <= pdf.numPages; number += 1) {
    const page = await pdf.getPage(number);
    const view = page.getViewport({ scale: 1 });
    sizes.push([view.width, view.height]);
    for (const item of (await page.getTextContent()).items) {
      if (!('str' in item) || item.str.trim() === '') continue;
      items.push({ page: number, str: item.str, x: item.transform[4] as number, y: item.transform[5] as number, width: item.width });
    }
  }
  return { items, sizes };
}

/** Nenhum trecho fora das margens e nenhum por cima do vizinho na mesma linha de base. */
async function confereDisposicao(bytes: Uint8Array): Promise<Trecho[]> {
  const { items, sizes } = await trechos(bytes);
  const problemas: string[] = [];
  const linhas = new Map<string, Trecho[]>();
  for (const item of items) {
    const [width, height] = sizes[item.page - 1]!;
    if (item.x < 28 || item.x + item.width > width - 28 || item.y < 14 || item.y > height - 20) problemas.push(`fora da margem: p${item.page} "${item.str}"`);
    const chave = `${item.page}:${item.y.toFixed(1)}`;
    linhas.set(chave, [...(linhas.get(chave) ?? []), item]);
  }
  for (const linha of linhas.values()) {
    linha.sort((a, b) => a.x - b.x);
    for (let i = 1; i < linha.length; i += 1) {
      const antes = linha[i - 1]!;
      if (antes.x + antes.width > linha[i]!.x + 0.05) problemas.push(`sobreposto: p${antes.page} "${antes.str}" e "${linha[i]!.str}"`);
    }
  }
  expect(problemas).toEqual([]);
  return items;
}

const basico = (over: Partial<PdfReportInput> = {}): PdfReportInput => ({
  title: 'Relatório SINTETICO', subtitle: ['Período: 01/12/2026 a 21/12/2026'], generatedAt: '2026-12-21T15:00:00.000Z',
  columns: [{ key: 'nome', label: 'Nome', kind: 'texto' }, { key: 'valor', label: 'Valor', kind: 'centavos' }],
  rows: [{ nome: 'Linha SINTETICO', valor: 100 }], totals: [], reconciliation: [], limitations: [], ...over,
});

describe('F6-E2: formatação das células no PDF', () => {
  it('dinheiro sai dos centavos inteiros com milhar, inclusive negativo e no maior inteiro seguro', () => {
    const dinheiro = { key: 'v', label: 'Valor', kind: 'centavos' } as const;
    expect(formatPdfCell(dinheiro, 40000, 1)).toBe('R$ 400,00');
    expect(formatPdfCell(dinheiro, 0, 1)).toBe('R$ 0,00');
    expect(formatPdfCell(dinheiro, 5, 1)).toBe('R$ 0,05');
    expect(formatPdfCell(dinheiro, -123456789, 1)).toBe('-R$ 1.234.567,89');
    expect(formatPdfCell(dinheiro, Number.MAX_SAFE_INTEGER, 1)).toBe('R$ 90.071.992.547.409,91');
    expect(formatPdfCell(dinheiro, 100000n, 1)).toBe('R$ 1.000,00');
  });

  it('quantidade, inteiro, dias, percentual, data e vazio', () => {
    const col = (kind: PdfReportInput['columns'][number]['kind']) => ({ key: 'v', label: 'Valor', kind });
    expect(formatPdfCell(col('milesimos'), 1234500, 1)).toBe('1.234,500');
    expect(formatPdfCell(col('inteiro'), -1200, 1)).toBe('-1.200');
    expect(formatPdfCell(col('dias'), 31, 1)).toBe('31');
    expect(formatPdfCell(col('pontos_base'), -6667, 1)).toBe('-66,67 %');
    expect(formatPdfCell(col('data'), '2026-12-21', 1)).toBe('21/12/2026');
    expect(formatPdfCell(col('centavos'), null, 1)).toBe('—');
  });

  it('valor fracionário, fora do inteiro seguro ou de outro tipo é recusado (nunca arredondado)', async () => {
    for (const valor of [10.5, 2 ** 53]) {
      await expect(writePdf(basico({ rows: [{ nome: 'x', valor }] }))).rejects.toMatchObject({ code: 'REPORT_VALUE_UNSAFE' });
    }
    await expect(writePdf(basico({ rows: [{ nome: 'x', valor: '100' }] }))).rejects.toMatchObject({ code: 'REPORT_EXPORT_CELL_TYPE' });
  });

  it('texto fora do WinAnsi é trocado pela tabela documentada; o que cabe fica igual', () => {
    expect(toWinAnsiText('Ação ✓')).toBe('Ação ?');
    expect(toWinAnsiText('Entradas − saídas ≥ 0 → ok')).toBe('Entradas - saídas >= 0 -> ok');
    expect(toWinAnsiText('Ac\u0327a\u0303o')).toBe('Ação');
    expect(toWinAnsiText('Nowak ā Š € “x” — …')).toBe('Nowak a Š € “x” — …');
    expect(toWinAnsiText('a\u200bb\u00a0c\td\u0007')).toBe('ab c d');
    expect(toWinAnsiText('👍🏽 fim')).toBe('?? fim');
  });
});

describe('F6-E2: PDF do relatório de compras (C1)', () => {
  it('traz título, período, empresa, valores, totais, conferência e limitações', async () => {
    const bytes = await writePdf(pdfInputOf(await documentoDeCompras(), EMPRESA));
    expect(Buffer.from(bytes.subarray(0, 5)).toString('latin1')).toBe('%PDF-');
    const texto = await textoDe(bytes);
    for (const trecho of [
      'Relatório de compras', '01/12/2026 a 21/12/2026', 'Empresa SINTETICO A', 'Gerado em 21/12/2026 12:00', 'dados até 21/12/2026 11:59',
      'America/Sao_Paulo', 'Fornecedor SINTETICO A', 'R$ 1.000,00', 'R$ 400,00', 'Total', 'Conferência: diferença R$ 0,00', LIMITACAO, 'Página 1 de 1',
    ]) expect(texto).toContain(trecho);
    expect(texto).not.toContain('DIVERGÊNCIA');
    expect(texto).not.toContain('não é demonstração contábil');
    await confereDisposicao(bytes);
  });

  it('diferença na conferência aparece com o valor e o aviso', async () => {
    const texto = await textoDe(await writePdf(pdfInputOf(await documentoDeCompras(39000), EMPRESA)));
    expect(texto).toContain('Conferência: diferença R$ 10,00');
    expect(texto).toContain('DIVERGÊNCIA: avise o suporte');
  });

  it('duas gerações → o mesmo SHA-256; outro "gerado em" → outro arquivo', async () => {
    const doc = await documentoDeCompras();
    const um = await writePdf(pdfInputOf(doc, EMPRESA));
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const dois = await writePdf(pdfInputOf(await documentoDeCompras(), EMPRESA));
    expect(sha256(dois)).toBe(sha256(um));
    const outro = await writePdf(pdfInputOf({ ...doc, generatedAt: '2026-12-21T15:00:01.000Z' }, EMPRESA));
    expect(sha256(outro)).not.toBe(sha256(um));
  });

  it('metadados fixos: datas = "gerado em", produtor DZ23, A4 paisagem', async () => {
    const bytes = await writePdf(pdfInputOf(await documentoDeCompras(), EMPRESA));
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { info } = await pdf.getMetadata() as { info: Record<string, unknown> };
    expect(info).toMatchObject({ Title: 'Relatório de compras', Producer: 'DZ23', Creator: 'DZ23' });
    expect([info.CreationDate, info.ModDate]).toEqual(['D:20261221150000Z', 'D:20261221150000Z']);
    const { sizes } = await trechos(bytes);
    expect(sizes[0]![0]).toBeCloseTo(841.89, 1);
    expect(sizes[0]![1]).toBeCloseTo(595.28, 1);
  });

  it('1.200 linhas → várias páginas, cabeçalho repetido em cada uma e nenhuma linha perdida', async () => {
    const doc = await documentoDeCompras();
    const modelo = doc.rows[0]!;
    doc.rows = Array.from({ length: 1200 }, (_, i) => ({ ...modelo, rotulo: `Fornecedor SINTETICO ${String(i + 1).padStart(4, '0')}` }));
    const bytes = await writePdf(pdfInputOf(doc, EMPRESA));
    const todas = await paginas(bytes);
    expect(todas.length).toBeGreaterThan(10);
    const comLinhas = todas.filter((pagina) => /SINTETICO \d{4}/u.test(pagina));
    expect(comLinhas.length).toBeGreaterThan(10);
    for (const pagina of comLinhas) {
      expect(pagina).toContain('Fornecedor, produto ou mês');
      expect(pagina).toContain('Entradas de mercadoria');
    }
    todas.forEach((pagina, i) => expect(pagina).toContain(`Página ${i + 1} de ${todas.length}`));
    const vistos = new Set([...todas.join(' ').matchAll(/SINTETICO (\d{4})/gu)].map((match) => match[1]));
    expect(vistos.size).toBe(1200);
    await confereDisposicao(bytes);
  });

  it('caractere fora do WinAnsi não quebra a geração', async () => {
    const doc = await documentoDeCompras();
    doc.rows[0]!.rotulo = 'Ação ✓ SINTETICO';
    expect(await textoDe(await writePdf(pdfInputOf(doc, EMPRESA)))).toContain('Ação ? SINTETICO');
  });
});

describe('F6-E2: DRE, tabelas largas e textos longos', () => {
  const MESES = Array.from({ length: 24 }, (_, i) => ({ key: `mes_${i}`, label: `${String((i % 12) + 1).padStart(2, '0')}/${2025 + Math.trunc(i / 12)}` }));
  const dre: ExportDocument & { totals: Record<string, number | null> } = {
    title: 'DRE gerencial', reportKey: 'dre_gerencial', period: { from: '2025-01-01', to: '2026-12-31' }, timeZone: 'America/Sao_Paulo',
    generatedAt: '2026-12-21T15:00:00.000Z', dataAsOf: '2026-12-21T14:59:59.000Z', partial: true, restricted: [],
    columns: [
      { key: 'rotulo', label: 'Linha da DRE gerencial', kind: 'texto' },
      ...MESES.map(({ key, label }) => ({ key, label, kind: 'centavos' as const })),
      { key: 'totalCents', label: 'Total do período', kind: 'centavos' }, { key: 'percentualReceitaBp', label: 'Sobre a receita bruta', kind: 'pontos_base' },
    ],
    rows: ['Receita bruta SINTETICO', '(-) Deduções SINTETICO', 'Resultado SINTETICO'].map((rotulo, linha) => ({
      rotulo, ...Object.fromEntries(MESES.map(({ key }, mes) => [key, -(123456700 + linha * 1000 + mes)])), totalCents: 987654321, percentualReceitaBp: 10000,
    })),
    totals: { dre_receita_bruta: 987654321, dre_resultado: null },
    reconciliation: [{ label: 'Entradas − saídas × razão financeiro', reportCents: 0, sourceCents: 0, differenceCents: 0, source: 'Razão SINTETICO' }],
    limitations: ['DRE gerencial, não contábil.'],
  };

  it('DRE: rodapé próprio em toda página, totais com o rótulo do catálogo e aviso de acesso parcial', async () => {
    const todas = await paginas(await writePdf(pdfInputOf(dre, EMPRESA)));
    for (const pagina of todas) expect(pagina).toContain('DRE gerencial — não é demonstração contábil');
    const texto = todas.join(' ');
    expect(texto).toContain('Parcial pelo seu acesso');
    expect(texto).toMatch(/[Rr]eceita bruta[^:]*: R\$ 9\.876\.543,21/u);
    expect(texto).toMatch(/[Rr]esultado[^:]*: —/u);
    expect(texto).not.toContain('dre_receita_bruta');
  });

  it('24 meses não cabem lado a lado: a tabela é dividida em partes e todo valor aparece inteiro', async () => {
    const bytes = await writePdf(pdfInputOf(dre, EMPRESA));
    const items = await confereDisposicao(bytes);
    const textos = new Set(items.map((item) => item.str));
    for (let linha = 0; linha < 3; linha += 1) {
      for (let mes = 0; mes < 24; mes += 1) {
        expect(textos).toContain(formatPdfCell({ key: 'v', label: 'v', kind: 'centavos' }, -(123456700 + linha * 1000 + mes), 1));
      }
    }
    expect(await textoDe(bytes)).toMatch(/Colunas: parte 1 de [2-9]/u);
  });

  it('texto longo quebra em linhas, inclusive palavra sem espaço e célula maior que a página, sem cortar nada', async () => {
    const palavra = `INICIO${'x'.repeat(400)}FIM`;
    const enorme = Array.from({ length: 3000 }, (_, i) => `p${String(i).padStart(4, '0')}`).join(' ');
    const bytes = await writePdf(basico({ rows: [{ nome: palavra, valor: 1 }, { nome: enorme, valor: 2 }, { nome: 'ultima SINTETICO', valor: 3 }] }));
    const items = await confereDisposicao(bytes);
    const corrido = items.map((item) => item.str).join('');
    expect(corrido).toContain(palavra);
    const texto = await textoDe(bytes);
    for (const i of [0, 1500, 2999]) expect(texto).toContain(`p${String(i).padStart(4, '0')}`);
    expect(new Set(texto.match(/p\d{4}/gu)).size).toBe(3000);
    expect(texto).toContain('ultima SINTETICO');
  });

  it('sem linhas → diz que não há registros; "gerado em" inválido → erro claro', async () => {
    expect(await textoDe(await writePdf(basico({ rows: [] })))).toContain('Nenhum registro no período');
    await expect(writePdf(basico({ generatedAt: 'ontem' }))).rejects.toMatchObject({ code: 'REPORT_EXPORT_META_INVALID' });
  });

  it('título: relatório da biblioteca ganha "Relatório de"; DRE, sigla e personalizado ficam como estão', () => {
    const titulo = (title: string, reportKey: string) => pdfInputOf({ ...dre, title, reportKey }).title;
    expect(titulo('Vendas por canal', 'vendas')).toBe('Relatório de vendas por canal');
    expect(titulo('DRE gerencial', 'dre_gerencial')).toBe('DRE gerencial');
    expect(titulo('CMV — custo das mercadorias vendidas', 'cmv')).toBe('CMV — custo das mercadorias vendidas');
    expect(titulo('Minha análise SINTETICO', 'personalizado')).toBe('Minha análise SINTETICO');
  });

  it('5.000 linhas (limite na hora) em menos de 5 s', async () => {
    const doc = await documentoDeCompras();
    const modelo = doc.rows[0]!;
    doc.rows = Array.from({ length: 5000 }, (_, i) => ({ ...modelo, rotulo: `Fornecedor SINTETICO ${i}` }));
    const inicio = performance.now();
    await writePdf(pdfInputOf(doc, EMPRESA));
    expect(performance.now() - inicio).toBeLessThan(5_000);
  });
});
