export {
  createSofiaChannelAdapter,
  EvolutionWhatsAppChannelAdapter,
  MetaWhatsAppChannelAdapter,
  NoopSofiaChannelAdapter,
} from './sofia-channel.adapters.js';
export { SofiaChannelGateway } from './sofia-channel.gateway.js';
export {
  hasSofiaAutomationMarker,
  markSofiaAutomatedWhatsAppText,
} from './sofia-channel-loop-guard.js';
export { normalizeSofiaChannelEvent } from './sofia-channel.normalizer.js';
export type {
  SofiaChannelAdapter,
  SofiaChannelDeliveryResult,
  SofiaChannelInboundEvent,
  SofiaChannelMessage,
  SofiaChannelNormalizeInput,
  SofiaChannelOutboundMessage,
  SofiaChannelProcessResult,
  SofiaExternalChannel,
  SofiaExternalChannelProvider,
} from './sofia-channel.types.js';
