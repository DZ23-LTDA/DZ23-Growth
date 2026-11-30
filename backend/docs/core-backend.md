# DZ23 Core Backend

## Objetivo

O core backend define a base operacional da API DZ23 sem implementar regra de negocio, CRUD, login, tenants, storage, filas ou eventos. Ele existe para padronizar configuracao, logging, seguranca, respostas, erros e lifecycle da aplicacao.

## Arquitetura

Estrutura principal:

- `api/src/config`: validacao de ambiente e `ConfigService`.
- `api/src/core`: primitives compartilhadas de logger, respostas e erros.
- `api/src/plugins`: plugins Fastify de configuracao, logger, Swagger, seguranca, request-id e error-handler.
- `api/src/routes`: rotas de sistema e health checks.
- `api/src/modules`: placeholders dos dominios futuros.
- `api/src/schemas`, `services`, `repositories`, `workers`, `shared`, `utils`, `types`: camadas definitivas reservadas para os proximos blocos.

## Config

Todas as variaveis obrigatorias sao validadas com Zod antes da API subir. Se uma obrigatoria estiver ausente ou invalida, o processo falha no startup. O resto da aplicacao acessa configuracao exclusivamente por `ConfigService`.

Variaveis obrigatorias principais:

- `DATABASE_URL`
- `JWT_SECRET`
- `REDIS_URL`
- `MINIO_ENDPOINT`
- `MINIO_ACCESS_KEY`
- `MINIO_SECRET_KEY`
- `QDRANT_URL`
- `EVOLUTION_URL` (canônico no runtime; `EVOLUTION_API_URL` é aceito como alias operacional quando `EVOLUTION_URL` estiver ausente)
- `PORT`
- `NODE_ENV`
- `LOG_LEVEL`

## Request

Toda request recebe `requestId`. Se o cliente enviar `X-Request-ID`, ele e reaproveitado. Caso contrario, a API gera um UUID. O valor e propagado nos logs e na resposta por `X-Request-ID`.

## Response

Respostas de sucesso seguem o envelope:

```json
{
  "success": true,
  "data": {},
  "requestId": "...",
  "timestamp": "..."
}
```

Erros seguem o envelope:

```json
{
  "success": false,
  "code": "...",
  "message": "...",
  "requestId": "...",
  "timestamp": "...",
  "details": {}
}
```

## Error Handling

O error handler global normaliza:

- `ZodError`
- erros de validacao Fastify
- erros JWT
- erros Fastify
- 404
- 405
- 500
- `unhandledRejection`

## Logging

O logger oficial usa Pino via Fastify, com redaction para headers e campos sensiveis. Existem helpers para child logger, startup logger e shutdown logger. O logger de request registra inicio, conclusao e falha por request.

## Security

Middlewares ativos:

- Helmet
- CORS
- Rate Limit
- Compression
- JWT plugin registrado sem autenticar rotas ainda
- Remocao de headers desnecessarios

## Health Checks

Endpoints disponiveis:

- `GET /api/health`
- `GET /api/live`
- `GET /api/ready`
- `GET /api/version`

Eles retornam status, uptime, version, build, environment, timestamp e requestId, sem consultar banco, Redis ou servicos externos neste bloco.

## Graceful Shutdown

O processo trata `SIGINT`, `SIGTERM` e `unhandledRejection`. No shutdown atual, fecha o Fastify. Drizzle e Redis ainda nao possuem conexoes reais neste bloco, mas o fluxo ja esta preparado para receber esses fechamentos quando os clients forem introduzidos.
