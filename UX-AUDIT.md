# Auditoria de experiência — Campanha 4

> **Reauditoria Onda 7 — 2026-07-26 — base `5339df2`**
>
> Este documento preserva abaixo a fotografia histórica feita na base `3d01d9e`. Ela não deve ser lida como o estado atual sem considerar estas correções verificadas:
>
> - U10 foi corrigido: o router declara rotas canônicas sob `/dashboard/*` e mantém os caminhos antigos como aliases (`src/app/router.tsx:216`, `src/app/router.tsx:280-335`).
> - Sign possui criação operacional de envelope na superfície atual (`src/pages/SignPage.tsx:74`, `src/components/sign/SignEnvelopeTable.tsx:43-118`).
> - Fiscal possui configuração por empresa, certificado A1, importação de produtos por NF-e e formulários guiados de CT-e/MDF-e; a comprovação externa ainda depende de credencial e dados válidos de homologação.
> - Contatos, Produtos, Financeiro e as listas de ponto, férias e holerites do Portal do Colaborador agora apresentam cartões próprios abaixo de 768 px, preservando as mesmas ações das tabelas desktop (`src/pages/ContactsPage.tsx`, `src/pages/ProductsPage.tsx`, `src/pages/FinancePage.tsx`, `src/pages/EmployeePortalPage.tsx`). A interação está coberta em `src/pages/responsive-business-lists.test.tsx`.
> - Relatórios apresenta cada registro como campos rotulados no celular, mantendo tabela no desktop e CSV para o conjunto completo (`src/pages/ReportsPage.tsx`).
> - Documentos reais removeu jargão de infraestrutura, passou a orientar primeiro envio, diferenciar carregamento/erro/vazio e oferecer cartões mobile com abertura do arquivo (`src/pages/DocumentsPage.tsx`).
> - O componente CRUD compartilhado agora usa cartões rotulados no celular, corrigindo de uma vez Agentes, Campanhas, Contratos, catálogo local de Documentos, Base de Conhecimento, Compras e Ordens de Serviço (`src/components/common/CrudTable.tsx`).
> - Estoque ganhou cartões mobile para produtos e histórico, preservando entrada, saída, histórico e configuração sem comprimir nove colunas (`src/pages/InventoryPage.tsx`).
> - Configurações substitui as 16 opções internas simultâneas por um único seletor no celular, renomeia rótulos técnicos e apresenta membros da equipe em cartões com papel, status e remoção (`src/pages/SettingsPage.tsx`).
> - A lista de conexões do WhatsApp apresenta cartões mobile, estados em português e remoção acessível sem tabela de largura mínima (`src/pages/WhatsappProvidersPage.tsx`).
> - Fiscal apresenta vendas pendentes e documentos em cartões mobile, preservando emissão, download de XML/DANFE, atualização e cancelamento (`src/pages/FiscalPage.tsx`).
> - PDV apresenta vendas e movimentos de caixa em cartões mobile; comprovante, cancelamento e conceitos de retirada/suprimento permanecem acionáveis sem tabela larga (`src/pages/PosPage.tsx`).
>
> Permanecem válidos os achados não contraditos por esta reauditoria, especialmente provas autenticadas em 390 px e integrações que dependem de ciclos externos reais.

Data: 2026-07-26  
Base exigida: `3d01d9e`  
Branch auditada: `campanha/onda-4`  
Método: inventário estático integral do router e inspeção das superfícies alcançáveis. Quando não existe teste ou evidência suficiente para provar um critério, ele é marcado como não provado; ausência de evidência não conta como aprovação.

## Critérios

- U1 linguagem de negócio; U2 vazio orientado; U3 erro acionável; U4 confirmação destrutiva; U5 exemplo/máscara; U6 dependência antecipada; U7 carregamento visível; U8 primeiro acesso guiado; U9 390 px; U10 rotas portuguesas sob `/dashboard/*`.
- `NP`: critério não provado por teste/renderização. `—`: não aplicável à tela.

## Achados transversais

