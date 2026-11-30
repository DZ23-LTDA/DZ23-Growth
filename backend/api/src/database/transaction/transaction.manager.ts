import type { DatabaseClient } from '../connection/client.js';

export type TransactionContext<TClient = unknown> = {
  client: TClient;
  depth: number;
};

export class TransactionManager {
  constructor(private readonly client: DatabaseClient) {}

  async run<T>(handler: (context: TransactionContext) => Promise<T>): Promise<T> {
    return this.client.transaction(async (tx) => handler({
      client: tx,
      depth: 1,
    }));
  }

  async nested<T>(context: TransactionContext, handler: (context: TransactionContext) => Promise<T>): Promise<T> {
    return handler({
      client: context.client,
      depth: context.depth + 1,
    });
  }
}
