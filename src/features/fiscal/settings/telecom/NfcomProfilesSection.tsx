import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { FiscalCodeField } from "@/features/catalog/FiscalCodeField";
import { NativeSelect } from "@/features/catalog/fields";

import { cadastroErrorInfo, NFCOM_UNITS, type CadastroErrorInfo, type NfcomProfile } from "../../telecom/api";
import { useNfcomProfiles, useSaveNfcomProfile, useServiceItems } from "../../telecom/hooks";
import { TransportProblemAlert } from "../../transport/shared";
import { ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote } from "../shared";

const CCLASS = /^\d{7}$/u;
const unitLabel = (unit: string) => NFCOM_UNITS.find(([code]) => code === unit)?.[1] ?? unit;

interface Editing {
  productId: string;
  name: string;
  profile: NfcomProfile | null;
}

/**
 * F4-M8b — perfil da NFCom de cada serviço do catálogo: cClass de 7 dígitos pelo seletor de código fiscal (`nfcom_cclass`), pré-pago,
 * unidade de medida e a marca de FUST/FUNTTEL. Hoje só os códigos da tabela oficial publicada são aceitos: quem confere é o servidor.
 * Gravar manda a versão lida; se o cadastro mudou (409), a tela lê de novo e avisa.
 */
export function NfcomProfilesSection() {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const profiles = useNfcomProfiles();
  const canProducts = can("products");
  const services = useServiceItems(canProducts);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [problem, setProblem] = useState<CadastroErrorInfo | null>(null);
  const byProduct = new Map((profiles.data ?? []).map((profile) => [profile.productId, profile]));
  const items = services.data?.items ?? [];

  return (
    <SettingsSection id="perfis-nfcom" title="NFCom — perfil dos serviços" description="Para cada serviço faturado em NFCom: a classificação do item (cClass), se é pré-pago, a unidade e o FUST/FUNTTEL.">
      <p role="note" aria-label="Tabela de classificação da NFCom" className="rounded-md border border-border bg-muted/40 p-3 text-sm">
        Hoje só os códigos da tabela oficial publicada são aceitos: ela vem do Informe Técnico da NFCom, e o servidor recusa na prévia o código que não estiver nela.
      </p>
      {profiles.isPending || (canProducts && services.isPending) ? <SectionLoading title="Carregando os perfis…" /> : null}
      {profiles.isError ? <SectionProblem error={profiles.error} onRetry={() => void profiles.refetch()} /> : null}
      {canProducts ? null : <RestrictedNote what="você não vê os produtos e serviços do catálogo, então não dá para escolher o serviço de cada perfil" />}
      {services.isError ? <SectionProblem error={services.error} onRetry={() => void services.refetch()} /> : null}
      {profiles.isSuccess && services.isSuccess ? (
        <>
          {items.length === 0 ? (
            <div className="space-y-1 text-sm">
              <p className="font-medium">Nenhum serviço cadastrado</p>
              <p className="text-muted-foreground">Cadastre o serviço no catálogo (tipo Serviço) e volte aqui para definir o perfil da NFCom.</p>
            </div>
          ) : (
            <ul aria-label="Serviços do catálogo" className="divide-y divide-border rounded-md border border-border">
              {items.map((item) => {
                const profile = byProduct.get(item.id) ?? null;
                return (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                    <div className="min-w-0">
                      <p className="break-words font-medium">{item.name}</p>
                      <p className="text-muted-foreground">
                        {profile
                          ? `cClass ${profile.cClass} · ${profile.prepaid ? "pré-pago" : "pós-pago"} · ${unitLabel(profile.unit)}${profile.fustFunttel ? " · FUST/FUNTTEL" : ""}`
                          : "Sem perfil da NFCom"}
                      </p>
                    </div>
                    {canEdit ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-label={`${profile ? "Editar" : "Cadastrar"} o perfil de ${item.name}`}
                        onClick={() => { setSaved(null); setProblem(null); setEditing({ productId: item.id, name: item.name, profile }); }}
                      >
                        {profile ? "Editar perfil" : "Cadastrar perfil"}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {problem ? <TransportProblemAlert info={problem}>{problem.versionConflict ? <p className="text-foreground">Lemos o cadastro de novo. Abra o perfil outra vez, confira e repita a alteração.</p> : null}</TransportProblemAlert> : null}
          {saved ? <SuccessNote>{saved}</SuccessNote> : null}
          {canEdit ? (
            editing ? (
              <ProfileForm
                key={`${editing.productId}:${editing.profile?.rowVersion ?? 0}`}
                editing={editing}
                onCancel={() => setEditing(null)}
                onSaved={(message) => { setEditing(null); setSaved(message); setProblem(null); }}
                onProblem={(info) => { setEditing(null); setSaved(null); setProblem(info); }}
              />
            ) : null
          ) : <ReadOnlyNote>Só quem pode editar as configurações fiscais cadastra o perfil da NFCom.</ReadOnlyNote>}
        </>
      ) : null}
    </SettingsSection>
  );
}

interface FormProps {
  editing: Editing;
  onCancel: () => void;
  onSaved: (message: string) => void;
  onProblem: (info: CadastroErrorInfo) => void;
}

function ProfileForm({ editing, onCancel, onSaved, onProblem }: FormProps) {
  const save = useSaveNfcomProfile();
  const busyRef = useRef(false);
  const { profile } = editing;
  const [cClass, setCClass] = useState(profile?.cClass ?? "");
  const [prepaid, setPrepaid] = useState(profile?.prepaid ?? false);
  const [unit, setUnit] = useState<string>(profile?.unit ?? "4");
  const [fustFunttel, setFustFunttel] = useState(profile?.fustFunttel ?? false);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<CadastroErrorInfo | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const code = cClass.trim();
    if (!CCLASS.test(code)) {
      setError("O cClass tem 7 dígitos e precisa estar na tabela oficial da NFCom.");
      return;
    }
    setError(null);
    setProblem(null);
    busyRef.current = true;
    try {
      await save.mutateAsync({
        productId: editing.productId,
        body: { cClass: code, prepaid, unit: unit as NfcomProfile["unit"], fustFunttel, ...(profile ? { expectedRowVersion: profile.rowVersion } : {}) },
      });
      onSaved(`Perfil salvo: ${editing.name}.`);
    } catch (failure) {
      const info = cadastroErrorInfo(failure);
      if (info.versionConflict) onProblem(info);
      else setProblem(info);
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label={`Perfil da NFCom de ${editing.name}`} className="space-y-3 border-t border-border pt-4">
      <h3 className="font-semibold">{profile ? "Editar" : "Cadastrar"} o perfil de {editing.name}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <FiscalCodeField type="nfcom_cclass" label="Classificação do item da NFCom (cClass)" value={cClass} onChange={setCClass} {...(error ? { error } : {})} />
        <Field label="Unidade de medida">
          <NativeSelect value={unit} onChange={(event) => setUnit(event.target.value)}>
            {NFCOM_UNITS.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </NativeSelect>
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="size-4" checked={prepaid} onChange={(event) => setPrepaid(event.target.checked)} />
        Serviço exclusivamente pré-pago
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="size-4" checked={fustFunttel} onChange={(event) => setFustFunttel(event.target.checked)} />
        O item tem FUST/FUNTTEL destacado
      </label>
      <p className="text-xs text-muted-foreground">Enquanto o ato oficial do FUST e do FUNTTEL não for carregado, a prévia de uma nota com essa marca fica bloqueada.</p>
      {problem ? <TransportProblemAlert info={problem} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
          {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Salvar perfil
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>Cancelar</Button>
      </div>
    </form>
  );
}
