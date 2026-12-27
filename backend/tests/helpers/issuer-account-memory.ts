import { randomUUID } from 'node:crypto';

import type { IssuerAccount, IssuerAccountStore, IssuerCompanyState, IssuerConnectionState, IssuerQueue, IssuerScope } from '../../api/src/fiscal/issuer-account/index.js';

/** F7-ON-AUTO: armazenamento em memória, só para testes, com a mesma regra do Postgres (uma linha por empresa; quem conectou antes fica). */
export function memoryIssuerStore() {
  const accounts = new Map<string, IssuerAccount>();
  const connections = new Map<string, IssuerConnectionState>();
  const companies = new Map<string, Pick<IssuerCompanyState, 'companyName' | 'companyCreatedAt' | 'headOffice'>>();
  const control = { failSaves: 0 };
  const save = () => {
    if (control.failSaves > 0) {
      control.failSaves -= 1;
      throw new Error('banco fora do ar (SINTETICO)');
    }
  };
  const store: IssuerAccountStore = {
    async load(scope) {
      const connection = connections.get(scope.companyId);
      return {
        companyName: 'Empresa SINTETICO', companyCreatedAt: new Date('2026-12-26T12:00:00.000Z'), headOffice: null, ...companies.get(scope.companyId),
        account: accounts.has(scope.companyId) ? { ...accounts.get(scope.companyId)! } : null,
        connection: connection ? { ...connection } : null,
      };
    },
    async begin(scope, input) {
      if (!accounts.has(scope.companyId)) {
        accounts.set(scope.companyId, {
          ...scope, slug: input.slug, connectionId: input.connectionId, status: 'preparando', attempts: 0, nextAttemptAt: input.now, lastErrorCode: null,
          accountId: null, firstKeyEnvelope: null, noticeBaseUrl: null, noticeAttemptedAt: null, noticeSecretEnvelope: null, production: null, productionCheckedAt: null,
          keyCheckedAt: null, nextCheckAt: null, productionTriedAt: null, vaultVersion: null, waitingAlertAt: null, createdAt: input.now, updatedAt: input.now,
        });
      }
      return { ...accounts.get(scope.companyId)! };
    },
    async patch(scope, patch, now) {
      save();
      accounts.set(scope.companyId, { ...accounts.get(scope.companyId)!, ...patch, updatedAt: now });
    },
    async activate(scope, { account, accountId, envelope, now }) {
      save();
      const won = !connections.has(scope.companyId);
      if (won) connections.set(scope.companyId, { id: account.connectionId, managed: true, status: 'connected', envelope, updatedAt: now });
      accounts.set(scope.companyId, { ...accounts.get(scope.companyId)!, status: 'pronto', attempts: 0, lastErrorCode: null, accountId, firstKeyEnvelope: won ? null : envelope });
    },
    async reseal(scope, { connection, envelope, now }) {
      save();
      if (connections.get(scope.companyId)?.envelope !== connection.envelope) return;
      connections.set(scope.companyId, { ...connection, envelope, updatedAt: now });
      accounts.set(scope.companyId, { ...accounts.get(scope.companyId)!, noticeBaseUrl: null, noticeSecretEnvelope: null, noticeAttemptedAt: null });
    },
  };
  /** A mesma ordem de `fiscal_issuer_queue` (o Postgres prova a dele em f7-emissor-automatico.integration.test.ts). */
  const queue = (listed: () => readonly IssuerScope[]): IssuerQueue => ({
    async lateSummary({ now, force, above }) {
      const hourAgo = now.getTime() - 3_600_000;
      const late = listed().map(({ companyId }) => accounts.get(companyId)!).filter((account) => account && !connections.has(account.companyId) && account.createdAt.getTime() <= hourAgo);
      if (late.length <= above) return null;
      const alerts = late.map((account) => account.waitingAlertAt?.getTime() ?? 0);
      const due = force || alerts.filter((at) => at <= hourAgo).length > above || Math.max(...alerts) <= hourAgo;
      if (due) for (const account of late) accounts.set(account.companyId, { ...account, waitingAlertAt: now });
      const counts = new Map<string | null, number>();
      for (const { lastErrorCode } of late) counts.set(lastErrorCode, (counts.get(lastErrorCode) ?? 0) + 1);
      const [reason, reasonTotal] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
      return { total: late.length, due, reason, reasonTotal, companyIds: late.slice(0, 10).map(({ companyId }) => companyId) };
    },
    async next({ now, vault, checks, force }) {
      const at = now.getTime();
      const parts: Array<Array<{ scope: IssuerScope; keys: number[] }>> = [[], [], []];
      for (const scope of listed()) {
        if (!accounts.has(scope.companyId)) await store.begin(scope, { slug: `dz23-${scope.companyId.replaceAll('-', '')}`, connectionId: randomUUID(), now });
        const account = accounts.get(scope.companyId)!;
        const link = connections.get(scope.companyId);
        const since = account.createdAt.getTime();
        const check = account.nextCheckAt?.getTime() ?? 0;
        if (!link) { if (force || account.nextAttemptAt.getTime() <= at) parts[0]!.push({ scope, keys: [account.attempts > 0 ? 1 : 0, account.nextAttemptAt.getTime(), since] }); }
        else if (account.status !== 'pronto') parts[1]!.push({ scope, keys: [check, since] });
        else if (link.status !== 'connected') continue;
        else if (vault !== null && account.vaultVersion !== vault) parts[1]!.push({ scope, keys: [check, since] });
        else if ((account.keyCheckedAt && link.updatedAt > account.keyCheckedAt) || (!account.productionTriedAt && companies.get(scope.companyId)?.headOffice)) parts[2]!.push({ scope, keys: [0, check, since] });
        else if (force || check <= at) parts[2]!.push({ scope, keys: [1, check, since] });
      }
      const sorted = parts.map((part) => part.sort((a, b) => { const i = a.keys.findIndex((key, index) => key !== b.keys[index]); return i < 0 ? 0 : a.keys[i]! - b.keys[i]!; }).map(({ scope }) => scope));
      return { waiting: sorted[0]!.slice(0, 500), ready: [...sorted[1]!.slice(0, 500), ...sorted[2]!.slice(0, checks)] };
    },
    async late({ now, force }) {
      const hourAgo = now.getTime() - 3_600_000;
      return listed().filter(({ companyId }) => {
        const account = accounts.get(companyId);
        return account && !connections.has(companyId) && account.createdAt.getTime() <= hourAgo && (force || (account.waitingAlertAt?.getTime() ?? 0) <= hourAgo);
      });
    },
  });
  return {
    store, control, connections, queue,
    account: (scope: IssuerScope) => accounts.get(scope.companyId),
    company: (scope: IssuerScope, value: Partial<Pick<IssuerCompanyState, 'companyName' | 'companyCreatedAt' | 'headOffice'>>) =>
      companies.set(scope.companyId, { companyName: 'Empresa SINTETICO', companyCreatedAt: new Date('2026-12-26T12:00:00.000Z'), headOffice: null, ...companies.get(scope.companyId), ...value }),
    connectByHand: (scope: IssuerScope, connection: Pick<IssuerConnectionState, 'envelope' | 'updatedAt'> & Partial<IssuerConnectionState>) =>
      connections.set(scope.companyId, { id: 'conexao-da-pessoa', managed: false, status: 'connected', ...connection }),
  };
}
