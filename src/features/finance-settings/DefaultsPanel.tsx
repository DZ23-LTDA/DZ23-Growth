import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { bpToInput, percentToBp } from "@/features/finance/format";

import { errorMessage, type FinanceSettings, type FinanceSettingsPatch } from "./api";
import { InlineError, NativeSelect, ReadOnlyNote } from "./fields";
import { useAccountOptions, useFinanceDefaults, useSaveDefaults } from "./hooks";

/** Teto da multa de consumo para cliente pessoa física (CDC art. 52, §1º). */
export const CONSUMER_FINE_LIMIT_BP = 200;
const MAX_RATE_BP = 1000;

type AccountKey = "posCashAccountId" | "posCardAccountId" | "chargesAccountId" | "paymentBatchAccountId";
const ACCOUNT_FIELDS: Array<{ key: AccountKey; label: string; help: string }> = [
  { key: "posCashAccountId", label: "Caixa do PDV: dinheiro", help: "Onde cai o dinheiro das vendas no balcão." },
  { key: "posCardAccountId", label: "Caixa do PDV: cartão", help: "Onde cai o que a maquininha repassa." },
  { key: "chargesAccountId", label: "Cobranças (boleto, Pix, link)", help: "Onde cai o que seus clientes pagam pelas cobranças." },
  { key: "paymentBatchAccountId", label: "Pagamentos em lote", help: "De onde sai o dinheiro dos lotes de pagamento." },
];

