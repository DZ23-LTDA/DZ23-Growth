/**
 * R-SEG-19: os caminhos que apagam conversa, arquivo de conversa ou memória da Sofia. A matriz (seg13-processo-matriz) percorre todos com
 * processo aberto; o vigia (seg13-exclusao-confere-processo) cobra que toda exclusão do servidor esteja num deles ou tenha motivo escrito.
 */
export const ERASE_PATHS = [
  'titular-dono', 'titular-ligada', 'cliente-dono', 'cliente-ligada', 'conversa-caixa', 'conversa-registro', 'api-excluir-conversa', 'api-editar-conversa',
  'api-excluir-arquivo', 'memoria-item', 'memoria-modulo', 'memoria-empresa', 'memoria-inquilino', 'rotina-esquecer', 'rotina-titular', 'duvida-apagar',
] as const;

export type ErasePath = typeof ERASE_PATHS[number];
