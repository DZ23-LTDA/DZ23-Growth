# BACKLOG — Reconhecimento técnico DZ23

## CAMPANHA 4 — EXPERIÊNCIA PARA USUÁRIO LEIGO (2026-07-26)

Auditoria integral: `UX-AUDIT.md`. Resultado inicial: 1/10 caminhos passa apenas por inspeção estática, 4/10 não estão provados e 5/10 falham objetivamente; nenhum tem prova E2E completa em 390 px.

### BLOQUEIA-ENTREGA

- ✅ UX-00 — Fundação reutilizável: glossário, estado vazio orientado, erro acionável, confirmação destrutiva, skeleton, aviso de dependência, máscaras e validadores.
- ✅ UX-INT-01 — Corrigir o caminho transversal de validação de credenciais: todos os provedores exibem a mesma indisponibilidade genérica. Reproduzir por provedor, preservar o erro seguro e acionável, e somente confirmar conexão após validação real do backend e do provedor.
  - O backend diferencia chave recusada, permissão insuficiente, limite, endpoint, DNS, TLS, timeout, indisponibilidade e rejeição sem devolver corpo, causa ou segredo do serviço externo.
  - “Validar e conectar” e “Testar agora” usam o mesmo tradutor acionável; conexão só é persistida após resposta válida do serviço e o reteste com falha persiste estado, horário, código seguro e auditoria no mesmo tenant/company.
  - Provas: fixtures HTTP e falhas de transporte controladas cobrem registry e validadores especializados; teste de serviço prova persistência/auditoria e isolamento A/B; duas suítes frontend de 98 arquivos/366 testes e backend integral de 160 arquivos/1.462 testes verdes.
- ⏸ UX-01 — WhatsApp compreensível sem termos de infraestrutura e testado em 390 px.
  - Concluído: escolha entre “WhatsApp por QR Code” e “WhatsApp oficial (Meta)”, seletor do número de envio por empresa, estados em linguagem comum, ações responsivas e remoção do controle sem ação.
  - Concluído no mobile: conexões cadastradas aparecem em cartões com número, estado em português, data e remoção, sem tabela horizontal.
  - Concluído em produção: validação autenticada no viewport móvel encontrou e corrigiu o estouro horizontal causado pela largura intrínseca de mensagens longas; após o deploy, `scrollWidth` e `clientWidth` ficaram iguais, sem rolagem lateral. Build, lint, typecheck e suíte frontend integral (98 arquivos/366 testes) verdes.
  - Estacionado externamente: o ciclo real conectar → escolher → enviar → receber exige a mensagem privada controlada da `BE-01` para Evolution e credenciais/número Meta válidos do proprietário; esses efeitos externos não são simulados nem disparados sem o insumo correspondente.
- ⏸ UX-02 — Sofia configurável no fluxo do WhatsApp, com dependências antecipadas.
  - Concluído: a tela principal lê e persiste no backend o número de envio da empresa; a Sofia é ativada por endpoints reais tanto no Evolution quanto no Meta e só aparece pronta após canal e rota company-scoped confirmados. A ativação Meta exige administrador, permissão de escrita, licença Sofia e conexão Meta validada antes de criar a rota automática; controles locais sem contrato foram removidos do modo API.
  - Provas: testes frontend cobrem a seleção explícita dos dois contratos; testes backend cobrem ativação Meta company-scoped, ausência de credencial e não exposição de segredos. OpenAPI com 280 rotas, frontend 98 arquivos/367 testes e backend 160 arquivos/1.464 testes verdes.
  - Estacionado externamente: a prova real receber → responder → transferir para humano depende das mensagens controladas e credenciais/números externos já registradas em `BE-01` e no bloqueio Meta; não é substituída por evento simulado.
- ⏸ UX-03 — Conversas de hoje com vazio, erro, carregamento e mobile provados.
  - Concluído: a fila agora diferencia carregamento com skeleton, falha com tentativa real, vazio com acesso direto à configuração do WhatsApp e atendimento carregado. Em telas pequenas, fila, conversa e dados do cliente viraram três abas acessíveis, sem comprimir três colunas nem exigir rolagem horizontal. O botão decorativo “Fila online” foi substituído por contagem informativa baseada na fila carregada.
  - Concluído em produção: prova autenticada no viewport móvel abriu a fila e uma conversa real nas abas dedicadas; `scrollWidth` e `clientWidth` permaneceram iguais, sem rolagem lateral. As ações “Assumir”, resposta e contexto do cliente são acessíveis sem comprimir colunas, e “Enviar” permanece desabilitado sem conteúdo.
  - Estacionado externamente: o ciclo real receber → assumir → responder → transferir → resolver depende da mensagem controlada registrada em `BE-01`; não será substituído por conversa simulada nem por envio não autorizado.
- ✅ UX-04 — CRM/Contatos e venda concluíveis sem alternância confusa entre módulos.
  - Concluído: o funil usa toda a largura disponível e distribui as cinco etapas sem barra horizontal; em telas menores reorganiza as colunas em grade responsiva. O limite global de largura e o limite duplicado de Configurações também foram removidos para evitar o mesmo corte nas outras páginas. Contatos ganhou cartões mobile com visualizar, editar e excluir sem depender da tabela horizontal.
  - Concluído em produção: no viewport móvel, foi cadastrado um contato técnico, criada uma oportunidade vinculada de R$ 123,45, aberta a ficha do card e marcada a venda como “Fechado ganho” contra o backend real. A validação revelou e corrigiu o clique consumido pelo arraste imediato; o `PointerSensor` agora exige movimento mínimo e o teclado continua suportado. O funil e os cartões permaneceram sem rolagem horizontal. Oportunidade e contato técnicos foram excluídos ao final e a empresa voltou ao estado anterior.
  - Provas: teste sensível usa interação real de ponteiro para abrir a ficha, além de lint, typecheck e build frontend verdes; deploy `1bda8f0` confirmado no recurso correto antes do ciclo produtivo.
