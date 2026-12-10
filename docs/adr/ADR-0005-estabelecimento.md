# ADR-0005 — Estabelecimento (filial) com CNPJ alfanumérico, IE, IM, município e fuso

- **Status:** proposto (F4-A3, 10/12/2026). Vira "aceito" depois da auditoria da onda 1 da F4 (Codex + DeepSeek flash +
  Qwen, se houver cota) e do CI do retrato.
- **Base:** branch `dz23/f4-fiscal-notas-reforma`, HEAD `ec668419` (onda 0 da F4 commitada). Citações `arquivo:linha`
  conferidas nesse SHA; os arquivos novos desta tarefa ainda não estão commitados.
- **Normas de referência:** Plano Mestre V3.1 §18.11 (estabelecimentos) e §18.12 (CNPJ alfanumérico, fontes legais);
  GOAL V3.2 §10 (data do fato gerador, nunca `now()` do servidor); ADR-0002 (datas e fuso, lacuna **D-02**);
  ADR-0004 §2.1 (fato gerador no fuso do estabelecimento); plano da F4, tarefa A3.
- **Fonte oficial do CNPJ alfanumérico:** Nota Técnica Conjunta 2025.001 v1.00 do Portal Nacional da NF-e (08/05/2025),
  `evidencias/F04/K1/fontes/nfe-ntc-2025-001-cnpj-alfa/`, SHA-256
  `671d546b24ad4682e267fc76a9eeca8f14ad15ead2be20721ee2aec5438cf964` (inventário da K1). Schema da NF-e/NFC-e:
  NT 2026.004 v1.01 (mesma pasta da K1).
- **Requisitos:** REQ-F4-001 (pré-requisito: a nota sai por um estabelecimento), REQ-F4-095 (fuso por estabelecimento).
- **Resolve:** ADR-0002 **D-02** (não existia a entidade estabelecimento; o fuso e o CNPJ da filial não tinham onde morar).

## 1. Contexto

Até a F3 o DZ23 era só inquilino → empresa. O CNPJ, a IE, a IM, o município e o endereço moram em `company_settings`
(baseline `20261128100000_baseline_dz23_v1.sql:1852-1897`, CNPJ guardado com máscara), e o fuso em
`public.companies.timezone` (F3-FUSO, `20261203001799_f3_fuso_empresa.sql`). Uma nota fiscal, porém, é emitida por
**estabelecimento**: cada filial tem CNPJ próprio (mesma raiz da matriz), inscrição estadual da UF onde está, inscrição
municipal e município próprios, e o dia do fato gerador depende do relógio do lugar (ADR-0004 §2.1). Sem a entidade,
C2 (perfil fiscal), D4 (documentos v2), H1 (emitir da venda) e H5 (fuso no resto do sistema) não têm onde se apoiar.

## 2. Decisões

### 2.1 Entidade e chaves

- **Decisão.** Tabela `public.company_establishments` (migração `20261210000200_f4_estabelecimentos.sql`), filha da
  empresa: `(tenant_id, company_id)` + `id uuid`. Chaves:
  - `UNIQUE (tenant_id, company_id, id)` para as FKs compostas das tarefas seguintes (C2, D4, H1);
  - `UNIQUE (tenant_id, company_id, cnpj)`: um CNPJ por estabelecimento dentro da empresa;
  - índice único parcial `company_establishments_head_office_key (tenant_id, company_id) WHERE is_head_office`: **uma só
    matriz** por empresa; `CHECK ((NOT is_head_office) OR active)`: matriz nunca desativada.
  - Nunca apagado (sem DELETE para o app): estabelecimento é desativado (`active = false`), para não sumir referência
    de nota.
