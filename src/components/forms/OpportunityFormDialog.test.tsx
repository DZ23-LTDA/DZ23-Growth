import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OpportunityFormDialog } from './OpportunityFormDialog';

const { mutateAsync, success } = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  success: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { success, error: vi.fn() } }));
vi.mock('@/services/hooks/usePipeline', () => ({
  useDeals: () => ({ data: [{ id: 'new', title: 'Novo lead', deals: [] }] }),
  useCreateDeal: () => ({ mutateAsync, isPending: false }),
  useUpdateDeal: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@/services/hooks/useContacts', () => ({ useContacts: () => ({ data: [] }) }));
vi.mock('@/services/hooks/useProducts', () => ({ useProducts: () => ({ data: [] }) }));

describe('OpportunityFormDialog', () => {
  beforeEach(() => {
    mutateAsync.mockReset();
    success.mockReset();
  });

  it('keeps the form open and never reports success when persistence fails', async () => {
    mutateAsync.mockRejectedValueOnce(new Error('API unavailable'));
    const onOpenChange = vi.fn();
    render(<OpportunityFormDialog open onOpenChange={onOpenChange} />);

    fireEvent.change(screen.getByText('Nome do lead *').parentElement!.querySelector('input')!, { target: { value: 'Lead E2E' } });
    fireEvent.click(screen.getByRole('button', { name: 'Criar oportunidade' }));

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledOnce());
    expect(success).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('closes and reports success only after persistence succeeds', async () => {
    mutateAsync.mockResolvedValueOnce({ id: 'deal-1' });
    const onOpenChange = vi.fn();
    render(<OpportunityFormDialog open onOpenChange={onOpenChange} />);

    fireEvent.change(screen.getByText('Nome do lead *').parentElement!.querySelector('input')!, { target: { value: 'Lead E2E' } });
    fireEvent.click(screen.getByRole('button', { name: 'Criar oportunidade' }));

    await waitFor(() => expect(success).toHaveBeenCalledWith('Oportunidade criada com sucesso'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
