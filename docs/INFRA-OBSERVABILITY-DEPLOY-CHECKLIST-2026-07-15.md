# DZ23 Infra, Observability and Deploy Checklist

> Documento histórico; o produto atual não inclui n8n nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

Data: 2026-07-15

Escopo: checklist operacional para producao/Coolify/OCI cobrindo
health/ready/live/version, SSL/TLS, CORS, MinIO, Qdrant, Redis, Evolution, n8n,
Ollama/cerebrosofia, backup, rollback, observabilidade e healthchecks.

Nao coloque secrets, env values, cookies, tokens, URLs assinadas, payloads de
provedor, telefone, e-mail de cliente, QR code ou dumps em docs, chat ou logs
compartilhados.

## Checklist Rapido Pos-Deploy

| Gate | Comando seguro | Passa quando | Bloqueia quando |
| --- | --- | --- | --- |
| Versao publica | `npm run smoke:version` | `/api/version` retorna build esperado e `environment=production`. | Build diferente sem aceite explicito de docs-only/runtime-ahead. |
| Public smoke/CORS | `npm run smoke:public` | Rotas publicas, health/live/ready/version, billing e CORS passam. | Qualquer 5xx, rota publica quebrada, auth/CORS fora do contrato. |
| Safe public smoke | `npm run smoke:public:safe` | Gates publicos e validacoes controladas passam sem credenciais. | Billing/plans, Starter safe validation ou return-url sanitization falham. |
| TLS/SSL | `npm run smoke:tls` | `www`, apex e API tem cert valido e expiracao aceitavel. | Cert expirando/ausente ou host sem TLS valido. |
| Runtime API | `ssh ... "sudo docker exec <api> npm run production:check"` | `ok=true`; warnings conhecidos documentados. | `issues[]` nao vazio. |
| Migrations | `ssh ... "sudo docker exec <api> npm run db:migration:status"` | `pending=0`. | Qualquer migration pendente ou erro de conexao. |
| Ops evidence | `npm run ops:evidence` | Public endpoints, status page, containers, runtime gates, logs agregados e backup passam. | Build mismatch, container ausente, runtime gate falha, backup sem checksum/gzip OK. |
| Secrets versionados | `npm run security:secrets` | Nenhum segredo versionado detectado. | Qualquer segredo/versioned secret encontrado. |

### E-mail: dois processos, a mesma configuracao

A API decide se ha como mandar e-mail; o processo `password-reset-outbox` entrega. Os dois precisam de `RESEND_API_KEY`, `SMTP_FROM` e `EMAIL_SENDER_DOMAIN` iguais, antes
de ligar o envio real: o primeiro e-mail aceito pelo provedor passa a exigir a verificacao em duas etapas, sem volta.

| Conferir | Passa quando | Bloqueia quando |
| --- | --- | --- |
| Registro da API ao iniciar | nao ha `second_factor_api_without_email` | o erro aparece: falta configuracao **na API** (`reasonCode` diz qual; o valor nunca sai) |
| Administracao master, Saude do sistema | nao ha o aviso "A API nao consegue mandar e-mail" | o aviso aparece |
| Registro do processo que entrega | nao ha `second_factor_keys_without_notice` | ha chave de integracao 7 dias alem do prazo e ninguem recebeu o aviso; ela para 30 dias depois do prazo |

## Evidencia Por Servico

| Servico | Evidencia minima | Observacao |
| --- | --- | --- |
| API Fastify | Build, `/api/health`, `/api/live`, `/api/ready`, `/api/version`, `production:check`, migrations. | Nao imprimir envs do container. |
| Frontend | Container/image atual, rotas publicas e app root HTTP 200. | Bundle scan deve continuar sem secrets. |
| Postgres DZ23 | `db:migration:status`, backup `.dump.gz`, `SHA256SUMS`, restore isolado. | Restore real so em alvo isolado. |
| Redis DZ23 | Container healthy/running, readiness API OK, backup/rehydration strategy documentada. | Redis pode ser cache/fila; declarar perda aceitavel ou restore esperado. |
| MinIO | Container running, volume/path conhecido, backup/copia isolada ou object-count proof. | Nunca imprimir access/secret key, bucket private URL ou object contents. |
| Qdrant | Container running, volume/path conhecido, collection visibility ou rebuild plan/RTO. | Se rebuild-only, registrar tempo esperado e fonte de rebuild. |
| Evolution | Container v2.3.7 running, backend diagnostics `state=open`, webhook configured. | Go-live exige mensagem real externa e outbound Sofia no mesmo provider id. |
| Ollama | Container running, `infra:diagnostics` com tags/model/generation OK. | Registrar modelo ativo e RTO se precisar repuxar modelo. |
| cerebrosofia | Owner, exposicao, backup/update path e intencao operacional documentados. | Se nao for Coolify-managed, tratar como servico manual ate prova contraria. |
| sofia-speech | `/health` HTTP 200 e Docker healthcheck no build da imagem. | Rebuild/redeploy necessario para Docker `health=healthy`. |
| Uptime Kuma/status | `https://status.dz23.com.br/status/dz23` HTTP 200, monitores e alertas testados. | Public status page OK nao substitui prova de notificacao. |

## Backup, Restore e Rollback

1. Confirmar backup mais recente:

```bash
ssh <servidor> "sudo -n find <pasta-das-copias> -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1"
```

2. Validar integridade sem restaurar:

```bash
ssh <servidor> "latest=\$(sudo -n find <pasta-das-copias> -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1 | cut -d' ' -f2-); cd \"\$latest\" && sha256sum -c SHA256SUMS && gzip -t dz23-postgres.dump.gz && gzip -t n8n-postgres.dump.gz"
```

3. Para full DR, registrar restore isolado de:

- PostgreSQL DZ23;
- MinIO;
- Qdrant;
- Ollama model cache ou plano de re-pull com RTO;
- Coolify DB/Redis e compose/env-backup inventory.

4. Rollback de app:

- identificar build atual e build anterior;
- confirmar migrations aplicadas e reversibilidade operacional;
- confirmar backup antes da troca;
- executar rollback apenas em janela aprovada;
- validar `smoke:version`, `smoke:public:safe`, `production:check` e
  `db:migration:status` depois.

## Observabilidade

Evidencia minima antes de declarar operacao enterprise-ready:

- status page publica configurada;
- monitores para frontend root, app, API health/live/ready/version e billing
  plans;
- alerta entregue para owner/on-call;
- restart count de API/frontend/provedores criticos;
- API 5xx e latencia em janela recente;
- falhas Sofia dispatch/handoff;
- storage/Qdrant/Ollama readiness.

Registre apenas nomes de dashboard, time window, counts e status. Nao exporte
eventos crus quando puderem conter PII ou secrets.

## Blockers Atuais A Preservar No Tracker

| Blocker | Evidencia exigida para fechar |
| --- | --- |
| Secret rotation attestation | Rotacionar/revogar provider secrets, atualizar runtime e atestar escopos exatos. |
| Meta proof | Mensagem real externa Meta com inbound, Sofia outbound e inbox no mesmo provider id. |
| Evolution proof | Mesmo criterio do Meta; o canal pode estar `open`, mas precisa prova fresca. |
| Full DR | Restore/copy isolado para DBs e volumes/objetos criticos. |
| Logs | Auditoria redigida dos matches secret-like antes de afirmar logs limpos. |