- ⏸ UX-05 — Agenda, Financeiro e Fiscal com fluxo guiado e erros acionáveis.
  - Concluído no Financeiro: lançamentos passam a ter cartões mobile com detalhes, edição, mudança de status e exclusão, usando as mesmas ações da tabela desktop e sem rolagem horizontal obrigatória.
  - Concluído no Fiscal: o administrador instala o módulo na própria tela; escolhe Focus NFe ou eNotas por empresa; a escolha fica persistida e auditada; novas emissões usam o provedor escolhido e consulta/cancelamento permanecem presos ao provedor original. eNotas suporta ambiente de homologação ou produção, valida credencial + empresa emissora e retorna XML/DANFE apenas de domínios oficiais HTTPS.
  - Concluído: certificado A1 transmitido sem persistir arquivo/senha, para Focus NFe ou eNotas; importação idempotente de produtos e estoque por QR/chave de NF-e recebida, com CNPJ e tenant verificados.
  - Concluído no código: contratos de emissão, consulta e cancelamento de CT-e/MDF-e usam endpoints reais Focus NFe e validação fail-closed. A interface guiada rodoviária coleta emitente, rota, carga, chaves fiscais, frete/ICMS e veículo/RNTRC sem exigir JSON; eNotas fica explicitamente bloqueada para esses documentos porque não possui o contrato necessário.
  - Concluído na Agenda: o módulo foi instalado na empresa de prova; em modo API os responsáveis ativos agora vêm de `/api/users`, sem depender do estado local vazio. A tela antecipa falha ou ausência de equipe, direciona para o cadastro correto e explica em linguagem comum quando a confirmação por WhatsApp ainda não está disponível.
  - Concluído em produção no mobile: a Agenda carregou o responsável real, criou e removeu um agendamento pela API. O Financeiro criou uma conta a receber, atualizou o status de Aberta para Paga, recalculou os valores e excluiu o lançamento com confirmação; ambos voltaram ao estado anterior sem dados técnicos residuais. Deploy `8484af8` confirmado no recurso frontend correto.
  - Estacionado externamente: emitir e consultar CT-e/MDF-e reais depende de credencial fiscal de homologação e dados fiscais válidos da empresa. Em produção, o Fiscal foi instalado e comprovou o bloqueio acionável por CNPJ e Focus NFe ausentes; nenhuma emissão será simulada nem enviada sem essas dependências.
  - Concluído no mobile Fiscal/PDV: emissão por venda, consulta, XML/DANFE e cancelamento permanecem acessíveis em cartões; histórico de vendas, comprovante, cancelamento e movimentos de caixa não dependem mais de tabelas horizontais.
- ⏸ UX-06 — Documentos/Sign com criação e envio operacional de envelope.
  - Concluído em Documentos: upload e abertura reais preservados; linguagem de infraestrutura removida; carregamento, erro acionável, vazio orientado e cartões mobile implementados. Sign já possui criação operacional de envelope; pendente revalidar o ciclo externo completo de envio e assinatura.
  - Concluído em produção no mobile: Documentos e DZ23 Sign foram instalados para a empresa; a criação de envelope antecipa o PDF obrigatório e mantém a ação desabilitada até o arquivo ser conferido. Termos de infraestrutura foram removidos e o retorno após criação usa a rota canônica `/dashboard/assinaturas`. Deploy `e4e3278` confirmado no frontend correto.
  - Estacionado externamente: concluir envio → abertura pública → aceite → pacote de evidências depende de um PDF e destinatário controlados para a prova externa; não será substituído por aceite fictício nem mensagem para terceiro não autorizado.
- ✅ UX-07 — White Label com uma única porta de configuração.
  - Concluído: Marca e aparência agora vive somente em `Configurações → Aparência`, preservando a permissão `white_label.view`. O item concorrente saiu da navegação e os caminhos `/dashboard/marca` e `/white-label` apenas redirecionam para a porta canônica.
  - Concluído em produção no mobile: a empresa teve o nome técnico alterado, salvo pelo backend, confirmado após recarga e restaurado para `DZ23`. A rota antiga redirecionou para `/dashboard/configuracoes?section=aparencia`, com a seção Aparência selecionada no controle móvel e sem dados de prova residuais. Deploy `e285605` confirmado no frontend correto.
  - Provas: 10 testes direcionados de branding/navegação, frontend completo com 99 arquivos/369 testes, typecheck, lint e build verdes.
- ⏸ UX-08 — Trace nativo: cadastrar rastreador sem URL, token ou servidor Traccar do cliente.
  - Concluído: o Trace pede somente nome do veículo/equipamento e IMEI/ID; provisionamento, servidor e credenciais permanecem gerenciados no backend. Estados vazios, falhas de atualização e comandos remotos usam linguagem operacional, sem expor Traccar, forwarding, backend ou arquivos internos.
  - Concluído em produção no mobile: o módulo DZ23 Trace foi instalado, abriu o cadastro nativo e confirmou que a atualização fica indisponível até existir o primeiro rastreador, evitando a chamada sem credencial derivada. `TRACCAR_MANAGED_BASE_URL` e `TRACCAR_MANAGED_API_TOKEN` estão presentes no contêiner da API sem exposição dos valores. Deploys `106986e` e `8b98fea` confirmados no frontend correto.
  - Estacionado externamente: cadastrar → receber posição → sincronizar → visualizar viagem exige o IMEI/ID de um rastreador físico controlado. Não foi criado identificador fictício no serviço real porque a interface ainda não possui exclusão segura do equipamento.
  - Provas: 3 testes direcionados, frontend completo com 99 arquivos/370 testes, typecheck, lint e build verdes; o backend retornou listas tenant-scoped e o bloqueio pré-provisionamento foi reproduzido como `TRACKING_SERVICE_NOT_AVAILABLE` antes de ser antecipado na interface.
- ✅ UX-09 — Configurações e Admin Master sem jargão exposto ao usuário correspondente.
  - Concluído em Configurações: a central compartilhada permanece como entrada única; no celular as 16 subseções viraram um seletor legível, “Billing/API Keys/Webhooks/Push” foram renomeados e a equipe ganhou cartões mobile com as mesmas ações reais.
  - Concluído no Admin Master: a superfície continua explicitamente restrita ao operador da plataforma e preserva termos técnicos necessários a diagnóstico, integrações e segurança. Nas áreas operacionais, `tenant`, `billing`, `storage`, webhooks e siglas financeiras isoladas foram apresentados como organizações, cobrança, arquivos, avisos automáticos e rótulos explicados.
  - Concluído em produção no mobile: a Visão geral exibiu as novas métricas e a Memória da IA mostrou vazio seguro sem rota interna, RBAC ou instrução de backend. Deploy `39f3dcc` confirmado no frontend correto.
  - Provas: 6 testes direcionados do Admin Master, frontend completo com 99 arquivos/370 testes, typecheck, lint e build verdes.
- ⏸ UX-10 — Onboarding persistido: empresa → WhatsApp → Sofia → primeira conversa.
  - Concluído: empresa, preferências, prioridades e atendimento são persistidos de forma idempotente pelo backend e o primeiro acesso obrigatório não pode ser pulado. O retorno para WhatsApp agora usa a rota canônica.
  - Concluído no lifecycle: validar o canal e, quando solicitado, a rota company-scoped da Sofia avança para `conversation_pending`, sem declarar o onboarding concluído. Atendimento orienta a última etapa e somente a primeira conversa real grava `completedAt` e `activationStatus=complete` nas preferências da empresa.
  - Estacionado externamente: provar em produção novo primeiro acesso → perfil → QR/conexão → ativação Sofia → mensagem recebida exige uma nova empresa de onboarding e um número/mensagem controlados. A empresa de validação atual já concluiu o primeiro acesso e não será adulterada para simular o ciclo.
  - Provas: 11 testes direcionados de onboarding/WhatsApp/Atendimento, frontend completo com 100 arquivos/372 testes, typecheck, lint e build verdes. Deploy `5afc2b2` confirmado no frontend correto.
