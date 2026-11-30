# Sofia Native Readiness - Cycle 11

> Documento histórico; o produto atual não inclui n8n, OpenAI nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).
>
> **F0-B8:** na v1 a Sofia **não tem visão nem voz** e não lê documentos por IA. As linhas
> "Áudio", "Imagem" e "PDF/documento" abaixo descrevem um contrato antigo (com OpenAI) e **não** são
> pendência nem promessa da v1.

Data: 2026-07-15

Escopo: auditoria documental do contrato Sofia Enterprise nativo sem n8n como
dependencia critica. Nao altera Billing, Auth, frontend, env real ou secrets.

## Decisao operacional

Sofia Native e o caminho critico para Meta WhatsApp e Evolution. n8n permanece
opcional/fallback de automacao, nao pre-requisito para responder o cliente.
No pipeline legado Meta WhatsApp, Sofia nativa deve ser tentada antes do n8n;
n8n so pode ser usado como fallback opcional quando o outbound nativo estiver
indisponivel ou falhar de forma controlada. Skips terminais da Sofia, como
duplicata, nao devem cair no n8n.
Ollama e o provider padrao sem custo quando `OLLAMA_URL` e um modelo via
`OLLAMA_MODEL` ou `SOFIA_LLM_MODEL` estao configurados e saudaveis. Providers
pagos continuam como fallback/override configuravel; fallback automatico para
premium so ocorre em `SOFIA_LLM_PROVIDER=auto`.

O commit de API `039a92c` foi registrado como saudavel no tracker, mas a prova
de cliente real da Sofia ainda nao deve ser declarada 100% fechada enquanto
Meta/Evolution nao tiverem mensagem externa fresca com inbound, resposta da
Sofia, outbound provider e inbox validados no mesmo `provider-message-id`.

Atualizacao desta passada: Meta e Evolution continuam convergindo no mesmo
`SofiaChannelGateway` e no mesmo `SofiaEnterpriseService`; Evolution agora tem
cobertura de teste garantindo que audio com URL de midia chega ao cerebro
compartilhado com `media.url`, `mimeType` e `voice` preservados para o fetcher
HTTP/STT nativo.

Validacao adicional desta rodada: inbound texto Meta/Evolution foi exercitado
por testes do gateway/smoke sem chamadas ao n8n, e o contrato de status runtime
cobre Evolution `connection.state=open`, `connected=true`,
`inboundCanReplyWithoutN8n=true` quando ha rota company-scoped ativa.

## Estado por capacidade

