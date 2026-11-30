# Gate de exclusão de organizações Supabase

Estado: `NO-GO` até o inventário de projetos, dependências e backup ser comprovado.

## Evidência atual

Na observação do dashboard em 2026-11-23 foram vistas duas organizações:

| Organização | Projetos exibidos | Estado conhecido |
|---|---:|---|
| Organização do projeto principal (DZ23-Growth) | 2 | contém o projeto principal e `dz23-consolidation-qa`; ambos estavam em Ohio (`us-east-2`) |
| `DZ23 ENTERPRISE` | 4 | projetos ainda não identificados; não há prova de que sejam órfãos |

O relatório completo está em `docs/audit/ECOSYSTEM_AUDIT.md` (achado AUD-012). A organização Growth também exibia alerta de cota excedida e possível restrição, portanto exclusão não é uma correção válida para esse alerta.

## Regra

Não excluir nenhuma organização, projeto ou recurso Supabase enquanto faltar qualquer item abaixo:

1. nome, ref, região e status de cada projeto;
2. URL usada por Core, Admin Master, Coolify e workers;
3. dependências de Auth, OAuth, Storage, Realtime, Edge Functions, webhooks e cron;
4. contagem e necessidade de usuários Auth, tabelas, arquivos e secrets/configuração;
5. export/backup verificável de banco, Auth e Storage, com restauração de teste;
6. confirmação de que o projeto não é rollback ou destino de homologação;
7. revisão do titular da organização e janela de rollback.

## Procedimento somente leitura

Para cada projeto, registrar no inventário:

- `project_ref`, região e organização;
- URL do projeto, sem registrar chaves;
- consumidores encontrados nos repositórios do DZ23 e no Coolify;
- último deploy/atividade e migrations aplicadas;
- decisão `MANTER`, `MIGRAR`, `ARQUIVAR` ou `ELEGÍVEL PARA EXCLUSÃO`.

Somente um projeto explicitamente marcado `ELEGÍVEL PARA EXCLUSÃO`, com backup restaurado e aprovação do titular, pode ser removido. A decisão deve ser reversível enquanto o projeto principal em Ohio continuar sendo o rollback da migração para São Paulo.

## Conclusão atual

- Organização do projeto principal: **MANTER**. Ela abriga o projeto de produção
  DZ23-Growth (`gwxejzommonyqdrbwaxr`; região a confirmar na F8) e o projeto
  antigo `ldenvqayxdgxkiawcgqu` (Ohio, `us-east-2`). O projeto antigo não pode ser
  excluído sem decisão explícita da dona, mesmo depois do cutover, porque é o
  rollback da migração.
- `DZ23 ENTERPRISE`: **MANTER até identificar os quatro projetos**.
- `dz23-consolidation-qa`: somente avaliar depois de concluir a migração/homologação e confirmar que não é rollback.

Nenhuma exclusão foi executada.
