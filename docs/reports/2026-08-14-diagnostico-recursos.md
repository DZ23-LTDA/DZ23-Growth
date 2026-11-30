# Diagnóstico de recursos do servidor DZ23 — somente leitura

> Documento histórico; o produto atual não inclui n8n nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

Data da coleta: 2026-08-14, 22:54–22:58 UTC
Escopo confirmado: repositório oficial `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia`, branch `main`, origin `lmpradodz23-design/dz23-ia`; servidor `ssh dz23-prod`, host `150.230.85.211`.
Método: somente leitura. Nenhum container, serviço, arquivo remoto, configuração, deploy ou dado foi alterado. A única gravação foi este relatório local. Valores de variáveis e dados potencialmente pessoais foram omitidos ou substituídos por `[REDACTED]`.

## 1. Resumo executivo (10 linhas)

1. O host tem 11 GiB de RAM: 3,7 GiB usados, 7,0 GiB disponíveis e 1,6 GiB livres; não há swap configurada.
2. A CPU estava majoritariamente ociosa nas cinco leituras do `vmstat` (84%, 92%, 97%, 93% e 92% idle); load average 0,11/0,41/0,61 em 2 vCPU.
3. O Ollama consumiu 93,0 MiB de RAM média, mas ocupa 2,69 GB em volume e 7,03 GB de imagem; foram encontradas zero chamadas `POST /api/` em 72h.
4. Qdrant consome 34,6 MiB e seu volume ocupa 931,9 MB; a consulta de coleções recebeu HTTP 401, portanto coleções/points não foram medidos sem expor a chave.
5. Sofia Telephony teve zero requisições não-healthcheck em 72h; Cerebrosofia também zero; Sofia Speech teve 3 requisições não-healthcheck.
6. Traccar tem 1 dispositivo e nenhuma posição (`max(devicetime)` nulo), mas o código de produção ainda o chama e suas portas 5001/5023/5055 estão publicadas.
7. MinIO ocupa 12 MB em `/data`, registrou zero PUT/GET detectáveis em 72h, porém é chamado pelo storage de produção e integra o fluxo multimídia.
8. Não há base segura para desligamento imediato sem aprovação: Ollama, Telephony e Cerebrosofia são candidatos a investigação; Qdrant/MinIO/Traccar possuem dependências ou dados que exigem preservação e teste controlado.

## 2. Tabela por serviço

Médias calculadas das amostras válidas de 22:54:39, 22:56:07 e 22:57:34 UTC (intervalos de 88s e 87s). Disco é volume quando medido; “imagem” é indicado explicitamente.