| Prioridade | Achado | Evidência |
|---|---|---|
| QUEBRA-USO | U10 falha em toda a aplicação autenticada: as rotas são `/contacts`, `/tasks`, `/calendar`, `/inbox`, sem prefixo `/dashboard` e sem redirecionamento permanente. | `src/app/router.tsx:266-287` |
| QUEBRA-USO | O primeiro acesso coleta cinco blocos, mas não conclui conexão do WhatsApp, ativação da Sofia e primeira conversa dentro do assistente. | `src/pages/OnboardingPage.tsx:42`, `src/pages/OnboardingPage.tsx:103-113`, `src/pages/OnboardingPage.tsx:226-248` |
| QUEBRA-USO | Trace ainda exige que a pessoa “conecte o Traccar” e use a tela de integrações; isso contradiz o módulo DZ23 gerenciado solicitado. | `src/pages/TracePage.tsx:35-37` |
| QUEBRA-USO | Sign anuncia assinatura, mas a página não oferece criação de envelope/signatário; o caminho T7 não existe na superfície. | `src/pages/SignPage.tsx:38-50` |
| ATRAPALHA | U1 tem violações visíveis: `tenant`, `provider`, `webhook`, `endpoint`, `token`, `payload`, `hash`, `deploy` aparecem em telas de usuário e administração. | `src/pages/ConsultasPage.tsx:92`, `src/pages/DocumentsPage.tsx:39-41`, `src/pages/TracePage.tsx:37-66`, `src/pages/admin-master/pages.tsx:601-956` |
| ATRAPALHA | Há vazios sem explicação/primeira ação em documentos, portais, Trace, Device Hub, Developer e Admin Master. | `src/pages/DocumentsPage.tsx:41`, `src/pages/EmployeePortalPage.tsx:202-468`, `src/pages/TracePage.tsx:49-57`, `src/pages/DeviceHubPage.tsx:297`, `src/pages/admin-master/pages.tsx:689` |
| ATRAPALHA | Várias tabelas dependem de rolagem horizontal ou não possuem prova a 390 px. | `src/pages/ContactsPage.tsx:117-159`, `src/pages/FinancePage.tsx:457`, `src/pages/EmployeePortalPage.tsx:276-432` |
| ATRAPALHA | Existem mensagens genéricas como “Falha ao...” sem causa e próximo passo específico. | `src/pages/DocumentsPage.tsx:39-40`, `src/pages/TracePage.tsx:50`, `src/pages/admin-master/pages.tsx:661` |

## Inventário de telas públicas e de acesso

| Rota | Tela | Resultado U1–U10 | Classe |
|---|---|---|---|
| `/` | Landing | U7/U9 NP | POLIMENTO |
| `/auth/login` | Login | U5/U9 NP | ATRAPALHA |
| `/auth/register` | Cadastro | U5/U9 NP | ATRAPALHA |
| `/auth/forgot`, `/auth/forgot-password` | Recuperar senha | U5/U9 NP | ATRAPALHA |
| `/auth/reset` | Nova senha | U5/U9 NP | ATRAPALHA |
| `/onboarding/first-login` | Primeiro login | U8 falha, U9 NP | QUEBRA-USO |
| `/auth/invite` | Convite | U2/U3/U9 NP | ATRAPALHA |
| `/auth/accept`, `/auth/accept-invite` | Aceitar convite | U9 NP | ATRAPALHA |
| `/auth/session-expired` | Sessão expirada | U9 NP | POLIMENTO |
| `/select-company` | Escolher empresa | U2/U7/U9 NP | ATRAPALHA |
| `/onboarding` | Configuração inicial | U8 falha, U9 NP | QUEBRA-USO |
| `/sign/:token`, `/sign/:envelopeId/:signerId` | Assinatura pública | U3/U7/U9 NP | QUEBRA-USO |
| `/checkout`, `/pricing/checkout` | Contratação | U3/U5/U9 NP | ATRAPALHA |
| `/checkout/success` | Compra concluída | U9 NP | POLIMENTO |
| `/checkout/cancel` | Compra interrompida | U9 NP | POLIMENTO |

Aliases `/pricing` e `/precos` apenas redirecionam; não são telas independentes. Rotas de desenvolvimento `/sofia-lab`, `/dev/backfill` e `/dev/diagnostics` não existem no build de produção, mas precisam permanecer inacessíveis fora de desenvolvimento (`src/app/router.tsx:160-177`).

## Inventário das telas da empresa

Todas as linhas abaixo falham U10 enquanto não existir rota canônica portuguesa sob `/dashboard/*` e redirecionamento permanente das rotas antigas.

