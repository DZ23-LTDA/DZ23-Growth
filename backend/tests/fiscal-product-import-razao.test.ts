import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseReceivedInvoiceProducts } from '../api/src/fiscal-focus/index.js';

/*
 * F5-C3 (R-F5-01, ADR-0007 P-06): a importação de produtos da NF-e recebida da F2-I2 leva o estoque ao RAZÃO. Aqui (sem
 * banco): o que o razão precisa de cada produto é lido do texto original pelo leitor de MÁQUINA (R-F5-07), nunca do número em
 * ponto flutuante; e o adaptador do Postgres não grava movimento nem saldo por conta própria. A prova no Postgres real
 * (empresa, unidade e depósito sobem juntos, repetição, conferência sem divergência, uma entrada por nota com a entrada por
 * XML) está em f5-entrada-por-xml.integration.test.ts.
 */
const source = (file: string) => readFileSync(fileURLToPath(new URL(`../api/src/fiscal-focus/${file}`, import.meta.url)), 'utf8');

describe('F5-C3: importação F2-I2 pelo razão — leitura da nota', () => {
  it('quantidade em milésimos e valor total da linha em centavos (somados por código), sem ponto flutuante', () => {
    const [product] = parseReceivedInvoiceProducts({ nfeProc: { NFe: { infNFe: { det: [
      { nItem: '3', prod: { cProd: 'SKU-1', xProd: 'Produto SINTETICO', qCom: '0.1000', vUnCom: '10.00', vProd: '1.00' } },
      { nItem: '7', prod: { cProd: 'sku-1', xProd: 'Produto SINTETICO', qCom: '0.2000', vUnCom: '10.00', vProd: '2.00' } },
    ] } } } });
    // 0,1 + 0,2 em ponto flutuante dá 0,30000000000000004; em milésimos dá 300, exato.
    expect(product).toMatchObject({ sku: 'SKU-1', itemNumber: 3, stock: { qtyMilli: 300, lineTotalCents: 300, itemNumber: 3, lot: null, lotConflict: false } });
  });

  it('formato da Focus (lista plana) e números do JSON; vírgula, 4ª casa e valor ausente ficam null (sem adivinhar)', () => {
    expect(parseReceivedInvoiceProducts({ items: [{ codigo_produto: 'A', descricao: 'A SINTETICO', quantidade_comercial: 2, valor_unitario_comercial: 10, valor_bruto: 20 }] })[0]?.stock)
      .toEqual({ qtyMilli: 2_000, lineTotalCents: 2000, costCents: 2000, itemNumber: 1, lot: null, lotConflict: false });
    const [comma] = parseReceivedInvoiceProducts({ items: [{ codigo_produto: 'B', descricao: 'B SINTETICO', quantidade_comercial: '1,5', valor_unitario_comercial: '1.00' }] });
    expect(comma?.stock).toMatchObject({ qtyMilli: null, lineTotalCents: null, costCents: null });
    const [precise] = parseReceivedInvoiceProducts({ items: [{ codigo_produto: 'C', descricao: 'C SINTETICO', quantidade_comercial: '1.2345', valor_unitario_comercial: '1.00', valor_bruto: '1.234' }] });
    expect(precise?.stock).toMatchObject({ qtyMilli: null, lineTotalCents: null, costCents: null });
  });

  it('lote do rastro: um lote vira o lote da entrada; dois lotes para o mesmo código ficam marcados (a importação pede a entrada por XML)', () => {
    const [one] = parseReceivedInvoiceProducts({ det: [{ nItem: '1', prod: { cProd: 'L', xProd: 'Leite SINTETICO', qCom: '2', vUnCom: '1', vProd: '2.00',
      rastro: { nLote: 'L-01', qLote: '2', dFab: '2027-01-01', dVal: '2027-06-30' } } }] });
    expect(one?.stock).toMatchObject({ lot: { code: 'L-01', expiresOn: '2027-06-30', manufacturedOn: '2027-01-01' }, lotConflict: false });
    const [two] = parseReceivedInvoiceProducts({ det: [{ nItem: '1', prod: { cProd: 'L', xProd: 'Leite SINTETICO', qCom: '2', vUnCom: '1', vProd: '2.00',
      rastro: [{ nLote: 'L-01', qLote: '1' }, { nLote: 'L-02', qLote: '1' }] } }] });
    expect(two?.stock).toMatchObject({ lot: null, lotConflict: true });
  });
});

describe('F5-C3: importação F2-I2 pelo razão — o adaptador do Postgres', () => {
  it('não grava movimento nem saldo por SQL próprio: entra pelo StockLedgerPort.post, com origem nota_importada e chave fiscal-import:<chave>:<nItem>', () => {
    const repository = source('drizzle-fiscal-product-import.repository.ts');
    expect(repository).not.toMatch(/(INSERT\s+INTO|UPDATE)\s+(?:public\.)?(inventory_stock_movements|inventory_item_stock|inventory_stock_balances|inventory_location_balances)\b/iu);
    expect(repository).toContain('this.stock.ledger.post(tx, scope, actorId, requests)');
    expect(repository).toContain("origin: { kind: 'nota_importada', id: importId, lineId: String(stock.itemNumber) }");
    expect(repository).toContain('effectKey: `fiscal-import:${accessKey}:${stock.itemNumber}`');
    expect(repository).toContain('resolveDefaultSalesLocation(tx, scope, actorId, record.businessUnitId ?? null)');
    // T1 (o registro da importação) e a entrada da nota ANTES do post.
    // FIX-F5-O4 (B6): cada marca tem de EXISTIR (indexOf −1 passaria no "menor que").
    expect(repository.indexOf('async save(')).toBeGreaterThanOrEqual(0);
    expect(repository.indexOf('isDuplicate(')).toBeGreaterThan(repository.indexOf('async save('));
    const save = repository.slice(repository.indexOf('async save('), repository.indexOf('isDuplicate('));
    const marks = ['tx.insert(fiscalReceivedProductImports)', "kind: 'importacao_produtos'", 'ledger.post('].map((mark) => save.indexOf(mark));
    for (const mark of marks) expect(mark).toBeGreaterThanOrEqual(0);
    expect(marks[0]).toBeLessThan(marks[1]!);
    expect(marks[1]).toBeLessThan(marks[2]!);
    // Leitura cedo fora da transação (sem transação aninhada) e o mesmo `tx` no razão.
    expect(repository).toContain('withTenantScope(');
    expect(repository).not.toMatch(/withTenantScope\([^)]*\)[^;]*withTenantScope\(/u);
  });
});