- ✅ UX-11 — Rotas canônicas portuguesas sob `/dashboard/*`; navegação interna usa os novos caminhos, aliases antigos redirecionam no router e acessos diretos recebem HTTP 301 no Nginx.
- ⏸ UX-12 — Revalidar T1–T10 em 390 px; todos devem passar sem documentação.
  - Concluído no código: Contatos, Produtos, Estoque, PDV, Fiscal, Financeiro, Relatórios, Documentos e Portal do Colaborador (ponto, férias/folgas e holerites) possuem visualizações mobile dedicadas e testes de interação. O CRUD compartilhado estende cartões mobile a Agentes, Campanhas, Contratos, Base de Conhecimento, Compras e Ordens de Serviço. Pendente: prova visual autenticada do conjunto completo em viewport real de 390 px.
  - Estacionado externamente em `UX12-01`: a sessão autenticada expirou tanto no navegador interno quanto no Chrome; o Chrome preservou apenas o e-mail e o formulário recusou entrada sem senha. Nenhuma credencial foi inspecionada ou redefinida. A prova poderá continuar assim que o usuário autenticar uma aba de `www.dz23.com.br`.

### IMPORTANTE

- ✅ OBS-01 — Ingestão/persistência tenant-safe de métricas de serviços, filas e jobs, com teste A/B.
  - Snapshot tipado por empresa aceita somente fontes e estados conhecidos, limita volume e valores, rejeita horário futuro, persiste no PostgreSQL e é idempotente por `tenant_id + company_id + request_id`.
  - `GET/POST /api/observability/metrics` exigem autenticação e permissões de leitura/escrita do workspace. A resposta omite organização, ator e request ID; a interface consome apenas o último snapshot real e permanece vazia antes da primeira coleta.
  - Prova A/B dirigida: a empresa A ingeriu e leu serviços, filas e jobs; a empresa B recebeu `null`. Migração `20260727120000` aplicada em produção, 54/54 sem pendências; API e frontend no commit `6502748`.
  - Evidências locais: 11 testes dirigidos do domínio/rotas de observabilidade, frontend 100 arquivos/372 testes, typechecks, lints, builds e validação de 54 migrações verdes. A suíte backend integral excedeu duas janelas de 5 minutos sem emitir resultado final; não é reivindicada como aprovada nesta execução.
- ✅ SCOPE-01 — Escopo de Trace, Fiscal e Sign auditado contra o pedido original.
  - Trace entrega o T10 sem substituir o mundo físico: cadastro confirma o rastreador no Traccar gerenciado, sincroniza dispositivos/posições/viagens, abre coordenada no mapa, cria cerca, recebe eventos assinados e mantém dados por empresa (`backend/api/src/plugins/public-tracking.ts:50-151`, `src/pages/TracePage.tsx:35-64`). Falta somente a prova com IMEI/posição reais. Comandos físicos continuam corretamente indisponíveis pela política D1-02, não fazem parte de “rastrear um veículo”.
  - Fiscal entrega o T5 com emissão, consulta, XML/DANFE, atualização e cancelamento confirmados pelo serviço fiscal, certificado A1 e importação de NF-e recebida (`backend/api/src/plugins/public-fiscal-focus.ts:178-313`, `src/pages/FiscalPage.tsx:185-269`). O contrato cobre NF-e, NFC-e, NFS-e, CT-e e MDF-e; a emissão produtiva permanece estacionada somente até credencial/homologação fiscal real.
  - Sign também foi conferido por exigência da auditoria original: o envelope aceita participantes com papel `witness` no backend (`backend/api/src/plugins/public-signing.ts:20`) e “Testemunha” na tela (`src/components/sign/SignerManager.tsx:23-29`), inclusive duas ou mais até o limite de 50 participantes. Não há lacuna de título executivo por ausência de testemunhas.
  - Conclusão: as fundações não são menores que o escopo pedido. As limitações restantes são provas externas já estacionadas, e nenhuma função foi reclassificada como falsa ou concluída apenas por documentação.


Data da coleta: 2026-07-25  
Escopo: `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia`  
Branch/HEAD auditado: `main` / `b80e0756d643cafbc8165b64dbb70f8a5ce94de0`

Este backlog registra somente fatos observados no código, testes e runtime durante
o reconhecimento. Não foram executadas correções, migrations ou alterações de
infraestrutura.

## BLOQUEIA-ENTREGA

### ✅ F0-00 — Inventariar comercialização self-service

- Inventário com evidência arquivo/linha entregue em `F0-INVENTARIO.md`.
- Planos públicos, cadastro, checkout Woovi/Stripe, webhooks idempotentes e
  provisionamento automático já existem. Produção usa Woovi e oferece Starter,
  Professional e Business; Enterprise fica fail-closed sem preço configurado.
- Falta somente prova financeira externa controlada, estacionada por envolver
  pagamento real; isso não autoriza inventar compra nem usar credencial alheia.

### ✅ Corrigir a suíte frontend integral

- Evidência de execução: `npm run test` terminou com exit code 1, 72/73 arquivos
  aprovados e 256/258 testes aprovados.
- Falha Resend: timeout no caso iniciado em
  `src/components/integrations/SelfServiceIntegrationPanel.test.tsx:40`.
- Falha SMTP: o teste digita o host em
  `src/components/integrations/SelfServiceIntegrationPanel.test.tsx:84` e valida
  `smtp.example.com` em
  `src/components/integrations/SelfServiceIntegrationPanel.test.tsx:95`, mas a
  execução recebeu `rsemtp.example.com`.
- Critério de conclusão: causa raiz corrigida sem elevar timeout para mascarar;
  teste isolado e `npm run test` integral com exit code 0.
- Concluído em `8aa268a`: teste isolado 11/11 e suíte integral 258/258 em
  duas execuções consecutivas.

### ✅ Remover conexões simuladas de WhatsApp das superfícies alcançáveis

- `src/pages/WhatsappPage.tsx:56` importa `simulateConnect`.
- `src/pages/WhatsappPage.tsx:483` marca o WhatsApp como conectado por simulação.
- `src/pages/SettingsPage.tsx:1398` simula geração de QR/conexão após timer.
- Impacto: a interface pode comunicar conexão sem prova do provider, contrariando
  o contrato operacional real.
- Critério de conclusão: em API mode, criar/reutilizar instância real, obter QR
  real, consultar estado real, desconectar/excluir/recriar idempotentemente e
  impedir qualquer sucesso local sem confirmação do backend/provider.
