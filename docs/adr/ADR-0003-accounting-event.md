# ADR-0003 — Contrato `AccountingEvent` e outbox contábil da F3

- **Status:** **implementado** (F3-AE, 09/12/2026, sem commit; base `9c4db127`) — verificação local verde (§6). Vira "aceito" depois da
  auditoria do lote (Codex + DeepSeek flash + Qwen) e do CI do retrato (DoD do Plano §18.5). Antes: proposto (F3-PRE).
- **Base:** HEAD `89ae438c` (`dz23/f3-financeiro-bancos-cobranca`).
- **Normas de referência:** regra operacional 8 ("preparar contratos/eventos contábeis desde F3"); Plano Mestre V3.1
  §4.1 item 12 e §18.9; GOAL V3.2 §14 (cadeia de custódia: `source_domain`, `source_entity_id`, `source_event_id`,
  `accounting_rule_version_id`) e §33 (pré-requisito da F3 antes das telas); ADR-0001 (dinheiro) e ADR-0002 (datas).

## 1. Contexto

Hoje a F3 grava cada fato financeiro em tabelas próprias e só-inserção (`fin_settlements`, `fin_ledger_entries`,
`fin_transfers`, `fin_reconciliations`, `provider_webhook_events`) e registra a trilha em `audit_trail` na mesma
transação. **Não existe evento contábil.** A única "saída" de um fato é a auditoria (`action: 'finance.*'`, por exemplo
`backend/api/src/finance/ledger/ledger.service.ts:439`, `:584`, `:626`, `:754`, `:810`, `:829`), que é texto para
pessoas e não serve de contrato para a contabilidade (F8) nem para o fiscal (F4).

Três fatos do código ajudam o desenho:

1. **Um ponto de escrita só.** Toda movimentação passa pelo `FinanceLedgerService` (`ledger.service.ts:277-352`, métodos
   públicos; implementação nos `*In` privados de `:376` a `:829`). Os outros módulos chamam o serviço: conciliação,
   DDA, lotes, webhooks de pagamento, recorrências, importação, PDV, comissões, recebíveis de venda e ferramenta de
   agente. A única escrita direta em `fin_documents`, `fin_settlements` e `fin_ledger_entries` fora do serviço é a
   migração do legado `20261203001000_f3_migra_financeiro_legado.sql` (C3).
2. **Ids idempotentes já existem:** `deterministicUuid(info, partes)` (HKDF, `backend/shared/src/deterministic-id.ts:32-44`),
   com rótulo versionado (`dz23:fin-entry:v1` em `backend/api/src/finance/ledger/ledger-postings.ts:24`).
3. **Imutabilidade já existe:** o gatilho `dz23_private.fin_reject_mutation()`
   (`20261203000300_f3_titulos_e_razao.sql:385-394`, uso em `:716-717`) recusa `UPDATE`, `DELETE` e `TRUNCATE`.

## 2. Decisão

### 2.1 O que é um `AccountingEvent`

Um **fato financeiro versionado e imutável**, emitido **na mesma transação** que grava o fato, com valores exatos,
datas separadas (ADR-0002), origem idempotente e trilha. Ele **não** traz classificação contábil: nada de conta
contábil, débito/crédito, histórico padrão ou plano de contas. Isso é da F8 (`accounting_rule_version_id` nasce lá). O
evento leva só o que o financeiro já sabe: categoria e centro de custo **gerenciais**, conta bancária, direção, papel do
valor (principal, multa, juros, desconto, tarifa…).

O log de eventos é o próprio **outbox**: tabela só-inserção com sequência crescente; quem consome (F4 hoje para a baixa,
F8 depois) guarda o próprio cursor. Na F3 não há consumidor: os eventos se acumulam e são conferidos por testes de
reconciliação contra o razão.

### 2.2 Tipo TypeScript (proposta, `backend/shared/src/accounting-event.ts`)

