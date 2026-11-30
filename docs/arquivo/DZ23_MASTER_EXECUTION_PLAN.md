# Plano mestre de execução — ecossistema DZ23

> Arquivado na F0-B7: o objetivo deste plano (plataforma de beleza e bem-estar "DZ23 Studio", com Barber/Beleza e marketplace multiárea) está fora da v1. O produto atual é o ERP enxuto DZ23 descrito em `PLANO-MESTRE.md`. Os gates de núcleo citados aqui (CI executável, Stripe Connect, região do Supabase, healthcheck do Coolify) seguem rastreados em `docs/audit/ECOSYSTEM_AUDIT.md`. Na F0-B6 saiu a antiga Fase 5 (marketplace multiárea); as fases seguintes foram renumeradas na F0-B7.

> Documento histórico; o produto atual não inclui Barber/Beleza nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

**Data:** 2026-11-23
**Status:** planejamento aprovado como base de trabalho; execução destrutiva, migração e deploy continuam condicionados aos gates abaixo.
**Escopo:** Core/Admin Master, Barber, Beleza, infraestrutura, integrações e futura plataforma DZ23 Studio.

## Objetivo de produto

Construir uma plataforma única de gestão para negócios de beleza e bem-estar, com uma experiência autenticada compartilhada e temas verticais como Barber, Tattoo Studio, Salão de Beleza, Nails Design, Massagem e outros.

O produto terá três camadas:

1. **Operação:** agenda, clientes, equipe, serviços, estoque, caixa, relatórios e automações.
2. **Descoberta:** vitrines públicas, busca por região/serviço, perfis e aquisição de clientes.

O nome de trabalho recomendado é **DZ23 Studio**. Barber e Beleza não serão apagados; podem continuar como vitrines e rollback durante a transição.

## Estado atual auditado

- O endpoint público Stripe Connect continua divergente do código local e retornou 404 na última sonda.
- O catálogo local foi alinhado aos valores aprovados, mas Price IDs/ambiente remoto ainda exigem homologação.
- Coolify/Evolution apresentam divergência entre estado visual e sondas públicas; não reiniciar, aplicar configuração ou excluir serviços sem evidência adicional.
- Supabase regional ainda não está em São Paulo; a migração exige runbook, backup e ensaio.
- Alterações locais do MFA Admin Master e `inventory.json` foram preservadas e não foram incluídas nos commits da auditoria.

## Fases e gates

### Fase 0 — congelamento e inventário

- Congelar mudanças de schema, billing e infraestrutura fora de branches de trabalho.
- Registrar SHA, branch, variáveis por nome, migrations, domínios, webhooks e dependências.
- Separar claramente código local, artefato publicado e configuração remota.

**Saída:** inventário revisado e lista de divergências sem segredo/PII.

### Fase 1 — fundação operacional

- Corrigir o pipeline de CI/runner antes de usar checks como gate.
- Fazer a suíte do Core terminar com relatório completo ou separar explicitamente testes que exigem dependência externa.
- Executar typecheck, build, testes de segurança, migração e contratos nos três repositórios.
- Resolver o healthcheck Coolify e confirmar `Running/Healthy` em homologação.

**Gate:** nenhum release se CI não executar steps reais, o backend não produzir relatório final ou o healthcheck continuar inconfiável.

### Fase 2 — contratos compartilhados

- Definir tenant, organização, unidade, perfil vertical e permissões.
- Padronizar autenticação, seleção de organização, MFA, auditoria e isolamento RLS.
- Definir contratos idempotentes de Stripe, Connect, Evolution e Google Calendar.
- Definir catálogo único de planos/ciclos e fonte de verdade de preços.

**Gate:** contratos versionados, testes de autorização e matriz de migração aprovados.

### Fase 3 — DZ23 Studio dashboard

- Extrair primeiro os módulos comuns: agenda, clientes, profissionais, serviços, estoque, financeiro e configurações.
- Habilitar módulos específicos por entitlements/tema, sem duplicar autenticação ou cobrança.

**Gate:** paridade funcional e visual aceita em homologação com dados sintéticos e rollback para cada vertical.

### Fase 4 — pagamentos e integrações

- Promover e validar a rota Stripe Connect com segredo separado, assinatura, idempotência e handlers de negócio.
- Recriar/configurar Price IDs reais e conferir valores remoto/localmente.
- Homologar Evolution/Sofia com mensagens texto-texto, áudio-áudio e fallback híbrido.
- Homologar OAuth/Google Calendar e webhooks de sincronização.

**Gate:** cada integração deve ter teste positivo, negativo, replay/idempotência e evidência de produção/homologação.

### Fase 5 — dados e região

- Criar Supabase de destino em São Paulo.
- Fazer backup verificável de banco, Auth, Storage e configuração.
- Ensaiar migração em ambiente isolado e comparar contagens, checksums, RLS, OAuth, webhooks e jobs.
- Executar cutover com janela, smoke tests e rollback para o projeto antigo.
- Só depois avaliar arquivamento de projetos antigos.

**Gate:** aceite funcional, segurança, latência e rollback testado; nenhuma exclusão antes do período de retenção acordado.

### Fase 6 — lançamento controlado

- Deploy por SHA imutável e ambiente.
- Monitorar saúde, erros, filas, webhooks, pagamentos, latência e conversão.
- Expandir gradualmente e manter rollback documentado.

**Gate:** todos os P1 fechados, CI executável, smoke público verde e evidência de observabilidade.

## Prioridade de riscos

1. P1 — artefato público divergente do código auditado.
2. P1 — Stripe Connect não comprovado em produção.
3. P1 — Coolify/Evolution com estado operacional divergente.
4. P1 — região Supabase e migração de dados.
5. P1 — CI sem runner/steps executáveis.
6. P2 — unificação de dashboard e paridade visual.

## Regra de mudança

Nenhuma correção deve ser feita apenas para silenciar um teste. Toda mudança precisa declarar: requisito, evidência, impacto, teste de regressão, plano de deploy e rollback. Alterações de usuário fora do escopo do lote devem permanecer intocadas.

## Artefatos de referência

- `docs/audit/ECOSYSTEM_AUDIT.md`
- `docs/deployment/RELEASE_CANDIDATE_2026-11-23.md`
- `docs/deployment/DEPLOYMENT_RUNBOOK.md`
- `docs/deployment/ROLLBACK_PLAN.md`
- `docs/deployment/SUPABASE_REGION_MIGRATION_RUNBOOK.md`
- `docs/deployment/SUPABASE_ORGANIZATION_DELETION_GATE.md`
