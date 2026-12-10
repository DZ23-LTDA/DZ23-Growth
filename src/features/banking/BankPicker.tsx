import { useEffect, useId, useState } from "react";

import { Input } from "@/components/ui/input";
import { FieldError } from "@/features/catalog/fields";
import { cn } from "@/lib/utils";

import { bankLabel, searchBanks } from "./format";

export interface BankPickerProps {
  id: string;
  /** Código do banco (3 dígitos) ou "" quando não escolhido. */
  value: string;
  onChange: (code: string) => void;
  disabled?: boolean;
  "aria-describedby"?: string;
}

const CODE = /^\d{3}$/u;

const UNRESOLVED = "Escolha um banco da lista ou digite o código de 3 dígitos.";

/**
 * Campo "Banco" com busca por nome ou código (F3-I2). Combobox com lista: setas escolhem, Enter
 * confirma, Esc fecha. A lista fica no fluxo da página (não flutua), então cabe em 390 px e dentro
 * do painel lateral sem ser cortada. Um código de 3 dígitos fora da lista também vale.
 */
export function BankPicker({ id, value, onChange, disabled, "aria-describedby": describedBy }: BankPickerProps) {
  const listId = useId();
  const [text, setText] = useState(() => bankLabel(value));
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [error, setError] = useState<string | null>(null);

  // Mudança vinda de fora (formulário zerado, outra conta): o texto acompanha o banco escolhido.
  useEffect(() => {
    setText(bankLabel(value));
    setError(null);
  }, [value]);

  const typed = text.trim();
  const matches = open ? searchBanks(typed === bankLabel(value) ? "" : typed) : [];
  const custom = open && CODE.test(typed) && !matches.some((bank) => bank.code === typed) ? typed : null;
  const options = [...matches.map((bank) => ({ code: bank.code, label: bankLabel(bank.code) })), ...(custom ? [{ code: custom, label: `Usar o código ${custom}` }] : [])];

  const choose = (code: string) => {
    onChange(code);
    setText(bankLabel(code));
    setError(null);
    setOpen(false);
    setActive(-1);
  };

  /** O que o texto digitado quer dizer: o código de 3 dígitos, o campo vazio ou o único banco com esse nome. */
  const resolve = (): { code: string } | null => {
    if (CODE.test(typed)) return { code: typed };
    if (typed === "") return { code: "" };
    const found = searchBanks(typed);
    return found.length === 1 ? { code: found[0]!.code } : null;
  };

  const settle = () => {
    // Saiu do campo sem escolher: vale o que está claro (código de 3 dígitos ou campo vazio); o resto volta ao banco escolhido.
    const resolved = resolve();
    if (resolved) choose(resolved.code);
    else setText(bankLabel(value));
    setOpen(false);
    setActive(-1);
  };

  return (
    <div className="space-y-1">
      <Input
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={[describedBy, error ? `${id}-erro` : null].filter(Boolean).join(" ") || undefined}
        autoComplete="off"
        placeholder="Digite o nome ou o código"
        disabled={disabled}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setError(null);
          setOpen(true);
          setActive(-1);
        }}
        onFocus={() => setOpen(true)}
        onBlur={settle}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
            setActive((current) => Math.min(options.length - 1, current + 1));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive((current) => Math.max(0, current - 1));
          } else if (event.key === "Enter" && open && active >= 0 && options[active]) {
            event.preventDefault();
            choose(options[active]!.code);
          } else if (event.key === "Enter" && typed !== bankLabel(value)) {
            // O Enter resolve o que foi digitado e NÃO envia o formulário nesse mesmo toque: o próximo Enter envia.
            event.preventDefault();
            const resolved = resolve();
            if (resolved) choose(resolved.code);
            else setError(UNRESOLVED);
          } else if (event.key === "Escape" && open) {
            event.stopPropagation();
            setOpen(false);
            setText(bankLabel(value));
          }
        }}
      />
      {open && options.length > 0 ? (
        <ul id={listId} role="listbox" aria-label="Bancos" className="max-h-56 overflow-y-auto rounded-md border border-border bg-background p-1 text-sm shadow-sm">
          {options.map((option, index) => (
            <li
              key={option.code}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === active}
              // O clique escolhe antes de o campo perder o foco (senão o blur fecharia a lista).
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(option.code)}
              className={cn("cursor-pointer rounded px-2 py-1.5 text-foreground", index === active ? "bg-accent text-accent-foreground" : "hover:bg-muted")}
            >
              {option.label}
            </li>
          ))}
        </ul>
      ) : null}
      <FieldError id={`${id}-erro`} message={error ?? undefined} />
    </div>
  );
}
