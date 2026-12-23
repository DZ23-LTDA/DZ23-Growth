import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F7-B3: servidor OAuth. Nenhuma destas rotas aceita token de aplicativo (a lista das que aceitam é `DELEGATED_ROUTES`, em
 * `plugins/delegated-auth.ts`). As da tela exigem sessão de pessoa (`authKind = 'sessao'`) antes do corpo.
 */
const CLIENTS = 'F7-B3 (R-F7-18): só dono ou administrador da empresa, e com configurações: editar, conferidos antes do corpo.';

export const oauthServerRouteAccess: RouteAccessFragment = {
  name: 'f7-oauth',
  routes: {
    'GET /.well-known/oauth-authorization-server': reason('public', 'RFC 8414: endereços e capacidades do servidor, texto fixo.'),
    'GET /.well-known/oauth-protected-resource': reason('public', 'RFC 9728: responde pelo MCP, texto fixo.'),
    'GET /.well-known/oauth-protected-resource/mcp': reason('public', 'RFC 9728: recurso MCP, texto fixo.'),
    'GET /.well-known/oauth-protected-resource/api/v1': reason('public', 'RFC 9728: recurso da API, texto fixo.'),
    'GET /oauth/authorize': reason('public', 'Só leva à tela /autorizar do DZ23, com os parâmetros conhecidos; não lê o banco nem chama fora.'),
    'POST /oauth/token': reason('public', 'O aplicativo prova quem é: código de 60 s e uso único com PKCE, ou renovação de uso único, e o segredo se tiver. 120 por minuto por endereço.'),
    'POST /oauth/revoke': reason('public', 'Quem tem o token pode derrubá-lo; token desconhecido também responde 200.'),
    'GET /api/oauth/consent': reason('self', 'A própria pessoa vê o pedido, na empresa da sessão, com as permissões que ela mesma tem.'),
    'POST /api/oauth/consent': reason('self', 'A própria pessoa decide: sessão de até 15 min, mesma origem e formulário da própria tela; nunca dá mais do que ela tem.'),
    'GET /api/oauth/grants': reason('self', 'Os aplicativos da própria pessoa; os da empresa só para dono ou administrador que edita as configurações.'),
    'DELETE /api/oauth/grants/:id': reason('self', 'A própria pessoa desconecta o seu; dono e administrador, qualquer um da empresa. Outro caso → 404.'),
    'GET /api/oauth/clients': reason('role', CLIENTS),
    'POST /api/oauth/clients': reason('role', CLIENTS),
    'DELETE /api/oauth/clients/:id': reason('role', CLIENTS),
  },
};
