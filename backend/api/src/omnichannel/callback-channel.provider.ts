import type { ChannelProvider, ChannelProviderHealth } from './omnichannel.types.js';

export class CallbackChannelProvider implements ChannelProvider {
  constructor(
    readonly channel: ChannelProvider['channel'],
    private readonly healthCallback: (scope: Parameters<ChannelProvider['health']>[0]) => Promise<ChannelProviderHealth>,
    private readonly sendCallback: (input: Parameters<ChannelProvider['send']>[0]) => ReturnType<ChannelProvider['send']>,
  ) {}

  health(scope: Parameters<ChannelProvider['health']>[0]) {
    return this.healthCallback(scope);
  }

  send(input: Parameters<ChannelProvider['send']>[0]) {
    return this.sendCallback(input);
  }
}
