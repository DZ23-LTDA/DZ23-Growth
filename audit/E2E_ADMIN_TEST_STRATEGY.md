# Estratégia de teste E2E das telas administrativas — DZ23 principal

Estado: **READY** (preparada, não executada). Data: 2026-08-27.

## O problema real

As 13 telas administrativas exigem `effectiveRole = platform_owner`, que depende
de **dois** vínculos simultâneos: `tenant_memberships.role` e
`company_memberships.role`. Elevar só um não funciona — foi comprovado: a primeira
tentativa elevou apenas o vínculo de tenant e as 13 telas seguiram bloqueadas.

## O que foi feito antes, e por que não serve como rotina

As telas foram auditadas de verdade elevando temporariamente os dois vínculos da
conta de teste, com reversão conferida. Funcionou, mas **elevação temporária em
produção não é estratégia de teste**: é intervenção manual, deixa janela de
privilégio real e depende de alguém lembrar de reverter. Estado atual conferido em
2026-08-27: os 9 vínculos da conta de teste estão em `operator`, sem resíduo.

## Restrições que a estratégia respeita

- **Não redefinir a senha do proprietário.**
- **Não criar silenciosamente novo platform-admin.**
- Nenhuma escrita em produção.

## Estratégia escolhida: semear o papel no ambiente de teste, não em produção

Os testes E2E administrativos rodam contra uma instância descartável, não contra
produção. O papel é semeado no banco de teste, onde privilégio não tem
consequência.

### Peças necessárias

1. **Um seed de teste** que crie um tenant, uma company, um usuário e os **dois**
   vínculos em `platform_owner`. O seed pertence ao ambiente de teste e nunca é
   executado com `NODE_ENV=production` — o mesmo guarda que já protege as rotas
   internas (`shouldRegisterInternalRoutes()` devolve `false` em produção) serve
   de modelo.
2. **Um teste de contrato do papel** que falhe se algum dia passar a bastar um
   único vínculo para obter `platform:admin`. Esse teste é o que transforma a
   descoberta dos dois vínculos em regra permanente em vez de folclore.
3. **A suíte das 13 telas**, cada uma verificando: carrega sem bloqueio, não gera
   erro de console, não estoura em 390 px de largura, e respeita os critérios WCAG
   que hoje falham.

### Dívida conhecida que a suíte deve cobrir

A auditoria manual das 13 telas encontrou **28 violações WCAG** e **transbordo em
390 px em 3 telas** (detalhe em `evidence/auditoria-admin.json`). A suíte E2E deve
nascer marcando essas falhas, não escondendo-as: teste que passa sobre tela quebrada
é pior que teste ausente.

## Por que não foi executada agora

Executar significa escrever seed, suíte e portão, e rodá-los — trabalho de
implementação que altera o repositório em área que hoje está verde e não tem
regressão aberta. A instrução vigente é não reabrir área verde sem evidência nova.
A evidência nova existe para o *conteúdo* (28 violações WCAG), e essa dívida está
registrada como pendência, com a estratégia acima pronta para quem a executar.
