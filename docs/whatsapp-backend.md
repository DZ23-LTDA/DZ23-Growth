# WhatsApp Multi-Provedor — Contratos de Backend

Este documento lista as rotas que o backend deve expor para o frontend
DZ23 operar tanto com **Evolution API** quanto com **WhatsApp Cloud API
(Meta)**. Mensagens e webhooks devem passar pelo backend oficial; o
frontend nao deve persistir token nem simular envio real no navegador.

## Provedores suportados

- `evolution` — QR Code (WhatsApp Web). Sem templates HSM. Mensagens livres.
- `meta_cloud` — WhatsApp Business Platform oficial. Templates HSM
  aprovados, janela de 24h, status de entrega padronizado.

## Rotas obrigatórias

### Conexões

- `POST /api/whatsapp/connections` — cria conexão (payload inclui
  `provider`, credenciais específicas). Retorna `WhatsAppConnection`.
- `GET /api/whatsapp/connections` — lista conexões do tenant.
- `DELETE /api/whatsapp/connections/:id` — remove conexão.

### Envio

- `POST /api/whatsapp/send` — envio livre (Evolution ou Meta dentro da
  janela de 24h). Payload: `{ connectionId, to, body, type }`.
- `POST /api/whatsapp/send-template` — envio via template aprovado.
  Payload: `{ connectionId, to, templateName, language, variables }`.

### Templates

- `GET /api/whatsapp/templates?connectionId=...` — lista templates.
- `POST /api/whatsapp/templates` — submete novo template para aprovação
  na Meta.

### Webhooks

- `GET /api/webhooks/whatsapp/meta` — verificação inicial da Meta
  (echo do `hub.challenge`).
- `POST /api/webhooks/whatsapp/meta` — recebimento de mensagens e
  status (`sent`, `delivered`, `read`, `failed`).
- `POST /api/webhooks/whatsapp/evolution` — recebimento de eventos da
  Evolution API.

Todos os webhooks devem gravar no **mesmo formato interno** de
conversa/mensagem (`WhatsAppMessage`), independentemente do provedor.

## Regras da Meta Cloud API

- **Janela de 24h**: após a última mensagem do cliente, é possível
  enviar mensagens livres por 24h. Fora disso, apenas templates
  aprovados são permitidos.
- **Status**: `queued → sent → delivered → read`, ou `failed`.
- **Credenciais**: `access_token`, `phone_number_id`, `waba_id`,
  `verify_token` **NUNCA** devem ser persistidos em localStorage. O
  frontend apenas coleta e envia ao backend, que os armazena em
  vault/HSM.

## Fronteira atual

- Webhooks Meta foram movidos para o backend oficial e devem validar
  assinatura/segredo antes de qualquer pipeline.
- Envio outbound precisa usar contratos backend ou provider configurado.
  A UI nao deve prometer entrega real a partir de acao local.
- Templates devem ser sincronizados por backend/provider; itens locais
  servem apenas como configuracao ou rascunho operacional.
- A store `whatsappProvidersStore` remove tokens antes de persistir.