```ts
/** Versão do envelope. Muda só com mudança incompatível do envelope (campos abaixo). */
export const ACCOUNTING_EVENT_SCHEMA_VERSION = 1 as const;
export const ACCOUNTING_EVENT_ID_INFO = 'dz23:acc-event:v1';

export const ACCOUNTING_EVENT_TYPES = [
  'finance.document.created',          // título criado (manual, venda, contrato, PDV, comissão, recorrência, importação, DDA, agente, migração)
  'finance.document.amended',          // competência/rateio/categoria alterados antes de qualquer movimento
  'finance.installment.cancelled',     // parcela cancelada sem baixa
  'finance.installment.rescheduled',   // vencimento alterado (sem valor; informa a F8 e a F4)
  'finance.settlement.created',        // baixa (manual, cobrança, conciliação, lote, PDV, renegociação, migração)
  'finance.settlement.reversed',       // estorno de baixa
  'finance.renegotiation.created',     // renegociação: parcelas antigas → título novo, com acréscimo/abatimento
  'finance.transfer.created',          // transferência entre contas
  'finance.transfer.reversed',         // estorno de transferência
  'finance.bank_account.opening_balance_set', // saldo inicial definido ou alterado (com trilha)
  'payment.unapplied.received',        // pagamento sem título (dinheiro recebido sem parcela aplicável)
  'payment.unapplied.resolved',        // pagamento sem título aplicado a parcela, devolvido ou baixado
  'payment.provider_refund.recorded',  // estorno feito no provedor (charge.refunded)
  'payment.provider_fee.recorded',     // tarifa do provedor (depende da F3-TARIFA; ADR-0001 L-10)
  'payment.batch.executed',            // lote de pagamento enviado e item pago (alçada e aprovadores)
  'banking.reconciliation.confirmed',  // linha do extrato conciliada (manual ou automática) com baixa/transferência
  'banking.reconciliation.undone',     // conciliação desfeita (com motivo)
] as const;
export type AccountingEventType = (typeof ACCOUNTING_EVENT_TYPES)[number];

export type AccountingSourceDomain = 'finance' | 'payments' | 'banking';
export type ValueRole =
  | 'principal' | 'multa' | 'juros' | 'desconto' | 'acrescimo_renegociacao' | 'abatimento_renegociacao'
  | 'tarifa' | 'transferencia_saida' | 'transferencia_entrada' | 'saldo_inicial' | 'recebido_sem_titulo' | 'estorno_provedor';

export interface AccountingEventLine {
  role: ValueRole;
  /** Centavos com sinal do fluxo: entrada/receita +, saída/despesa − (mesmo sinal do razão, `ledger-postings.ts:10`). */
  amountCents: number;               // inteiro seguro (ADR-0001)
  basis: 'competencia' | 'caixa' | null; // base do razão quando o fato gera linha no razão
  categoryId: string | null;         // categoria GERENCIAL (fin_categories), nunca conta contábil
  costCenterId: string | null;
  bankAccountId: string | null;
  ledgerEntryId: string | null;      // linha do razão correspondente (cadeia de custódia)
}

export interface AccountingEvent {
  schemaVersion: typeof ACCOUNTING_EVENT_SCHEMA_VERSION;
  id: string;                        // deterministicUuid(ACCOUNTING_EVENT_ID_INFO, [tenant, empresa, sourceDomain, sourceEventId, type])
  seq?: string;                      // ordem de gravação (bigint como texto); só na leitura
  type: AccountingEventType;
  typeVersion: number;               // versão do payload daquele tipo (começa em 1)
  tenantId: string;
  companyId: string;
  establishmentId: string | null;    // reservado: não existe estabelecimento ainda (ADR-0002 D-02)
  occurredOn: string;                // data de negócio do fato, AAAA-MM-DD (ADR-0002)
  competence: string | null;         // AAAA-MM quando o fato tem competência
  recordedAt: string;                // instante UTC ISO-8601 (created_at)
  timezone: string;                  // fuso de negócio DA EMPRESA usado para occurredOn (F3-FIX9; antes: 'America/Sao_Paulo')
  source: {
    domain: AccountingSourceDomain;
    entity: string;                  // tabela de origem: 'fin_settlements', 'fin_documents', 'fin_unapplied_payments'…
    entityId: string;                // id da linha de origem
    eventId: string;                 // CHAVE DE IDEMPOTÊNCIA: id determinístico do fato (ex.: id da baixa/estorno)
  };
  direction: 'receber' | 'pagar' | null;
  currency: 'BRL';
  totalCents: number;                // soma das linhas (conferida na gravação)
  lines: AccountingEventLine[];
  refs: {                            // ligações sem dado pessoal
    documentId?: string; installmentIds?: string[]; settlementId?: string; transferId?: string;
    renegotiationId?: string; chargeId?: string; batchId?: string; reconciliationId?: string;
    bankTransactionIds?: string[]; partyId?: string | null; origin?: string; method?: string;
  };
  reversalOf: string | null;         // id do AccountingEvent estornado (estorno/undo)
  ruleVersion: { money: string; postings: string };  // ex.: { money: 'half-away-v1', postings: 'fin-entry:v1' } (ADR-0001 §5)
  correlation: { correlationId: string | null; causationId: string | null; idempotencyKey: string | null };
  audit: { actorId: string; actorKind: 'user' | 'system' | 'provider' | 'job' | 'migration'; auditAction: string };
  payloadSha256: string;             // SHA-256 do JSON canônico do evento sem seq/payloadSha256
}
```

Regras do contrato:

- **Sem dado pessoal no evento.** Só ids (`partyId`, nunca nome, documento, e-mail ou descrição livre). Assim a
  anonimização da LGPD (H1) não precisa reescrever eventos, e o log continua só-inserção.