- **Regras do serviço** (`backend/api/src/establishments/establishment.service.ts`):
  - a primeira unidade da empresa é a matriz (`409 ESTABLISHMENT_HEAD_OFFICE_REQUIRED` para filial sem matriz);
  - filial com a **mesma raiz** (8 primeiras posições) do CNPJ da matriz (`422 ESTABLISHMENT_CNPJ_ROOT_MISMATCH`): outra
    raiz é outra pessoa jurídica, que no DZ23 é outra empresa;
  - a indicação de matriz não muda depois de criada (gatilho `company_establishments_guard` + sem `GRANT UPDATE` na
    coluna). Trocar a matriz de lugar fica fora do escopo (ver §4, E-03);
  - o **CNPJ trava depois da primeira nota** do estabelecimento (`409 ESTABLISHMENT_CNPJ_LOCKED`), pela porta
    `FiscalDocumentsCounter`.
- **Motivo.** Nota emitida com um CNPJ não pode mudar de emitente depois; matriz única e raiz comum são a estrutura do
  CNPJ (raiz de 8 posições + ordem do estabelecimento + DV).
- **Como testar.** `backend/tests/establishments-service.test.ts` (`recusa segunda matriz`, `CNPJ trava depois da
  primeira nota`, raiz e duplicidade); `f4-estabelecimentos.integration.test.ts` (índice parcial, CHECKs, guarda).

### 2.2 CNPJ alfanumérico

- **Decisão.** Reaproveitar `normalizeCnpj` da F1 (`backend/shared/src/cnpj.ts:31-45`, F1-A2): tira máscara (`.`, `/`,
  `-`, espaços), põe em maiúsculas, exige `[0-9A-Z]{12}[0-9]{2}`, recusa 14 caracteres iguais e confere os dois DV pelo
  módulo 11 com o valor de cada caractere = **código ASCII − 48** (`A` = 17 … `Z` = 42), pesos 2..9 da direita para a
  esquerda, DV = 0 se o resto < 2, senão 11 − resto. É exatamente a regra da NTC 2025.001 (itens 2 e 4 e o exemplo em
  JavaScript do Anexo I, pesos `[6,5,4,3,2,9,8,7,6,5,4,3,2]`), que mantém o cálculo de sempre para o CNPJ só numérico.
  No banco, a mesma regra em `dz23_private.f4_cnpj_normalized(text)` (cópia de `dz23_private.f2_e3_cnpj` da F2, com
  `EXECUTE` para `dz23_app` porque o `CHECK` roda com o papel de quem grava) e
  `CHECK (dz23_private.f4_cnpj_normalized(cnpj) IS NOT DISTINCT FROM cnpj)`: o banco só guarda a forma normalizada.
- **Ponto aberto da fonte.** A NTC diz que algumas letras (I, O, U, Q, F) "não devem ser aceitas" por pedido do ENCAT,
  mas que isso "precisa ser confirmado". **Não aplicado**: recusar letra que a Receita venha a emitir bloquearia
  cadastro real; se a Receita confirmar a exclusão, a mudança é uma linha em `cnpj.ts` e na função SQL (com teste).
- **Chave de acesso.** A NTC 2025.001 (item 5) amplia a regex da chave para `[0-9]{6}[A-Z0-9]{12}[0-9]{26}` e o DV da
  chave passa a usar ASCII − 48. Isso é da A6 (`backend/shared/src` fiscal) e da D4; esta ADR só registra a fonte.
- **Como testar.** `aceita CNPJ alfanumérico normalizado` e `recusa CNPJ com dígito errado…` (serviço);
  `a regra do CNPJ no banco é a mesma do TS` (integração, 12 amostras numéricas e alfanuméricas).

### 2.3 IE, IM, município, UF e endereço

- **IE:** `validateStateRegistration` da F2 (`backend/shared/src/state-registration.ts:304`, roteiro do SINTEGRA por
  UF); `"ISENTO"` (qualquer caixa) aceito como valor explícito; guardada sem máscara com a **UF da IE**
  (`state_registration_uf`, padrão = UF do estabelecimento; IE e UF da IE andam juntas por `CHECK`).
  IE inválida → `422 ESTABLISHMENT_STATE_REGISTRATION_INVALID`.
