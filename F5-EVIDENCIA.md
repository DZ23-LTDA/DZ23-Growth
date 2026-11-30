# Evidência — F5 execução com ferramentas

Data local: 2026-07-26. Branch: `campanha/onda-3`. Nenhuma ação foi executada
em produção e nenhuma operação financeira foi adicionada.

## Contratos entregues

- Registro tipado e validado: `agent-tool.types.ts` e
  `agent-tool.registry.ts`. A aprovação é derivada exclusivamente por
  `!reversible || externalEffect`.
- Default deny por tenant/company/agent/tool, fila cifrada, idempotência,
  limites, kill switch e recuperação: `agent-tool.service.ts`.
- Persistência e isolamento no banco: `agent-execution.schema.ts`,
  `drizzle-agent-tool.repository.ts` e migration
  `20260726030000_agent_tools.sql`.
- Ferramentas reais: tarefa interna tenant-scoped e WhatsApp provider-backed em
  `builtin-agent-tools.ts`; não existe ferramenta financeira.
- UI de grants, execução, aprovação, histórico, retomada/cancelamento e kill
  switch: `src/components/agents/AgentOperationsDialog.tsx`.

## Testes de isolamento, idempotência e interrupção

`npm --prefix backend run test -- tests/agent-tool-execution.test.ts`

```text
Test Files  1 passed (1)
Tests       25 passed (25)
```

Os casos provam individualmente para `tasks.create` e `whatsapp.send_text`:
default deny A/B e repetição 2x com um efeito. Também cobrem classificação
derivada, conteúdo cifrado/hash-only, aprovação externa, expiração automática
auditada, os seis limites (execuções, custo e simultaneidade por tenant e por
agente), kill switch, cancelamento em andamento e retomada apenas de falha
interna reversível. O contrato HTTP prova autenticação, grant e aprovação.
Payloads aninhados também atravessam o envelope canônico cifrado sem perda, e
uma segunda instância do serviço consegue interromper a execução da primeira
pelo kill switch persistido.

## Prova de sensibilidade da guarda de aprovação

Mutação local e temporária: a função central `approvalClassFor` foi alterada
para retornar `direct` para toda ferramenta. Foi executado:

```text
npm --prefix backend run test -- tests/agent-tool-execution.test.ts -t "approval guard sensitivity"
```

Resultado esperado e observado:

```text
Test Files  1 failed (1)
Tests       1 failed | 24 skipped (25)

- Expected: approvalClass "human_required", status "pending_approval"
+ Received: approvalClass "direct", status "completed"
```

A mutação foi revertida imediatamente. No código restaurado, a suíte ampliada
voltou a `25/25`. Portanto o teste falha especificamente quando uma ferramenta
externa consegue executar sem aprovação.

## Prova da migration em PostgreSQL 16

A migration foi aplicada em PostgreSQL 16 descartável. Um grant do agente A no
escopo A foi aceito; reutilizar o agente A no tenant/company B foi rejeitado com
`AGENT_TOOL_AGENT_SCOPE_MISMATCH`. O down deixou zero tabelas `agent_tool_%` e a
reaplicação recriou as cinco tabelas. O container foi removido ao final.

## Validações estruturais

```text
backend typecheck: ok
frontend typecheck: ok
backend lint: ok
frontend lint: ok
backend build: ok
frontend build: ok
migrations: valid=true, migrationCount=49
OpenAPI: ok, pathCount=256
```

## DoD integral repetido

As suítes integrais foram executadas duas vezes, sem alterar arquivos entre as
passagens:

```text
frontend: 83 arquivos, 294/294 — duas execuções, exit 0
backend:  156 arquivos, 1418/1418 — duas execuções, exit 0
```

Scanner de segredos, `git diff --check`, typecheck, lint, builds, validação das
49 migrations e OpenAPI com 256 paths também concluíram com exit 0.
