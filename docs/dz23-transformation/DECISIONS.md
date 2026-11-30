# Decisions

## 2026-09-05

1. `docs/PRODUCT_NORTH_STAR.md` e a decisão do proprietário são normativos.
2. Auditorias antigas são evidência datada; `rota 200` não prova operação.
3. A migração de `enabled` para lifecycle será compatível e incremental.
4. `seg-*` é dívida de convergência: não receberá novos domínios paralelos.
5. Dados específicos não serão apagados antes de adapter, migração e prova.
6. A recomendação será backend-authoritative e separada do provisionamento.
7. A identidade do Deployment Plan deriva de respostas canônicas + versão das
   regras; qualquer mudança exige nova revisão.
8. O endpoint legado de conclusão permanece compatível temporariamente, mas a
   UI oficial sempre envia o plano revisado.
9. Deployment Plans expiram em sete dias e são isolados por RLS tenant+company.
10. O apply usa reconciliação persistente: `REVIEWED → APPLYING → APPLIED`.
    Interrupções permanecem visíveis em `APPLYING` e são retomadas pelo mesmo
    writer idempotente; não será descrito como transação única.
11. Uma transação única entre plano e provisionamento continua sendo uma
    evolução possível, mas não é requisito enquanto a reconciliação for
    persistente, auditável, testada e não produzir estado de sucesso falso.
12. `BusinessUnit` pertence ao núcleo; nenhum módulo cria tabelas paralelas de
    unidade.
13. O tipo textual de `company_id` usado pelos memberships existentes será
    preservado neste checkpoint. A associação à PK UUID de `companies` é
    validada por trigger tenant-aware até uma migração transversal dedicada.
14. Novos namespaces protegidos adotam Route Policy deny-by-default desde o
    nascimento. A ativação global só ocorrerá após inventário e migração das
    rotas legadas, para não transformar ausência de manifesto em indisponibilidade.
15. O acesso a unidades é um snapshot restritivo da sessão: JWT e sessão devem
    conter exatamente os mesmos IDs, e estes ainda precisam existir na
    membership ativa resolvida no banco. Membership nova não amplia uma sessão
    já emitida; remoção de membership invalida imediatamente o claim antigo.
16. Sessões anteriores à migration 176 recebem lista vazia. Não há fallback
    implícito para todas as unidades, inclusive em empresas de unidade única;
    compatibilidade nunca será interpretada como autorização adicional.
17. O enforcement Route Policy global não será ativado sobre o baseline atual
    de 1.108 rotas método+caminho não classificadas. O inventário runtime será
    um gate fixo, e a migração ocorrerá por namespace com provas 401/403.
18. Tarefas sem `businessUnitId` permanecem company-wide para compatibilidade.
    Tarefas com unidade exigem membership ativa; a unidade é imutável nesta
    primeira jornada para impedir que um update transforme dado restrito em
    registro global. Bulk valida todos os alvos antes de qualquer mutação e
    repete o filtro na operação SQL atômica.
19. Agenda segue o mesmo contrato canônico de escopo: eventos sem unidade são
    company-wide; eventos com unidade exigem membership ativa e não podem ser
    reatribuídos pelo update genérico. A busca de conflito profissional recebe
    o filtro de unidades para não inferir compromissos de uma unidade negada.
20. O guard e a composição de Route Policy de recursos unit-scoped são únicos
    para `tasks`, `calendar` e `work-orders`; novos domínios operacionais devem aderir a essa
    abstração, não copiar uma variante por módulo ou nicho.
21. (Retirada na F0-B6: tratava de ordens de serviço, que ficam para a v1.1 —
    D12 do `PLANO-MESTRE.md`.)
22. O inventário provou que `/api/projects` não existia em `workspaceRecordResources`.
    Projetos serão adicionados ao núcleo `workspace.core` com schema estrito e
    no repositório canônico, sem tabela, API ou produto paralelo. Isso adiciona
    sete rotas reais: o baseline correto passa de 1.115/29/1.086 para
    1.122/36/1.086, em vez de esconder a nova superfície para conservar o total.
23. Projetos sem `businessUnitId` são company-wide; projetos com unidade exigem
    membership ativa e não podem ser reatribuídos pelo update genérico. Contatos
    e demais dados mestres referenciados continuam compartilhados na empresa.
24. Produto permanece dado mestre company-wide. Saldo físico passa a ter fonte
    por `tenant + company + businessUnit + product`; `products.data.stock`
    continua projeção agregada compatível, mas não é exposto a sessão unit-scoped.
25. Compatibilidade de movimento sem unidade só existe enquanto a empresa não
    possui Business Units. Depois disso, snapshot vazio significa nenhum acesso
    a estoque, nunca fallback company-wide.
26. Movimento manual de unidade atualiza saldo unitário, projeção empresarial e
    ledger na mesma transação; idempotência inclui a unidade e ajuste aplica o
    delta unitário ao agregado.
27. Route Policy escolhe o padrão com mais segmentos estáticos. Assim
    `/api/inventory/movements` prevalece sobre `/api/inventory/:id` sem depender
    da ordem de registro.
28. O checkpoint POS ficou compatível com legado sem unidade via mocks de teste
    e contrato de rota porque o harness atual não expõe um banco de integração
    para o cadastro/persistência real de produtos. A validação de transporte e
    autorização foi mantida na borda HTTP, e a persistência de POS continua
    coberta pelos testes de repositório já verdes.
