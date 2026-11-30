# Security gates

Bloqueiam release: tenant escape em qualquer meio, BOLA/IDOR, elevação de
privilégio, Sofia acima do usuário, webhook sem assinatura/replay protection,
segredo exposto e autorização confiada ao frontend.

Matriz mínima: API, banco/RLS, cache/Redis, storage, jobs/filas, webhooks,
exportações, integrações, automações, Marketplace e Sofia. Cada teste cria
Tenant A/B e tenta READ/WRITE/UPDATE/DELETE/INFER/SEARCH/EXPORT/EXECUTE.

Evidência histórica registra isolamento HTTP, mas a nova matriz transversal
ainda está `UNVERIFIED` até nova execução completa.

Gap imediato: `tenants`, `companies`, `tenant_memberships` e
`company_memberships` não possuem a mesma defesa RLS observada em
`workspace_records`; fundação ainda mistura UUID e text e carece de FKs
transversais. Corrigir exige migration testada em cópia/ambiente vazio antes de
qualquer aplicação produtiva.

## Checkpoint Business Units

- O namespace novo `/api/business-units` é encapsulado por pre-handler de
  Route Policy. Ausência de política resulta em deny, não em acesso implícito.
- Cada leitura/escrita exige autenticação, membership da empresa e permissão
  backend; viewer não escreve e empresa não autorizada retorna 403.
- Banco usa RLS forçado tenant+company nas unidades e memberships de unidade.
- Integridade com `companies` respeita o contrato legado real
  (`companies.id uuid` versus `company_memberships.company_id text`) por trigger
  fail-closed; não foi feita conversão destrutiva de dados existentes.
- Limite honesto: rotas legadas ainda não foram todas migradas para enforcement
  global do registry. O gate global permanece `PARTIAL`.
- Evidência produtiva: prova transacional revertida com duas empresas reais
  retornou leitura própria `1`, leitura cruzada `0` e update cruzado `0`.
