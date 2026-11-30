import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ConversationsPanel } from './ConversationsPanel';

const conversation = {
  id: 'conversation-1', contactName: 'Maria', phoneNumber: '5561999999999', lastMessageAt: '2026-07-28T20:00:00.000Z',
  unreadCount: 0, assignedTo: 'me' as const, provider: 'meta_whatsapp' as const, channelKey: 'phone-1',
  messages: [{ id: 'message-1', direction: 'in' as const, body: 'Olá', type: 'text' as const, status: 'read' as const, createdAt: '2026-07-28T20:00:00.000Z' }],
};

const whatsappState = {
  conversations: [conversation], loading: false, error: null, loadConversations: vi.fn().mockResolvedValue(undefined),
  sendMessage: vi.fn(), receiveMessage: vi.fn(), markConversationRead: vi.fn(), quickReplies: [],
};

vi.mock('@/config/runtime', () => ({ runtime: { USE_REST_API: true } }));
vi.mock('@/hooks/useTenant', () => ({ useTenant: () => ({ tenant: { company: { id: 'company-1' } } }) }));
vi.mock('@/stores/whatsappStore', () => ({
  useWhatsappStore: Object.assign((selector: (state: typeof whatsappState) => unknown) => selector(whatsappState), { getState: () => whatsappState }),
}));
vi.mock('@/stores/whatsappProvidersStore', () => ({
  useWhatsAppProvidersStore: (selector: (state: { connections: unknown[]; activeConnectionId: null }) => unknown) => selector({ connections: [], activeConnectionId: null }),
}));
vi.mock('@/services/observability.service', () => ({ observabilityService: { evaluateSofiaResponse: vi.fn() } }));

describe('ConversationsPanel', () => {
  it('keeps the attachment control enabled in real backend mode', () => {
    render(<ConversationsPanel selectedId="conversation-1" onSelect={vi.fn()} onNewConversation={vi.fn()} />);
    expect(screen.getByText('Meta Cloud')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Anexar arquivo' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Enviar' })).toBeDisabled();
  });

  it('uses the server-selected provider when a legacy conversation has no provider tag', () => {
    const previousProvider = conversation.provider;
    (conversation as { provider?: 'meta_whatsapp' | 'evolution' }).provider = undefined;

    render(<ConversationsPanel selectedId="conversation-1" onSelect={vi.fn()} onNewConversation={vi.fn()} fallbackProvider="meta_whatsapp" />);

    expect(screen.getByText('Meta Cloud')).toBeInTheDocument();
    conversation.provider = previousProvider;
  });
});