- **IM:** texto livre até 30 caracteres (não há leiaute nacional único de inscrição municipal).
- **Município:** código IBGE de 7 dígitos, conferido contra a UF (os 2 primeiros dígitos são o código IBGE da UF,
  `UF_IBGE_CODES`); `422 ESTABLISHMENT_CITY_UF_MISMATCH`. A conferência contra a lista oficial de municípios entra
  quando a B3 entregar a tabela (hoje: só formato e UF — "antes, só formato", plano A3).
- **Endereço:** rua, número, bairro, CEP (8 dígitos) obrigatórios na API; complemento opcional. Fica fora da trilha de
  auditoria (só no cadastro).
- **Cadastro incompleto vindo da migração:** cidade, UF e endereço podem ficar em branco **só** na matriz criada pelo
  backfill a partir de `company_settings` incompleto. O serviço devolve `missingFiscalData` (o que falta) e as tarefas
  de emissão (C2/D4/H1) recusam emitir por estabelecimento incompleto, com a próxima ação.

### 2.4 Fuso

- **Decisão.** `time_zone text NOT NULL` com `CHECK (dz23_private.is_business_time_zone(time_zone))` (mesma função da
  F3-FUSO). Padrão = `companies.timezone` no momento do cadastro; depois, cada estabelecimento tem o seu (mudar o fuso
  da empresa não muda o dos estabelecimentos já cadastrados). O código novo da F4 lê o fuso do estabelecimento por
  `readEstablishmentTimeZone(tx, scope, id)` (falha fechada: sem linha visível → `ESTABLISHMENT_NOT_FOUND`, nunca cai no
  fuso da empresa em silêncio) e calcula a data do fato gerador com `businessDateOf` (ADR-0002). O resto do sistema
  (financeiro, régua, worker) continua no fuso da empresa até a H5.
- **Como testar.** `fuso padrão é o da empresa…` (serviço) e `serviço no Postgres: cria filial com o fuso da empresa…`.

### 2.5 Backfill

- Uma "Matriz" por empresa, com CNPJ, IE, IM, município (`municipality_code`), UF (`state`) e endereço da linha ativa
  de `company_settings` e o fuso de `companies.timezone`, por `dz23_private.f4_a3_backfill_establishments(p_tenant_id)`
  (id determinístico HKDF + `ON CONFLICT DO NOTHING`: repetir não duplica; SECURITY INVOKER, só o migrador executa).
- Empresa **sem CNPJ válido não ganha estabelecimento** e entra em `public.legacy_migration_reports` (padrão FIX16,
  `migration = '20261210000200'`, motivo `CNPJ_AUSENTE` ou `CNPJ_INVALIDO`, sem dado pessoal). Dado fora do formato
  (UF por extenso, município de outra UF, IE sem UF, IM longa, CEP malformado) fica em branco e vira aviso no mesmo
  relatório. Cada matriz criada grava `fiscal_setup.establishment.backfill` na `audit_trail`.
- Empresa criada **depois** da migração não ganha matriz sozinha (CNPJ pode nem existir no cadastro inicial): a tela
  Configurações fiscais (I5) cadastra a matriz pela API.

### 2.6 Acesso

- Rotas `GET/POST /api/establishments` e `GET/PATCH /api/establishments/:id`, recurso `fiscal_setup` (ver / editar,
  F4-A1), decididas no `preValidation` antes do corpo; fragmento `route-inventory/f4-estabelecimentos.ts`. RLS
  `ENABLE + FORCE` por `dz23.tenant_id`/`dz23.company_id`; estabelecimento de outra empresa → 404. Auditoria na mesma
  transação (`fiscal_setup.establishment.create|update`). O **escopo de perfil por estabelecimento** (um perfil que só
  vê a filial X) é da H6.

### 2.7 Praça bancária (futuro)

