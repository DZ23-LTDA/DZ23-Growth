/**
 * F4 (tradutor, ONB-T10): sugestão do código de tributação nacional do ISSQN (cTribNac, 6 dígitos = item e subitem da
 * LC 116 + desdobro nacional; Anexo B da NFS-e Nacional) a partir do item da LC 116 do serviço. Compartilhado entre a
 * tela do cadastro e o servidor.
 *
 * Nunca adivinha: só sugere quando o de-para é INEQUÍVOCO (um único cTribNac vigente para aquele item da LC 116). Com mais
 * de um desdobro, devolve as opções e a pessoa escolhe; sem nenhum (ou item da LC 116 fora do formato), nada.
 */
export type CtribnacSuggestion = { kind: 'unico'; code: string } | { kind: 'escolher'; codes: string[] } | { kind: 'nenhum' };

/** `serviceCodeLc116` "01.07" ou "0107"; `options` = códigos cTribNac vigentes na data (a busca da tabela oficial). */
export function suggestCtribnac(serviceCodeLc116: string, options: ReadonlyArray<{ code: string }>): CtribnacSuggestion {
  const trimmed = typeof serviceCodeLc116 === 'string' ? serviceCodeLc116.trim() : '';
  const item = /^\d{2}\.\d{2}$/u.test(trimmed) ? trimmed.replace('.', '') : /^\d{4}$/u.test(trimmed) ? trimmed : null;
  if (item === null) return { kind: 'nenhum' };
  const codes = [...new Set(options.map((option) => option.code).filter((code) => /^\d{6}$/u.test(code) && code.startsWith(item)))].sort();
  if (codes.length === 0) return { kind: 'nenhum' };
  if (codes.length === 1) return { kind: 'unico', code: codes[0]! };
  return { kind: 'escolher', codes };
}
