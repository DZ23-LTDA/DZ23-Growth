import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from "./alert-dialog";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { Sheet, SheetContent, SheetTitle } from "./sheet";

describe("dialog viewport containment", () => {
  it("keeps regular dialogs inside the viewport with vertical scrolling", () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Formulário extenso</DialogTitle>
        </DialogContent>
      </Dialog>,
    );

    const dialog = screen.getByRole("dialog", { name: "Formulário extenso" });
    expect(dialog).toHaveClass("max-h-[calc(100dvh-2rem)]", "overflow-y-auto", "overscroll-contain");
  });

  it("keeps confirmation dialogs inside the viewport with vertical scrolling", () => {
    render(
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogTitle>Confirmação extensa</AlertDialogTitle>
        </AlertDialogContent>
      </AlertDialog>,
    );

    const dialog = screen.getByRole("alertdialog", { name: "Confirmação extensa" });
    expect(dialog).toHaveClass("max-h-[calc(100dvh-2rem)]", "overflow-y-auto", "overscroll-contain");
  });

  it("keeps side panels scrollable inside the viewport", () => {
    render(
      <Sheet open>
        <SheetContent>
          <SheetTitle>Painel extenso</SheetTitle>
        </SheetContent>
      </Sheet>,
    );

    const dialog = screen.getByRole("dialog", { name: "Painel extenso" });
    expect(dialog).toHaveClass("max-h-dvh", "overflow-y-auto", "overscroll-contain");
  });
});
