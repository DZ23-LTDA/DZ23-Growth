import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import { fakeAccess } from '@/test/access';

import { CrmKanbanPage } from './CrmKanbanPage';

vi.mock('@/hooks/usePageTitle', () => ({ usePageTitle: vi.fn() }));
// F1-B7: o botão de criar só aparece para quem pode criar vendas.
vi.mock('@/features/access/useAccess', () => ({ useAccess: () => fakeAccess() }));
vi.mock('@/components/kanban/KanbanBoard', () => ({
  KanbanBoard: (props: { focusDeal?: { company: string } | null }) => (
    <div>Funil carregado{props.focusDeal ? ` — aberta: ${props.focusDeal.company}` : ''}</div>
  ),
}));
vi.mock('@/services/hooks/usePipeline', () => ({
  useDeals: () => ({ data: [{ id: 'new', title: 'Novo lead', deals: [{ id: 'd1', company: 'Aurora Ltda', contact: 'Ana' }] }] }),
  useCreateDeal: () => ({ mutate: vi.fn() }),
  useUpdateDeal: () => ({ mutate: vi.fn() }),
}));
vi.mock('@/services/hooks/useContacts', () => ({ useContacts: () => ({ data: [] }) }));
vi.mock('@/services/hooks/useProducts', () => ({ useProducts: () => ({ data: [] }) }));

describe('CRM Kanban page', () => {
  it('opens the opportunity form from the primary action', () => {
    render(<MemoryRouter><CrmKanbanPage /></MemoryRouter>);

    fireEvent.click(screen.getByRole('button', { name: /nova oportunidade/i }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Nova oportunidade' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Criar oportunidade' })).toBeEnabled();
  });

  it('?registro=<id> abre a oportunidade achada na paleta (F1-G2)', () => {
    render(<MemoryRouter initialEntries={['/dashboard/vendas?registro=d1']}><CrmKanbanPage /></MemoryRouter>);
    expect(screen.getByText(/aberta: Aurora Ltda/u)).toBeInTheDocument();
  });

  it('?novo=1 abre o formulário de nova oportunidade (F1-G2)', () => {
    render(<MemoryRouter initialEntries={['/dashboard/vendas?novo=1']}><CrmKanbanPage /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'Nova oportunidade' })).toBeInTheDocument();
  });
});