| Rota atual | Tela | Outros critérios que falham ou não estão provados | Classe |
|---|---|---|---|
| `/dashboard` | Painel inicial | U2/U7/U9 NP | ATRAPALHA |
| `/crm` | Funil comercial | U2/U3/U7/U9 NP | ATRAPALHA |
| `/contacts` | Contatos | U9: tabela horizontal; vazios internos U2 | QUEBRA-USO |
| `/products` | Produtos | U2/U3/U5/U7/U9 NP | QUEBRA-USO |
| `/tasks` | Tarefas | U2/U3/U7/U9 NP | ATRAPALHA |
| `/whatsapp` | WhatsApp | U1 “Evolution/QR Code”; U3/U6/U9 NP | QUEBRA-USO |
| `/whatsapp/provedores` | Conexões do WhatsApp | U1 “provider/API/webhook/instância”; U3/U5/U9 | QUEBRA-USO |
| `/inbox` | Conversas | U2/U3/U7/U9 NP | QUEBRA-USO |
| `/sofia` | Sofia | U1/U3/U6/U7/U9 NP | QUEBRA-USO |
| `/sofia/premium` | Recursos Sofia | U6/U9 NP | ATRAPALHA |
| `/automations` | Automações | U1 “backend”; U6/U9 NP | QUEBRA-USO |
| `/white-label` | Marca e aparência | U3 genérico; U4/U5/U7/U9 NP | ATRAPALHA |
| `/finance` | Financeiro | U9 tabela horizontal; U4/U5 NP | QUEBRA-USO |
| `/settings` | Configurações | U1 “Billing”; U4/U5/U9 NP | QUEBRA-USO |
| `/settings/integrations` | Serviços conectados | U1 “integração/API”; U2/U3/U6/U9 NP | QUEBRA-USO |
| `/settings/integrations/oauth/callback` | Retorno de conexão | U1 “OAuth”; U3/U9 NP | ATRAPALHA |
| `/settings/integrations/:provider` | Configurar serviço | U1 “provider/API key/webhook/token”; U3/U5/U6/U9 | QUEBRA-USO |
| `/modules` | Módulos | U6 preço/dependência não provados; U9 NP | QUEBRA-USO |
| `/pos` | Vendas/PDV | U2/U3/U5/U6/U9 NP | QUEBRA-USO |
| `/inventory` | Estoque | U2/U3/U5/U7/U9 NP | ATRAPALHA |
| `/calendar` | Agenda | U3 “Nenhum funil configurado” sem atalho; U9 NP | QUEBRA-USO |
| `/fiscal` | Notas fiscais | U1 “provider/payload”; U3/U5/U6/U9; provedor ainda parcial | QUEBRA-USO |
| `/ordens-servico` | Ordens de serviço | U2/U3/U5/U7/U9 NP | ATRAPALHA |
| `/compras` | Compras | U2/U3/U5/U7/U9 NP | ATRAPALHA |
| `/documentos` | Documentos | U1 “server-side/MIME/SHA-256”; U2/U3/U9 | QUEBRA-USO |
| `/contratos` | Contratos | U2/U3/U4/U5/U9 NP | ATRAPALHA |
| `/contratos/modelos` | Modelos de contrato | U2/U3/U4/U5/U9 NP | ATRAPALHA |
| `/relatorios` | Relatórios | U2/U3/U7/U9 NP | ATRAPALHA |
| `/base-conhecimento` | Base de conhecimento | contrato bloqueado; U2/U3/U6/U9 | QUEBRA-USO |
| `/agentes` | Agentes | contrato bloqueado; U1/U2/U3/U6/U9 | QUEBRA-USO |
| `/campanhas` | Campanhas/transmissões | declara ausência de envio real; U2/U3/U6/U9 | QUEBRA-USO |
| `/restaurante` | Restaurante | contrato bloqueado em API mode; U6/U9 | QUEBRA-USO |
| `/recuperacao-leads` | Recuperação de leads | contrato bloqueado; U6/U9 | QUEBRA-USO |
| `/documentos-financeiros` | Documentos financeiros | contrato bloqueado; U6/U9 | QUEBRA-USO |
| `/credito` | Crédito | contrato bloqueado; U6/U9 | QUEBRA-USO |
| `/consultas` | Consultas | U1 “tenant”; U2/U9 | ATRAPALHA |
| `/device-hub` | Dispositivos | contrato bloqueado e vazios U2; U9 | QUEBRA-USO |
| `/developers` | Desenvolvedores | linguagem técnica é inerente, mas vazios/erros U2/U3 e U9 NP | ATRAPALHA |
| `/health-score` | Saúde do negócio | contrato bloqueado; U2/U3/U9 | QUEBRA-USO |
| `/monitoring` | Monitoramento | contrato parcial; U1/U2/U3/U9 | QUEBRA-USO |
| `/templates` | Modelos globais | contrato bloqueado; U2/U3/U9 | QUEBRA-USO |
| `/portal-cliente` | Portal do cliente | bloqueado em API mode; U2/U3/U9 | QUEBRA-USO |
| `/portal-colaborador` | Portal do funcionário | bloqueado em API mode; vazios U2; tabelas U9 | QUEBRA-USO |
| `/skills/:slug` | Solução por segmento | U2/U3/U6/U9 NP | ATRAPALHA |
| `/sign` | Assinaturas | sem criação operacional na página; U2/U3/U6/U9 | QUEBRA-USO |
| `/trace` | Rastreamento | exige Traccar externo; U1/U2/U3/U6/U7/U9 | QUEBRA-USO |
| `/planos`, `/plans` | Plano e cobrança | rota duplicada; U6/U9 NP | ATRAPALHA |

