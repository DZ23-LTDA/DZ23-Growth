# DZ23 Recovery Reference Index

> Documento histórico; o produto atual não inclui n8n nem app mobile nativo (ver `PLANO-MESTRE.md`).

Data: 2026-07-15

Origem auditada: `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFICIAL_RECOVERY`.

Este diretorio registra o que pode ser reaproveitado do recovery sem duplicar a
arquitetura do DZ23 oficial. O projeto oficial atual usa backend
Fastify/Drizzle em `backend/api/**`; o recovery contem backend NestJS/Prisma,
front web separado, mobile Expo, workflows n8n, scripts operacionais e docs.

Regra de ouro: usar recovery como referencia e checklist. Nao importar runtime
NestJS/Prisma, migrations Prisma, `.env`, artefatos compilados, dumps,
evidencias antigas ou workflows ativos sem revalidacao no contrato oficial.

## Materiais Uteis Como Referencia

| Familia | Itens do recovery | Pode reaproveitar | Nao importar direto |
| --- | --- | --- | --- |
| Operacao e go-live | `docs/RUNBOOK_OPERACIONAL.md`, `docs/PENDENCIAS_EXTERNAS.md`, `docs/RELATORIO_VALIDACAO_FINAL.md`, `docs/recovery/*.md` | Checklists de DR, monitoramento externo, backup offsite, higiene de secrets, pacote de evidencias, drill WhatsApp e criterios de handoff. | Comandos com `docker compose`, dominios antigos `dz23.ia.br`, endpoints `/api/v1` e nomes de tabelas Prisma. |
| Front recovery | `frontend/client/src/pages/dashboard/**`, `frontend/client/src/components/landing/**`, `frontend/client/src/components/ui/**` | Inventario visual e funcional para comparar lacunas de UX. | Copiar componentes/rotas sem revisar dependencias, design system oficial, API contracts e duplicidade com o frontend atual. |

## Itens Rejeitados Para Importacao Direta

| Item | Decisao | Motivo |
| --- | --- | --- |
| `backend/src/**` | Rejeitado | Backend NestJS/Prisma duplicaria o runtime Fastify/Drizzle oficial. |
| `backend/prisma/**` | Rejeitado | Schema/migrations Prisma criariam uma segunda fonte de verdade para banco. |
| `backend/*.js`, `backend/*.map`, `backend/*.d.ts` gerados | Rejeitado | Artefatos compilados/stale; nao agregam contrato confiavel. |
| `.env*`, `.env.coolify.example`, compose com secrets placeholders | Nao copiado | Mesmo exemplos podem propagar nomes/contratos obsoletos; usar exemplos oficiais atuais. |
| `docker-compose*.yml`, `Caddyfile`, deploy scripts shell | Somente referencia | Topologia e dominios diferem do Coolify oficial atual. |
| `release_evidence/**` | Nao copiado | Evidencia antiga, possivelmente sensivel e nao representativa do runtime atual. |

## Scripts Portaveis Candidatos

| Script | Valor | Proximo passo seguro |
| --- | --- | --- |
| `scripts/secret-hygiene-audit.sh` | Bloqueia `.env` real, chaves privadas e usa `gitleaks --redact` quando disponivel. | Comparar com `backend/scripts/check-secrets.ts`; portar apenas regras faltantes. |
| `scripts/evidence-package-audit.sh` | Valida pacote de evidencias, checksum, allowlist e padroes de segredo. | Recriar como script Node/PowerShell ou adaptar para ambiente oficial. |
| `scripts/monitoring-evidence-preflight.sh` | Valida JSON de monitoramento externo sem secrets. | Reaproveitar conceito no go-live validator oficial. |
| `scripts/env-config-audit.sh` | Inventario de envs por grupo sem imprimir valores. | Adaptar ao Coolify/API runtime oficial e ao inventario atual. |
| `scripts/backup-inventory-audit.sh` e `scripts/test-backup-restore.sh` | Padrao de backup/restore isolado. | Mapear para Postgres/Redis/MinIO/Qdrant/Ollama oficiais antes de portar. |
| `scripts/whatsapp-go-live-drill.sh` | Drill de WhatsApp com `connectionState` e evidencia sanitizada. | Reconciliar com `npm run sofia:whatsapp:diagnostics` e smoke oficial. |

## Proximos Passos

1. Reaproveitar primeiro documentacao e criterios, nao codigo runtime.
2. Portar scripts somente um por vez, com testes, redacao de secrets e comandos
   compativeis com o repo oficial.
3. Atualizar docs oficiais existentes em vez de duplicar runbooks paralelos.

## Resultado Desta Passagem

- Nenhum arquivo NestJS/Prisma foi importado.
- Nenhum `.env`, segredo, evidencia antiga, QR, dump, artefato compilado ou
  arquivo de release do recovery foi copiado.
- O reaproveitamento ficou limitado a este indice sanitizado e ao registro no
  tracker oficial.
