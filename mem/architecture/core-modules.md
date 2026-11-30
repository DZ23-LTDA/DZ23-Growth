---
name: Arquitetura Core + Módulos
description: Regra obrigatória — módulos apenas estendem o Core, jamais duplicam funcionalidades existentes
type: constraint
---

# CORE + MÓDULOS (nunca CORE + SISTEMAS INDEPENDENTES)

Todo módulo instalado deve integrar-se ao ecossistema existente usando entidades, serviços, componentes e fluxos do Core.

## Proibido em qualquer módulo
- Cadastro próprio de clientes, empresas ou usuários
- Calendário/agenda própria
- Sistema de permissões próprio
- Notificações próprias
- Pesquisa própria
- Dashboard próprio
- IA própria (usar Sofia)
- Configurações próprias
- Upload de arquivos próprio
- Autenticação própria
- APIs paralelas
- Duplicar componentes existentes

## Reutilização obrigatória por exemplo
- **Jurídico** → Clientes, Empresas, Agenda, Financeiro, Sign, Sofia, Notificações
- **PDV** → Produtos, Estoque, Financeiro, Clientes, Relatórios, Agenda
- **Inbox** → CRM, Contatos, Sofia, Tarefas, Agenda, Notificações
- **RH** → Usuários, Empresas, Agenda, Documentos, Financeiro

## Como aplicar
1. Antes de criar qualquer componente/store/service/entidade/tela, buscar equivalente no projeto (`rg` em `src/stores`, `src/services`, `src/components`, `src/features`).
2. Se existir → reutilizar via imports; estender via props/config.
3. Módulos podem apenas ADICIONAR capacidades (novas telas específicas, novos campos custom, novas regras) que consomem as APIs internas do Core.
4. Nunca fork de entidades globais (Contact, Company, User, Task, Appointment, Product, etc.).