- **Valores:** inteiros seguros de centavos (ADR-0001); `totalCents` = Σ `lines.amountCents` (conferido no TS e por
  `CHECK`/gatilho no banco). Estorno espelha as linhas com sinal trocado e `reversalOf`.
- **Versionamento:** `schemaVersion` = envelope; `typeVersion` = payload de cada tipo. Campo novo opcional não muda
  versão; remoção ou mudança de sentido sobe a versão. Consumidores recusam versão desconhecida.
- **Idempotência:** `UNIQUE (tenant_id, company_id, source_domain, source_event_id, event_type)` no banco. Repetir o
  mesmo fato (retry, webhook duplicado, replay da chave) bate no único e não cria outro evento; a gravação usa
  `ON CONFLICT DO NOTHING` e confere que o evento existente tem o mesmo `payload_sha256` (se diferir → erro
  `ACCOUNTING_EVENT_CONFLICT`, falha fechada e alerta: é bug).
- **Atomicidade:** o evento entra na mesma transação do fato. Se o evento falhar, o fato é desfeito (como a auditoria,
  `recordAuditInForeignTransaction`).

### 2.3 Tabela (proposta, migração `20261203001770_f3_eventos_contabeis.sql`)

```sql
CREATE TABLE public.accounting_events (
    seq             bigint GENERATED ALWAYS AS IDENTITY,
    id              uuid NOT NULL,
    tenant_id       text NOT NULL,
    company_id      text NOT NULL,
    establishment_id text,
    event_type      text NOT NULL,
    type_version    integer NOT NULL,
    schema_version  integer NOT NULL DEFAULT 1,
    occurred_on     date NOT NULL,
    competence      text,                             -- 'AAAA-MM'
    recorded_at     timestamp with time zone NOT NULL DEFAULT now(),
    timezone        text NOT NULL DEFAULT 'America/Sao_Paulo', -- F3-FIX9 (001801): CHECK is_business_time_zone(timezone)
    source_domain   text NOT NULL,
    source_entity   text NOT NULL,
    source_entity_id text NOT NULL,
    source_event_id text NOT NULL,
    direction       text,
    currency        text NOT NULL DEFAULT 'BRL',
    total_cents     bigint NOT NULL,
    payload         jsonb NOT NULL,                   -- AccountingEvent completo (sem seq)
    payload_sha256  text NOT NULL,
    reversal_of     uuid,
    correlation_id  text,
    causation_id    text,
    actor_id        text NOT NULL,
    actor_kind      text NOT NULL,
    created_by      text NOT NULL,
    CONSTRAINT accounting_events_pkey PRIMARY KEY (id),
    CONSTRAINT accounting_events_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT accounting_events_source_key UNIQUE (tenant_id, company_id, source_domain, source_event_id, event_type),
    CONSTRAINT accounting_events_seq_key UNIQUE (seq),
    CONSTRAINT accounting_events_reversal_fkey FOREIGN KEY (tenant_id, company_id, reversal_of)
        REFERENCES public.accounting_events(tenant_id, company_id, id),
    CONSTRAINT accounting_events_type_check CHECK (event_type ~ '^[a-z]+(\.[a-z_]+)+$'),
    CONSTRAINT accounting_events_competence_check CHECK (competence IS NULL OR competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance','payments','banking'])),
    CONSTRAINT accounting_events_direction_check CHECK (direction IS NULL OR direction = ANY (ARRAY['receber','pagar'])),
    CONSTRAINT accounting_events_currency_check CHECK (currency = 'BRL'),
    CONSTRAINT accounting_events_total_check CHECK (total_cents BETWEEN -9007199254740991 AND 9007199254740991),
    CONSTRAINT accounting_events_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT accounting_events_actor_kind_check CHECK (actor_kind = ANY (ARRAY['user','system','provider','job','migration']))
);
-- Cursor de cada consumidor (F4 fiscal, F8 contábil). Na F3 a tabela nasce vazia.
CREATE TABLE public.accounting_event_cursors (
    tenant_id text NOT NULL, company_id text NOT NULL, consumer text NOT NULL,
    last_seq bigint NOT NULL DEFAULT 0, updated_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT accounting_event_cursors_pkey PRIMARY KEY (tenant_id, company_id, consumer),
    CONSTRAINT accounting_event_cursors_consumer_check CHECK (consumer ~ '^[a-z][a-z0-9_-]{2,39}$')
);
```

