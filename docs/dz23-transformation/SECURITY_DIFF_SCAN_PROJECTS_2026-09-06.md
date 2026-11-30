# Security Diff Scan — Projects Business Unit scope

Data: 2026-09-06  
Base imutável: `d9ddd465b51d1b3d828c8d524493a07576ce7567`  
Escopo: seis arquivos de produção que registram o recurso canônico de projetos,
seu schema, entitlement, autorização por unidade e Route Policy.

## Resultado

- Estado: completo.
- Achados reportáveis: zero.
- Cobertura: completa, sem exclusões ou itens adiados.
- TAC: indisponível para verificação; revisão sequencial conforme preflight.
- Relatório canônico local:
  `/tmp/codex-security-scans/dz23-codex-current/d9ddd465_projects_20260906/report.md`.

## Fronteiras verificadas

1. As sete novas rotas têm policy explícita e defesa em profundidade no handler.
2. Create/read/update/delete validam unidade contra membership efetiva; listagem
   usa o filtro SQL canônico que inclui apenas unidades permitidas e registros
   sem unidade.
3. `businessUnitId` não pode ser removido ou reatribuído pelo update genérico.
4. O schema estrito limita texto, datas, orçamento, progresso, tags e rejeita
   campos desconhecidos.
5. O recurso pertence ao entitlement existente `workspace.core`, vendido em
   todos os planos; não foi criado módulo paralelo ou liberação sem catálogo.

## Evidência automatizada

- 56/56 testes dirigidos, de entitlement e regressão passaram.
- Typecheck, lint e build backend passaram.
- OpenAPI comprometido foi regenerado pelo gerador oficial e validado com 541
  paths.
- Migration validation confirmou 176 arquivos válidos e o secret scan não
  encontrou segredo versionado.
- O inventário runtime prova 1.122 rotas totais, 36 cobertas e 1.086 descobertas.

O scan é limitado ao diff e não substitui a migração das 1.086 rotas legadas
que ainda não possuem Route Policy explícita.