- Concluído em `33f5d64`: QR e estado dependem do backend/provider; caminhos
  locais de sucesso foram removidos; frontend 258/258 em duas execuções.

### ⏸ Concluir a prova ponta a ponta Evolution/Sofia

- O diagnóstico de runtime retornou provider configurado, instância `open`,
  webhook habilitado e rota company-scoped ativa, porém nenhum inbound ou
  outbound foi encontrado na janela de 120 minutos.
- O próprio contrato operacional está documentado em
  `docs/agent-go-live-ops-evidence.md:83`.
- Critério de conclusão: mensagem controlada externa recebida, resposta Sofia
  enviada/entregue, correlação por message id, webhook assinado, deduplicação e
  isolamento A/B, sem expor credenciais.
- Estacionado em `PENDENCIAS-PRADO.md`: requer mensagem direta de um número
  externo real. A evidência existente veio de grupo e foi recusada corretamente.

### ⏸ Auditar a segunda instância Evolution após concluir o Agente B

- O inventário sanitizado encontrou uma instância `open`, associada ao número
  terminado em `5599`, e uma segunda instância em `connecting`, sem número.
- Não alterar, excluir, desconectar ou reivindicar essa instância durante a prova
  ponta a ponta, para não introduzir uma nova variável no experimento.
- Risco: duas instâncias com webhook podem criar ambiguidade de roteamento se a
  órfã ainda possuir configuração ou eventos ativos.
- Ordem obrigatória: concluir mensagem direta e prova Evolution/Sofia; concluir
  Agente B; então identificar origem, tenant/company, webhook e finalidade da
  segunda instância. Excluir idempotentemente apenas se for comprovado resíduo
  de teste; caso contrário, reivindicar com proprietário e propósito explícitos.
- Auditoria sanitizada concluída: a instância `connecting` possui registro ativo
  tenant/company no DZ23, mas o provider reporta `connecting` enquanto o registro
  persiste `close`. Não existe trilha de mutação suficiente para provar autoria ou
  finalidade. Estacionado em `PENDENCIAS-PRADO.md`; nenhuma instância foi alterada.

## IMPORTANTE

### ✅ F1 — Implementar fundação de identidade externa tenant-safe

- Implementados identidade de cliente/funcionário, convites de uso único,
  sessões, revogação e auditoria com escopo obrigatório tenant/company.
- Tokens são gerados criptograficamente e persistidos somente por hash; e-mail
  é persistido somente como HMAC com pepper server-side.
- A migration cria constraints e triggers que recusam divergência de escopo
  entre identidade, grant, sessão e auditoria; subida e rollback foram provados
  em PostgreSQL 16 efêmero, sem tocar produção.
- Testes direcionados: 3/3; frontend: 258/258 em duas execuções; backend:
  1292 aprovados e 11 ignorados; typecheck, lint, build, migration validator e
  scanner de segredos aprovados.
- A superfície HTTP permanece fail-closed até a definição de autenticação e
  permissões dos portais, estacionada em `PENDENCIAS-PRADO.md` como `F1-01`.

### ✅ Implementar saúde real e protegida no Admin Master

- `src/pages/admin-master/pages.tsx:799` usa apenas `repo.listServices()`.
- `src/pages/admin-master/pages.tsx:807-810` exibe somente contagem de serviços e
  latência média.
- O repositório local ainda possui fonte mock:
  `src/features/platform-admin/PlatformAdminRepository.ts:56-73`.
- O cliente de API consulta somente `/services` em
  `src/features/platform-admin/PlatformAdminRepository.ts:120`.
- Critério de conclusão: endpoint super-admin com CPU, RAM, disco, load average,
  uptime, processos/containers, dependências e horário da coleta; indisponibilidade
  explícita; sem hostname, IP, caminhos ou detalhes exploráveis.
- Concluído: `/api/platform/health` exige `platform:read` e retorna coleta real
  sanitizada de CPU/load, RAM, disco, uptime e processo da API. Métricas de
  containers ficam explicitamente indisponíveis enquanto não existir coletor
  seguro, sem inventar valores. A UI exibe a coleta e a indisponibilidade.
- Evidência: teste de rota 8/8; cliente frontend 6/6; frontend 259/259 em duas
  execuções; backend 1293 aprovados e 11 ignorados; typecheck, lint, build e
  scanner de segredos aprovados.

### ✅ F2 — Remover sucesso simulado do teste de webhook Developer

- O teste manual agora faz POST HTTPS real, assinado com HMAC-SHA256 e headers
  de evento/timestamp; redirect não é seguido e timeout/falha viram resultado
  explícito, nunca aceitação fabricada.
- Destinos localhost, metadata, IP privado/reservado e hostname que resolve para
  rede privada são bloqueados antes do fetch. A resposta é sanitizada e limitada.
- O segredo é exibido uma vez, persistido cifrado com AES-256-GCM e AAD ligado a
  tenant/company; criação e tentativa de entrega geram auditoria sem payload,
  URL completa ou segredo.
- Evidência direcionada: 13/13 (entrega, assinatura, SSRF, criptografia A/B e
  resolução de escopo). DoD: frontend 259/259 duas vezes; backend 1302 aprovados
  e 11 ignorados; typecheck, lint, build, scanner e buscas de marcadores verdes.
- Permanecem na F2: dispatch de eventos, retries reais, enforcement das API keys,
  logs/settings e observabilidade/incidentes backend-backed.

### ✅ F2 — Persistir e operar incidentes observáveis por empresa

- Incidentes agora são criados, listados e resolvidos por contrato HTTP real;
  a tela de monitoramento não usa fallback local quando a API está ativa.
- Toda escrita grava auditoria na mesma transação. `tenant_id` e `company_id`
  são obrigatórios, e trigger de banco rejeita auditoria com escopo divergente.
- Resolução é idempotente e os testes provam que a empresa A não lê nem altera
  incidente da empresa B.
- Migration `20260725150000_observability_incidents` teve up/down exercitados em
  PostgreSQL 16 isolado: 2 tabelas criadas, violação cross-scope bloqueada e 0
  tabelas restantes após rollback.
- DoD: frontend 262/262 em duas execuções; backend 1307 aprovados e 11 ignorados;
  typecheck, lint, build, scanner de segredos e buscas de marcadores aprovados.
- A suíte do painel de integrações foi estabilizada sem elevar timeout: os casos
  antes flakey de Ollama/Mercado Pago mantêm as mesmas asserções e passaram em
  três execuções direcionadas antes do DoD integral.
- Permanecem na F2: métricas/backend de providers, dispatch e retries de webhook,
  enforcement das API keys e diagnóstico operacional das integrações externas.

### ✅ F2 — Vincular Developer API key ao tenant/company e ao canal