- Não implementada. O calendário bancário continua nacional (ADR-0002 D-03, PEND-14). Quando houver feriado por praça,
  a praça é do estabelecimento (cidade IBGE já guardada aqui); nenhuma coluna nova é reservada agora.

### 2.8 Alternativas rejeitadas

| Alternativa | Por que não |
|---|---|
| Filial como outra "empresa" no DZ23 | Duplica cadastro, perfil fiscal, acesso e relatórios de uma só pessoa jurídica; quebra a consolidação que a Conta Azul faz por empresa. |
| Fuso só na empresa (como na F3) | Empresa com filial em outro fuso (Manaus, Rio Branco) erra o dia do fato gerador perto da meia-noite (ADR-0004 §2.1). |
| CNPJ guardado com máscara (como `company_settings`) | Comparação e unicidade dependem da formatação; a chave de acesso e o leiaute usam o CNPJ sem máscara. |
| Validar o CNPJ só no TS | O banco aceitaria CNPJ inválido por script ou migração; o `CHECK` fecha o buraco. |
| Recusar as letras I, O, U, Q e F já | A própria NTC diz que precisa de confirmação; recusa errada bloqueia cadastro real. |
| Deixar cidade/UF/endereço obrigatórios também no backfill | Empresa existente com cadastro incompleto ficaria sem matriz e sem fuso; melhor criar e apontar o que falta. |

## 3. O que o código faz (arquivos novos desta tarefa)

| Peça | Arquivo |
|---|---|
| Migração e reversão | `backend/api/src/database/migration/scripts/20261210000200_f4_estabelecimentos.sql`, `down/20261210000200_f4_estabelecimentos.sql` |
| Tipos e erros (códigos estáveis com próxima ação) | `backend/api/src/establishments/establishment.types.ts` |
| Repositório Postgres, contador de notas, fuso do estabelecimento, tradução de recusa do banco | `backend/api/src/establishments/establishment.repository.ts` |
| Repositório e contador em memória | `backend/api/src/establishments/in-memory-establishment.repository.ts` |
| Serviço | `backend/api/src/establishments/establishment.service.ts` |
| Rotas e inventário de acesso | `backend/api/src/plugins/establishments.ts`, `backend/api/src/access-control/route-inventory/f4-estabelecimentos.ts` |

## 4. Lacunas

| ID | Severidade | Lacuna | Encaminhamento |
|---|---|---|---|
| E-01 | MÉDIO | Até a D4 ligar a nota ao estabelecimento, o contador do Postgres (`PostgresFiscalDocumentsCounter`) conta as notas antigas da empresa (`public.fiscal_documents`) como notas da **matriz** e devolve 0 para filiais. A trava do CNPJ é só no serviço (sem gatilho no banco). | D4: coluna do estabelecimento na nota v2, troca do contador e gatilho no banco que recusa mudar o CNPJ com nota. |
| E-02 | BAIXO | Município conferido só por formato e UF, não contra a lista oficial do IBGE. | B3 (tabela IBGE) + B6 (consulta). |
| E-03 | BAIXO | Trocar a matriz (mudança de sede) não é suportado pela API. | Se aparecer o caso, operação própria e auditada (desativar a antiga não é permitido hoje). |
| E-04 | INFORMATIVO | Letras I, O, U, Q e F aceitas no CNPJ alfanumérico (pendente de confirmação na NTC 2025.001). | Acompanhar nova versão da NTC (K1). |
| E-05 | INFORMATIVO | O fuso de negócio do restante do sistema continua o da empresa. | H5. |

## 5. Testes que provam esta ADR

`backend/tests/establishments-service.test.ts`, `backend/tests/establishments-endpoint.test.ts`,
`backend/tests/f4-estabelecimentos-migration.test.ts` (estático), `backend/tests/f4-estabelecimentos.integration.test.ts`
(banco descartável `dz23_f4_a3`). Evidências: `evidencias/F04/A3/`.