Rotas antigas de segmentos (`/barbearia`, `/clinica`, `/loja`, `/oficina`, `/pet-shop`, `/academia`, `/imobiliaria`) são aliases de `/skills/:slug`; `/integrations` e `/integrations/legacy` são aliases da tela de serviços. Hoje usam `Navigate replace`, não resposta HTTP 301, então não satisfazem literalmente U10 (`src/app/router.tsx:275-276`, `src/app/router.tsx:297-304`).

## Inventário Admin e Admin Master

As 13 rotas `/admin*` legadas compartilham `PlatformAdminPage` e falham U1/U2/U3/U7/U9/U10; a própria tela mostra “tenant”, “provider” e “webhook” (`src/pages/admin/PlatformAdminPage.tsx:17-82`, `src/pages/admin/PlatformAdminPage.tsx:164-278`).

| Rota | Tela | Falhas | Classe |
|---|---|---|---|
| `/admin-master/overview` | Visão geral | U1/U2/U3/U7/U9/U10 | ATRAPALHA |
| `/admin-master/tenants` | Organizações | U1 “tenant”; U2/U3/U7/U9/U10 | QUEBRA-USO |
| `/admin-master/companies` | Empresas | U2/U3/U7/U9/U10 | ATRAPALHA |
| `/admin-master/users` | Usuários | U1 “tenant”; tabela U9; U10 | ATRAPALHA |
| `/admin-master/plans` | Planos | U2/U3/U4/U5/U9/U10 NP | ATRAPALHA |
| `/admin-master/billing` | Cobrança global | U1 “Billing”; U2/U3/U9/U10 | ATRAPALHA |
| `/admin-master/integrations` | Serviços da plataforma | U1 “provider/token/endpoint/tenant”; U2/U3/U9/U10 | QUEBRA-USO |
| `/admin-master/api-keys` | Chaves técnicas | U1 “API key/token/tenant”; U2/U3/U4/U9/U10 | QUEBRA-USO |
| `/admin-master/webhooks` | Avisos automáticos | U1 “webhook/provider/endpoint/tenant”; vazio U2; erro U3; U9/U10 | QUEBRA-USO |
| `/admin-master/services` | Serviços | U1/U2/U3/U7/U9/U10 | ATRAPALHA |
| `/admin-master/audit` | Auditoria | U1 “tenant”; tabela U9; U10 | ATRAPALHA |
| `/admin-master/logs` | Registros técnicos | U1/U2/U3/U9/U10 | ATRAPALHA |
| `/admin-master/health` | Saúde da plataforma | U1 “provider”; U2/U3/U7/U9/U10 | ATRAPALHA |
| `/admin-master/sofia` | Uso da Sofia | U1 “tenant/token/storage”; tabela U9; U10 | QUEBRA-USO |
| `/admin-master/storage` | Arquivos | U1 “tenant/storage”; U2/U3/U9/U10 | ATRAPALHA |
| `/admin-master/ai-memory` | Memória da IA | U1 “backend/RBAC/tenant”; contrato pendente; U2/U3/U10 | QUEBRA-USO |
| `/admin-master/automation` | Automações | U1 “tenant”; U2/U3/U4/U9/U10 | ATRAPALHA |
| `/admin-master/security` | Segurança | U1/U2/U3/U4/U9/U10 NP | ATRAPALHA |
| `/admin-master/settings` | Configurações da plataforma | U1/U2/U3/U4/U5/U9/U10 NP | ATRAPALHA |

