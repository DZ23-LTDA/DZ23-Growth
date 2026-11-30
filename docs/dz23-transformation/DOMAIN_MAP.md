# Domain map inicial

## Núcleo

Identity, Tenant, Company, Membership, User, Authorization, Audit, Storage,
Documents, Notifications, Integration Connection, Billing/Entitlement e
Observability.

`BusinessUnit` passa a ser conceito canônico do núcleo, subordinado a Company.
O primeiro contrato persiste unidade e membership de unidade; módulos devem
referenciar `businessUnitId` quando precisarem de escopo operacional, sem criar
cadastros próprios de filial/loja/unidade.

## Capacidades

CRM/Contacts, Inbox/WhatsApp, Sales, Catalog, Inventory, Purchases, Finance,
Payments, Fiscal, Accounting, POS, Scheduling, Projects/Tasks, Service Orders,
Field Service, Delivery, HR, Marketing, Automations e AI/Sofia.

## Áreas de consolidação

- `workspace_records` é uma infraestrutura genérica, não deve se tornar o
  domínio canônico de todos os conceitos.
- `seg-*` deve virar extensão/configuração do pack, não capability empresarial.