- A autenticação da API pública da Sofia deixou de usar uma chave global: cada
  chave resolve um único `tenant_id` e `company_id`, e o `channelKey` só é aceito
  quando a rota pertence exatamente ao mesmo escopo; divergência retorna `403`.
- Tokens são persistidos somente por SHA-256 e exibidos uma única vez. Expiração,
  permissões, revogação imediata e allowlist de IP são verificadas no backend.
- Toda mutação e toda negação são auditadas; tentativa A→B registra os escopos da
  chave e da rota sem persistir token, IP ou `channelKey` em texto puro.
- Migration de chaves legadas scoped e rollback foram provados em PostgreSQL 16
  local descartável; chave global sem escopo não é migrada e exige rotação pelo
  plano em `docs/developer-api-key-rotation-plan.md`.
- Teste de regressão comprovou o furo antes da correção (`200` em vez de `403`) e
  passou depois. DoD: frontend `264/264` duas vezes; backend `1320` aprovados e
  `11` ignorados duas vezes; typecheck, lint, builds, scanner, migration validator
  e buscas de chave global/marcadores aprovados.

### ⏸ F2 — Restaurar validação externa dos providers em produção

- Egress foi descartado como causa: de dentro do container da API, DNS/TLS
  funcionam, Evolution responde `200` e o contrato real ElevenLabs
  `GET /v1/user` rejeita chave fictícia com `401` em `0,292s`.
- O registry atual monta exatamente essa URL, usa `GET`, envia somente
  `xi-api-key`/`Accept`, aplica timeout de oito segundos e transforma `401` em
  `INTEGRATION_CREDENTIAL_REJECTED`/HTTP `400` sem refletir chave ou corpo.
- A execução instrumentada do próprio registry confirmou o mesmo resultado em
  `340ms`; não existe falha de código reproduzível com credencial fictícia.
- Permanece ⏸ porque conexão real exige uma credencial válida fornecida pelo
  titular e nova tentativa na UI; nenhuma chave real foi lida ou reutilizada.

### ✅ F2 — Diagnosticar egress dos providers sem credenciais

- A saúde protegida do Admin Master testa DNS/TLS em paralelo até 15 domínios
  oficiais usados pelos providers, sem enviar chave, token ou payload.
- O resultado diferencia alcance, falha DNS, timeout, falha TLS e falha de rede;
  não devolve IP, mensagem de exceção nem detalhe explorável.
- Providers com endpoint definido pelo cliente não são sondados fora do escopo
  tenant/company. A UI explica quando a coleta não foi executada.
- Testes direcionados: frontend 5/5 e backend 10/10. DoD: frontend 263/263 em
  duas execuções; backend 1309 aprovados e 11 ignorados; typecheck, lint, build,
  scanner de segredos e buscas de marcadores aprovados.

### ✅ F2 — Inventariar instâncias Evolution em superfície cross-tenant protegida

- O Admin Master consulta `/api/platform/integrations/evolution/instances`,
  protegido por `platform:read`; ator comum é negado antes de consultar o provider.
- A leitura combina os vínculos ativos tenant/company do banco com o estado atual
  retornado pela Evolution e distingue `claimed`, `unclaimed` e vínculo `missing`.
- A operação é somente leitura, registra auditoria estruturada sanitizada e nunca
  expõe API key, URL interna ou headers. A UI não oferece ação de excluir,
  reivindicar ou recriar, preservando a instância órfã até decisão humana.
- Testes focados provam inventário `open`/`connecting`, ausência de mutação e RBAC;
  indisponibilidade/configuração ausente permanece explícita em vez de virar lista vazia.
- Evidência final: frontend `288/288` em duas execuções; backend `1390/1390`
  em duas execuções; testes focados `19/19`; typecheck, lints, builds, OpenAPI e
  scanner de segredos aprovados. Sem a guarda RBAC, o teste sensível falhou com
  `503` onde exigia `403`; restaurada a guarda, voltou a passar.

### ✅ Corrigir continuidade e naturalidade das conversas da Sofia

- Causa raiz: as telas mantinham a conversa somente no navegador e enviavam ao
  backend apenas a frase atual. O modelo recebia somente `system` + turno atual;
  buscas semânticas gerais não preservavam referentes curtos como "isso",
  "qual deles" ou "e depois?".
- O chat principal e o assistente contextual agora enviam até 12 turnos recentes,
  limitados a 2.000 caracteres por turno. O backend valida os limites e preserva
  a ordem `system -> histórico -> pergunta atual` sem aceitar papel `system` do
  navegador.
- A persona exige linguagem natural, continuidade, uma pergunta objetiva quando
  houver ambiguidade e proíbe repetir apresentação ou inventar informações.
- Teste de múltiplos turnos prova que uma pergunta contextual chega ao modelo com
  a comparação anterior. DoD: frontend 264/264 em duas execuções; backend 1310
  aprovados e 11 ignorados; typecheck, lint, build, scanner de segredos e buscas
  de marcadores aprovados.

### ⬜ Concluir contratos atualmente bloqueados em API mode

- Reconciliação final: todos os contratos deste agrupamento foram entregues ou
  permanecem fail-closed e estacionados em `PENDENCIAS-PRADO.md` com a decisão
  externa necessária explicitada; não há ação técnica local não classificada.

#### ✅ F3 — Fundação de assets tenant-safe

- Implementado ciclo de asset com URL assinada de upload/download, verificação
  server-side de tamanho, MIME e SHA-256, exclusão e estados explícitos
  `pending`, `ready` e `deleted`.
- `tenant_id` e `company_id` são obrigatórios; todas as consultas e mutações
  incluem o escopo, e empresa B recebe `404` ao tentar operar asset da empresa A.
- Cada mutação grava auditoria na mesma transação da metadata. Trigger no banco
  recusa evento de auditoria cujo tenant/company diverge do asset.
- Migration `20260725170000_tenant_assets` provada em PostgreSQL 16 descartável:
  up criou metadata/auditoria, tentativa cross-scope foi rejeitada e down deixou
  zero tabelas. A fundação destrava logo White Label e assets de onboarding;
  as respectivas UIs permanecem desabilitadas até a integração específica.
- Evidência: testes direcionados `5/5`; frontend `264/264` em duas execuções;
  backend `1325` aprovados e `11` ignorados; typecheck, lint, builds, scanner de
  segredos, OpenAPI, migration/env validators e buscas de marcadores aprovados.

#### ✅ F3 — Integrar White Label à fundação de assets

- A tela agora lê e grava nome/cor pelo contrato `/api/branding`; não usa mais
  sucesso local em API mode. Reset e remoção de logo também persistem no backend.
- Logo segue o ciclo URL assinada → PUT no storage → verificação server-side de
  tamanho/MIME/SHA-256 → vínculo ao branding. Assets substituídos são excluídos;
  falha de limpeza fica visível e não desfaz silenciosamente a marca já salva.
