export type PubSubHandler = (message: string) => Promise<void> | void;

export interface PubSubClient {
  publish(channel: string, message: string): Promise<void>;
  subscribe(channel: string, handler: PubSubHandler): Promise<void>;
  unsubscribe(channel: string): Promise<void>;
}

export class RedisPubSubClient implements PubSubClient {
  async publish(_channel: string, _message: string): Promise<void> {}

  async subscribe(_channel: string, _handler: PubSubHandler): Promise<void> {}

  async unsubscribe(_channel: string): Promise<void> {}
}
