// F0-D9b (A26): o que conta como aviso na saída do vitest do front. Fica separado do executor
// (scripts/vitest-sem-avisos.mjs) para o detector ser testado sozinho (vitest-sem-avisos.test.mjs).
//
// Conta como aviso:
// - aviso do React/biblioteca ("Warning: ...", "not wrapped in act(...)");
// - aviso de processo do Node ("ExperimentalWarning", "DeprecationWarning", "(node:123) ...") e o
//   do localStorage experimental ("--localstorage-file");
// - qualquer saída de console.error/console.warn de teste: o reporter padrão do vitest imprime o
//   bloco com o cabeçalho "stderr | arquivo > teste". Teste que precisa provocar um erro de console
//   deve silenciá-lo com vi.spyOn(console, 'error').mockImplementation(...) e conferir a chamada.
export const PADROES_AVISO = [
  { id: 'react-warning', regex: /\bWarning:/u },
  { id: 'act', regex: /not wrapped in act\(/u },
  { id: 'node-warning', regex: /\b(Experimental|Deprecation|MaxListenersExceeded)Warning\b|^\(node:\d+\)/u },
  { id: 'localstorage', regex: /--localstorage-file/u },
  { id: 'stderr-de-teste', regex: /^\s*stderr \| /u },
];

const ANSI = /\u001b\[[0-9;]*m/gu;

export function encontrarAvisos(saida) {
  const achados = [];
  for (const linhaBruta of String(saida).split(/\r?\n/u)) {
    const linha = linhaBruta.replace(ANSI, '');
    const padrao = PADROES_AVISO.find(({ regex }) => regex.test(linha));
    if (padrao) achados.push({ id: padrao.id, linha: linha.trim() });
  }
  return achados;
}