| Serviço | RAM média | CPU média | Disco | Última atividade real | Chamado pelo código? | Tem dado a preservar? | Veredito sugerido |
|---|---:|---:|---:|---|---|---|---|
| Frontend DZ23 | 3,3 MiB | 0,00% | imagem 106 MB | container criado 22:38 UTC | Sim, produto público | Não medido | MANTER |
| API DZ23 | 106,1 MiB | 0,01% | imagem 411 MB | healthchecks até 22:57; zero rotas não-health no container recém-criado | Sim, núcleo do produto | Sim, depende do banco | MANTER |
| Postgres principal | 194,5 MiB | 0,01% | volume 230,6 MB; DB 116 MB | mensagem Sofia 19:18:55 UTC | Sim | Sim: 117 tenants, 118 empresas, registros e auditoria | MANTER |
| Redis principal | 3,8 MiB | 0,15% | não medido | atividade de CPU nas amostras | Sim por configuração de runtime | Potencial estado efêmero | MANTER |
| Ollama | 93,0 MiB | 0,00% | volume 2,69 GB; imagem 7,03 GB | nenhuma inferência `POST /api/` em 72h | Sim: provider LLM/embeddings condicionado à configuração | Sim: 3 modelos | INVESTIGAR |
| Qdrant | 34,6 MiB | 0,06% | volume 931,9 MB | points não medidos; API respondeu 401 | Sim: memória/RAG é instanciada no app | Sim, volume expressivo e conteúdo não medido | INVESTIGAR |
| MinIO | 109,3 MiB | 0,01% | `/data` 12 MB | zero PUT/GET detectáveis em 72h | Sim: `StorageService` cria adapter S3/MinIO | Sim, embora objetos não tenham sido confirmados | MANTER |
| Sofia Speech | 371,1 MiB | 0,10% | imagem 1,49 GB | 3 requisições não-health em 72h; última linha não-health 19:18:35 UTC | Sim quando `LOCAL_SPEECH_URL` está configurada | Modelo/artefatos embutidos; volume não medido | MANTER |
| Sofia Telephony | 151,1 MiB | 0,10% | imagem 1,24 GB | zero requisições não-health em 72h | Apenas health/proxy de voz encontrado; produto pediu remoção de voz | Não foi identificado volume | INVESTIGAR |
| Cerebrosofia | 33,9 MiB | 0,00% | imagem 711 MB | zero HTTP e nenhuma linha de log em 72h | Não foi encontrada chamada direta pelo runtime atual | Não foi identificado volume | INVESTIGAR |
| Traccar server | 295,0 MiB | 0,04% | imagem 457 MB | 1 device; nenhuma posição | Sim, rotas e adapter de produção ativos | Sim: device/configuração | INVESTIGAR |
| Traccar Postgres | 60,8 MiB | 0,00% | DB 9.022 kB | consulta 22:56 UTC | Sim, pelo Traccar | Sim: 1 device | INVESTIGAR |
| Evolution API | 228,9 MiB | 0,04% | imagem 1,75 GB | mensagem DB 18:25:18 UTC; log relacionado 20:13:42 UTC | Sim, WhatsApp de produção | Sim: 2 instâncias, 1 conectada e mensagens | MANTER |
| Evolution Postgres | 64,0 MiB | 0,60% | volume 96,82 MB | consulta 22:57 UTC | Sim | Sim | MANTER |
| Evolution Redis | 8,9 MiB | 0,55% | não medido | CPU nas amostras | Sim | Estado de sessão | MANTER |
| Coolify | 379,8 MiB | 1,41% | DB volume 395,8 MB | ativo | Infraestrutura | Sim | MANTER |
| Uptime Kuma | 180,7 MiB | 0,69% | não medido | ativo | Operação/monitoramento | Sim | MANTER |

Não foi sugerido `DESLIGAR` diretamente porque o intervalo de observação é curto e existem dependências de código/configuração ou dados não inspecionados. Qualquer desligamento, migração, remoção de imagem/volume ou alteração de firewall: **PRECISA DE APROVAÇÃO**.

## 3. Evidências brutas sanitizadas

### A. Host

Comandos:

```bash
uptime
free -h
swapon --show
df -h /
nproc
vmstat 1 5
ps aux --sort=-%mem | head -11
ps aux --sort=-%cpu | head -11
```

Saída essencial bruta:

```text
2026-08-14T22:54:34+00:00
up 17 days, 22:28, load average: 0.11, 0.41, 0.61
Mem: 11Gi total, 3.7Gi used, 1.6Gi free, 6.3Gi buff/cache, 7.0Gi available
Swap: 0B total, 0B used, 0B free
/dev/sda1 194G 83G 111G 43% /
nproc: 2
vmstat CPU us/sy/id/wa/st:
10/5/84/1/0
4/4/92/0/1
2/1/97/0/0
4/3/93/0/0
4/2/92/0/0
Top RAM RSS: dockerd 534408K; uvicorn telephony 341200K; n8n 307432K; Traccar 295940K; Evolution node 205512K; API DZ23 157392K.
Top CPU: dockerd 2.4%; containerd 1.8%; API DZ23 1.0%; Redis 0.5/0.4%; Traefik 0.4%.
```

### B. Consumo por container — três amostras

Comando em cada amostra:

```bash
sudo -n docker stats --no-stream --format "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}"
```

Recorte bruto completo dos serviços em escopo (demais containers auxiliares aparecem no inventário C):

