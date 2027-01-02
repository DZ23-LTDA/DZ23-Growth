import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { Loader2, UserPlus } from "lucide-react";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { ChangedMeanwhile, type ChangedRow } from "@/components/ds/ChangedMeanwhile";
import { Field } from "@/components/ds/Field";
import { FormSection } from "@/components/ds/FormSection";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { describedBy } from "@/features/catalog/catalog-form";
import { createCatalogItem } from "@/features/catalog/api";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { DraftDayChoice } from "@/features/drafts/DraftDayChoice";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftDay, type DraftDayField } from "@/features/drafts/useDraftDay";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { awaitingDay, useBusinessDay, useSeedDays } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper, makeIdempotencyKey } from "@/lib/idempotency";

import { PAYMENT_METHODS, type PaymentMethod, type SalesDocument } from "../../../backend/shared/src/sales";
import { getUnitPrice, salesErrorInfo, type CreditProblem, type CustomerOption, type RecurringContractResult, type SaleApproval, type SalesDocumentPatch, type SaleToConfirm, type SellableItem } from "./api";
import { BuyerRecordLink } from "./BuyerRecordLink";
import { DocumentTotals } from "./DocumentTotals";
import {
  useActivateContract,
  useCostCenters,
  useCreateContract,
  useCreateCustomerQuick,
  useCreateSalesDocument,
  useCustomerSearch,
  useFinanceCategories,
  usePriceLists,
  useReloadContract,
  useReloadSalesDocument,
  useSalesLookupAccess,
  useSalespeople,
  useSalesSettings,
  useSendQuote,
  useUpdateSalesDocument,
} from "./hooks";
import { changedSalesPatch, formFromDocument, salesDifferences } from "./sales-document-edit";
import { documentActions, editingNoun, editingTitle } from "./sales-status";
import { InstallmentsEditor } from "./InstallmentsEditor";
import { ItemsEditor } from "./ItemsEditor";
import { RecurrenceSection } from "./RecurrenceSection";
import { SaleConfirmation } from "./SaleConfirmation";
import {
  addDaysIso,
  automaticInstallments,
  brl,
  centsToInput,
  computeFormTotals,
  dateBr,
  emptySalesForm,
  installmentLinesFrom,
  KIND_LABELS,
  PAYMENT_METHOD_LABELS,
  planInstallments,
  recurrencePreview,
  reseedSalesDays,
  splitByNote,
  toContractBody,
  toSalesDocumentBody,
  validateSalesForm,
  type InstallmentLine,
  type ItemLine,
  type SalesFormKind,
  type SalesFormValues,
} from "./sales-form.schema";
import { SearchPicker, type SearchPickerOption } from "./SearchPicker";

export type SalesFormResult = SalesDocument | RecurringContractResult;

export interface SalesFormDoneOptions {
  andNew: boolean;
  send: boolean;
}

export interface SalesDocumentFormProps {
  initialKind: SalesFormKind;
  /** Depois de salvar (e de enviar, no "Salvar e enviar"); no "Salvar e criar outro" o formulário recomeça sozinho. */
  onDone: (result: SalesFormResult, options: SalesFormDoneOptions) => void;
  onCancel?: () => void;
  /** Avisa a página quando a pessoa troca o tipo (título da página). */
  onKindChange?: (kind: SalesFormKind) => void;
  /**
   * F2-G5 — editar um orçamento ou pedido gravado com este mesmo formulário: tipo travado, PATCH
   * no lugar do POST, "Salvar alterações" como único botão de salvar.
   */
  editing?: { document: SalesDocument; partyName: string };
}

interface Problem {
  message: string;
  nextAction?: string;
  credit?: CreditProblem;
  confirm?: SaleToConfirm;
  askBuyerType?: boolean;
  mixedItems?: boolean;
  /** R27: o total com impostos que a pessoa já conferiu. */
  seenTotalCents?: number;
  maxDiscountBp?: number;
  /** FIX-REV-E: o documento mudou no meio e foi relido. `rows`: o que vale agora ao lado do que a pessoa digitou. */
  stale?: { rows: ChangedRow[]; editable: boolean };
}

interface Intent {
  andNew: boolean;
  send: boolean;
}

/** As datas que a tela sugere (o dia de hoje), com o nome que aparece nela (P-F6-05). */
const DRAFT_DAY_FIELDS: ReadonlyArray<DraftDayField<SalesFormValues>> = [
  { label: "Data", read: (values) => (values.kind === "recorrente" ? "" : values.issueDate) },
  { label: "primeiro vencimento", read: (values) => (values.kind === "venda" && !values.customInstallments ? values.firstDueDate : "") },
  { label: "Início do contrato", read: (values) => (values.kind === "recorrente" ? values.recurrence.startDate : "") },
];

const PERCENT = (bp: number) => `${(bp / 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} %`;

/**
 * F2-G3 — UM formulário para orçamento, venda avulsa e venda recorrente (paridade com a Conta Azul):
 * o seletor no topo troca o tipo sem perder cliente nem itens. Preço resolvido pela tabela do
 * cliente (C3), totais com as contas do servidor (A3/C2), parcelas conferidas ao centavo, recorrência
 * com prévia (D1/D3), rascunho automático, idempotência por tentativa e erros do servidor com a
 * próxima ação (403 de desconto, 409 de crédito, 409 de documento travado, 422 de parcelas).
 */