| Capacidade | Estado atual | Evidencia/onde validar | Blocker restante | Acao minima para fechar | Risco se publicar agora |
| --- | --- | --- | --- | --- | --- |
| Texto -> texto | Implementado, pendente de prova real fresca | `backend/api/src/ai/sofia/enterprise/sofia-enterprise.service.ts`; `backend/tests/sofia-enterprise.test.ts`; `backend/tests/sofia-whatsapp-smoke.test.ts`; tracker registra pipeline nativo e bug de saudacao corrigido/testado | Mensagem real externa Meta/Evolution ainda precisa provar resposta fim a fim no runtime atual | Enviar mensagem externa individual e rodar `npm run sofia:whatsapp:smoke -- --provider <provider> --channel-key <channel-key> --message-id <provider-message-id> --since-minutes 120` | Cliente pode ficar sem resposta automatica se provider/webhook/sessao estiver fora do ar |
| LLM/Ollama | Implementado e registrado como saudavel; modelo sem hardcode operacional | `backend/api/src/ai/sofia/enterprise/sofia-llm.provider.ts`; `backend/tests/sofia-llm-provider-routing.test.ts`; `backend/scripts/infra-diagnostics.ts`; tracker registra Ollama live no modelo definido por env | Produção precisa manter `OLLAMA_URL` e `OLLAMA_MODEL` ou `SOFIA_LLM_MODEL`; qualidade/latencia devem ser monitoradas | Manter `infra:diagnostics` verde, incluindo `/api/tags`, modelo encontrado e chat OK sem payload bruto | Respostas podem degradar se o modelo local saturar CPU/RAM; com provider explicito `ollama` nao ha fallback premium |
| Routing tenant/company | Implementado | `channel_routing`, `resolvedRoute`, `tenantId`, `companyId`, `qdrantCollection`; testes public/meta/evolution; `tests/whatsapp-runtime-status.test.ts` cobre Evolution `open` company-scoped como apto | Prova real ainda precisa confirmar a rota no runtime com mensagem externa fresca | Validar `connectionState=open`, rota ativa/company-scoped e smoke por message id | Mensagem chega sem rota ou em rota errada se provider/channel_key divergir |
| Memory/RAG | Implementado em contrato, pendente de smoke produtivo de RAG | `backend/api/src/ai/sofia/memory/sofia-memory.engine.ts`; `backend/api/src/ai/memory/qdrant/*`; `backend/tests/sofia-memory-engine.test.ts`; `backend/tests/ai-memory.test.ts` | Prova fresca de busca/remember com collection real, tenant/company corretos e conteudo esperado | Rodar smoke de pergunta que exija memoria/RAG e validar log sem payload sensivel | Sofia responde sem contexto empresarial completo se Qdrant/embedding/memoria estiver desconectado |
| Audit/log | Implementado | `sofia_conversation_log` via service; `recordOutbound`; `recordDeliveryFailure`; `backend/tests/sofia-whatsapp-smoke.test.ts`; testes Sofia/WhatsApp | Precisa evidenciar o fluxo fresco com hashes/ids, sem imprimir payload sensivel | Validar inbound `received`, outbound `answered`, eventuais `delivery_failed` e inbox pelo message id | Incidente pode ficar dificil de reconstruir se a prova fresca nao for registrada |
| Handoff/manual review | Implementado | Razoes no service: `requested_human`, `unsupported_media`, `sensitive_intent`, `auto_reply_disabled`, `license_denied`; baixa confianca textual pede esclarecimento e nao encerra a conversa | Provar em trafego real que saudacao, pergunta desconhecida e uso comum de "pessoa" recebem resposta, enquanto pedido explicito por humano gera fila | Enviar casos controlados e validar `answered` versus queue pelo message id | Runtime defasado ainda pode reproduzir o comportamento antigo ate o deploy ser confirmado |
| Outbound WhatsApp Meta | Implementado em contrato, pendente de prova real fresca | `MetaWhatsAppChannelAdapter`; `MetaWhatsAppClient`; `backend/tests/meta-whatsapp-webhook.test.ts`; `backend/tests/whatsapp-outbound.test.ts`; `backend/tests/sofia-whatsapp-smoke.test.ts` | Mensagem externa Meta atual com assinatura/provider id e entrega outbound | Rodar smoke Meta com `--provider meta_whatsapp --channel-key <meta-phone-number-id> --message-id <provider-message-id>` | Usuario final pode nao receber resposta se token/phone/webhook/assinatura estiverem incorretos |
| Outbound WhatsApp Evolution | Implementado para texto e audio URL, pendente de sessao aberta e prova real | `EvolutionWhatsAppChannelAdapter`; `handleEvolutionWebhook`; `backend/tests/public-sofia-channels.test.ts`; `backend/tests/sofia-channel-gateway.test.ts`; `backend/tests/sofia-whatsapp-smoke.test.ts`; teste do gateway preserva `media.url` de audio Evolution ate o cerebro compartilhado | Sessao Evolution `dz23-default` precisa estar `open`; audio outbound exige URL assinada acessivel pelo provider | Parear/reabrir instancia, enviar mensagem externa e rodar smoke por message id | Evolution aceita rota mas nao entrega/recebe enquanto a sessao estiver fechada ou se a URL de audio nao for acessivel externamente |
| Audio -> audio | **Fora da v1 (sem voz; F0-B8).** Histórico: contrato implementado em cadeia STT + LLM + TTS + outbound audio; falta smoke real | Mesmos arquivos multimodais, `SofiaChannelGateway`, `S3StorageAdapter`; `backend/tests/sofia-enterprise.test.ts`; `backend/tests/sofia-channel-gateway.test.ts`; `backend/tests/storage-adapter.test.ts` | Falta smoke real completo com audio inbound e audio outbound por provider | Rodar teste real por provider com media id e validar logs sem payload sensivel | Experiencia de voz nao pode ser prometida para cliente final ate provar media fetch, TTS, URL publica e delivery |
| Imagem | **Fora da v1 (sem visão; F0-B8).** Histórico: parcial/contrato implementado; nao go-live provado | `OpenAiVisionProvider`; `MetaWhatsAppMediaFetcher`; `backend/tests/sofia-multimodal.test.ts` | Prova real de imagem por canal e provider de visao configurado | Enviar imagem real, validar fetch/storage/descricao/resposta | Imagens podem virar descricao generica ou handoff se provider indisponivel |
| PDF/documento | **Fora da v1 (sem leitura de documento por IA; F0-B8).** Histórico: parcial/contrato implementado; nao go-live provado | `OpenAiDocumentProvider`; extracao local limitada para texto/PDF; `SofiaStorageMediaStore`; `backend/tests/sofia-multimodal.test.ts` | Prova real com PDF/doc pelo canal; limites de extracao e provider document configurados | Enviar documento real, validar armazenamento, resumo e resposta | Documentos complexos podem ter resumo incompleto ou fallback |
| MinIO/media storage | Implementado em contrato, pendente de prova real com media produtiva | `SofiaStorageMediaStore`; `S3StorageAdapter`; testes multimodais armazenam inbound/outbound e storage assina downloads com endpoint publico | Validar bucket/assinatura/TTL no runtime real sem expor URL sensivel em logs publicos; `MINIO_ENDPOINT` precisa ser acessivel por Meta/Evolution | Rodar smoke multimodal e checar apenas metadados: objectKey, mimeType, status | Midia pode nao ser persistida/recuperada para auditoria ou resposta de voz; provider nao baixa audio se receber URL interna |

