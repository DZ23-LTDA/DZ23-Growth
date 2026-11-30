# Evidência operacional das integrações

Data: 2026-07-26  
Branch: `campanha/onda-3`

## Regra de conclusão

Uma integração operacional precisa ter validação server-side, segredo cifrado,
escopo tenant/company, consumidor real e teste do contrato. Salvar uma chave ou
exibir um card não é considerado integração funcionando. Provedores sem esse
ciclo continuam no catálogo como indisponíveis e não coletam credenciais.

## Ciclos conectados ao produto

| Capacidade | Provedores | Consumidor real |
|---|---|---|
| Canais | Meta WhatsApp, Telegram | gateway multicanal da Sofia e webhooks assinados |
| Voz | ElevenLabs, OpenAI Speech | transcrição e síntese tenant-aware da Sofia |
| IA | Anthropic, Gemini, Groq, Ollama | factory de modelos tenant-aware da Sofia |
| Comunicação | Twilio, Resend, SMTP | envio SMS/e-mail auditado pelo backend |
| Negócios | Slack, Notion, HubSpot, Pipedrive | operações server-side e painéis próprios |
| Comércio | Shopify, WooCommerce | consultas e sincronização server-side |
| Pagamentos | Mercado Pago, Asaas | clientes, cobranças, webhooks e conciliação |
| Automação | n8n | workflows e execuções pelo backend |
| Fiscal | Focus NFe, NFE.io | emissão/consulta/cancelamento e consulta de NFS-e |
| Rastreamento | Traccar | adapter do módulo nativo DZ23 Trace |

## Fiscal e Trace

- Focus NFe: `backend/api/src/fiscal-focus/fiscal-focus.service.ts` resolve a
  credencial no escopo e implementa emissão, consulta e cancelamento idempotentes.
- NFS-e: `backend/api/src/plugins/public-fiscal-focus.ts` valida o contrato
  municipal no servidor; `src/components/fiscal/NfseIssueCard.tsx` coleta os
  dados sem inventar valores.
- Trace: `backend/api/src/tracking/` contém o domínio provider-neutral; Traccar é
  o adapter, não a interface do produto.
- Instalação: `workspace-module-access.service.ts` verifica o registro persistido
  da empresa em todas as rotas fiscais e de rastreamento.

## Verificação local

- 28 arquivos de integração backend: `253/253` testes aprovados.
- Focus/ElevenLabs: URL, método, autenticação e sanitização cobertos pelo
  registry e pelos consumers.
- Fiscal/Trace: instalação A/B, payload NFS-e server-side, isolamento,
  idempotência, webhook e adapters cobertos.
- Typecheck, lint e builds frontend/backend aprovados antes desta evidência.
- DoD integral repetido: frontend `294/294` duas vezes e backend `1418/1418`
  duas vezes, sempre com exit 0.

## Limite externo honesto

O código e os contratos locais estão prontos, mas não existe prova externa sem
uma conta real do respectivo provedor. Traccar ainda depende da credencial e do
dispositivo de teste descritos em `PENDENCIAS-PRADO.md` (`D1-01`). Operações
fiscais reais dependem de CNPJ credenciado, ambiente Focus e dados tributários
corretos; nenhuma nota real foi emitida por esta campanha e nenhum comando
físico foi despachado.