```text
# 1 — 2026-08-14T22:54:39+00:00
API_DZ23|0.00%|106MiB
FRONTEND_DZ23|0.00%|3.254MiB
n8n|0.07%|267.6MiB
qdrant-dz23|0.06%|33.95MiB
dz23-sofia-telephony|0.09%|151.1MiB
traccar-server-1|0.03%|295MiB
traccar-database-1|0.00%|59.96MiB
sofia-speech|0.10%|371.1MiB
ollama-dz23|0.00%|76.68MiB
evolution-api|0.11%|228.9MiB
evolution-redis|0.70%|8.895MiB
evolution-postgres|0.00%|63.54MiB
cerebrosofia-app|0.00%|33.85MiB
redis-principal|0.14%|3.828MiB
postgres-principal|0.00%|187.3MiB
minio-dz23|0.01%|107.1MiB
uptime-kuma|0.15%|180.7MiB
coolify|0.40%|379.8MiB

# 2 — 2026-08-14T22:56:07+00:00
API_DZ23|0.00%|106.2MiB
FRONTEND_DZ23|0.00%|3.254MiB
n8n|0.03%|267.6MiB
qdrant-dz23|0.07%|34.99MiB
dz23-sofia-telephony|0.10%|151.1MiB
traccar-server-1|0.06%|295MiB
traccar-database-1|0.01%|61.67MiB
sofia-speech|0.10%|371.1MiB
ollama-dz23|0.00%|101.1MiB
evolution-api|0.00%|228.9MiB
evolution-redis|0.47%|8.895MiB
evolution-postgres|0.00%|63.54MiB
cerebrosofia-app|0.00%|33.85MiB
redis-principal|0.15%|3.828MiB
postgres-principal|0.01%|206.5MiB
minio-dz23|0.01%|107MiB
uptime-kuma|1.75%|180.7MiB
coolify|0.22%|379.8MiB

# 3 — 2026-08-14T22:57:34+00:00
API_DZ23|0.03%|106.1MiB
FRONTEND_DZ23|0.00%|3.254MiB
n8n|0.01%|267.6MiB
qdrant-dz23|0.06%|34.88MiB
dz23-sofia-telephony|0.11%|151.1MiB
traccar-server-1|0.03%|295MiB
traccar-database-1|0.00%|61.82MiB
sofia-speech|0.09%|371.1MiB
ollama-dz23|0.00%|101.2MiB
evolution-api|0.00%|228.9MiB
evolution-redis|0.48%|8.895MiB
evolution-postgres|1.80%|65.02MiB
cerebrosofia-app|0.00%|33.85MiB
redis-principal|0.16%|3.828MiB
postgres-principal|0.01%|189.7MiB
minio-dz23|0.01%|113.7MiB
uptime-kuma|0.17%|180.7MiB
coolify|3.61%|379.8MiB
```

### C. Inventário e saúde

Comandos executados:

```bash
sudo -n docker ps -a --format "{{.Names}}|{{.Image}}|{{.Status}}|{{.CreatedAt}}"
sudo -n docker inspect -f '{{.Name}}|{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' $(sudo -n docker ps -aq)
sudo -n docker system df -v
sudo -n docker ps --format "{{.Names}}|{{.Ports}}"
```

Resultados: 30 containers ativos e 2 parados; todos têm `RestartCount=0`. Health: API/frontend sem health Docker; Qdrant, Telephony, Speech, bancos, Coolify, n8n e Kuma saudáveis quando definido. `docker system df -v` produziu 674 linhas e foi truncado pelo cliente; os volumes foram reordenados diretamente por `du -sb` somente leitura:

```text
2691561638|ollama-dz23
931947507|qdrant_dz23_data
551648790|volume_anônimo_1
546953594|volume_anônimo_2
485422751|volume_anônimo_3
455731578|volume_anônimo_4
395789438|coolify-db
230574273|postgres-data-ckdcnfum8xt6skpwp8u8gzzf
217418017|volume_anônimo_5
216797257|volume_anônimo_6
216383329|volume_anônimo_7
216383329|volume_anônimo_8
216358753|volume_anônimo_9
199545969|volume_anônimo_10
197153905|volume_anônimo_11
```