## Teste do leigo — estado inicial

| Tarefa | Caminho observado | Passos | Decisões | Resultado |
|---|---|---:|---:|---|
| T1 Conectar WhatsApp | Menu → WhatsApp → Conectar → escolher Evolution/Meta → informar credenciais ou gerar QR → celular → confirmar estado | 6+ | 3+ | **FALHA**: exige entender Evolution, Meta, API, instância e QR (`WhatsappPage.tsx:255-266`, `WhatsappProvidersPage.tsx:440`). |
| T2 Sofia responder | WhatsApp → conectar → Provedores → Ativar Sofia → Sofia → configurar atendimento → testar | 6+ | 4+ | **FALHA**: configuração fragmentada e dependência não antecipada (`WhatsappProvidersPage.tsx:468`, `OnboardingPage.tsx:103-113`). |
| T3 Cliente e venda | Menu → Contatos → Novo cliente → salvar → menu → PDV → nova venda → cliente/produtos → concluir | 7+ | 5+ | **FALHA**: troca de módulo e dependências de produto/estoque/fiscal não são guiadas (`ContactsPage.tsx:90`, router `:266`, `:284`). |
| T4 Conversas de hoje | Menu → Conversas → escolher canal/filtro/data → abrir conversa | 4 | 2 | **NÃO PROVADO**: rota existe, mas vazio, erro e 390 px não têm prova integral (`router.tsx:271`). |
| T5 Emitir nota | Menu → Fiscal → conectar serviço → voltar → escolher venda → tipo → conferir cadastro tributário → emitir | 7+ | 5+ | **FALHA**: linguagem técnica e conexão fiscal parcial; eNotas ainda não roteia emissão (`FiscalPage.tsx:173-215`). |
| T6 Logo e cores | Menu → Configurações → Aparência ou White Label → logo → cor → salvar | 5 | 2 | **NÃO PROVADO**: há dois caminhos concorrentes e erros genéricos (`SettingsPage.tsx:997-1050`, `WhiteLabelPage.tsx:41-71`). |
| T7 Documento para assinar | Menu → Sign → criar envelope → signatário → enviar | — | — | **FALHA** no primeiro passo operacional: a tela só descreve assinatura (`SignPage.tsx:38-50`). |
| T8 Convidar funcionário | Menu → Configurações → Equipe → Convidar usuário → dados → enviar | 5 | 2 | **PASSA ESTÁTICO**, falta prova a 390 px/E2E (`SettingsPage.tsx:678`, `SettingsPage.tsx:761`). |
| T9 Ver custo do mês | Menu → Planos ou Configurações → Billing/Plano → localizar total do mês | 3 | 1 | **NÃO PROVADO**: rótulo técnico e duas superfícies concorrentes (`SettingsPage.tsx:111`, `SettingsPage.tsx:1410-1468`). |
| T10 Rastrear veículo | Menu → Trace → Configurar Traccar → URL/token/segredo → sincronizar → escolher dispositivo | 7+ | 4+ | **FALHA**: exige infraestrutura e termos técnicos; não permite apenas cadastrar o rastreador (`TracePage.tsx:35-51`). |

Resultado inicial: **1/10 passa apenas por inspeção estática; 4/10 não estão provados; 5/10 falham de forma objetiva.** Nenhuma tarefa possui ainda prova E2E completa em viewport de 390 px.

## Fila resultante

1. QUEBRA-USO: fundação de linguagem/estados/erros/confirmação/carregamento/dependência/máscaras.
2. QUEBRA-USO: WhatsApp, depois Sofia e Conversas, um commit por módulo.
3. QUEBRA-USO: CRM/Contatos, Agenda, Financeiro e Fiscal.
4. QUEBRA-USO: Documentos/Sign, White Label, Trace, Configurações e Admin Master.
5. QUEBRA-USO: onboarding persistido que conclui empresa → WhatsApp → Sofia → primeira conversa.
6. QUEBRA-USO: rotas canônicas em português sob `/dashboard/*`, mantendo compatibilidade das antigas.
7. REVALIDAÇÃO: os dez caminhos em 390 px, duas suítes integrais e DoD completo.
