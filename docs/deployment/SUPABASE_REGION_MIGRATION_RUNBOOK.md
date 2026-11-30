# Runbook — migração do Supabase para São Paulo

Status: `PLANEJADO — BLOQUEADO ATÉ O NOVO PROJETO EXISTIR`

## Motivo

O projeto atual está em `East US (Ohio) / us-east-2`, enquanto o servidor de produção está no Brasil. O destino aprovado para reduzir latência entre aplicação e banco é `South America (São Paulo) / sa-east-1`.

Esta mudança exige um novo projeto Supabase. A região de um projeto existente não é alterada in-place.

## Evidência do inventário

- O dashboard do Supabase exibiu `Primary Database — East US (Ohio) — us-east-2`.
- Os repositórios do DZ23 (`dz23-ia` e `dz23-plataforma`) declaram configuração Supabase separando variáveis públicas (`VITE_*`) de credenciais de servidor.
- O Core mantém migrations do backend em `backend/api/src/database/migration/scripts`; elas são a fonte do schema do produto.

## Decisão operacional

1. Criar um novo projeto Supabase em São Paulo, na mesma organização e com plano compatível.
2. Manter o projeto de Ohio intacto durante toda a homologação e por uma janela de rollback após o cutover.
3. Migrar banco, Auth e dados antes de trocar as variáveis do Coolify.
4. Reconfigurar manualmente os componentes que não são garantidos por uma restauração de banco: Storage/objetos, Auth URLs e provedores OAuth, Edge Functions, Realtime, extensões e integrações.
5. Só fazer o cutover depois de validar login, isolamento por tenant, Admin Master, PWA, webhooks, Sofia e Google Calendar.

## O que precisa ser decidido antes da criação

- Nome do novo projeto: sugestão `dz23-prod-sa-east-1`.
- Organização Supabase de destino.
- Plano/billing do projeto; a memória registra risco anterior de cota excedida.
- Senha inicial do banco: gerar uma senha nova e guardá-la somente no gerenciador de segredos/Coolify; não registrar no repositório ou no vault.
- Política de sessões: preservar sessões existentes ou exigir novo login. O caminho seguro e simples é exigir novo login após a troca do JWT; preservar sessões exige migrar o JWT secret original e aceitar a regeneração das chaves de API do projeto.

## Fases

### 1. Preparação sem impacto

- Congelar migrations e alterações de schema durante a janela de exportação.
- Registrar o projeto antigo como `SOURCE_OHIO` e o novo como `TARGET_SAO_PAULO` apenas em ambiente seguro.
- Exportar/confirmar backup do banco atual.
- Inventariar buckets, objetos, políticas de Storage, extensões, publicações Realtime, funções, URLs Auth, provedores OAuth, templates de e-mail e secrets de Edge Functions.

### 2. Provisionamento

- Criar o novo projeto em `sa-east-1`.
- Reaplicar configurações de Auth: Site URL, redirect URLs dos quatro sites, e-mail, Google OAuth e Calendar.
- Habilitar extensões e configurações necessárias antes das migrations.

### 3. Migração de dados

- Restaurar schema, dados, funções, triggers, policies e roles usando o caminho de backup/restore escolhido.
- Migrar usuários do Auth preservando hashes de senha.
- Verificar RLS com testes negativos de cross-tenant; não confiar apenas em uma cópia visual das policies.
- Recriar buckets e transferir objetos; conferir MIME, ACL/policies e URLs assinadas.
- Aplicar migrations pendentes do Core somente depois de a restauração base estar consistente.

### 4. Atualização do Coolify

Atualizar os secrets/variáveis de cada aplicação, sem colocar chaves de servidor em `VITE_*`:

- Core: URL Supabase pública e credenciais server-side usadas pelo backend.
- Admin Master e workers: apontar para o novo projeto somente no cutover coordenado.

Após salvar, redeployar e reiniciar os serviços. Não misturar URL do projeto novo com chave do projeto antigo.

### 5. Homologação obrigatória

- Login, logout, refresh, recuperação de senha e criação de conta.
- Admin Master com conta autorizada e conta comum.
- Isolamento entre empresas (tenants) e rejeição de acesso cross-tenant.
- Leitura pública, agendamento, Storage e Realtime.
- Checkout/assinatura, webhooks Stripe (SaaS e Connect) e idempotência.
- Sofia: texto→texto (a v1 não tem voz).
- Google OAuth e Google Calendar no Core.
- PWA: manifest, service worker, offline shell e atualização de versão.
- Health/readiness, logs sem segredos e métricas de erro.

### 6. Cutover e rollback

- Ativar manutenção curta ou bloquear escritas durante o backup final.
- Fazer backup final e aplicar delta, se o método escolhido suportar.
- Trocar variáveis no Coolify e redeployar os serviços e workers consumidores.
- Executar smoke tests e observar logs/erros.
- Em falha, restaurar as variáveis do projeto de Ohio, redeployar e investigar sem apagar o destino.
- Manter Ohio preservado até a janela de estabilidade ser encerrada pelo proprietário.

## Critérios de aceite

- Todos os serviços apontam consistentemente para o projeto de São Paulo.
- Usuários e dados esperados estão presentes.
- RLS e isolamento cross-tenant passam nos testes.
- OAuth, Storage, Realtime, webhooks e workers funcionam no destino.
- Nenhum segredo aparece em código, bundle público, logs ou documentação.
- Rollback para Ohio foi testado ou demonstrado com variáveis reversíveis.

## Bloqueios atuais

- O novo projeto São Paulo ainda não foi criado. O painel lista um projeto `dz23-consolidation-qa`, mas ele também está em `us-east-2` e não deve ser confundido com o destino regional.
- A organização exibe cota excedida no ciclo anterior e aviso de possível restrição dos projetos em 01/12/2026; regularizar a organização antes de iniciar o cutover.
- Não há CLI Supabase disponível no PATH desta estação; a migração deverá usar o fluxo documentado da plataforma/CLI instalada no ambiente operacional.
- Não aplicar alterações no projeto de Ohio para “preparar” a região: ele será a fonte e o fallback.
