# PENDÊNCIAS — Prado

Itens estacionados por dependerem de ação externa, credencial, custo ou decisão
de negócio. O restante da campanha continua sem repetir estas solicitações.

## [F0-01] Compra real controlada do funil self-service

BLOQUEIO: planos, checkout Woovi, webhook assinado/idempotente, provisionamento
e primeiro acesso existem e estão configurados, mas nenhuma evidência local ou
pública prova uma compra real completa no ambiente de produção.

PRECISO DE VOCÊ: autorize uma cobrança controlada de valor mínimo em conta de
teste autorizada e defina quem realizará o pagamento e confirmará o e-mail.

IMPACTO: o funil não pode ser declarado provado ponta a ponta do pagamento ao
primeiro login, embora contratos, configuração e testes estejam verdes.

ALTERNATIVA: manter Starter gratuito operacional e todos os passos pagos
fail-closed, seguindo para os demais itens sem criar cobrança real.

## [BE-01] Prova direta Evolution → Sofia

BLOQUEIO: a instância Evolution está `open`, webhook e rota estão ativos, mas a
única evidência inbound recente veio de grupo e o outbound foi recusado com
`SOFIA_EVOLUTION_RECIPIENT_UNSUPPORTED`; não existe mensagem direta real para
provar envio e entrega.

PRECISO DE VOCÊ: envie duas mensagens privadas, fora de grupo, de outro WhatsApp
para o número conectado terminado em 5599 e informe que enviou.

IMPACTO: permanece sem prova externa de resposta e entrega Evolution/Sofia para
conversa individual.

ALTERNATIVA: assinatura fail-closed, deduplicação, isolamento tenant/company e
processamento interno continuam cobertos por 38 testes direcionados; a campanha
segue para os demais itens.

## [BE-02] Destino da segunda instância Evolution

BLOQUEIO: a instância `connecting` corresponde a um registro ativo
tenant/company no DZ23, criado em 25/07, mas o registro persiste estado `close` e
não há trilha de auditoria suficiente para provar quem a criou ou sua finalidade.

PRECISO DE VOCÊ: confirme se a instância desse escopo deve ser preservada para
repareamento ou se é resíduo de teste autorizado para exclusão idempotente.

IMPACTO: a instância permanece sem número e com estado divergente; nenhuma
limpeza pode ser feita com segurança sem definir sua finalidade.

ALTERNATIVA EXECUTADA: ela permanece intacta e o Admin Master agora possui
inventário cross-tenant protegido, leitura do estado atual no provider e auditoria
sanitizada da consulta. A decisão de preservar para reparo ou autorizar exclusão
continua necessária; nenhuma mutação foi habilitada sem essa decisão.

## [F1-01] Contrato público dos portais externos

BLOQUEIO: a fundação segura de identidade externa pode ser concluída sem expor
rotas, mas ainda não há decisão de produto que defina o fluxo de convite/login,
os dados visíveis e as ações permitidas para cliente e funcionário.

PRECISO DE VOCÊ: definir a experiência de autenticação e a matriz de permissões
dos dois portais antes de habilitar uma superfície pública.

IMPACTO: Portal do Cliente e Portal do Funcionário permanecem desabilitados em
API mode; nenhuma rota pública será criada com autorização presumida.

ALTERNATIVA: versionar e validar agora a fundação tenant/company, tokens hash-only,
sessões, auditoria e migration; seguir para F2 e integrar as UIs após a decisão.

## [F2-02] Prova real de credencial BYOK dos providers

BLOQUEIO: egress, DNS, TLS, URL, método e timeout foram provados corretos para
ElevenLabs. Chave fictícia recebe `401` em menos de 350 ms tanto pelo Node do
container quanto pelo registry da aplicação; não há falha de código reproduzível.
Falta uma nova validação com credencial real válida do titular.

PRECISO DE VOCÊ: gere uma chave ElevenLabs válida com permissão de leitura do
usuário/síntese, cole-a na tela e execute “Validar e conectar” novamente.

IMPACTO: ElevenLabs e os demais providers externos não podem ser declarados
operacionais ponta a ponta apenas com testes usando credenciais fictícias.

ALTERNATIVA: manter contratos, isolamento, cofre cifrado, auditoria e tratamento
de erros provados localmente, sem armazenar ou inspecionar uma chave real.

## [F4-02] RESOLVIDO — política operacional de crédito e factoring

O papel foi definido: o DZ23 atua somente como software de gestão; quem concede
crédito é o cliente do DZ23 na relação direta com o cliente dele. O commit
`4ec873f` entregou contratos backend tenant-safe para tomadores, simulações,
propostas, contratos, parcelas, factoring e auditoria. Contratação e pagamento
são transacionais e protegidos contra repetição concorrente. A interface informa
esse papel em português simples e não apresenta o DZ23 como credor,
correspondente ou instituição financeira.

## [F2-03] Publicação da API v1 e governança das políticas Developer

BLOQUEIO: o repositório não expõe as rotas públicas CRUD `/v1` anunciadas pelo
playground, e CORS, rate limit, retenção, manutenção e notificações são políticas
de infraestrutura global sem modelo de delegação tenant definido.

PRECISO DE VOCÊ: aprovar a superfície pública versionada e definir quais
políticas podem ser administradas por tenant e quais permanecem exclusivas da
plataforma antes de habilitar o testador e as configurações.

IMPACTO: o playground público e a edição dessas políticas permanecem
fail-closed; nenhuma rota pública ou enfraquecimento global será presumido.

ALTERNATIVA: manter API keys, webhooks, dispatcher assinado, retries e logs
tenant-scoped operacionais, com as duas abas bloqueadas e motivo explícito.

## [D1-01] RESOLVIDO — runtime gerenciado do DZ23 Trace

O Traccar 6.14.5 com PostgreSQL 17 está publicado com TLS em
`trace.dz23.com.br`. A API provisiona usuário, token e webhook secret exclusivos
por tenant/company no primeiro cadastro, valida a credencial no provider e a
guarda cifrada no backend. A prova produtiva criou um escopo temporário, confirmou
zero dispositivos visíveis e removeu o usuário externo com resposta `204`, sem
usar dados de cliente. Cadastro público do Traccar permanece desabilitado.

## [D1-02] Política de comandos remotos do DZ23 Trace

BLOQUEIO: comandos como bloqueio de motor podem causar risco físico e jurídico;
não há matriz de papéis, dupla aprovação, tipos permitidos nem regra de janela
operacional definida.

PRECISO DE VOCÊ: definir quais comandos remotos são permitidos, quem solicita e
aprova, se exigem dupla aprovação e quais comandos devem permanecer proibidos.

IMPACTO: comandos ficam registráveis como pendentes/rejeitáveis, mas nenhum
comando de efeito físico será enviado ao provider.

ALTERNATIVA: implementar fluxo auditado fail-closed e permitir somente consultas
sem efeito físico até a política ser aprovada.

## [UX12-01] Sessão para prova visual mobile autenticada

BLOQUEIO: as sessões de `www.dz23.com.br` expiraram no navegador interno e no
Chrome. O Chrome preservou somente o e-mail; o formulário recusou a entrada por
falta de senha. Não há credencial de teste disponível para a validação visual.

PRECISO DE VOCÊ: entre em `https://www.dz23.com.br` no Chrome e avise quando o
dashboard estiver aberto.

IMPACTO: a prova visual final dos testes T1–T10 em viewport real de 390 px não
pode ser concluída, embora os fluxos tenham cobertura responsiva automatizada.

ALTERNATIVA: manter os testes mobile e builds aprovados, sem declarar uma prova
visual autenticada que não aconteceu.