Mais o bloco padrão de migração F3 (`planos/2026-12-03-F3-financeiro-bancos-cobranca.md:118-135`): papel
`dz23_migrator`, `lock_timeout`, `search_path` vazio, `ENABLE`/`FORCE ROW LEVEL SECURITY` com políticas por
`dz23.tenant_id`/`dz23.company_id`, `REVOKE ALL FROM PUBLIC`, `GRANT SELECT, INSERT` a `dz23_app` em
`accounting_events` (sem `UPDATE`/`DELETE`), gatilhos `fin_reject_mutation` para `UPDATE`, `DELETE` e `TRUNCATE`,
gatilho de conferência (`total_cents` = soma de `payload->'lines'`; `payload->>'id' = id`; `tenant`/`empresa` do
payload = colunas), índices `(tenant_id, company_id, seq)`, `(tenant_id, company_id, occurred_on)`,
`(tenant_id, company_id, source_entity, source_entity_id)`, e o `DO $$` final de verificação. `down/` recusa se houver
linha (`DZ23_F3_EVENTOS_CONTABEIS_DOWN_NOT_EMPTY`), no padrão da FIX4 (`down/20261203001750_...`).

### 2.4 Fatos da F3 que emitem evento (catálogo)

| Fato | Tipo | Onde emitir (mesma transação) | Trilha que já existe |
|---|---|---|---|
| Título criado (todas as origens, inclusive DDA lançado, recorrência, importação C7, venda/contrato/PDV/comissão, agente) | `finance.document.created` | `FinanceLedgerService.createDocumentIn` (`ledger.service.ts:376-451`) | `finance.document.create` (`:439`); DDA: `payment.dda.launch` (`banking/dda/dda.service.ts:383`, HEAD) |
| Título alterado (competência/rateio) antes de movimento | `finance.document.amended` | `updateDocumentIn` (`:482-524`) | `finance.document.update` (`:521`) |
| Parcela cancelada | `finance.installment.cancelled` | `cancelInstallmentsIn` (`:633-676`) | `finance.installment.cancel` (`:666`) |
| Vencimento reprogramado | `finance.installment.rescheduled` | `reschedule` (`:312-327`) | `finance.installment.reschedule` (`:323`) |
| Baixa (manual, cobrança paga, conciliação, lote, PDV) | `finance.settlement.created` | `settleIn` (`:526-589`) | `finance.settlement.create` (`:584`) |
| Estorno de baixa | `finance.settlement.reversed` | `reverseSettlementIn` (`:591-631`) | `finance.settlement.reverse` (`:626`) |
| Renegociação | `finance.renegotiation.created` (+ `finance.document.created` do título novo e `finance.installment.cancelled`/status das antigas no mesmo evento) | `renegotiateIn` (`:678-759`) | `finance.renegotiation.create` (`:754`) |
| Transferência entre contas | `finance.transfer.created` | `transferIn` (`:777-813`) | `finance.transfer.create` (`:810`) |
| Estorno de transferência | `finance.transfer.reversed` | `reverseTransferIn` (`:815-844`) | `finance.transfer.reverse` (`:829`) |
| Saldo inicial da conta definido/alterado | `finance.bank_account.opening_balance_set` | `backend/api/src/finance/setup/setup.service.ts` (criação `:322` e alteração `:334`) | `finance.bank_account.create` / `.update` |
| Pagamento sem título recebido | `payment.unapplied.received` | `backend/api/src/payments/webhooks/payment-webhook.service.ts:581` | `charge.unapplied` |
| Pagamento sem título resolvido | `payment.unapplied.resolved` | `payment-webhook.service.ts:690` | `charge.unapplied.resolve` |
| Estorno no provedor | `payment.provider_refund.recorded` | `payment-webhook.service.ts:581` (ramo `refund`) | `charge.refunded` |
| Tarifa do provedor | `payment.provider_fee.recorded` | novo, com a F3-TARIFA (ADR-0001 L-10) | — |
| Lote pago (item executado) | `payment.batch.executed` (a baixa do item já gera `finance.settlement.created` com `refs.batchId`) | `backend/api/src/payments/batches/batches.service.ts` (`payment.batch.send` `:437`, item `:504`, revertido `:605`, HEAD) | `payment.batch.*` |
| Conciliação confirmada (manual ou automática; transferência conciliada) | `banking.reconciliation.confirmed` | `backend/api/src/banking/reconciliation/reconciliation.service.ts:401`, `:442`, `:523` (HEAD) | `reconciliation.confirm` / `.auto` / `.transfer` |
| Conciliação desfeita | `banking.reconciliation.undone` | `reconciliation.service.ts:292` (HEAD) | `reconciliation.undo` |
| Título/baixa vindos da migração do legado (C3) | `finance.document.created` / `finance.settlement.created` com `actorKind: 'migration'` | backfill na migração 001770 (abaixo) | `legacy_migration_reports` |

**Não emitem** (não são fatos de valor): régua de cobrança (mensagens), criação de cobrança (é intenção; o fato é a
baixa), sincronização de extrato e linha de extrato importada (é evidência; o fato é a conciliação), DDA sincronizado ou
ignorado (vira fato só quando lançado como título), regras de conciliação, alçadas, LGPD, saúde de integrações.

