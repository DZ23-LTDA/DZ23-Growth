import { useEffect, useId, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { RestrictedField } from "@/features/access/Restricted";

import { errorMessage, type ReconciliationLine } from "./api";
import { formatDateBr, formatSignedCents } from "./format";
import { useCanSeeCategories, useCategoryOptions, useCreateTitleMutation, useIdempotencyKeeper } from "./hooks";
import { InlineError, NativeSelect } from "./fields";

export interface CreateTitleFromLineProps {
  line: ReconciliationLine;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Categoria e nome já propostos (por exemplo, pela regra aprendida). */
  preset?: { categoryId?: string; description?: string; ruleId?: string };
}

/**
 * "Criar lançamento": a linha do extrato que não tem título (tarifa, despesa, receita avulsa) vira um lançamento já pago e
 * conciliado, na data do extrato. "Lembrar para as próximas" ensina uma regra (que só sugere, não concilia sozinha).
 */
export function CreateTitleFromLine({ line, open, onOpenChange, preset }: CreateTitleFromLineProps) {
  const incoming = line.amountCents > 0;
  const kind = incoming ? "receita" : "despesa";
  const categories = useCategoryOptions(open);
  const canSeeCategories = useCanSeeCategories();
  const mutation = useCreateTitleMutation();
  const keeper = useIdempotencyKeeper("concil-titulo");
  const [description, setDescription] = useState(preset?.description ?? line.description);
  const [categoryId, setCategoryId] = useState(preset?.categoryId ?? "");
  const [learnRule, setLearnRule] = useState(false);
  const [touched, setTouched] = useState(false);
  const formId = useId();
  const options = (categories.data ?? []).filter((category) => category.kind === kind && category.active);

  useEffect(() => {
    if (open) {
      setDescription(preset?.description ?? line.description);
      setCategoryId(preset?.categoryId ?? "");
      setLearnRule(false);
      setTouched(false);
      mutation.reset();
    }
    // Reinicia só ao abrir ou ao trocar de linha.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, line.id]);

  const descriptionMissing = description.trim().length === 0;
  const categoryMissing = categoryId === "";

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (descriptionMissing || categoryMissing || mutation.isPending) return;
    const body = {
      transactionId: line.id,
      categoryId,
      description: description.trim(),
      ...(preset?.ruleId ? { ruleId: preset.ruleId } : {}),
      ...(learnRule ? { learnRule: true } : {}),
    };
    mutation.mutate({ ...body, idempotencyKey: keeper.keyFor(JSON.stringify(body)) }, {
      onSuccess: () => {
        keeper.reset();
        toast.success("Lançamento criado e conciliado.");
        onOpenChange(false);
      },
    });
  }

  return (
    <SidePanel
      open={open}
      onOpenChange={onOpenChange}
      title={incoming ? "Criar lançamento a receber" : "Criar lançamento a pagar"}
      initialFocusId={`${formId}-descricao`}
      footer={
        <>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="submit" form={formId} disabled={mutation.isPending || (!canSeeCategories && categoryId === "")} aria-busy={mutation.isPending}>
            {mutation.isPending ? "Criando…" : "Criar lançamento e conciliar"}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-4">
        <p className="rounded-md bg-muted/50 p-3 text-sm text-muted-foreground">
          Linha do extrato de {formatDateBr(line.postedOn)}: <strong className="text-foreground">{line.description}</strong>, {formatSignedCents(line.amountCents)}.
          O lançamento entra já {incoming ? "recebido" : "pago"}, nesta data e neste valor.
        </p>
        <Field label="Descrição">
          <Input
            id={`${formId}-descricao`}
            value={description}
            maxLength={300}
            aria-invalid={(touched && descriptionMissing) || undefined}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        {touched && descriptionMissing ? <InlineError>Escreva a descrição do lançamento.</InlineError> : null}
        {canSeeCategories ? <Field label="Categoria">
          <NativeSelect
            value={categoryId}
            disabled={categories.isPending}
            aria-invalid={(touched && categoryMissing) || undefined}
            onChange={(event) => setCategoryId(event.target.value)}
          >
            <option value="">{categories.isPending ? "Carregando categorias…" : "Escolha a categoria"}</option>
            {options.map((category) => (<option key={category.id} value={category.id}>{category.name}</option>))}
          </NativeSelect>
        </Field> : <RestrictedField label="Categoria" what="você não vê as categorias do financeiro, e o lançamento precisa de uma" />}
        {categories.isError ? <InlineError>{errorMessage(categories.error, "Não foi possível carregar as categorias.")}</InlineError> : null}
        {categories.isSuccess && options.length === 0 ? (
          <p className="text-sm text-muted-foreground">Não há categoria de {kind} ativa. Crie uma em Configurações › Financeiro e volte aqui.</p>
        ) : null}
        {canSeeCategories && touched && categoryMissing ? <InlineError>Escolha a categoria.</InlineError> : null}
        <div className="flex items-start gap-2">
          <Checkbox id={`${formId}-lembrar`} checked={learnRule} onCheckedChange={(checked) => setLearnRule(checked === true)} />
          <div className="space-y-0.5">
            <Label htmlFor={`${formId}-lembrar`}>Lembrar para as próximas</Label>
            <p className="text-xs text-muted-foreground">Quando chegar uma linha parecida, o DZ23 já sugere esta categoria. Você pode desligar depois, na aba “Regras”.</p>
          </div>
        </div>
        <InlineError>{mutation.isError ? errorMessage(mutation.error) : null}</InlineError>
      </form>
    </SidePanel>
  );
}
