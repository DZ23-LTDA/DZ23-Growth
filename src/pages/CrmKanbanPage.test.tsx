import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CrmKanbanPage } from './CrmKanbanPage';

vi.mock('@/hooks/usePageTitle', () => ({ usePageTitle: vi.fn() }));
vi.mock('@/components/kanban/KanbanBoard', () => ({ KanbanBoard: () => <div>Funil carregado</div> }));
vi.mock('@/services/hooks/usePipeline', () => ({
  useDeals: () => ({ data: [{ id: 'new', title: 'Novo lead', deals: [] }] }),
  useCreateDeal: () => ({ mutate: vi.fn() }),
  useUpdateDeal: () => ({ mutate: vi.fn() }),
}));
vi.mock('@/services/hooks/useContacts', () => ({ useContacts: () => ({ data: [] }) }));
vi.mock('@/services/hooks/useProducts', () => ({ useProducts: () => ({ data: [] }) }));

describe('CRM Kanban page', () => {
  it('opens the opportunity form from the primary action', () => {
    render(<CrmKanbanPage />);

    fireEvent.click(screen.getByRole('button', { name: /nova oportunidade/i }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Nova oportunidade' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Criar oportunidade' })).toBeEnabled();
  });
});