### 2.5 Invariantes (testes obrigatórios da F3-AE)

1. Para cada linha de `fin_settlements`, `fin_transfers`, `fin_renegotiations` e `fin_documents` existe **exatamente um**
   evento do tipo correspondente (`source_event_id` = id da linha).
2. Σ `lines.amountCents` dos eventos com `basis` = Σ `fin_ledger_entries.amount_cents` por empresa, base, categoria,
   centro e conta (`differenceCents = 0`).
3. Retry, webhook repetido, replay de `idempotencyKey` e duas baixas concorrentes não criam evento a mais.
4. Rollback do fato → nenhum evento; falha do evento → fato desfeito.
5. `UPDATE`/`DELETE`/`TRUNCATE` em `accounting_events` recusados para `dz23_app` e para o dono (gatilho).
6. Empresa B não lê nem grava evento da empresa A (RLS).
7. Nenhum campo do evento traz nome, documento, e-mail, telefone ou descrição livre (teste por varredura do payload).
8. Estorno tem `reversalOf` apontando para o evento original, linhas espelhadas, e não se estorna estorno.

## 3. Alternativas descartadas

- **Usar `audit_trail` como fonte contábil:** é texto para pessoas, com dado pessoal e sem valores estruturados.
- **Emitir depois do commit (fila em memória/Redis):** perde evento em queda do processo; o outbox na mesma transação
  é a regra do GOAL §5 item 9.
- **Classificar já (débito/crédito):** proibido pelo Plano §18.9 sem plano de contas e regras versionadas (F8).
- **Derivar eventos do razão por gatilho no banco:** a linha do razão não conhece a semântica do fato (renegociação,
  conciliação, lote, pagamento sem título). Fica como teste de reconciliação, não como origem.

## 4. Consequências

- A F8 consome o log por `seq`, aplica regras versionadas (`accounting_rule_version_id`) e nunca altera o evento.
- A F4 consome `finance.settlement.created` para emitir nota no recebimento (já previsto no plano F3:
  "a baixa já emite o evento para a F4 ouvir", `planos/2026-12-03-F3-financeiro-bancos-cobranca.md:241`, que hoje
  **não está implementado**).
- F4 (09/12/2026): o consumo de `finance.settlement.created`/`reversed` para a emissão automática é da tarefa **H2**; os
  tipos `fiscal.*` e `finance.withholding.recorded`/`reversed` entram pela **H3**; o contrato de retenção, liquidação,
  devolução e split é a **ADR-0006** (implementação na H4).
- Custo: uma inserção a mais por fato. Os índices por `(tenant_id, company_id, seq)` sustentam a leitura incremental.

## 5. Tarefa F3-AE — plano de implementação (executar depois da F3-FIX5 — commitada em `7befa143` — e sem sobrepor a F3-FIX6)

**DoR (Plano §18.4):** ID F3-AE · fase F3 · onda "pré-telas" (antes da onda 7) · branch
`dz23/f3-financeiro-bancos-cobranca` · SHA base = HEAD depois da F3-FIX6 (ou `7befa143` com lock, se a FIX6 não tocar os mesmos arquivos) · owner: 1 subagente Claude Opus (dinheiro +
migração) · impacto: dinheiro, contabilidade, tenant, LGPD (sem dado pessoal no evento) · dados sintéticos do seed
(empresas A e B) · banco descartável `dz23_f3_ae` no `dz23-v1-db` · auditoria tripla (Codex + DeepSeek flash + Qwen se
houver cota; senão BLOCKED_BY_EXTERNAL_DEPENDENCY no LEDGER e auditoria complementar antes do merge em `main`).

**Arquivos prováveis (ownership da tarefa):**

