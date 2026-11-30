# AGENTE WHATSAPP-PROVIDER-PROOF - Evidencia Operacional

Data: 2026-07-15  
Escopo: Meta WhatsApp Cloud API, Evolution API, Sofia Native Pipeline  
Ambiente: producao controlada DZ23  

## Resultado Executivo

| Provider | Estado | Prova atual | Blocker |
| --- | --- | --- | --- |
| Meta WhatsApp | Mais pronto para prova real | Handshake publico OK, assinatura invalida rejeitada, config/runtime/route OK | Falta enviar mensagem real externa para confirmar inbound e resposta Sofia |
| Evolution | Configurado, mas aguardando pareamento | Config, webhook, rota e inbound anterior existem; QR gerado localmente | Instancia `dz23-default` esta `connecting`; precisa escanear QR |

Conclusao: para reduzir o blocker mais rapido, usar Meta primeiro para prova real de Sofia. Evolution fica imediatamente testavel apos pareamento do QR.

## Evidencias Sanitizadas

### Meta WhatsApp Cloud API

- Env runtime essencial presente: sim
- App secret para validacao de assinatura: sim
- Instancia/provider conectado: sim, estado `CONNECTED`
- Webhook esperado configurado: sim
- Validacao de assinatura configurada: sim
- Rota Sofia encontrada: sim
- Rota ativa: sim
- Company scoped: sim
- Auto-reply habilitado: sim
- Ultimo inbound nas ultimas 24h: nao encontrado
- Ultimo outbound nas ultimas 24h: nao encontrado

Testes publicos do webhook Meta:

| Teste | Resultado |
| --- | --- |
| GET handshake com verify token correto | HTTP 200, body igual ao challenge |
| GET handshake com verify token incorreto | HTTP 403 |
| POST com assinatura invalida | HTTP 401 |

Status: Meta esta pronto para prova real com uma mensagem externa.

### Evolution API

- Env runtime essencial presente: sim
- Instance default configurada: sim
- Internal URL configurada: sim
- Webhook secret configurado: sim
- Estado da instancia `dz23-default`: `connecting`
- Blocker operacional: `EVOLUTION_QR_PAIRING_REQUIRED`
- Webhook Evolution habilitado: sim
- URL esperada configurada: sim
- Header secret configurado: sim
- Eventos configurados: sim
- Rota Sofia encontrada: sim
- Rota ativa: sim
- Company scoped: sim
- Auto-reply habilitado: sim
- Ultimo inbound nas ultimas 24h: encontrado, tipo `text`
- Ultimo outbound nas ultimas 24h: encontrado, status `delivery_failed`

Artefato QR local, nao versionado:

- `runtime-artifacts/dz23-evolution-qr-current.png`
- `runtime-artifacts/dz23-evolution-qr-current.txt`

Status: Evolution nao esta pronto para prova outbound enquanto o QR nao for pareado e a conexao nao estiver `open`.

## Comandos Executados

Os comandos abaixo foram executados via SSH no servidor Oracle, sem imprimir tokens, secrets, cookies ou headers sensiveis.

```bash
sudo docker ps --format '{{.Names}}'
```

```bash
sudo docker exec <api-container> npm run sofia:whatsapp:diagnostics -- --provider meta_whatsapp --since-minutes 1440
```

```bash
sudo docker exec <api-container> npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 1440
```

```bash
sudo docker exec <api-container> node -e '<sanitized-meta-webhook-check>'
```

## Caminho Exato Para Prova Real

### Prova real recomendada primeiro: Meta

1. Enviar uma mensagem WhatsApp real de um numero externo para o numero oficial Meta/DZ23.
2. Rodar:

```bash
npm run sofia:whatsapp:diagnostics -- --provider meta_whatsapp --since-minutes 30
```

3. Criterios de aceite:
   - `lastInbound.found=true`
   - rota Sofia resolvida para o tenant/company corretos
   - `lastOutbound.found=true`
   - status outbound enviado/entregue ou erro controlado do provider
   - nenhum secret em log

### Prova real Evolution apos QR

1. Escanear o QR local:
   - `runtime-artifacts/dz23-evolution-qr-current.png`
2. Confirmar que `dz23-default` saiu de `connecting` para `open`.
3. Enviar uma mensagem WhatsApp real para o numero pareado na Evolution.
4. Rodar:

```bash
npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 30
```

5. Criterios de aceite:
   - `instanceOpen.open=true`
   - `lastInbound.found=true`
   - `lastOutbound.status` nao pode ser `delivery_failed`
   - evento e resposta ficam auditaveis

## Riscos e Observacoes

- Meta esta pronto do ponto de vista tecnico, mas ainda falta evidencia de mensagem real externa.
- Evolution tem configuracao correta, mas esta bloqueado por pareamento de dispositivo.
- O ultimo outbound Evolution falhou porque o provider ainda nao estava aberto.
- Nao foi feito reset, delete, logout ou operacao destrutiva na Evolution.
- QR e tokens nao foram versionados.

## Decisao

Provider prioritario para prova real imediata: Meta WhatsApp Cloud API.

Provider secundario apos acao operacional: Evolution API, dependente apenas do pareamento QR.