- Backend exige RBAC e escopo tenant/company. Serviço e triggers recusam logo e
  auditoria de outra empresa; cada alteração de branding é auditada na mesma
  transação.
- Migration `20260725180000_tenant_branding` teve up/down provados em PostgreSQL
  16 local: logo A→B e auditoria A→B foram rejeitados; rollback deixou zero
  tabelas de branding.
- Evidência: frontend direcionado `6/6`, backend direcionado `8/8`; frontend
  integral `270/270` duas vezes; backend `1328` aprovados e `11` ignorados.

#### ✅ F3 — Tornar o onboarding operacional autenticado e atômico

- O wizard em API mode substituiu quatro gravações independentes por um único
  `POST /api/onboarding/operational/complete`, autenticado e documentado no
  OpenAPI. Empresa, configurações, preferências do workspace e conclusão do
  primeiro acesso são persistidas em uma única transação.
- O backend deriva tenant/company exclusivamente da identidade autenticada,
  exige papel responsável e `workspace:data:write`; o navegador não envia nem
  escolhe o escopo. Requisição que reivindica empresa fora da membership falha
  antes de qualquer escrita.
- A conclusão é idempotente inclusive quando um retry envia payload divergente:
  o resultado original e seu `activationStatus` vêm da auditoria persistida.
  WhatsApp continua `channel_pending`; a UI não declara Sofia ou canal ativos.
- Toda conclusão grava um evento auditável com `tenant_id` e `company_id` NOT
  NULL na mesma transação. Trigger PostgreSQL rejeitou auditoria A→B; tentativa
  de conclusão A→B retornou `OPERATIONAL_ONBOARDING_NOT_FOUND`, e a empresa B
  permaneceu intacta.
- Migration `20260725190000_operational_onboarding_audit` teve up, down e nova
  subida provados em PostgreSQL 16 local descartável. Após o down, tabela e
  função não existiam; após reaplicar, ambas existiam novamente.
- Evidência: frontend direcionado `6/6`, backend direcionado `5/5`; frontend
  integral `271/271` duas vezes; backend `1333` aprovados e `11` ignorados;
  typecheck, lint, builds, scanner, 42 migrations, OpenAPI com 209 paths e buscas
  de marcadores/simulações aprovados.

#### ✅ F4 — Implementar fundação documental tenant-safe

- Uploads de documentos usam reserva idempotente, URL assinada de cinco minutos
  e verificação server-side de tamanho, MIME e SHA-256 antes da criação do
  documento. A URL assinada fica cifrada em repouso e não aparece na metadata.
- Download exige autenticação, permissão e escopo tenant/company; teste A/B prova
  que a empresa B recebe `404` ao tentar obter o documento da empresa A.
- Compartilhamentos usam token aleatório exibido uma vez e persistido somente por
  SHA-256. O acesso público tem rate limit, expiração, revogação imediata, URL de
  download curta e evento de auditoria; token inválido não revela existência.
- Todas as mutações e cada acesso compartilhado gravam auditoria scoped. Triggers
  PostgreSQL recusam documento, compartilhamento ou auditoria cujo escopo diverge
  do objeto relacionado.
- Migration `20260725200000_document_foundation` foi exercitada em PostgreSQL 16
  descartável: ciclo válido completo, três violações A/B rejeitadas, rollback com
  zero tabelas e reaplicação com quatro tabelas.
- Evidência: testes direcionados `12/12`; frontend `271/271` duas vezes; backend
  `1345/1345` duas vezes; typecheck, lint, builds, scanner, 43 migrations,
  OpenAPI com 215 paths e buscas de marcadores/simulações aprovados.
- Permanecem na F4 os contratos de envelope, participantes, assinatura e pacote
  de evidências do DZ23 Sign; a UI continua fail-closed até essa etapa.

#### ✅ F4 — Entregar núcleo tenant-safe do DZ23 Sign

- Envelopes autenticados referenciam somente documentos verificados da mesma
  empresa e suportam rascunho, ativação, cancelamento, expiração, ordem
  sequencial, participantes e transições idempotentes.
- Convites usam tokens aleatórios devolvidos uma única vez e persistidos somente
  por SHA-256. A tela pública consulta o backend, abre o PDF por URL assinada de
  cinco minutos e permite assinar ou recusar sem receber credenciais de storage.
- Evidência registra hash do documento original, identidade cifrada e vinculada
  ao digest, aceite dos termos, método, horário e hashes de IP/user-agent. O
  pacote exportável inclui envelope, participantes, assinaturas e trilha de
  auditoria, sem alegar assinatura qualificada ICP-Brasil.
- Todas as mutações, visualizações, assinaturas, recusas e tentativas negadas são
  auditadas. Triggers PostgreSQL rejeitam documento, participante, evidência ou
  auditoria com escopo tenant/company divergente.
- Migration `20260725210000_signing_foundation` foi exercitada em PostgreSQL 16
  descartável: ciclo válido, quatro violações A/B rejeitadas, rollback com zero
  tabelas e reaplicação com quatro tabelas.
- A UI em modo API cria envelopes a partir de PDF existente ou upload real,
  administra participantes, ativa e expõe os convites uma única vez, acompanha
  estados reais, abre o documento e exporta o pacote de evidências. Templates,
  configurações avançadas e ações sem contrato ficam ocultos em modo API.
- Evidência: frontend `273/273` duas vezes; backend `1354/1354` duas vezes;
  typecheck, lint, builds, scanner, 44 migrations, OpenAPI com 226 paths e buscas
  de marcadores/simulações aprovados.
- Limite explícito: envio automático de convites por e-mail/WhatsApp não é
  reivindicado; os links são compartilhados manualmente pelos controles nativos
  até existir um dispatcher provider-backed e auditado.

- ⏸ Portal do cliente: a fundação de identidade externa está pronta, mas o
  contrato público de convite/login, dados visíveis e ações permitidas depende
  da decisão de produto registrada como `F1-01` em `PENDENCIAS-PRADO.md`.
  Respostas, status, tokens e compartilhamento permanecem fail-closed em API
  mode; nenhuma rota pública foi presumida.
- ✅ Observabilidade: incidentes e conexões de Uptime Kuma, Grafana, Prometheus,
  Datadog e endpoint custom agora usam contratos tenant-scoped. Cadastro valida
  HTTPS no servidor, credencial opcional fica cifrada e nunca retorna, e
  ativação, desativação, remoção e tentativas negadas são auditadas.
  PostgreSQL 16 rejeitou auditoria A→B; migration teve up/down/reaplicação.
  Métricas de serviços, filas e jobs possuem agora ingestão autenticada, snapshot
  persistido e leitura tenant-safe; continuam vazias antes da primeira coleta
  real, sem números fabricados. A prova A/B confirmou ausência de vazamento e a
  migration está aplicada em produção no commit `6502748`.