| Arquivo | O quê |
|---|---|
| `backend/shared/src/accounting-event.ts` (novo) | tipos, `ACCOUNTING_EVENT_TYPES`, validador puro, JSON canônico + SHA-256 (o SHA fica no backend; o shared só define o formato) |
| `backend/api/src/accounting-events/accounting-event.schema.ts` (novo) | tabela Drizzle |
| `backend/api/src/accounting-events/accounting-event.builder.ts` (novo) | funções puras: fato → evento (uma por tipo), sem banco |
| `backend/api/src/accounting-events/accounting-event.repository.ts` (novo) | gravação idempotente (`ON CONFLICT DO NOTHING` + conferência do SHA) e leitura por `seq`; versão em memória para o app de teste |
| `backend/api/src/accounting-events/index.ts` (novo) | porta `AccountingEventSink` |
| `backend/api/src/finance/ledger/ledger.service.ts` | chamar o sink em cada `*In` (ao lado do `audit`) |
| `backend/api/src/finance/setup/setup.service.ts` | saldo inicial |
| `backend/api/src/payments/webhooks/payment-webhook.service.ts` | pagamento sem título, estorno no provedor |
| `backend/api/src/payments/batches/batches.service.ts` | lote executado (a F3-FIX6 mexe neste arquivo: `batches.service.ts:664/696`; não editar em paralelo) |
| `backend/api/src/banking/reconciliation/reconciliation.service.ts` | conciliação confirmada/desfeita |
| `backend/api/src/database/migration/scripts/20261203001770_f3_eventos_contabeis.sql` + `down/` | tabelas, RLS, gatilhos, verificação final e **backfill** determinístico dos fatos já gravados (títulos, baixas, estornos, transferências, renegociações, saldos iniciais, inclusive os da C3), com `actor_kind = 'migration'` |
| `backend/tests/accounting-event-builder.test.ts` (novo) | unidade: cada tipo, sinais, estorno, total = soma, sem dado pessoal |
| `backend/tests/accounting-events-ledger.test.ts` (novo) | serviço em memória: um evento por fato, replay sem duplicar, rollback sem evento |
| `backend/tests/f3-eventos-contabeis-migration.test.ts` (novo) | estático: bloco padrão, RLS, gatilhos, `down` que recusa |
| `backend/tests/f3-eventos-contabeis.integration.test.ts` (novo) | Postgres: invariantes 1–8 da §2.5, concorrência (duas baixas), webhook repetido, empresa A × B, backfill reconcilia com o razão, ciclo up → down (vazio) → up |
| Junções (coordenador) | `backend/tests/baseline-schema.test.ts` (`FORWARD_MIGRATIONS` + 001770), `.github/workflows/ci.yml` (+ `tests/f3-eventos-contabeis.integration.test.ts`), `backend/api/src/app.ts` (ligar o sink), `backend/tests/helpers/app.ts` |

**Fora da F3-AE:** rota de leitura dos eventos (F8), consumidores, regras contábeis, tarifa (F3-TARIFA). Fuso por
empresa: feito na F3-FUSO (`occurredOn`) e na F3-FIX9 (`timezone` = fuso da empresa; o banco confere com
`dz23_private.is_business_time_zone`, migração 001801; eventos antigos ficam `America/Sao_Paulo`; repetir um fato depois
de a empresa trocar de fuso não é conflito — `accountingFactKey` não compara o fuso, vale o evento gravado).

**Critérios de aceite (testáveis):** invariantes 1–8 verdes no Postgres; `db:migration:validate` com 81 migrações;
backend `test:rapido`, lint, typecheck e build verdes; integrações F3 do `ci.yml` verdes em série; backfill com
`differenceCents = 0` contra o razão no banco da integração; CI do retrato verde; parecer da auditoria sem CRÍTICO/ALTO
confirmado.

**Rollback/forward-fix:** sem dado real, o `down` recusa se houver evento; em ambiente descartável, `down` com tabela
vazia → `up` de novo (teste). Em produção futura: forward-fix (evento novo de correção), nunca edição.

## 6. Implementação (F3-AE, 09/12/2026)

**Entregue** (sem commit; o coordenador faz o commit): contrato, emissores, migração `20261203001770` + `down/`, testes e
junções. Evidências: `D:\IA-Workspace\DZ23\evidencias\F03\AE\README.md`.

| Peça | Onde |
|---|---|
| Contrato (tipos, catálogo, validação, texto canônico do `jsonb`, SHA-256) | `backend/api/src/accounting-events/accounting-event.ts` |
| Fato → evento (funções puras; linhas a partir do razão com o papel do valor) | `backend/api/src/accounting-events/accounting-event.builder.ts` |
| Gravação idempotente e leitura mínima da F8 (Postgres, memória e destino automático) | `backend/api/src/accounting-events/accounting-event.repository.ts` |
| Emissores | `finance/ledger/ledger.service.ts` (título criado/alterado, parcela cancelada/reprogramada, baixa, estorno, renegociação, transferência e estorno), `banking/reconciliation/reconciliation.service.ts` (conciliação confirmada/desfeita), `payments/webhooks/payment-webhook.service.ts` (pagamento sem título recebido/resolvido, estorno no provedor; a cobrança liquidada é a baixa do razão), `payments/batches/batches.service.ts` (item do lote pago), `finance/setup/setup.service.ts` (saldo inicial); DDA, recorrência, títulos da API, PDV, comissão, venda, importação e agente emitem pelo razão |
| Migração | `20261203001770_f3_eventos_contabeis.sql`: `accounting_events` (só inserção, RLS forçado, FK composta do estorno, um estorno por evento, gatilho de conferência), `accounting_event_cursors`, `dz23_private.f3_accounting_events_backfill(inquilino, empresa)` (preenchimento dos fatos já gravados, rodado na própria migração) e bloco final que confere o razão (`differenceCents = 0`) |
| Testes | `backend/tests/accounting-event-contract.test.ts`, `accounting-events-ledger.test.ts`, `accounting-events-emitters.test.ts`, `f3-accounting-events-migration.test.ts`, `f3-accounting-events.integration.test.ts` (invariantes 1–8 da §2.5 no Postgres) |