/** Configurações › Padrões: multa e juros que valem para todo título novo, e as contas usadas pelo PDV, pelas cobranças e pelos lotes. */
export function DefaultsPanel() {
  const { can } = useAccess();
  const canEdit = can("finance_setup", "edit");
  const canSeeAccounts = can("bank_accounts", "view");
  const query = useFinanceDefaults();
  const accounts = useAccountOptions(canSeeAccounts);
  const save = useSaveDefaults();
  const [fine, setFine] = useState("");
  const [interest, setInterest] = useState("");
  const [picked, setPicked] = useState<Record<AccountKey, string>>({ posCashAccountId: "", posCardAccountId: "", chargesAccountId: "", paymentBatchAccountId: "" });
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ fine?: string; interest?: string }>({});

  const saved = query.data;
  useEffect(() => {
    if (!saved) return;
    setFine(bpToInput(saved.defaultFineBp));
    setInterest(bpToInput(saved.defaultInterestMonthlyBp));
    setPicked({ posCashAccountId: saved.posCashAccountId ?? "", posCardAccountId: saved.posCardAccountId ?? "", chargesAccountId: saved.chargesAccountId ?? "", paymentBatchAccountId: saved.paymentBatchAccountId ?? "" });
  }, [saved]);

  const fineBp = percentToBp(fine);
  const showConsumerWarning = fineBp !== null && fineBp > CONSUMER_FINE_LIMIT_BP;

  const submit = async (current: FinanceSettings) => {
    const errors: { fine?: string; interest?: string } = {};
    const interestBp = percentToBp(interest);
    if (fineBp === null || fineBp > MAX_RATE_BP) errors.fine = "Use um percentual de 0 a 10, por exemplo 2 ou 2,5.";
    if (interestBp === null || interestBp > MAX_RATE_BP) errors.interest = "Use um percentual de 0 a 10, por exemplo 1 ou 1,5.";
    setFieldErrors(errors);
    if (errors.fine || errors.interest) return;
    const patch: FinanceSettingsPatch = {};
    if (fineBp !== current.defaultFineBp) patch.defaultFineBp = fineBp!;
    if (interestBp !== current.defaultInterestMonthlyBp) patch.defaultInterestMonthlyBp = interestBp!;
    for (const { key } of ACCOUNT_FIELDS) {
      const next = picked[key] === "" ? null : picked[key];
      if (next !== current[key]) patch[key] = next;
    }
    if (Object.keys(patch).length === 0) { toast.info("Nada mudou."); return; }
    setError(null);
    try {
      await save.mutateAsync(patch);
      toast.success("Padrões salvos.");
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const activeAccounts = (accounts.data ?? []).filter((a) => a.active || Object.values(picked).includes(a.id));

  return (
    <div className="space-y-4">
      {!canEdit ? <ReadOnlyNote /> : null}
      <ScreenBody query={query} isEmpty={() => false} empty={{ title: "Sem padrões" }} loadingTitle="Carregando os padrões…">
        <form
          className="space-y-6"
          noValidate
          onSubmit={(event) => { event.preventDefault(); if (saved) void submit(saved); }}
        >
          <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="padroes-atraso">
            <div>
              <h3 id="padroes-atraso" className="text-base font-semibold">Multa e juros por atraso</h3>
              <p className="text-sm text-muted-foreground">Já vêm preenchidos em todo título novo a receber. Em cada título dá para mudar.</p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Multa (% uma vez)">
                <Input inputMode="decimal" value={fine} disabled={!canEdit} onChange={(e) => setFine(e.target.value)} aria-invalid={Boolean(fieldErrors.fine)} aria-describedby="padroes-multa-ajuda" />
              </Field>
              <Field label="Juros (% ao mês)">
                <Input inputMode="decimal" value={interest} disabled={!canEdit} onChange={(e) => setInterest(e.target.value)} aria-invalid={Boolean(fieldErrors.interest)} aria-describedby="padroes-juros-ajuda" />
              </Field>
            </div>
            <InlineError>{fieldErrors.fine}</InlineError>
            <InlineError>{fieldErrors.interest}</InlineError>
            <p id="padroes-multa-ajuda" className="text-xs text-muted-foreground">A multa é cobrada uma vez, quando o título atrasa. Padrão de fábrica: 2 %.</p>
            <p id="padroes-juros-ajuda" className="text-xs text-muted-foreground">Os juros crescem dia a dia, proporcionais ao mês. Padrão de fábrica: 1 % ao mês.</p>
            {showConsumerWarning ? (
              <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
                <strong>Atenção:</strong> para cliente pessoa física a multa é limitada a 2 % (Código de Defesa do Consumidor). Com {fine} %, o título de pessoa física será recusado até a multa ser ajustada; só pessoa jurídica aceita esse valor.
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Os valores em reais são calculados pelo DZ23 em centavos, com arredondamento pela regra da ABNT NBR 5891 (meio centavo vai para o número par). A tela mostra exatamente o que o servidor grava, sem diferença de centavo.
            </p>
          </section>

          <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="padroes-contas">
            <div>
              <h3 id="padroes-contas" className="text-base font-semibold">Contas usadas pelo DZ23</h3>
              <p className="text-sm text-muted-foreground">Onde o dinheiro cai (ou de onde sai) quando o DZ23 lança sozinho.</p>
            </div>
            {!canSeeAccounts ? (
              <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">O seu perfil não vê as contas bancárias, então não dá para escolher aqui. Peça acesso a “Contas bancárias”.</p>
            ) : null}
            {canSeeAccounts && accounts.isError ? <InlineError>{errorMessage(accounts.error, "Não foi possível carregar as contas.")}</InlineError> : null}
            <div className="grid gap-4 sm:grid-cols-2">
              {ACCOUNT_FIELDS.map(({ key, label, help }) => (
                <div key={key} className="space-y-1">
                  <Field label={label}>
                    <NativeSelect value={picked[key]} disabled={!canEdit || !canSeeAccounts} onChange={(e) => setPicked((c) => ({ ...c, [key]: e.target.value }))} aria-describedby={`${key}-ajuda`}>
                      <option value="">Não definida</option>
                      {activeAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </NativeSelect>
                  </Field>
                  <p id={`${key}-ajuda`} className="text-xs text-muted-foreground">{help}</p>
                </div>
              ))}
            </div>
          </section>

          <InlineError>{error}</InlineError>
          {canEdit ? <Button type="submit" disabled={save.isPending}>{save.isPending ? "Salvando…" : "Salvar padrões"}</Button> : null}
        </form>
      </ScreenBody>
    </div>
  );
}