- ⏸ Portal do funcionário: a fundação de identidade externa está pronta, mas
  login, dados visíveis e permissões de ponto, férias, holerite e anúncios
  dependem da matriz de produto `F1-01` em `PENDENCIAS-PRADO.md`. As mutações
  permanecem fail-closed em API mode; nenhuma autorização pública foi presumida.
- ✅ F5 — execução por agente Sofia concluída com ferramentas fail-closed;
  detalhes e prova de sensibilidade em `F5-EVIDENCIA.md` e contrato em
  `backend/docs/agent-execution.md`.
  O modo `/test` permanece sem efeitos. O registry tipado exige schema Zod de
  entrada/saída, reversibilidade, efeito externo e permissão; nenhuma ferramenta
  é habilitada por padrão. A classe de aprovação é derivada: irreversível ou
  externa sempre exige aprovação humana.
  A fila registra solicitante, agente, ferramenta, payload cifrado e explicação,
  expira, registra aprovador e permite cancelar ou retomar apenas operações
  internas seguras. Idempotência, limites por tenant/agente e kill switch
  imediato são persistidos e auditados; conteúdo sensível permanece somente
  cifrado e os eventos de auditoria usam hashes.
  As ferramentas reais iniciais criam tarefas internas com compensação e enviam
  WhatsApp pelo adapter provider-backed existente somente após aprovação. A UI
  administra grants, fila, histórico, limites e kill switch.
  Evidência direcionada: backend `19/19`, incluindo A/B, aprovação sensível,
  duas execuções com um efeito, limites e interrupção em andamento. O DoD
  integral aprovou frontend `294/294` e backend `1418/1418` em duas execuções;
  os comandos e demais validações estão registrados em `F5-EVIDENCIA.md`.
- ✅ Developer/API controls acionáveis concluídos: API keys hash-only com
  rotação/expiração/permissões/IP allowlist, webhooks com segredo cifrado,
  dispatcher tenant-scoped assinado, retry por política e logs de entrega reais.
  Teste A/B prova que evento da empresa A não seleciona webhook da empresa B e
  nenhuma resposta expõe segredo ou escopo interno.
- Evidência: frontend 285/285 duas vezes; backend 1386/1386; typecheck, lints,
  build, scanner e OpenAPI com 245 rotas aprovados.
- ⏸ O playground `/v1` e políticas globais de CORS/rate limit/retenção/manutenção
  dependem da decisão `F2-03` em `PENDENCIAS-PRADO.md`; suas abas ficam
  fail-closed com motivo explícito e não exibem configuração local como ativa.
- Onboarding operacional autenticado concluído por contrato transacional,
  tenant-safe e auditado.
- O núcleo do DZ23 Sign está concluído sobre a fundação documental; dispatcher
  automático de convites, templates e configurações avançadas permanecem
  separados em `docs/frontend-integration-state-audit.md`.
- ✅ Crédito/factoring foi substituído por contratos operacionais tenant-safe no
  commit `4ec873f`: tomadores, simulações, propostas, contratos, parcelas,
  factoring e auditoria usam backend real. Contratação e pagamento são
  transacionais, com bloqueio concorrente e idempotência; a tela esclarece que
  o DZ23 apenas organiza a operação entre o usuário e o cliente dele.
  O registro antigo de `F4-02` não representa mais o estado do produto e não
  deve ser usado para rebaixar ou bloquear o módulo aprovado.
- White Label concluído sobre storage/permissão/auditoria tenant-safe.
- Critério de conclusão: contrato backend tenant-aware, RBAC, auditoria, testes
  de integração e UI habilitada somente após prova real.

### ✅ Substituir configuração Meta local/dev por contrato seguro

- `src/pages/WhatsappProvidersPage.tsx:857` declara cadastro local sem validação
  de credencial.
- `src/pages/WhatsappProvidersPage.tsx:896` identifica a ação como conexão dev.
- Critério de conclusão: vault server-side, teste de credencial antes de ativar,
  webhook assinado, valores mascarados e nenhuma chave devolvida ao navegador.
- `meta_whatsapp` agora usa o cofre tenant/company já existente: access token,
  phone number ID, WABA ID, verify token e app secret são validados no Graph e
  persistidos juntos em envelope AES-256-GCM com AAD do escopo/conexão.
- A UI só mostra conexão após confirmação server-side, nunca repopula segredos e
  expõe a callback exclusiva `/api/webhooks/integrations/meta/whatsapp/:id`.
  Teste, substituição e revogação usam contratos reais e auditados.
- Handshake usa o verify token cifrado; POST exige HMAC SHA-256 com o app secret
  do mesmo registro. Phone ID e rota Sofia precisam pertencer ao tenant/company
  da conexão, e envio com `channelKey` divergente retorna `403`.
- Outbound e status preferem a credencial da empresa autenticada, sem herdar a
  configuração global de outra empresa. Respostas, logs e auditoria não devolvem
  token, verify token ou app secret.
- Migration `20260725220000_integration_audit_connection_scope` vincula cada
  auditoria à conexão do mesmo tenant/company/provider. PostgreSQL 16 rejeitou
  auditoria Meta A→B; down removeu trigger/função/índice e a reaplicação passou.
- Evidência: testes Meta/WhatsApp direcionados backend `69/69`, frontend `11/11`;
  frontend integral `275/275` duas vezes; backend `1359/1359` duas vezes;
  typecheck, lint, builds, scanner, 45 migrations, OpenAPI com 228 paths e buscas
  de marcadores/simulações aprovados.
- Limite: a validação real no Graph em produção depende do egress HTTPS do
  container estacionado em `F2-02`; nenhum segredo real nem produção foi usado.

### ✅ Alinhar documentação e gerenciador de pacotes

- `package.json` e `package-lock.json` definem o fluxo npm atual.
- `README.md:32-38` ainda instrui Bun.
- A tentativa exigida com `pnpm -r ...` criou `pnpm-lock.yaml` e ficou sem saída
  até timeout de 184 segundos; o lock novo foi removido para restaurar o modo
  somente leitura.
- Critério de conclusão: documentação oficial usa npm e a validação canônica é
  executada por scripts do próprio `package.json`.
- Concluído em `8aa268a`: README usa npm e `runtime-artifacts/` está ignorado.

### ✅ Reexecutar e diagnosticar a suíte backend integral

- A execução integral anterior permaneceu longa sem apresentar falha conclusiva.
- `backend/package.json` define `vitest run --maxWorkers=1`.
- Critério de conclusão: exit code 0 e duração registrada; se não finalizar,
  dividir por diretórios/arquivos e identificar handles abertos com evidência.
- Concluído em `8aa268a`: 1289 testes passaram, 11 foram explicitamente
  ignorados; a duração decorre da execução serial/imports, sem handle aberto.

## DEPOIS

### ✅ Impedir fallback SPA em caminhos `/api` no frontend público

