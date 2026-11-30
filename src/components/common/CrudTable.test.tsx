import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { CrudTable } from "./CrudTable";

describe("CrudTable responsive presentation", () => {
  it("keeps record fields and actions usable in mobile cards", async () => {
    const item = { id: "item-1", name: "Contrato mensal", status: "Ativo" };
    const onEdit = vi.fn();
    const onDelete = vi.fn();

    render(
      <CrudTable
        title="Contratos"
        items={[item]}
        columns={[
          { key: "name", header: "Nome", render: (row) => row.name },
          { key: "status", header: "Status", render: (row) => row.status },
        ]}
        search=""
        onSearchChange={vi.fn()}
        onCreate={vi.fn()}
        onEdit={onEdit}
        onDelete={onDelete}
      />,
    );
    const user = userEvent.setup();

    expect(screen.getByTestId("crud-mobile-list")).toHaveClass("md:hidden");
    expect(screen.getByTestId("crud-desktop-table")).toHaveClass("hidden", "md:block");
    expect(screen.getAllByText("Contrato mensal")).toHaveLength(2);
    const mobile = within(screen.getByTestId("crud-mobile-list"));
    await user.click(mobile.getByRole("button", { name: /editar/i }));
    expect(onEdit).toHaveBeenCalledWith(item);
    await user.click(mobile.getByRole("button", { name: /excluir/i }));
    const confirmation = screen.getByRole("alertdialog");
    await user.click(within(confirmation).getByRole("button", { name: /^excluir$/i }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(item));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });
});
