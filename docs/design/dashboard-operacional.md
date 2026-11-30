# Dashboard operacional

## Objetivo

Transformar a primeira tela do DZ23 em um centro de trabalho compreensível por usuários não técnicos, mantendo os relatórios detalhados existentes abaixo da visão operacional.

## Fonte visual

O conceito estrutural está em `dz23-dashboard-concept-v2.png`. A implementação preserva o shell, a tipografia e os componentes do produto para não criar uma segunda linguagem visual.

## Contratos de conteúdo

- Nenhuma métrica é inventada: tarefas, conversas, agenda, financeiro, documentos e integrações vêm dos serviços tenant-aware existentes.
- Ausência de dados gera um estado vazio explícito e uma próxima ação útil.
- Uma integração só recebe o estado `Funcionando` quando o backend retorna `connected`; os demais casos usam ícone neutro e `Aguardando conexão`.
- Pendências são atalhos para resolver o item no módulo de origem.
- A Sofia ocupa a ação principal, mas não substitui os módulos nem oculta falhas operacionais.

## Diferenças intencionais do conceito

- O título do bloco é `Integrações`, não `Integrações funcionando`, pois provedores desconectados também aparecem.
- Provedores aguardando configuração não exibem marca verde de sucesso.
- Financeiro vazio não exibe traços que possam ser confundidos com valores reais.
- Os relatórios, atalhos e personalização anteriores permanecem na seção `Análises detalhadas`.

## Responsividade e acessibilidade

- Desktop: saudação e chamada da Sofia lado a lado; painéis em duas e três colunas.
- Celular: conteúdo em uma coluna, ação principal com largura total e sem rolagem horizontal.
- Há um único `h1`; a seção detalhada começa em `h2`.
- Links e botões têm nomes acessíveis e estados de carregamento não anunciam dados falsos.