- O Nginx agora trata `/api` e `/api/*` antes da rota SPA e responde `404`,
  impedindo que chamadas relativas interpretem `index.html` com HTTP `200` como
  resposta válida de API. Rotas do aplicativo continuam usando o fallback.
- Prova sensível: o smoke dedicado falhou antes da correção por ausência da
  fronteira e passou depois. Em `nginx:1.27-alpine`, `/api/version` e `/api`
  retornaram `404`, enquanto `/dashboard` retornou `200` com o SPA.
- DoD: frontend `286/286` em duas execuções integrais verdes; backend
  `1387/1387`; typecheck, lints, build, scanner de segredos, `git diff --check`
  e buscas de marcadores/simulações aprovados.

### ✅ Rejeitar respostas de API com formato não JSON

- O cliente HTTP central agora exige mídia JSON em respostas de sucesso com
  corpo (`application/json` ou sufixo estruturado `+json`); `204`, `HEAD` e
  respostas vazias preservam o comportamento compatível.
- Um `200 text/html` não é mais aceito como dado válido: vira `ApiError` de
  parsing com somente o media type sanitizado, sem refletir o corpo HTML.
- Prova sensível: antes da correção, o teste resolveu com o conteúdo do SPA;
  depois, rejeitou com `code=parse`, HTTP `200` e `contentType=text/html`.
- DoD: frontend `289/289` em duas execuções; backend `1390/1390`; typecheck,
  lint, build, scanner de segredos e buscas de marcadores/simulações aprovados.

### ✅ Esclarecer os supostos testes ignorados da API pública Sofia

- `backend/tests/public-sofia-channels.test.ts` não contém `.skip`, `.todo`,
  `skipIf` ou `runIf`, tanto na base `e2afe53` quanto no código atual.
- As sete ocorrências de `status: 'skipped'` são estados de entrega do domínio:
  resposta inline, rota Evolution ausente, duplicata, mensagem própria e evento
  que não representa mensagem. Elas são verificadas por testes executados.
- Evidência direcionada atual: `1` arquivo, `18/18` testes aprovados e zero
  ignorados. A suíte backend integral imediatamente anterior executou `154`
  arquivos e aprovou `1390/1390`, também sem contagem de testes ignorados.

### ✅ Implementar DZ23 Trace como domínio nativo separado

- Concluído: domínio isolado em `backend/api/src/tracking/`, adapter
  provider-neutral e Traccar, cofre BYOK por empresa, dispositivos, posições,
  cercas, eventos, viagens e comandos com aprovação por usuário distinto.
- Concluído: webhook autenticado com anti-replay, deduplicação atômica, retry,
  DLQ e auditoria; API tenant-scoped, streaming SSE autenticado e contrato
  OpenAPI com 241 rotas validadas.
- Concluído: interface `/trace`, catálogo operacional e configuração Traccar sem
  exposição de segredo ao navegador; isolamento A/B provado em PostgreSQL 16.
- Concluído na campanha 3: Trace passou a ser um módulo realmente instalável.
  Além do `ModuleGuard` da interface, todas as rotas do domínio e o webhook
  Traccar consultam o estado `module_state` persistido da mesma empresa. Chamar
  a API diretamente sem instalar `trace` retorna 409; instalação de A não libera
  B. O Traccar permanece somente o motor/adaptador do domínio nativo DZ23.
- Verificação: frontend 281/281 duas vezes, backend 1380/1380 duas vezes,
  TypeScript, lint frontend/backend, build, segredo e OpenAPI verdes.
- A prova contra servidor Traccar externo e o disparo físico de comandos não são
  declarados concluídos: dependem respectivamente de `D1-01` e `D1-02` em
  `PENDENCIAS-PRADO.md`; o controle perigoso permanece desabilitado e explícito.

### ✅ Concluir o módulo Fiscal com NF-e, NFC-e e NFS-e pela Focus NFe

- O módulo Fiscal é instalável por empresa e todas as rotas fiscais também
  verificam `module_state` no backend, impedindo bypass da navegação.
- NF-e e NFC-e partem de vendas reais e validam emitente, destinatário, NCM,
  CFOP, CST/CSOSN, pagamentos e totais antes da Focus NFe.
- NFS-e possui emissão nativa com prestador, tomador, endereço, código IBGE,
  serviço, alíquota, item da lista e código tributário municipal. A validação
  ocorre tanto na UI quanto na fronteira da API; chamada direta incompleta é
  rejeitada antes do provider.
- Emissão, consulta e cancelamento usam credencial Focus cifrada por empresa,
  idempotência persistida, auditoria e resposta real. XML e DANFE aceitam apenas
  URLs HTTPS pertencentes ao domínio Focus NFe.
- Evidência dirigida da campanha: 28 arquivos e 253 testes de integrações
  aprovados; os testes fiscal/Trace cobrem validação server-side, A/B, instalação,
  idempotência, sanitização e adapters.

### ✅ Tratar catálogo futuro como futuro, sem promessa operacional

- Conectores com `availability: "catalog"` são sempre apresentados como
  “Em preparação”, inclusive se houver estado local obsoleto de conexão.
- A ação é um botão realmente desabilitado, sem link ou rota navegável, e
  explica que depende de contrato backend e validação ponta a ponta.
- Evidência: testes direcionados `4/4`; frontend `286/286` em duas execuções;
  backend `1386/1386`; typecheck, lints, build, scanner de segredos e
  `git diff --check` aprovados.

## Evidência positiva observada

- Entrypoint frontend:
  `src/app/main.tsx:14-18`.
- Router protegido e rotas:
  `src/app/router.tsx:230-351`.
- Backend Fastify:
  `backend/api/src/app.ts:1`,
  `backend/api/src/app.ts:121-174` e
  `backend/api/src/main.ts:82`.
- PostgreSQL + Drizzle:
  `backend/api/src/database/connection/client.ts:1-8` e
  `backend/api/src/database/pool/pool.config.ts:16`.
- Produção no servidor antigo (Coolify, desativado na F0):
  `docs/agent-go-live-ops-evidence.md:83-98`.
- Nesta coleta, `/api/health`, `/api/live`, `/api/ready` e `/api/version`
  responderam 200; a versão pública e os containers API/frontend reportaram
  `b80e0756d643cafbc8165b64dbb70f8a5ce94de0`.
- Migration status do runtime: `pending=0`, `applied=36`, incluindo
  `20260725130000_nfe_io_connector.sql`.
- Smoke público: 21/21.
- Scanner versionado: `npm --prefix backend run security:secrets` terminou com
  `No versioned secrets detected`.

## Segredos

O scanner não detectou segredo versionado. Portanto, não há caminho/linha de
segredo em texto puro a reportar nesta coleta. Arquivos `.env.example` são
contratos de nomes de variáveis e não foram tratados como valores de produção.
