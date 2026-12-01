import { normalizePersonDocument } from '../../shared/src/person-document.js';

/*
 * F2-B5: CPF e CNPJ SINTÉTICOS com dígito verificador válido, escolhidos pelo último dígito (o
 * simulador da Serasa decide a resposta pelo final do documento). Só para teste; nunca em dado de
 * demonstração.
 */
function search(kind: 'cpf' | 'cnpj', last: number, build: (seed: number) => string): string {
  if (!Number.isInteger(last) || last < 0 || last > 9) throw new Error('último dígito de 0 a 9');
  for (let seed = 1; seed < 100_000; seed += 1) {
    const candidate = build(seed);
    const document = normalizePersonDocument(candidate);
    if (document?.kind === kind && document.value.endsWith(String(last))) return document.value;
  }
  throw new Error(`nenhum ${kind} sintético termina em ${last}`);
}

/** 11 dígitos, sem máscara, com DV válido, terminando em `last`. */
export function cpfEndingWith(last: number): string {
  return search('cpf', last, (seed) => {
    const base = String(271_828_000 + seed).padStart(9, '0');
    for (let dv = 0; dv < 100; dv += 1) {
      const candidate = `${base}${String(dv).padStart(2, '0')}`;
      if (normalizePersonDocument(candidate)?.kind === 'cpf') return candidate;
    }
    return `${base}00`;
  });
}

/** 14 dígitos, sem máscara, com DV válido, terminando em `last`. */
export function cnpjEndingWith(last: number): string {
  return search('cnpj', last, (seed) => {
    const base = `${String(31_415_000 + seed).padStart(8, '0')}0001`;
    for (let dv = 0; dv < 100; dv += 1) {
      const candidate = `${base}${String(dv).padStart(2, '0')}`;
      if (normalizePersonDocument(candidate)?.kind === 'cnpj') return candidate;
    }
    return `${base}00`;
  });
}
