/**
 * F7-FIX-SEG-K3 (SEG-K3-3): as rotas que PROVARAM usar a chave de repetição, e em que campo do corpo ou cabeçalho ela vai.
 *
 * O despacho só roda ação cuja rota está aqui, com o mesmo campo da ficha. Dizer na ficha não basta: se a rota ignorar a chave, a repetição faz
 * tudo de novo. Para entrar na lista, a rota ganha um caso em `f7-despacho-interno.integration.test.ts`, que a chama duas vezes com a mesma
 * chave no Postgres e confere que ficou um registro só; rota sem caso derruba o teste.
 */
export const KEYED_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  'POST /api/parties': 'idempotencyKey',
});
