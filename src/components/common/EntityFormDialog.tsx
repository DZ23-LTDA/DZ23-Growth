import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export type FieldType = "text" | "number" | "date" | "month" | "datetime-local" | "textarea" | "select";

export interface FieldDef {
  name: string;
  label: string;
  type: FieldType;
  options?: { value: string; label: string }[];
  required?: boolean;
  placeholder?: string;
  span?: 1 | 2;
}

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  fields: FieldDef[];
  initial?: object;
  onSubmit: (values: Record<string, unknown>) => void | Promise<void>;
  footerExtras?: ReactNode;
  children?: ReactNode;
}

function pickFormValues(fields: FieldDef[], source?: object): Record<string, unknown> {
  const record = (source ?? {}) as Record<string, unknown>;
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(record, field.name)).map((field) => [field.name, record[field.name]]));
}

export function EntityFormDialog({ open, onOpenChange, title, fields, initial, onSubmit, footerExtras, children }: Props) {
  const [values, setValues] = useState<Record<string, unknown>>(() => pickFormValues(fields, initial));
  const [submitting, setSubmitting] = useState(false);
  const wasOpen = useRef(false);
  const fieldsRef = useRef(fields);
  const formId = useId();
  fieldsRef.current = fields;

  useEffect(() => {
    if (open && !wasOpen.current) {
      setValues(pickFormValues(fieldsRef.current, initial));
    }
    wasOpen.current = open;
  }, [initial, open]);

  const handleOpen = (o: boolean) => {
    onOpenChange(o);
  };

  const set = (k: string, v: unknown) => setValues((s) => ({ ...s, [k]: v }));
  const fieldValue = (field: FieldDef, value: string) => field.type === "number" ? Number(value) : value;

  const submit = async () => {
    for (const f of fields) {
      if (f.required && (values[f.name] === undefined || values[f.name] === null || values[f.name] === "")) {
        toast.error(`Preencha ${f.label}`);
        return;
      }
    }
    setSubmitting(true);
    try {
      await onSubmit(values);
      onOpenChange(false);
    } catch (error) {
      if (error instanceof Error) toast.error(error.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpen}>
      <DialogContent className="max-w-xl">
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          {fields.map((f) => (
            <div key={f.name} className={f.span === 2 ? "col-span-2" : "col-span-1"}>
              <Label htmlFor={`${formId}-${f.name}`} className="mb-1 block text-xs">{f.label}{f.required && " *"}</Label>
              {f.type === "textarea" ? (
                <Textarea id={`${formId}-${f.name}`} value={(values[f.name] as string) ?? ""} onChange={(e) => set(f.name, e.target.value)} placeholder={f.placeholder} />
              ) : f.type === "select" ? (
                <Select value={(values[f.name] as string) ?? ""} onValueChange={(v) => set(f.name, v)}>
                  <SelectTrigger id={`${formId}-${f.name}`}><SelectValue placeholder={f.placeholder ?? "Selecionar"} /></SelectTrigger>
                  <SelectContent>
                    {f.options?.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  id={`${formId}-${f.name}`}
                  type={f.type === "number" ? "number" : f.type === "date" ? "date" : f.type === "month" ? "month" : f.type === "datetime-local" ? "datetime-local" : "text"}
                  value={(values[f.name] as string | number) ?? ""}
                  onInput={(e) => set(f.name, fieldValue(f, e.currentTarget.value))}
                  onChange={(e) => set(f.name, fieldValue(f, e.target.value))}
                  placeholder={f.placeholder}
                />
              )}
            </div>
          ))}
        </div>
        {children}
        <DialogFooter>
          {footerExtras}
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>Cancelar</Button>
          <Button onClick={() => void submit()} disabled={submitting}>{submitting ? "Salvando..." : "Salvar"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