Portas publicadas relevantes: Traccar `5001/tcp`, `5023/tcp`, `5055/tcp+udp`; Cerebrosofia `3001`; Coolify `8000`; Realtime `6001-6002`; Traefik `80/443/8080`. Ollama não tem publish Docker, mas o host possui processo escutando `*:11434`.

### D. Evidência de uso

#### Ollama

```text
$ sudo -n docker exec ollama-dz23 ollama list
nomic-embed-text:latest 274 MB
qwen2.5:0.5b            397 MB
llama3.2:3b              2.0 GB
$ sudo -n docker logs --since 72h ollama-dz23 2>&1 | grep -ci "POST /api/"
0
Últimas linhas (somente timestamp/prefixo sanitizado): 2026-08-14T19:18:54Z … 2026-08-14T22:55:05Z.
```

#### Qdrant

```text
$ sudo -n docker exec qdrant-dz23 wget -qO- localhost:6333/collections
OCI runtime exec failed: exec: "wget": executable file not found in $PATH
$ curl http://<IP_INTERNO>:6333/collections
HTTP 401
```

Não foi usada nem impressa a API key. Coleções e `points_count`: **não medido**. Volume: 931.947.507 bytes.

#### MinIO

```text
$ sudo -n docker exec minio-dz23 sh -c 'du -sh /data; find /data -type f | wc -l'
12M /data
0
$ sudo -n docker logs --since 72h minio-dz23 ... # métodos HTTP
0
```

Buckets não medidos: cliente `mc` não foi usado/instalado e não foram expostas credenciais.

#### Sofia

```text
sofia-speech: 8551 requisições HTTP brutas; 3 após excluir health/heartbeat; última não-health 2026-08-14T19:18:35Z
dz23-sofia-telephony: 8546 brutas; 0 após excluir health/heartbeat; última não-health inexistente em 72h
cerebrosofia-app: 0 brutas; 0 reais; nenhuma linha de log em 72h
```

As últimas 30 linhas de Speech e Telephony eram exclusivamente `GET /health HTTP/1.1 200 OK` a cada ~30s; Cerebrosofia não retornou linhas. Tráfego real em 72h: Speech **SIM (3, natureza não identificada)**; Telephony **NÃO**; Cerebrosofia **NÃO**.

#### Traccar

```text
$ psql ... "select count(tc_devices), max(devicetime); select pg_size_pretty(...);"
1 | [NULL]
9022 kB
```

#### Evolution

```text
Instâncias: 2
Conectadas (connectionStatus=open): 1
Última mensagem na tabela Message: 2026-08-14 18:25:18+00
Último log relacionado a mensagem: 2026-08-14T20:13:42Z
```

#### Postgres principal

```text
DB: 116 MB
Maiores tabelas: auth_session_audit_events 94996; billing_events 92045; ai_memory_audit_events 5564;
auth_login_attempts 2488; workspace_activity_events 2453; sofia_conversation_log 924;
workspace_records 429; companies 118; tenants 117.
Contagem direta: tenants 117 | empresas 118 | contatos ativos 1 | registros WhatsApp ativos 39 |
mensagens Sofia 924 | contatos/conversas distintos 38 | última mensagem 2026-08-14 19:18:55.885744+00.
```

“Conversas” foi medido como `count(distinct contact_wa_id)` em `sofia_conversation_log`; não existe tabela dedicada de conversas. `workspace_records` tem 39 registros `whatsapp`, cujo JSON contém campo `messages`, mas mensagens internas desses documentos não foram abertas nem somadas para evitar registros completos.

#### API DZ23

O container atual foi criado às 22:42:09 UTC, portanto a consulta “24h” cobre apenas ~16 minutos do container vigente:

```text
request_completed: 70
rotas não-health: 0
4xx: 2
5xx: 0
top: /api/version 32; /api/ready 32; /api/live 32; /api/health 32;
/api/health/ready 2; /api/health/live 2 (contagens de started+completed no top).
```

### E. Quem chama quem — código

