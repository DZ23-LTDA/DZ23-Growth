# Frontend Auth SDK DZ23

Este pacote compartilhado fornece os contratos REST oficiais de Auth para clientes TypeScript (a aplicação web responsiva/PWA). Ele nao conecta Billing/Stripe.

## Localizacao

```text
packages/api-client/
```

Exports:

```ts
import {
  AuthApiClient,
  AuthApiClientError,
  type ApiEnvelope,
  type LoginRequest,
  type LoginResponse,
  type RefreshRequest,
  type RefreshResponse,
  type LogoutRequest,
  type MeResponse,
  type SessionListResponse,
  type DeviceSession,
} from '@dz23/api-client';
```

## AuthApiClient

Metodos:

- `login(input)`
- `refresh(input)`
- `logout(input)`
- `me()`
- `listSessions()`
- `revokeSession(sessionId)`
- `renameSession(sessionId, input)`

Todos retornam `ApiEnvelope<T>` quando `success=true`. Quando a API retorna `success=false`, o client lança `AuthApiClientError` contendo apenas:

- `code`
- `message`
- `requestId`
- `details`

Tokens, refresh tokens, headers e secrets nunca entram no erro.

## Exemplo Seguro

```ts
const client = new AuthApiClient({
  baseUrl: 'https://api.dz23.com.br',
  accessToken: () => authStore.accessToken,
});

const response = await client.me();

if (response.success) {
  console.log(response.data.user.name);
}
```

## Schemas

O SDK usa Zod para validar envelopes em runtime:

- `loginEnvelopeSchema`
- `refreshEnvelopeSchema`
- `logoutEnvelopeSchema`
- `meEnvelopeSchema`
- `sessionListEnvelopeSchema`
- `renameSessionEnvelopeSchema`
- `revokeSessionEnvelopeSchema`

## Compatibilidade Com api.ts Do Frontend

O client aceita:

- `baseUrl`
- `fetch` customizado para wrappers existentes
- `accessToken` como string ou function provider

Isso permite encaixar em um `api.ts` existente sem mudar o frontend neste bloco.

## Seguranca

- nao logar `Authorization`
- nao logar access token
- nao logar refresh token
- nao armazenar refresh token em query string
- erro seguro deve usar `error.code`, `error.message`, `requestId`
- `requestId` deve ser apresentado para suporte/debug quando aplicavel

## Testes

Cobertura criada para:

- parse login success
- parse refresh success
- parse `/me`
- parse error envelope
- propagacao de `requestId`
- token ausente em erro
- parse de lista de sessoes
- revoke/rename session contracts