**Decisões da implementação (Ruling), com o risco aceito:**

1. **Chave de idempotência = (inquilino, empresa, domínio, `source_event_id`)**, sem `event_type` (pedido da tarefa). O id
   do evento é `deterministicUuid('dz23:acc-event:v1', [inquilino, empresa, domínio, source_event_id])`. Fatos sem linha
   própria usam sufixo estável: `<parcela>:cancel`, `<título>:rev:<n>` (alteração), `<conciliação>:undo`,
   `<pendência>:resolve`; reprogramação de vencimento e alteração de saldo inicial (não idempotentes por natureza) levam
   o instante no HKDF. Risco: dois tipos para o mesmo id de fato colidiriam — não há caso hoje (cada fato tem o seu id).
2. **Payload sem `seq`, `recordedAt` e `payloadSha256`** (vêm do banco e são acrescentados na leitura).
   `payloadSha256` = SHA-256 de `payload::text` (texto canônico do `jsonb`); o TypeScript reproduz (`canonicalJsonb`) e o
   gatilho recalcula e recusa se diferir — a integração prova a paridade em todos os tipos.
3. **Repetição com conteúdo diferente** compara só o fato (sem correlação e autor) → `ACCOUNTING_EVENT_CONFLICT`
   (falha fechada; desfaz o fato). Aviso repetido por outro caminho (outro autor) não é conflito.
4. **`totalCents` = Σ de TODAS as linhas** (como a §2.2). Na baixa com multa/juros/desconto os encargos aparecem em
   caixa e em competência (como no razão), então o total não é o dinheiro da baixa: o dinheiro é Σ das linhas de
   `basis = 'caixa'`. Consumidor lê as linhas pela base.
5. **Sem dado pessoal também na correlação:** valor que não é uuid (chave de idempotência do cliente, id do provedor)
   vira `sha256:<32 hex>`; `refs.reason`/`origin`/`method` só aceitam código curto; motivo livre fica fora (está na
   trilha). Gatilho recusa chave fora do contrato no payload, nas linhas e nas ligações.
6. **Código em `backend/api/src/accounting-events/`** (como a §5), com o contrato também aí e não em `backend/shared`
   (o front não precisa dele). Pasta `accounting/` é proibida pela guarda de escopo (D12: segmento removido;
   `scripts/product-scope-guard.test.mjs`); o lock previa `accounting/**` e foi seguido pelo nome da §5.
7. **Destino padrão `AutoAccountingEventSink`**: transação do Postgres → tabela (nenhum fato real fica sem evento, mesmo
   nos serviços que montam o razão por conta própria: DDA, recorrência, lotes, títulos, conciliação da API); fora do
   banco (app de teste) → log em memória da instância. `postgresFinanceLedgerDeps` fixa o repositório do Postgres.
8. **Sem FK para `companies`**: o log é só inserção e a limpeza das integrações apaga empresas; o isolamento vem do RLS
   (`WITH CHECK` pela empresa da transação). FK composta só no estorno (`reversal_of`).
9. **O gatilho não confere o id derivado**: `dz23_app` não tem `EXECUTE` em `dz23_private.deterministic_uuid` (dar
   seria privilégio novo). O TypeScript confere; o preenchimento usa a mesma função como migrador e a integração prova
   que os ids batem.
10. **Estorno de fato sem evento** (baixa/transferência gravada fora do serviço depois da 001770, como a cópia do legado
    que a C5 vai rodar de novo): o serviço grava antes o evento original (autor `migration`, ação
    `accounting.event.backfill`) e depois o estorno ligado. A C5 deve chamar
    `dz23_private.f3_accounting_events_backfill(inquilino, empresa)` depois de reexecutar a cópia (pendência).
11. **Valores fora do razão** (conciliação, lote, pagamento sem título, estorno no provedor, saldo inicial) vão em linhas
    informativas (`basis = null`, sem `ledgerEntryId`) e não entram na conferência com o razão; a baixa/transferência
    correspondente já tem o próprio evento com as linhas do razão.
12. **`finance.document.created` do título da renegociação sem linhas**: o título novo herda a competência das parcelas
    antigas (o razão não relança); a diferença vai em `finance.renegotiation.created`.
13. **Data do fato (`occurredOn`)**: baixa = `paidOn`; transferência = `transferDate`; conciliação = data da linha do
    extrato; saldo inicial = abertura; pagamento sem título = dia do pagamento; demais = dia de negócio em
    America/Sao_Paulo do registro (ADR-0002). Competência = AAAA-MM do título (títulos, cancelamento, renegociação) ou
    da data do fato (baixa, transferência, conciliação…).