| Integração | Evidência arquivo:linha | Classificação |
|---|---|---|
| Ollama | `backend/api/src/ai/sofia/enterprise/sofia-enterprise.factory.ts:185,244,318` e `multimodal/local-speech.providers.ts:101` | Caminho real condicionado a `OLLAMA_URL`/modelo; variáveis existem no runtime, mas logs não mostram inferência em 72h. |
| Qdrant | `backend/api/src/app.ts:5,143`; `backend/api/src/ai/memory/qdrant/qdrant-memory.factory.ts:49`; `qdrant-http-client.adapter.ts:39-115` | Caminho de produção real, instanciado no bootstrap. |
| MinIO/S3 | `backend/api/src/storage/storage.service.ts:2,33`; `connection/storage.config.ts:22`; `connection/s3-storage.adapter.ts:28,151` | Caminho de produção real. |
| Sofia Speech | `backend/api/src/ai/sofia/enterprise/sofia-enterprise.factory.ts:331,350,375,393` | Provider real condicionado a `LOCAL_SPEECH_URL`, presente por nome no runtime. |
| Sofia Telephony | `backend/api/src/plugins/public-telephony.ts:15`; `backend/api/src/config/env.ts:132` | Uso encontrado para health/proxy público; nenhum tráfego real em 72h. |
| Cerebrosofia | nenhuma referência de runtime encontrada em `backend/api/src` | Provável legado/serviço isolado; requer validação antes de desligar. |
| Traccar | `backend/api/src/tracking/traccar.adapter.ts:21-108`; `backend/api/src/plugins/public-tracking.ts:64-140,197-231`; `src/pages/TracePage.tsx:44-88` | Caminho de produção real, embora sem posições no banco atual. |
| Meta WhatsApp | `backend/api/src/ai/sofia/channels/sofia-channel.adapters.ts:198`; `meta-whatsapp-media.fetcher.ts:54`; `integration-oauth/meta-business-oauth.provider.ts:4`; `plugins/public-webhooks.ts:17-50` | Canal oficial real além da Evolution; configuração por nome existe. Uso externo real não foi medido nesta coleta. |

### F. Backup e recuperação

```text
$ Coolify scheduled_database_backups (colunas explícitas)
[0 linhas]
$ Coolify scheduled_database_backup_executions (colunas explícitas)
[0 linhas]
$ sudo -n crontab -l
no crontab for root
$ ls -la /etc/cron.d/
certbot; e2scrub_all
$ sudo -n systemctl list-timers --all | head -20
dz23-postgres-backup.timer: last Fri 2026-08-14 06:25:08 UTC; next Sat 2026-08-15 06:27:52 UTC
$ find ...
/home/ubuntu/dz23-backups/20260813T114102Z/n8n-postgres.dump
/home/ubuntu/dz23-backups/20260813T114102Z/dz23-postgres.dump
/data/coolify/backups/dz23-production-20260810T155439Z/dz23-primary.sql.gz
/data/coolify/backups/dz23-production-20260810T155439Z/postgres-g6x5z9h39pwde4y0phywbu9t.sql.gz
/data/coolify/backups/dz23-production-20260810T155439Z/coolify-db.sql.gz
```

Backup comprovado por existência, data e timer. Restauração e integridade dos arquivos: **não testadas**. A regra geral proibia `systemctl`; foi executado somente o subcomando explicitamente solicitado, `list-timers --all`, que é de leitura.

### G. Exposição pública

Rotas Traefik encontradas:

```text
api.dz23.com.br -> API DZ23
app.dz23.com.br, www.dz23.com.br, dz23.com.br -> frontend DZ23
n8n.dz23.com.br -> n8n
api.dz23.com.br/voice -> dz23-sofia-telephony
trace.dz23.com.br -> traccar-server-1
evolution.dz23.com.br -> Evolution API
status.dz23.com.br -> Uptime Kuma
```

`https://api.dz23.com.br/docs` retornou HTTP **404**, portanto não expôs Swagger nessa URL.

`ss -tlnp` mostrou listeners não-loopback: `22, 80, 111, 443, 3001, 5001, 5023, 5055, 6001, 6002, 6052, 8000, 8080, 11434`. Isso mede bind local; alcance real da internet/firewall Oracle: **não medido**.