export function SalesDocumentForm(props: SalesDocumentFormProps) {
  const [session, setSession] = useState<{ count: number; start?: SalesFormValues }>({ count: 0 });
  const onRestart = (start?: SalesFormValues) => setSession((current) => ({ count: current.count + 1, start }));
  return <SalesDocumentFormBody key={`${props.initialKind}-${session.count}`} {...props} start={session.start} onRestart={onRestart} />;
}

function SalesDocumentFormBody({ initialKind, onDone, onCancel, onKindChange, onRestart, start, editing }: SalesDocumentFormProps & {
  onRestart: (start?: SalesFormValues) => void;
  /** R27: a segunda venda, quando a pessoa separou mercadoria e serviço. */
  start?: SalesFormValues;
}) {
  const baseId = useId();
  const { can } = useAccess();
  // FUSO-TELAS: o "hoje" é o da empresa ativa. Enquanto o fuso carrega (ou se deu erro) as datas ficam vazias e a pessoa escolhe;
  // quando ele chega, as datas ainda vazias recebem o dia, e na virada do dia as que ainda estão no dia anterior seguem.
  const day = useBusinessDay();
  // FIX-REV-E: o documento de quando a pessoa ABRIU a edição. Se a consulta se atualizar sozinha, os campos e a versão não mudam por baixo dela.
  const [editingDoc] = useState(() => editing?.document);
  const [editingName] = useState(() => editing?.partyName ?? "");
  /** O último documento que a pessoa VIU: o da abertura ou, depois de um 409, o que foi relido. A versão dele é a que vai no salvar. */
  const [seenDoc, setSeenDoc] = useState(() => editing?.document);
  const initial = useMemo(
    () => (editingDoc ? formFromDocument(editingDoc, editingName) : emptySalesForm(initialKind, { today: day.today })),
    // O documento em edição é lido uma vez (o rascunho guarda o que a pessoa mudou depois); o dia entra pelo `useSeedDays`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editingDoc?.id, editingDoc?.version, initialKind],
  );
  const form = useDraftForm<SalesFormValues>({
    formKey: editingDoc ? `vendas:editar:${editingDoc.id}:${editingDoc.version}` : `vendas:novo:${initialKind}`,
    initial,
    ...(editingDoc ? {} : { day }),
  });
  const draftDay = useDraftDay(form, day, DRAFT_DAY_FIELDS, reseedSalesDays);
  const updateDocument = useUpdateSalesDocument();
  const { values, setValues } = form;
  const valuesRef = useRef(values);
  valuesRef.current = values;
  // A segunda venda entra como preenchimento da pessoa: tem rascunho e pergunta antes de fechar.
  useEffect(() => {
    if (start) setValues(start);
  }, [start, setValues]);
  // Formulário ainda limpo: o dia semeado vira o ponto de partida (fechar sem mexer não pergunta "Descartar edições?").
  const dirtyRef = useRef(form.isDirty);
  dirtyRef.current = form.isDirty;
  const { rebase: rebaseDraft } = form;
  const seedValues = useCallback<Dispatch<SetStateAction<SalesFormValues>>>((action) => {
    const clean = !dirtyRef.current;
    setValues(action);
    if (clean) rebaseDraft();
  }, [setValues, rebaseDraft]);
  const seedStartDate = useCallback<Dispatch<SetStateAction<{ startDate: string }>>>((action) => {
    seedValues((current) => {
      const next = typeof action === "function" ? action({ startDate: current.recurrence.startDate }) : action;
      return next.startDate === current.recurrence.startDate ? current : { ...current, recurrence: { ...current.recurrence, startDate: next.startDate } };
    });
  }, [seedValues]);
  useSeedDays(day, seedValues, ["issueDate", "firstDueDate"], { enabled: !editingDoc });
  useSeedDays(day, seedStartDate, ["startDate"], { enabled: !editingDoc });
  // Contrato usa a data de início; orçamento e venda usam a data do documento.
  // Parcelado também depende do 1º vencimento, que nasce com o mesmo dia.
  const waitingDay = !editingDoc && (values.kind === "recorrente"
    ? awaitingDay(day, values.recurrence.startDate)
    : awaitingDay(day, values.issueDate) || (values.paymentMode === "parcelado" && awaitingDay(day, values.firstDueDate)));

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<Problem | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [busy, setBusy] = useState(false);
  // Clique duplo: o segundo clique chega antes do botão desabilitar; a trava em ref barra na hora.
  const busyRef = useRef(false);
  const [variantsByLine, setVariantsByLine] = useState<Record<string, SellableItem["variants"]>>({});
  const [gapTarget, setGapTarget] = useState<number | null>(null);
  const [quickKind, setQuickKind] = useState<"pf" | "pj">("pj");
  const lastIntent = useRef<Intent>({ andNew: false, send: false });
  /** O que a pessoa já confirmou neste envio: a próxima recusa não faz perder. */
  const lastApproval = useRef<SaleApproval>({});
  const keepers = useRef({ orcamento: createIdempotencyKeeper("orcamento"), venda: createIdempotencyKeeper("venda") });
  const contractKeeper = useRef(createIdempotencyKeeper("contrato"));
  const savedContract = useRef<RecurringContractResult | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);

  const sees = useSalesLookupAccess();
  const settings = useSalesSettings();
  const salespeople = useSalespeople();
  const priceLists = usePriceLists();
  const categories = useFinanceCategories();
  const costCenters = useCostCenters();
  const createDocument = useCreateSalesDocument();
  const sendQuote = useSendQuote();
  const createContract = useCreateContract();
  const activateContract = useActivateContract();
  const reloadContract = useReloadContract();
  const reloadDocument = useReloadSalesDocument();
  const createCustomer = useCreateCustomerQuick();
  const [creatingItem, setCreatingItem] = useState(false);

  const kind = values.kind;
  const recurring = kind === "recorrente";
  const labels = KIND_LABELS[kind];
  const totals = useMemo(() => computeFormTotals(recurring ? { ...values, freight: "", otherCosts: "" } : values), [values, recurring]);
  const plan = useMemo(() => planInstallments(values, totals.totals.totalCents), [values, totals.totals.totalCents]);
  const preview = useMemo(() => (recurring ? recurrencePreview(values, 12) : []), [values, recurring]);
  const maxDiscountBp = settings.data?.maxDiscountBp ?? 10_000;
  const priceWithoutTaxes = settings.data?.priceTaxMode === "sem";
  const defaultValidityDays = settings.data?.defaultValidityDays ?? 30;

  const canKind = useCallback((option: SalesFormKind) => (option === "recorrente" ? can("contracts", "create") : can("sales", "create")), [can]);

  useEffect(() => {
    onKindChange?.(kind);
  }, [kind, onKindChange]);

  // Depois de recusar o envio, leva o foco ao primeiro campo com problema.
  useEffect(() => {
    if (focusTick === 0) return;
    // Sem campo com problema (crédito, alçada, rede): leva ao aviso, que fica no topo do formulário.
    const field = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? alertRef.current;
    if (!field) return;
    field.scrollIntoView?.({ block: "center" });
    field.focus({ preventScroll: true });
  }, [focusTick]);

  const clearError = (...keys: string[]) => setErrors((current) => {
    if (!keys.some((key) => key in current)) return current;
    const next = { ...current };
    for (const key of keys) delete next[key];
    return next;
  });

  const patch = (next: Partial<SalesFormValues>) => {
    setValues((current) => ({ ...current, ...next }));
    clearError(...Object.keys(next));
  };

  const patchLine = useCallback((key: string, next: Partial<ItemLine>, onlyIfItem?: string) => {
    setValues((current) => ({
      ...current,
      items: current.items.map((line) => (line.key === key && (onlyIfItem === undefined || line.itemId === onlyIfItem) ? { ...line, ...next } : line)),
    }));
  }, [setValues]);

  /** Preço pela tabela (C3): tabela escolhida, senão a do cliente, senão variação/item. */
  const resolvePrice = useCallback(async (key: string, itemId: string, variantId: string) => {
    const current = valuesRef.current;
    try {
      const price = await getUnitPrice({ itemId, variantId, partyId: current.partyId, priceListId: current.priceListId, on: (current.kind === "recorrente" ? current.recurrence.startDate : current.issueDate) || undefined });
      patchLine(key, { unitPrice: centsToInput(price.unitPriceCents), priceSource: price.source, priceListUsed: price.priceListId }, itemId);
    } catch {
      // Sem permissão para a tabela ou falha momentânea: fica o preço do cadastro, que a pessoa pode ajustar.
    }
  }, [patchLine]);

  // Troca de cliente ou de tabela: preços que vieram da tabela/cadastro são buscados de novo.
  const pricingKey = `${values.partyId}|${values.priceListId}`;
  const lastPricingKey = useRef(pricingKey);
  useEffect(() => {
    if (lastPricingKey.current === pricingKey) return;
    lastPricingKey.current = pricingKey;
    for (const line of valuesRef.current.items) {
      if (line.itemId && line.priceSource && line.priceSource !== "manual") void resolvePrice(line.key, line.itemId, line.variantId);
    }
  }, [pricingKey, resolvePrice]);

  const pickItem = (key: string, item: SellableItem) => {
    const activeVariants = item.variants.filter((variant) => variant.active);
    setVariantsByLine((current) => ({ ...current, [key]: activeVariants }));
    patchLine(key, {
      itemId: item.id,
      variantId: "",
      description: item.name,
      type: item.type,
      unitPrice: centsToInput(item.salePriceCents),
      priceSource: "item",
      priceListUsed: undefined,
      costCents: item.costPriceCents,
      quantity: valuesRef.current.items.find((line) => line.key === key)?.quantity || "1",
    });
    clearError("items", `items.${valuesRef.current.items.findIndex((line) => line.key === key)}.item`);
    if (activeVariants.length === 0) void resolvePrice(key, item.id, "");
  };

  const pickVariant = (key: string, variantId: string) => {
    const line = valuesRef.current.items.find((entry) => entry.key === key);
    const variant = variantsByLine[key]?.find((entry) => entry.id === variantId);
    patchLine(key, {
      variantId,
      ...(variant?.salePriceCents !== undefined ? { unitPrice: centsToInput(variant.salePriceCents), priceSource: "variacao" } : {}),
      ...(variant?.costPriceCents !== undefined ? { costCents: variant.costPriceCents } : {}),
    });
    if (line && variantId) void resolvePrice(key, line.itemId, variantId);
  };

  const createItemInline = async (key: string, name: string) => {
    setCreatingItem(true);
    try {
      const sku = `${name.normalize("NFD").replace(/[^\w]+/gu, "-").replace(/^-|-$/gu, "").toUpperCase().slice(0, 20) || "ITEM"}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
      const result = await createCatalogItem({ type: "produto", name: name.trim(), sku, unit: "UN", salePriceCents: 0 }, makeIdempotencyKey("catalogo"));
      pickItem(key, { ...result.item, variants: [] });
      toast.success("Item cadastrado no catálogo.", { description: "Informe o preço aqui; complete os dados fiscais depois, no catálogo." });
    } catch (error) {
      toast.error(salesErrorInfo(error).message);
    } finally {
      setCreatingItem(false);
    }
  };

  const chooseCustomer = (customer: CustomerOption) => {
    setValues((current) => ({
      ...current,
      partyId: customer.id,
      partyName: customer.name,
      salespersonId: current.salespersonId || customer.defaultSalespersonId || "",
      priceListId: current.priceListId || customer.defaultPriceListId || "",
    }));
    clearError("partyId");
  };

  const customerCache = useRef(new Map<string, CustomerOption>());
  const useCustomerResults = (term: string) => {
    const query = useCustomerSearch(term);
    const data = useMemo(() => query.data?.map((customer): SearchPickerOption => {
      customerCache.current.set(customer.id, customer);
      const document = typeof customer.document === "string" ? customer.document : customer.document?.value;
      return { id: customer.id, label: customer.name, detail: customer.tradeName ?? document };
    }), [query.data]);
    return { data, isFetching: query.isFetching, isError: query.isError, isSuccess: query.isSuccess };
  };

  const createCustomerInline = async (name: string) => {
    try {
      const created = await createCustomer.mutateAsync({ name, kind: quickKind, idempotencyKey: makeIdempotencyKey("cliente") });
      chooseCustomer(created);
      toast.success("Cliente cadastrado.", { description: "Complete documento e endereço depois, na ficha do cliente." });
    } catch (error) {
      toast.error(salesErrorInfo(error).message);
    }
  };

  const switchKind = (next: SalesFormKind) => {
    if (!canKind(next)) return;
    patch({ kind: next });
    setProblem(null);
  };

  const editInstallments = () => {
    const lines = installmentLinesFrom(automaticInstallments(values, totals.totals.totalCents));
    setValues((current) => ({ ...current, customInstallments: true, installments: lines }));
    setGapTarget(null);
  };

  const changeInstallment = (index: number, next: Partial<InstallmentLine>) => {
    setValues((current) => ({ ...current, installments: current.installments.map((line, i) => (i === index ? { ...line, ...next } : line)) }));
    if (next.amount !== undefined) setGapTarget(index);
    clearError("installments", `installments.${index}.amount`, `installments.${index}.dueDate`);
  };

  const finish = (result: SalesFormResult, intent: Intent, message: string) => {
    keepers.current.orcamento.reset();
    keepers.current.venda.reset();
    contractKeeper.current.reset();
    savedContract.current = null;
    form.clearOnSave();
    const { later, ...saved } = values;
    if (later?.length) {
      toast.success(message, { description: "Agora confira e salve a do serviço." });
      onDone(result, { ...intent, andNew: true });
      onRestart({ ...saved, items: later, freight: "", otherCosts: "" });
      return;
    }
    toast.success(message, { description: intent.andNew ? "Pronto para o próximo." : undefined });
    onDone(result, intent);
    if (intent.andNew) onRestart();
  };

  const fail = (error: unknown) => {
    const info = salesErrorInfo(error);
    setErrors((current) => ({ ...current, ...info.fieldErrors }));
    setProblem({ message: info.message, nextAction: info.nextAction, credit: info.credit, confirm: info.confirm, askBuyerType: info.askBuyerType, mixedItems: info.mixedItems, seenTotalCents: lastApproval.current.expectedTotalCents, maxDiscountBp: info.maxDiscountBp ?? (info.serverCode === "SALES_DISCOUNT_APPROVAL_REQUIRED" ? maxDiscountBp : undefined) });
    setFocusTick((tick) => tick + 1);
  };

  /** FIX-REV-E: 409 de documento que mudou. Relê o que vale agora, sem mexer no que a pessoa digitou; ela decide. */
  const explainChanged = async (doc: SalesDocument, patchBody: SalesDocumentPatch, message: string) => {
    try {
      const fresh = await reloadDocument(doc.id);
      setSeenDoc(fresh);
      setProblem({ message, stale: { rows: salesDifferences(fresh, fresh.partyId === doc.partyId ? editingName : "outro cliente", values, totals, patchBody), editable: documentActions(fresh).edit } });
    } catch {
      setProblem({ message, nextAction: "Não foi possível carregar os valores atuais agora. O que você digitou continua aqui; tente salvar de novo." });
    }
    setFocusTick((tick) => tick + 1);
  };

  /** Desiste do que digitou e recomeça do documento como ele está agora. */
  const keepCurrent = () => {
    form.clearOnSave();
    onRestart();
  };

  const submit = async (intent: Intent, approval: SaleApproval = {}) => {
    if (busyRef.current || draftDay.requireChoice()) return;
    setProblem(null);
    lastIntent.current = intent;
    lastApproval.current = approval;
    // FUSO-TELAS: tela aberta desde ontem. O que vale é o dia do relógio da empresa neste instante: as datas que ainda estão no dia
    // que a tela sugeriu passam para o dia de agora (as que a pessoa escolheu ficam como estão).
    const dayNow = day.todayNow();
    const dated = editingDoc ? values : reseedSalesDays(values, day.today, dayNow);
    if (dated !== values) setValues(dated);
    const found = validateSalesForm(dated, totals);
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setFocusTick((tick) => tick + 1);
      return;
    }
    setErrors({});
    busyRef.current = true;
    setBusy(true);
    try {
      if (editingDoc) {
        const patchBody = changedSalesPatch(values, totals, initial, { isQuote: editingDoc.kind === "orcamento", defaultValidityDays });
        try {
          const updated = await updateDocument.mutateAsync({ id: editingDoc.id, patch: { ...patchBody, version: (seenDoc ?? editingDoc).version, ...(approval.expectedTotalCents === undefined ? {} : { expectedTotalCents: approval.expectedTotalCents }) } });
          const reopened = seenDoc?.status === "aprovado" && updated.status === "enviado";
          finish(updated, { andNew: false, send: false }, reopened
            ? "Alterações salvas. O orçamento voltou a aguardar a aprovação do cliente e o link antigo não vale mais: envie de novo."
            : `Alterações ${editingNoun(editingDoc)} salvas.`);
        } catch (error) {
          const info = salesErrorInfo(error);
          if (info.serverCode !== "SALES_DOCUMENT_CHANGED") throw error;
          await explainChanged(editingDoc, patchBody, info.message);
        }
        return;
      }
      if (recurring) {
        let contract = savedContract.current;
        if (!contract) {
          const body = toContractBody(dated);
          contract = await createContract.mutateAsync({ body, idempotencyKey: contractKeeper.current.keyFor(draftSignature(body)) });
          savedContract.current = contract;
        }
        if (dated.recurrence.activateNow && contract.status !== "ativo") {
          try {
            contract = await activateContract.mutateAsync({ id: contract.id, version: contract.version, ...(approval.expectedTotalCents === undefined ? {} : { expectedTotalCents: approval.expectedTotalCents }) });
          } catch (error) {
            const info = salesErrorInfo(error);
            if (info.confirm) {
              setProblem({ message: `Contrato nº ${contract.number} salvo em rascunho. ${info.message}`, confirm: info.confirm });
              return;
            }
            // O contrato mudou desde que foi criado aqui: mostrar como está e só ativar se a pessoa salvar de novo.
            const current = info.serverCode === "CONTRACT_CHANGED" ? await reloadContract.contract(contract.id).catch(() => null) : null;
            if (current?.status === "ativo") {
              finish(current, intent, `Contrato nº ${current.number} salvo e ativo.`);
              return;
            }
            if (current) {
              savedContract.current = current;
              setProblem({
                message: `Contrato nº ${current.number} salvo, mas não foi ativado: ele mudou depois de criado. Agora cada cobrança vale ${brl(current.amountCents)}.`,
                nextAction: "Se estiver certo, clique em Salvar de novo para ativar.",
              });
              return;
            }            setProblem({ message: `Contrato nº ${contract.number} salvo em rascunho, mas não foi ativado: ${info.message}`, nextAction: "Corrija e clique em Salvar de novo: só a ativação será repetida.", askBuyerType: info.askBuyerType });
            setErrors(info.fieldErrors);
            return;
          }
        }
        finish(contract, intent, `Contrato nº ${contract.number} salvo${contract.status === "ativo" ? " e ativo" : " em rascunho"}.`);
        return;
      }
      // A pessoa não escolheu outro dia: a emissão não vai e o servidor usa o dia da empresa (é ele quem decide o "hoje").
      const issueDate = dayNow !== "" && dated.issueDate === dayNow ? "empresa" : "informada";
      const body = { ...toSalesDocumentBody(dated, totals, { defaultValidityDays, issueDate }), ...approval };
      let document = await createDocument.mutateAsync({ body, idempotencyKey: keepers.current[body.kind === "orcamento" ? "orcamento" : "venda"].keyFor(draftSignature(body)) });
      if (intent.send && document.kind === "orcamento") {
        try {
          document = await sendQuote.mutateAsync({ id: document.id, version: document.version });
        } catch {
          toast.warning("Orçamento salvo, mas não foi marcado como enviado. Tente enviar pela lista de vendas.");
        }
      }
      finish(document, intent, `${KIND_LABELS[document.kind === "orcamento" ? "orcamento" : "venda"].one} nº ${document.number} salv${document.kind === "orcamento" ? "o" : "a"}${intent.send ? " e enviado" : ""}.`);
    } catch (error) {
      fail(error);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const split = problem?.mixedItems && !editingDoc ? splitByNote(values) : null;
  const splitSale = () => {
    if (!split) return;
    patch(split);
    setProblem(null);
  };
  const joinSale = () => patch({ items: [...values.items, ...(values.later ?? [])], later: undefined });

  const cancel = () => form.requestClose(() => onCancel?.());

  const err = (key: string) => errors[key];
  const errId = (key: string) => `${baseId}-${key.replace(/\W/gu, "-")}-erro`;
  const invalidProps = (key: string) => ({ "aria-invalid": err(key) ? true : undefined, "aria-describedby": describedBy(err(key) && errId(key)) });

  const lookupSelect = (key: "salespersonId" | "priceListId" | "financeCategoryId" | "costCenterId", label: string, query: { data?: Array<{ id: string; name: string; active?: boolean }>; isError: boolean }, empty: string) => (
    <div className="space-y-1">
      <Field label={label}>
        <NativeSelect value={values[key]} {...invalidProps(key)} onChange={(event) => patch({ [key]: event.target.value })}>
          <option value="">{empty}</option>
          {(query.data ?? []).filter((option) => option.active !== false || option.id === values[key]).map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
          {values[key] && !(query.data ?? []).some((option) => option.id === values[key]) ? <option value={values[key]}>Selecionado</option> : null}
        </NativeSelect>
      </Field>
      <FieldError id={errId(key)} message={err(key)} />
      {query.isError ? <p className="text-xs text-muted-foreground">Não foi possível carregar a lista. O campo é opcional.</p> : null}
    </div>
  );

  const sourceLabel = (line: ItemLine): string | null => {
    if (!line.itemId || !line.priceSource) return null;
    if (line.priceSource === "lista_item" || line.priceSource === "lista_percentual") {
      const name = priceLists.data?.find((list) => list.id === line.priceListUsed)?.name;
      return name ? `Preço da tabela ${name}` : "Preço da tabela de preço";
    }
    if (line.priceSource === "variacao") return "Preço da variação";
    if (line.priceSource === "item") return "Preço do cadastro";
    return null;
  };

  const beforeTaxes = priceWithoutTaxes && !totals.totals.taxesOnTopCents;
  const discountOverLimit = maxDiscountBp < 10_000 && totals.discountBp > maxDiscountBp;
  const validityHint = kind === "orcamento" && !values.validUntil
    ? `Em branco: vale ${defaultValidityDays} dias (até ${dateBr(addDaysIso(values.issueDate, defaultValidityDays))}).`
    : null;

  return (
    <>
      <form
        ref={formRef}
        noValidate
        aria-label={editingDoc ? editingTitle(editingDoc) : labels.title}
        className="space-y-6 pb-6 sm:pb-28"
        onSubmit={(event) => {
          event.preventDefault();
          void submit({ andNew: false, send: false });
        }}
      >
        <DraftRestoredNotice form={form} />
        <DraftDayChoice question={draftDay.question} />

        <fieldset className="space-y-2" hidden={Boolean(editingDoc)}>
          <legend className="text-sm font-medium">Tipo do documento</legend>
          <div className="grid grid-cols-3 gap-2 sm:max-w-xl">
            {(["orcamento", "venda", "recorrente"] as const).map((option) => (
              <label
                key={option}
                className="flex cursor-pointer items-center justify-center rounded-md border border-border px-2 py-2 text-center text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:checked]:font-medium has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
              >
                <input type="radio" name={`${baseId}-tipo`} className="sr-only" checked={kind === option} disabled={!canKind(option)} onChange={() => switchKind(option)} />
                {KIND_LABELS[option].tab}
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {recurring
              ? "Gera uma venda e uma conta a receber a cada cobrança, sozinho."
              : kind === "orcamento"
                ? "Não gera conta a receber. Vira venda em 1 clique quando o cliente aprovar."
                : "Confirma na hora: gera as contas a receber e a comissão."}
          </p>
        </fieldset>

        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className={`space-y-2 outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md border p-3 text-sm ${problem.confirm ? "border-warning/40 bg-warning/10 text-foreground" : "border-danger/40 bg-danger/5 text-danger"}`}>
            <p className="font-medium">{problem.message}</p>
            {problem.maxDiscountBp !== undefined ? (
              <p>Peça aprovação a quem aprova descontos (até {PERCENT(problem.maxDiscountBp)} você pode dar sozinho).</p>
            ) : null}
            {problem.credit ? (
              <>
                <p className="tabular-nums text-foreground">
                  Em aberto: {brl(problem.credit.openCents)}
                  {problem.credit.limitCents !== null ? ` · Limite: ${brl(problem.credit.limitCents)}` : ""}
                  {problem.credit.blocked ? " · Crédito bloqueado" : ""}
                  {` · Esta venda: ${brl(problem.seenTotalCents ?? totals.totals.totalCents)}`}
                </p>
                {can("sales", "approve") ? (
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void submit(lastIntent.current, { ...lastApproval.current, overrideCreditLimit: true })}>Aprovar mesmo assim</Button>
                ) : (
                  <p className="text-foreground">Receba as contas em aberto, diminua o valor ou peça a quem aprova vendas para liberar.</p>
                )}
              </>
            ) : null}
            {problem.confirm ? (
              <SaleConfirmation sale={problem.confirm} busy={busy} onConfirm={(added) => void submit(lastIntent.current, { ...lastApproval.current, ...added })} />
            ) : null}
            {problem.stale ? (
              <ChangedMeanwhile
                rows={problem.stale.rows}
                busy={busy}
                onKeepCurrent={problem.stale.editable ? keepCurrent : () => { form.clearOnSave(); onCancel?.(); }}
                {...(problem.stale.editable ? {} : { locked: { message: "Este documento não pode mais ser editado. O que você digitou não foi gravado.", leaveLabel: "Voltar para o documento" } })}
              />
            ) : null}
            {problem.nextAction ? <p>{problem.nextAction}</p> : null}
            {split ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={splitSale}>{kind === "orcamento" ? "Separar em dois orçamentos" : "Separar em duas vendas"}</Button> : null}
            {problem.askBuyerType && values.partyId && sees.customers ? <BuyerRecordLink partyId={values.partyId} /> : null}
          </div>
        ) : null}

        {values.later?.length ? (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
            <p>{`${kind === "orcamento" ? "Este orçamento" : "Esta venda"} ficou só com a mercadoria. Ao salvar, abre outr${kind === "orcamento" ? "o" : "a"} só com o serviço (${values.later.map((line) => line.description).join(", ")}), para o mesmo cliente.`}</p>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={joinSale}>Juntar de novo</Button>
          </div>
        ) : null}

        {seenDoc?.kind === "orcamento" && seenDoc.status === "aprovado" ? (
          <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            O cliente já aprovou este orçamento. Se você mudar itens, valores, parcelas ou o cliente, ele volta a aguardar a aprovação e o link enviado deixa de valer.
          </p>
        ) : null}

        <FormSection title="Cliente e dados">
          {values.partyId ? (
            <div className="space-y-1">
              <p className="text-sm font-medium">Cliente *</p>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
                <span className="font-medium">{values.partyName}</span>
                {sees.customers ? <Button type="button" variant="ghost" size="sm" onClick={() => patch({ partyId: "", partyName: "" })}>Trocar cliente</Button> : null}
              </div>
            </div>
          ) : !sees.customers ? (
            <RestrictedField label="Cliente *" what="você não vê os clientes, e a venda precisa de um" error={err("partyId")} />
          ) : (
            <SearchPicker
              label="Cliente *"
              value={values.partyName}
              chosen={false}
              placeholder="Nome, CPF ou CNPJ"
              listLabel="Clientes encontrados"
              error={err("partyId")}
              useResults={useCustomerResults}
              onChange={(text) => patch({ partyName: text })}
              onPick={(option) => {
                const customer = customerCache.current.get(option.id);
                if (customer) chooseCustomer(customer);
              }}
              createSlot={can("customers", "create") ? (term) => (
                <div className="flex flex-wrap items-end gap-2">
                  <Field label="Tipo de cliente" labelClassName="text-xs" className="w-40">
                    <NativeSelect value={quickKind} onChange={(event) => setQuickKind(event.target.value as "pf" | "pj")}>
                      <option value="pj">Empresa (CNPJ)</option>
                      <option value="pf">Pessoa (CPF)</option>
                    </NativeSelect>
                  </Field>
                  <Button type="button" variant="ghost" size="sm" disabled={createCustomer.isPending} onClick={() => void createCustomerInline(term)}>
                    <UserPlus className="mr-2 size-4" aria-hidden="true" />
                    Cadastrar “{term}” como cliente
                  </Button>
                </div>
              ) : undefined}
            />
          )}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {!recurring ? (
              <div className="space-y-1">
                <Field label="Data *">
                  <Input type="date" value={values.issueDate} {...invalidProps("issueDate")} onChange={(event) => patch({ issueDate: event.target.value })} />
                </Field>
                <FieldError id={errId("issueDate")} message={err("issueDate")} />
              </div>
            ) : null}
            <div className="space-y-1">
              <p className="text-sm font-medium">Número</p>
              <p className="flex h-9 items-center text-sm text-muted-foreground">{editingDoc ? `Nº ${editingDoc.number}` : "Automático ao salvar"}</p>
            </div>
            {lookupSelect("salespersonId", "Vendedor", salespeople, "Sem vendedor")}
            {!recurring ? lookupSelect("priceListId", "Tabela de preço", priceLists, "Tabela do cliente ou preço do cadastro") : null}
            {sees.financeSetup ? lookupSelect("financeCategoryId", "Categoria financeira", categories, "Sem categoria") : <RestrictedField label="Categoria financeira" what="você não vê o financeiro; a categoria é opcional e a que já estiver gravada não muda" />}
            {sees.financeSetup ? lookupSelect("costCenterId", "Centro de custo", costCenters, "Sem centro de custo") : <RestrictedField label="Centro de custo" what="você não vê o financeiro; o centro de custo é opcional e o que já estiver gravado não muda" />}
            {kind === "orcamento" ? (
              <div className="space-y-1">
                <Field label="Validade">
                  <Input type="date" value={values.validUntil} {...invalidProps("validUntil")} aria-describedby={describedBy(err("validUntil") && errId("validUntil"), validityHint && `${baseId}-validade-dica`)} onChange={(event) => patch({ validUntil: event.target.value })} />
                </Field>
                <FieldError id={errId("validUntil")} message={err("validUntil")} />
                {validityHint ? <p id={`${baseId}-validade-dica`} className="text-xs text-muted-foreground">{validityHint}</p> : null}
              </div>
            ) : null}
          </div>
          {!editingDoc ? <BusinessDayNotice day={day} /> : null}
        </FormSection>

        <FormSection title="Itens">
          <ItemsEditor
            items={values.items}
            lines={totals.lines}
            errors={errors}
            showCost={can("products", "edit")}
            canCreateItem={can("products", "create")}
            variantsByLine={variantsByLine}
            sourceLabel={sourceLabel}
            creatingItem={creatingItem}
            onAdd={() => {
              setValues((current) => ({ ...current, items: [...current.items, { key: makeIdempotencyKey("linha"), itemId: "", variantId: "", description: "", quantity: "1", unitPrice: "", discount: "" }] }));
              clearError("items");
            }}
            onRemove={(key) => setValues((current) => ({ ...current, items: current.items.filter((line) => line.key !== key) }))}
            onPatch={(key, next) => {
              patchLine(key, next);
              const index = valuesRef.current.items.findIndex((line) => line.key === key);
              clearError(...Object.keys(next).map((field) => `items.${index}.${field === "description" ? "item" : field}`));
            }}
            onPick={pickItem}
            onVariant={pickVariant}
            onCreateItem={(key, name) => void createItemInline(key, name)}
          />
        </FormSection>

        <FormSection title={recurring ? "Desconto" : "Desconto, frete e outros"}>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Tipo do desconto">
              <NativeSelect value={values.discountType} onChange={(event) => patch({ discountType: event.target.value as "valor" | "percentual" })}>
                <option value="valor">Em reais (R$)</option>
                <option value="percentual">Em percentual (%)</option>
              </NativeSelect>
            </Field>
            <div className="space-y-1">
              <Field label="Desconto do documento">
                <Input value={values.discountValue} inputMode="decimal" placeholder={values.discountType === "valor" ? "0,00" : "0"} {...invalidProps("discount")}
                  aria-describedby={describedBy(err("discount") && errId("discount"), discountOverLimit && `${baseId}-alcada`)}
                  onChange={(event) => { patch({ discountValue: event.target.value }); clearError("discount"); }} />
              </Field>
              <FieldError id={errId("discount")} message={err("discount")} />
              {discountOverLimit ? (
                <p id={`${baseId}-alcada`} className="text-xs text-warning">
                  Desconto acima de {PERCENT(maxDiscountBp)} precisa de aprovação{can("sales", "approve") ? " — você pode aprovar." : ". Quem aprova descontos libera."}
                </p>
              ) : null}
            </div>
            {!recurring ? (
              <>
                <div className="space-y-1">
                  <Field label="Frete">
                    <Input value={values.freight} inputMode="decimal" placeholder="0,00" {...invalidProps("freight")} onChange={(event) => patch({ freight: event.target.value })} />
                  </Field>
                  <FieldError id={errId("freight")} message={err("freight")} />
                </div>
                <div className="space-y-1">
                  <Field label="Outros custos">
                    <Input value={values.otherCosts} inputMode="decimal" placeholder="0,00" {...invalidProps("otherCosts")} onChange={(event) => patch({ otherCosts: event.target.value })} />
                  </Field>
                  <FieldError id={errId("otherCosts")} message={err("otherCosts")} />
                </div>
              </>
            ) : null}
          </div>
          <DocumentTotals totals={totals.totals} recurring={recurring} beforeTaxes={beforeTaxes} />
        </FormSection>

        {recurring ? (
          <>
            <RecurrenceSection
              value={values.recurrence}
              errors={errors}
              preview={preview}
              beforeTaxes={beforeTaxes}
              onChange={(next) => {
                setValues((current) => ({ ...current, recurrence: { ...current.recurrence, ...next } }));
                clearError(...Object.keys(next).map((field) => `recurrence.${field}`));
              }}
            />
            <Field label="Forma de pagamento das cobranças" className="sm:max-w-xs">
              <NativeSelect value={values.method} onChange={(event) => patch({ method: event.target.value as PaymentMethod })}>
                {PAYMENT_METHODS.map((method) => <option key={method} value={method}>{PAYMENT_METHOD_LABELS[method]}</option>)}
              </NativeSelect>
            </Field>
          </>
        ) : (
          <FormSection title="Pagamento">
            <InstallmentsEditor
              values={values}
              totalCents={totals.totals.totalCents}
              plan={plan}
              errors={errors}
              gapTarget={gapTarget ?? Math.max(0, values.installments.length - 1)}
              onChange={(next) => patch(next)}
              onEditInstallments={editInstallments}
              onAutomatic={() => patch({ customInstallments: false, installments: [] })}
              onLineChange={changeInstallment}
            />
          </FormSection>
        )}

        {!recurring ? (
          <FormSection title="Nota fiscal" description="Usados quando a nota for emitida.">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Natureza da operação">
                <Input value={values.fiscalOperationNature} maxLength={200} placeholder="Ex.: Venda de mercadoria" onChange={(event) => patch({ fiscalOperationNature: event.target.value })} />
              </Field>
              <Field label="Observações da nota">
                <Textarea value={values.fiscalNotes} rows={2} maxLength={5000} onChange={(event) => patch({ fiscalNotes: event.target.value })} />
              </Field>
            </div>
          </FormSection>
        ) : null}

        <FormSection title="Anotações">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Observações">
              <Textarea value={values.notes} rows={3} maxLength={5000} placeholder={recurring ? "Aparecem no contrato." : "Aparecem para o cliente."} onChange={(event) => patch({ notes: event.target.value })} />
            </Field>
            {!recurring ? (
              <Field label="Observações internas">
                <Textarea value={values.internalNotes} rows={3} maxLength={5000} placeholder="Só a equipe vê." onChange={(event) => patch({ internalNotes: event.target.value })} />
              </Field>
            ) : null}
          </div>
        </FormSection>

        <div className="flex select-none flex-col-reverse gap-2 border-t border-border pt-4 sm:sticky sm:bottom-0 sm:z-10 sm:-mx-4 sm:flex-row sm:items-center sm:justify-end sm:bg-background/95 sm:px-4 sm:py-3 sm:backdrop-blur">
          <p className="text-sm sm:mr-auto">
            {beforeTaxes ? `${recurring ? "Cada cobrança" : "Total"} sem os impostos: ` : `${recurring ? "Cliente paga em cada cobrança" : "Cliente paga"}: `}
            <span className="font-semibold tabular-nums">{brl(totals.totals.totalCents)}</span>
          </p>
          <Button type="button" variant="ghost" disabled={busy} onClick={cancel}>Cancelar</Button>
          {!editingDoc ? (
            <Button type="button" variant="outline" disabled={busy || waitingDay} onClick={() => void submit({ andNew: true, send: false })}>Salvar e criar outro</Button>
          ) : null}
          {kind === "orcamento" && !editingDoc ? (
            <Button type="button" variant="outline" disabled={busy || waitingDay} onClick={() => void submit({ andNew: false, send: true })}>Salvar e enviar</Button>
          ) : null}
          <Button type="submit" disabled={busy || waitingDay}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {editingDoc ? "Salvar alterações" : "Salvar"}
          </Button>
        </div>
      </form>
      <DraftFormGuard form={form} />
    </>
  );
}
