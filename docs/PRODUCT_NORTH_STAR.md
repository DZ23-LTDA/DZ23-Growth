# Meta final do produto DZ23

**Decisão do proprietário — 2026-09-05**

> Nota (2026-11-28): o escopo da v1 é definido em `PLANO-MESTRE.md`; este
> documento registra a visão de longo prazo.

## Visão

O DZ23 será um **Sistema Operacional Empresarial com IA**, modular e fácil de
usar, capaz de atender empresas de qualquer porte ou segmento. Sua referência
de abrangência e integração é uma suíte como o Odoo; seu diferencial será
reduzir radicalmente a complexidade de implantação e operação para empresas
brasileiras.

> A empresa não deve se adaptar ao sistema. O DZ23 deve se adaptar à empresa.

O produto não é somente CRM, ERP, atendimento ou catálogo de nichos. É uma
plataforma SaaS multi-tenant que reúne esses domínios em um núcleo único,
extensível e governado por permissões.

## Arquitetura do produto

1. **Núcleo empresarial universal:** identidade, empresas, unidades, usuários,
   RBAC/ABAC, auditoria, dados mestres, documentos, notificações e integrações.
2. **Aplicativos modulares:** CRM, atendimento, vendas, financeiro,
   contabilidade/fiscal, estoque, compras, PDV, e-commerce, projetos, serviços
   de campo, agenda, RH, marketing, relatórios e automações.
3. **Sofia transversal:** um cérebro tenant-aware compartilhado por todos os
   canais e módulos, limitado pelos dados e permissões reais do usuário.

## Jornada de implantação

1. O cliente cadastra a empresa.
2. Um questionário progressivo pergunta como a empresa realmente trabalha, em
   linguagem de negócio e sem exigir que o usuário conheça nomes técnicos.
3. Respostas condicionais definem módulos, processos, papéis, menus,
   dashboards, automações, integrações recomendadas e especialização da Sofia.
4. O cliente revisa o plano de implantação antes de qualquer configuração
   externa, contratação ou ação sensível.
5. O sistema provisiona a configuração de forma idempotente e apresenta um
   checklist honesto do que ainda precisa de dados, credenciais ou validação.

Perguntas devem tratar do trabalho real: funcionários, unidades, horários,
produtos, serviços, comissões, atendimento externo, entregas, estoque,
emissão fiscal, vendas on-line e canais de comunicação. O questionário deve ser
curto, ramificado e retomável; não deve exibir uma lista técnica de todos os
módulos.

## Estados obrigatórios das capacidades

Cada capacidade deve declarar separadamente:

- **Disponível:** existe no catálogo e é compatível com a conta.
- **Instalada:** foi provisionada para a empresa.
- **Configurada:** possui os dados obrigatórios.
- **Conectada:** a integração externa completou uma verificação real.
- **Operacional:** a jornada ponta a ponta foi comprovada.

Salvar uma credencial não prova conexão. Renderizar uma página não prova uma
jornada. Módulos não instalados não devem poluir a navegação do cliente.

## Ordem estratégica de construção

1. Segurança, multi-tenancy, empresas, unidades, identidade e permissões.
2. CRM, atendimento e vendas.
3. Financeiro, contabilidade/fiscal e pagamentos.
4. Catálogo, estoque e compras.
5. Agenda, PDV e e-commerce.
6. RH e gestão de pessoas.
7. Sofia integrada a todos os domínios com ações revisáveis e auditáveis.

Essa ordem define dependências, não autoriza módulos superficiais. Cada domínio
precisa de jornadas reais de ponta a ponta antes de ser declarado pronto.

## Critérios de sucesso

- Uma empresa nova chega ao primeiro resultado útil sem consultoria técnica.
- O plano de implantação pode ser revisado e alterado antes de ser aplicado.
- Reexecutar a implantação não duplica dados, permissões ou automações.
- Navegação, dashboard e Sofia refletem módulos, papel, unidade e contexto.
- Toda ação sensível aplica autorização no backend e deixa trilha de auditoria.
- Integrações e módulos apresentam estados reais, erros úteis e próxima ação.
- A Sofia explica, recomenda e prepara ações usando apenas contratos e dados
  autorizados; ações críticas exigem aprovação.
- A aplicação web (responsiva/PWA) e a API compartilham os mesmos contratos e regras centrais.
- Paridade ou superioridade competitiva só pode ser alegada com jornadas,
  métricas e evidências comparáveis — nunca apenas pela quantidade de telas.

## Regra de decisão

Toda nova funcionalidade deve responder a pelo menos uma destas perguntas:

1. Ajuda a empresa a atender, vender, entregar, receber ou administrar melhor?
2. Reduz o esforço de implantação ou operação?
3. Amplia a plataforma sem criar um núcleo paralelo?
4. Aumenta a capacidade da Sofia com contexto real, segurança e auditoria?

Se não responder positivamente, deve permanecer fora do núcleo até existir uma
necessidade comprovada.