14. **Tarifa do provedor** (`payment.provider_fee.recorded`) fica no catálogo sem emissor até a F3-TARIFA. Tarifa
    bancária lançada pela conciliação já gera título + baixa + conciliação.
15. **Leitura da F8** = `PostgresAccountingEventRepository.list` (cursor `seq`, competência e tipos; 1–500 por página) e
    `findBySource`. Sem rota (a §5 deixa a rota para a F8). `accounting_event_cursors` nasce vazia.

## 7. Adendo F4 (F4-H3, 11/12/2026): fatos fiscais e retenção na fonte

Requisitos REQ-F4-052 e REQ-F4-050; plano da F4 (decisão 11, tarefa H3), adendo DEC-69 (§4, decisão 15) e ADR-0006
(§2.2, §2.4). Migração `20261210001300_f4_evento_contabil_fiscal.sql` (+ `down/`, que recusa se já houver evento fiscal
ou de retenção). Código: `backend/api/src/accounting-events/{accounting-event.ts,fiscal.events.ts,fiscal-accounting.recorder.ts}`.

1. **Domínio `fiscal`** e tipos novos, todos `typeVersion` 1: `fiscal.document.authorized` (nota emitida autorizada),
   `fiscal.document.returned` (nota de devolução autorizada, finalidade `devolucao`, com a nota devolvida em
   `refs.returnedDocumentId`), `fiscal.document.cancelled` (estorno de um dos dois, `reversalOf` obrigatório) e
   `fiscal.received.registered` (recebida autorizada com o XML completo guardado). Para a H4, no domínio `finance`:
   `finance.withholding.recorded` e `finance.withholding.reversed` (estorno do primeiro).
2. **Modelos com evento** (lista fechada `FISCAL_MODELS_WITH_ACCOUNTING_EVENT`): NF-e, NFC-e, NFS-e, NFS-e Nacional, CT-e,
   CT-e OS, CT-e Simplificado, NFCom e NFGás. MDF-e, declaração de conteúdo e modelos sem motor não geram evento.
3. **Linhas do evento fiscal** (todas fora do razão, `basis` e `ledgerEntryId` nulos): `valor_documento` (total gravado
   na nota) e os tributos SOMADOS POR TIPO a partir do snapshot do cálculo (C1), nunca recalculados:
   `tributo_destacado`, `tributo_informativo` (só destaque) e `tributo_retido` (retido pelo tomador). Cada linha de
   tributo leva `taxKind` (catálogo do motor, `TAX_KINDS`). `totalCents` continua = Σ linhas (soma de controle do
   contrato); o valor da nota é a linha `valor_documento`. Sinal: emitida +, devolução −, recebida −.
4. **Retenção (H4)**: linha `retencao` com `basis: 'competencia'`, `ledgerEntryId` da linha do razão, sem conta, e o
   mesmo `taxKind` de `refs.taxKind` (`iss`, `irrf`, `pis_retido`, `cofins_retido`, `csll`, `inss`). Entra no invariante 2
   (Σ linhas com base = razão). Não confundir com `tributo_retido` do evento fiscal (informativo).
5. **Ligações novas** (só ids, códigos e a chave de acesso): `fiscalDocumentId`, `accessKey`, `fiscalEnvironment`,
   `fiscalModel`, `fiscalPurpose`, `calculationId`, `returnedDocumentId`, `receivedDocumentId`, `taxKind`.
6. **Estabelecimento**: o envelope `establishmentId` deixa de ser só reservado — preenchido (uuid) nos eventos do
   domínio `fiscal`, nulo nos demais (CHECK `accounting_events_establishment_check`). O fuso do evento fiscal é o do
   estabelecimento (`company_establishments.time_zone`).
7. **Relevância**: o evento fiscal é gravado em todos os ambientes; `isAccountingRelevant(event)` é `false` fora de
   `producao` (a F8 filtra por ela). A retenção leva `refs.fiscalEnvironment` e segue a mesma regra.
8. **Idempotência e transação**: o id do fato é estável (`<nota>:autorizacao`, `<nota>:cancelamento`,
   `<recebida>:registro`); o id do evento sai por HKDF como antes. A porta `FiscalAccountingPort` é chamada pela emissão
   (envio e reconsulta), pelo cancelamento e pela captura de recebidas NA MESMA transação do fato. Nota cancelada sem o
   evento da autorização grava antes a autorização pelo snapshot (o mesmo evento) e depois o estorno.
9. **Banco**: o gatilho `accounting_event_check` confere o que o TypeScript confere (papéis, tributo por linha, ligações,
   evento fiscal com estabelecimento, ambiente e uma nota, retenção só por competência, tipo do original de cada
   estorno — HINTs `DZ23_ACCOUNTING_EVENT_FISCAL` e `DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE`).