## Blockers para Sofia real

1. Evolution `dz23-default` precisa estar `open` no runtime atual antes de
   declarar Evolution pronto para cliente final. Entradas antigas do tracker
   mostram estados melhores, mas a entrada mais recente registra `close`.
2. Meta WhatsApp precisa de mensagem externa fresca, assinada, roteada para
   Sofia Native e comprovada por `provider-message-id`.
3. Evolution precisa de mensagem externa fresca com route OK, inbound
   `received`, outbound Sofia `answered`, inbox atualizado e sem
   `delivery_failed` bloqueante para o mesmo message id.
4. Saudacao curta real, como `Oi Sofia`, deve provar que o fix de manual review
   esta efetivo no deploy que atende producao.
5. *(F0-B8: fora da v1)* Multimodal ainda nao e promessa de go-live amplo: audio, imagem e documento
   tem contrato e testes, mas precisam de smokes reais por provider/canal.
6. Audio outbound exige `MINIO_ENDPOINT` publico/acessivel pelo provider para
   URLs assinadas; `MINIO_INTERNAL_ENDPOINT` deve continuar restrito as
   operacoes internas do backend.
7. Painel inbox precisa ser confirmado no smoke real pelo mesmo message id:
   `workspace_records` deve conter thread tenant/company correta com mensagem
   inbound e outbound, sem duplicidade e sem payload sensivel em log.

## Latencia e gargalos WhatsApp

O caminho Meta/Evolution confirma recebimento do webhook antes de concluir a
resposta da Sofia, porque o processamento nativo roda em dispatch assincrono.
Se o cliente percebe demora ou ausencia de resposta, a causa mais provavel nao
e o HTTP inicial do webhook, mas uma destas etapas depois do aceite:

- rota ausente/inativa ou sem `companyId`, impedindo resposta/inbox prontos;
- Evolution fora de `connectionState=open` no momento da entrega;
- fila nativa ocupada por LLM/Ollama, STT/TTS local ou download/upload de midia;
- timeout/falha no outbound provider Meta/Evolution;
- audio outbound com URL assinada inacessivel pelo provider;
- mensagem duplicada ainda dentro da janela local de dedupe.

Instrumentacao local:

- Evolution async dispatch registra `SOFIA_ASYNC_CHANNEL_DISPATCH_COMPLETED`
  com `provider`, `channelKey` mascarado, `messageCount`, `status`,
  `dispatchedMessages`, `reasonCode` quando existir e `latencyMs`.
- Meta WhatsApp audit `message_dispatched` registra `latencyMs` no
  `whatsapp_audit`, sem telefone completo, token, payload bruto ou signed URL.
- `sofia_conversation_log.latency_ms` existe para persistencia operacional; se
  a prova real precisar de breakdown por etapa, o proximo patch deve preencher
  esse campo no inbound/outbound a partir do gateway, mantendo apenas metadados.

Env/checks recomendados sem valores:

- `SOFIA_CHANNEL_SEND_TIMEOUT_MS`: timeout do outbound Meta/Evolution.
- `OLLAMA_TIMEOUT_MS`, `OLLAMA_URL`, `OLLAMA_MODEL` ou `SOFIA_LLM_MODEL`:
  latencia/capacidade do LLM local.
- `LOCAL_SPEECH_URL`, `LOCAL_SPEECH_TIMEOUT_MS`, `SOFIA_STT_PROVIDER`,
  `SOFIA_TTS_PROVIDER`: gargalos de audio/STT/TTS.
- `MINIO_ENDPOINT`: precisa ser acessivel pelo provider para audio outbound.
- `EVOLUTION_INSTANCE_DEFAULT`, `EVOLUTION_URL`, `EVOLUTION_WEBHOOK_SECRET`:
  rota e callback nativo corretos, sem n8n como requisito critico.

## Comandos de validacao sem secrets

Use placeholders e nao cole valores sensiveis no terminal compartilhado ou em
docs.

```bash
npm run infra:diagnostics
npm run infra:diagnostics -- --no-live
npm run go-live:evidence -- --since-minutes 120
npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120
npm run sofia:whatsapp:diagnostics -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --since-minutes 120
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --message-id <provider-message-id> --since-minutes 120
npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --message-id <provider-message-id> --since-minutes 120
```

## Diagnostico operacional WhatsApp

Use `sofia:whatsapp:diagnostics` para responder rapidamente por que mensagens
nao aparecem ou por que a Sofia nao responde, antes de acionar o smoke completo.
O script roda dentro do container/API com `DATABASE_URL` do runtime seguro, ou
localmente apos build com envs carregadas. Ele nao depende de n8n e nao imprime
tokens, bearer, payload bruto, texto de mensagem, telefone completo ou headers
secretos.

Comandos de producao:

```bash
npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120
npm run sofia:whatsapp:diagnostics -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --since-minutes 120
```

Para uma auditoria sem chamadas externas ao provider, por exemplo em laptop sem
acesso ao Evolution/Graph, use:

```bash
npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120 --skip-provider-checks
```

Gates reais do diagnostico:

| Campo | Gate para seguir | Se falhar |
| --- | --- | --- |
| `providerConfigured.configured` | `true` | Corrigir envs obrigatorias do provider no runtime, sem colar valores em docs |
| `instanceOpen.open` | Evolution `true`; Meta `true` quando live check Graph estiver habilitado | Se Evolution vier `connecting`, tratar como blocker operacional de QR/pareamento (`EVOLUTION_QR_PAIRING_REQUIRED`); reabrir/parear ate `connectionState=open` |
| `webhookConfigured.configured` | `true` | Configurar o callback nativo `/api/webhooks/meta/whatsapp` ou `/api/webhooks/evolution/whatsapp` |
| `route.found` + `route.status` | rota ativa, company-scoped e `autoReplyEnabled=true` | Corrigir `channel_routing` para provider/channel corretos |
| `lastInbound.found` | `true` na janela | Enviar mensagem externa real e confirmar entrega do webhook no provider |
| `lastOutbound.status` | `answered`, `sent` ou `delivered` | Investigar Sofia native/gateway/provider antes de prometer resposta automatica |

O diagnostico e um triage seguro. A prova de release continua sendo o smoke com
`--message-id`, porque ele fecha inbound, outbound, delivery e inbox para a
mesma mensagem.

## Fluxo unico de prova WhatsApp

Execute o smoke dentro do runtime da API, com `DATABASE_URL` vindo do ambiente
seguro do container. Para incluir status runtime do provider, informe
`DZ23_API_URL` e `DZ23_ADMIN_BEARER` por env segura, sem colar o bearer em
logs, prints ou documentos.

Evolution, depois de reconectar/parear a instancia:

```bash
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --since-minutes 120
```

Se a saida vier com `operatorAction.state="provider_not_open"` ou
`EVOLUTION_NOT_OPEN`, a acao correta e reabrir/parear a instancia ate
`connectionState=open`, enviar uma mensagem real externa para a instancia e
rodar novamente com o id da mensagem do provider:

```bash
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --message-id <provider-message-id> --since-minutes 120
```

Meta WhatsApp oficial:

```bash
npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --since-minutes 120 --check-meta-unsigned
npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --message-id <provider-message-id> --since-minutes 120 --check-meta-unsigned
```

Interpretacao operacional:

| `operatorAction.state` | Significado | Proxima acao |
| --- | --- | --- |
| `route_not_ready` | `channel_routing` nao esta ativo, company-scoped ou com auto reply | Corrigir rota antes de novo teste |
| `provider_not_open` | Evolution esta `close`/`connecting` ou runtime nao esta apto | Parear/reabrir ate `open`, enviar mensagem real e rerodar com message id |
| `provider_not_ready` | Meta/Evolution configuracao runtime incompleta | Corrigir provider/status antes de contar prova |
| `waiting_for_real_inbound` | Nenhum inbound real chegou na janela | Enviar mensagem externa real e confirmar tentativa de webhook no provider |
| `outbound_delivery_blocked` | Sofia tentou responder, mas delivery falhou | Corrigir causa do provider antes de release |
| `sofia_not_answered` | Inbound chegou, mas Sofia nativa nao respondeu | Inspecionar pipeline nativo/fila humana para o mesmo message id mascarado |
| `inbox_not_updated` | Conversa nao apareceu no inbox/admin | Validar `workspace_records` para tenant/company/contact corretos |
| `proof_complete_for_message` | Prova completa para o id informado | Pode anexar evidencia sanitizada |
| `proof_complete_for_window` | Ha evidencia na janela, mas sem id alvo | Rerodar com `--message-id` para evidencia de release |

O smoke nunca deve imprimir token, telefone completo, texto da mensagem, URL de
midia, payload bruto ou bearer. A evidencia aceitavel e somente provider,
channel key mascarado, message id mascarado, status, timestamps, contagens,
razoes de falha e `operatorAction`.

`infra:diagnostics` agora inclui `sofia.multimodal` e `ollama.live` como
inventario seguro: ele imprime apenas provider selecionado, `ready`, `enabled`,
`credentialConfigured`, `requiredEnv`, `tagsOk`, `modelAvailable`,
`generationOk`, latencia e codigos controlados. Nao imprime valores de env,
lista de modelos de `/api/tags`, digest, corpo de mensagem, URL assinada de
midia, token ou payload bruto.

Contrato de envs por capacidade:

| Capacidade | Provider/env de selecao | Credencial requerida para ready completo | Fallback sem provider pago | Smoke restante |
| --- | --- | --- | --- | --- |
| Texto | `SOFIA_LLM_PROVIDER` (`auto`, `deepseek`, `ollama`, `disabled`), `SOFIA_LLM_MODEL` | DeepSeek: `DEEPSEEK_API_KEY` (principal, D22); Ollama Cloud: `OLLAMA_CLOUD_URL`, `OLLAMA_CLOUD_MODEL` e `OLLAMA_API_KEY`; Ollama próprio: `OLLAMA_URL` e `OLLAMA_MODEL` | `auto` usa o DeepSeek quando há chave e cai para o Ollama (Cloud e/ou próprio) quando configurado; provider explícito falha fechado em produção se a credencial faltar | Mensagem texto real por Meta e Evolution com inbound, resposta, outbound e inbox no mesmo message id |
| Imagem *(fora da v1)* | `SOFIA_VISION_PROVIDER`, `SOFIA_VISION_MODEL` | OpenAI: `OPENAI_API_KEY` | Sem visao pronta, imagem recebe fallback seguro de leitura indisponivel | Imagem real por Meta/Evolution com fetch de midia, storage e resposta sem payload bruto |
| PDF/documento *(fora da v1)* | `SOFIA_DOCUMENT_PROVIDER`, `SOFIA_DOCUMENT_MODEL` | OpenAI: `OPENAI_API_KEY` para resumo IA | Extracao local limitada para texto/PDF quando possivel; `aiSummaryReady=false` sem chave | PDF real validando storage, extracao/resumo, resposta e ausencia de URL assinada em logs |
| Media storage/fetch | `STORAGE_PROVIDER`, `MINIO_INTERNAL_ENDPOINT`, `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET_DZ23_STORAGE`, `WHATSAPP_ACCESS_TOKEN` | MinIO/S3 e token Meta para baixar midia Meta; `MINIO_ENDPOINT` publico para URLs assinadas de audio outbound | HTTP/media fetch generico pode funcionar para URLs acessiveis do Evolution; auditoria de midia depende storage | Smoke de audio/imagem/PDF conferindo apenas object key, mime type, status e timestamp; validar que a URL assinada nao aponta para host interno |

Para multimodal, validar somente metadados operacionais: provider, modality,
message id, status, object key, mime type, delivery status e timestamps. Nao
imprimir corpo da mensagem, transcricao completa, URL assinada de midia, token,
header de assinatura, API key ou payload bruto.

## Testes de contrato recomendados

```bash
cd backend
npx vitest run tests/sofia-enterprise.test.ts tests/sofia-channel-gateway.test.ts tests/sofia-multimodal.test.ts --maxWorkers=1
npm run test -- tests/meta-whatsapp-cloud-api.test.ts tests/sofia-whatsapp-smoke.test.ts tests/sofia-llm-provider-routing.test.ts -- --maxWorkers=1
npm run test -- tests/sofia-whatsapp-smoke.test.ts tests/whatsapp-runtime-status.test.ts tests/sofia-whatsapp-diagnostics.test.ts -- --maxWorkers=1
npm run test -- tests/sofia-channel-gateway.test.ts tests/sofia-multimodal.test.ts tests/sofia-enterprise.test.ts tests/sofia-whatsapp-smoke.test.ts -- --maxWorkers=1
npm run test -- tests/meta-whatsapp-webhook.test.ts tests/meta-whatsapp-cloud-api.test.ts tests/public-sofia-channels.test.ts -- --maxWorkers=1
npm run test -- tests/sofia-llm-provider-routing.test.ts tests/scripts.test.ts tests/production-check.test.ts -- --maxWorkers=1
npm run typecheck
```

O tracker ja registra suites verdes para Sofia Enterprise e canais; este
documento nao substitui a necessidade de prova real fresca por provider.
