/**
 * F4-G2: `manifesto.csv` do pacote de exportação. Cabeçalho fixo `chave,tipo,situacao,valor,sha256,arquivo`, linhas separadas
 * por CRLF (RFC 4180), UTF-8, valor em reais com ponto decimal. Campo com vírgula, aspas ou quebra vai entre aspas; campo que
 * começa com `= + - @` ou controle ganha um apóstrofo antes (nada vira fórmula no Excel do contador).
 */
export interface ManifestRow {
  key: string | null;
  kind: string;
  status: string;
  valueCents: number | null;
  sha256: string;
  file: string;
}

export const MANIFEST_HEADER = ['chave', 'tipo', 'situacao', 'valor', 'sha256', 'arquivo'] as const;

export function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  return /[",\r\n]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}

export function centsToDecimal(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function manifestCsv(rows: readonly ManifestRow[]): string {
  const lines = [MANIFEST_HEADER.join(',')];
  for (const row of rows) {
    // O valor é número gerado aqui (pode ser negativo); só texto livre passa pelo apóstrofo.
    const value = row.valueCents === null ? '' : centsToDecimal(row.valueCents);
    lines.push([csvField(row.key ?? ''), csvField(row.kind), csvField(row.status), value, csvField(row.sha256), csvField(row.file)].join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