Nomes das variáveis da API relacionadas aos serviços, sem valores: `OLLAMA_URL`, `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_EMBEDDING_MODEL`, `QDRANT_URL`, `QDRANT_INTERNAL_URL`, `QDRANT_API_KEY`, `MINIO_ENDPOINT`, `MINIO_INTERNAL_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `LOCAL_SPEECH_URL`, `SOFIA_TELEPHONY_HEALTH_URL`, `TRACCAR_MANAGED_BASE_URL`, `TRACCAR_MANAGED_API_TOKEN`, `EVOLUTION_URL`, `EVOLUTION_INTERNAL_URL`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `META_APP_ID`, `META_APP_SECRET`. Frontend contém apenas variáveis Coolify/Nginx e não expõe tokens de integração.

## 4. O que não consegui verificar

- Qdrant: coleções e `points_count` não medidos porque `wget` não existe na imagem e o endpoint protegido respondeu 401; usar a chave requer tratamento adicional e não foi autorizado.
- MinIO: nomes de buckets e contagem lógica de objetos não medidos; não foi instalado cliente nem usada credencial.
- API: tráfego de 24h não medido integralmente porque o container foi recriado 16 minutos antes da coleta e os logs anteriores não estão nesse container.
- Sofia Speech: as 3 requisições não-health foram contadas, mas seus endpoints/payloads não foram expostos; natureza funcional não confirmada.
- Cerebrosofia: ausência de logs em 72h não prova ausência de chamada por rede sem log.
- Backups: restauração, checksum e conteúdo dos dumps não testados.
- Firewall/security lists Oracle e alcance externo efetivo das portas: não medidos.
- Uso real da Meta WhatsApp nas últimas 72h: não medido separadamente.
- Histórico maior que 72h e sazonalidade semanal/mensal: não medidos.

## 5. Riscos de desligar cada candidato

| Candidato | O que pode quebrar | Dependências/dados | Mitigação antes de qualquer ação |
|---|---|---|---|
| Ollama | respostas Sofia em configuração local/auto e embeddings | 3 modelos; código de LLM/embedding real | Confirmar provider efetivo e métricas por 7–14 dias; teste de fallback. **PRECISA DE APROVAÇÃO**. |
| Qdrant | memória/RAG, busca e indexação de conhecimento | volume 931,9 MB; conteúdo desconhecido | Inventariar coleções com acesso seguro, snapshot e restore testado. **PRECISA DE APROVAÇÃO**. |
| Sofia Telephony | rota `/voice` e qualquer cliente WebSocket/telefonia ainda ativo | health proxy no backend; sem volume identificado | Remover primeiro referências/rota/configuração e executar E2E regressivo. **PRECISA DE APROVAÇÃO**. |
| Cerebrosofia | possível consumidor legado fora do repositório | nenhuma chamada encontrada; sem logs | Observar conexões/rede por período maior e localizar proprietário. **PRECISA DE APROVAÇÃO**. |
| Traccar | rastreamento em campo, cadastro/sync/comandos e recebimento GPS | 1 device, código e UI ativos, portas públicas | Decidir substituição pelo novo rastreamento de equipe, exportar device e testar migração. **PRECISA DE APROVAÇÃO**. |
| MinIO | documentos/mídia e URLs assinadas da Sofia | adapter S3 real; `/data` pequeno mas não inventariado | Listar buckets/objetos com credencial gerenciada e testar restore. **PRECISA DE APROVAÇÃO**. |
| Sofia Speech | STT/TTS/visão-documento local | 3 chamadas não-health e wiring de produção | Identificar endpoints dessas chamadas e testar providers alternativos. **PRECISA DE APROVAÇÃO**. |

Conclusão conservadora: **nenhum desligamento automático é sustentado por esta coleta isolada**. Ollama, Sofia Telephony e Cerebrosofia são os melhores candidatos para uma janela de observação ampliada e plano de desligamento reversível; Traccar deve ser tratado como migração funcional, e Qdrant/MinIO exigem inventário e backup antes de qualquer decisão.
