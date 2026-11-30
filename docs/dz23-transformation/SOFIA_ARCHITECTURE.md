# Sofia architecture

Baseline: a Sofia possui API, RAG/memória, perfis por segmento, tools,
observabilidade e escopo tenant/company. Perfis hoje inferem capacidades a
partir de `module_state` e `seg-*`. O realtime sideband já carrega papel e
Business Units autorizadas e expõe a matriz operacional de ferramentas. Em
produção, essa matriz já foi publicada com deploy Coolify local, runtime
saudável, `production:check` verde e smoke anônimo 401 para o caminho
realtime.

Alvo: tool registry oficial por domínio. Toda execução recebe identidade,
tenant, usuário, membership, papel, unidade, capability e contexto; a policy é
avaliada no backend. `SOFIA_PERMISSION <= USER_PERMISSION`. Risco baixo pode
executar; médio pode confirmar; alto exige approval explícito e auditoria.
O sideband real deve refletir o mesmo contrato: governance matrix, escopo de BU
e lifecycle auditável antes de qualquer ação mutável.

Gate: nenhum acesso SQL arbitrário, nenhuma inferência de tenant e nenhuma tool
sem contrato, autorização, idempotência quando aplicável e correlation ID.
