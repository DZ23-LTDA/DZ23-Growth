import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  Bell,
  BellRing,
  Building2,
  CreditCard,
  KeyRound,
  ListChecks,
  MessageCircle,
  PanelLeft,
  Shield,
  FileLock2,
  SlidersHorizontal,
  Smartphone,
  User,
  Users,
  Wand2,
  Webhook,
  Plus,
  Trash2,
  Bot,
  Code2,
  Plug,
  Upload,
  SearchCheck,
} from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { SessionsSection } from "@/components/settings/SessionsSection";
import { PasskeysSection } from "@/components/settings/PasskeysSection";
import { SecurityActivitySection } from "@/components/settings/SecurityActivitySection";
import { SecurityTotpCard } from "@/pages/settings/SecurityTotpCard";
import { PrivacySection } from "@/components/settings/PrivacySection";
import { PwaSection } from "@/components/settings/PwaSection";
import { PushSection } from "@/components/settings/PushSection";
import { ApiKeysSection } from "@/components/settings/ApiKeysSection";
import { WebhooksSection } from "@/components/settings/WebhooksSection";
import { BillingSection } from "@/components/settings/BillingSection";
import { toast } from "sonner";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { financeSettingsKeys } from "@/features/finance-settings/keys";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { ScreenState } from "@/components/ds/ScreenState";
import { SettingsSection } from "@/components/common/SettingsSection";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { EmptyState } from "@/components/common/EmptyState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useTenant } from "@/hooks/useTenant";
import { runtime } from "@/config/runtime";
import { useProfileStore, type UserProfile } from "@/stores/profileStore";
import { ProfileApiClient } from "@/services/profile.service";
import { AuthApiClient } from "@/services/auth/auth-api-client";
import { useCompanyStore, type CompanyInfo } from "@/stores/companyStore";
import { useAuthStore } from "@/stores/authStore";
import { useTeamStore, type TeamMember, type TeamRole } from "@/stores/teamStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { MissionsPanel } from "@/features/missions/MissionsPanel";
import { ShortcutsPreference } from "@/features/new-record/ShortcutsPreference";
import { Link, Navigate, useSearchParams } from "react-router";
import { useAccess } from "@/features/access/useAccess";
import { useWhatsappStore } from "@/stores/whatsappStore";
import { WhatsAppRuntimeApiClient, type WhatsAppRuntimeStatus } from "@/services/whatsapp-runtime-api-client";
import {
  CompanySettingsApiClient,
  isTimezoneLocked,
  type CompanySettingsDto,
  type CompanySettingsPatch,
} from "@/services/company-settings.service";
import {
  INVITABLE_TEAM_ROLES,
  TeamApiClient,
  toBackendMembershipRole,
  toBackendMembershipStatus,
} from "@/services/team.service";

import { useInboxStore, type InboxChannel, type InboxPriority } from "@/stores/inboxStore";
import {
  sanitizeServiceChannels,
  useServiceSettingsStore,
  WEEKDAY_LABELS,
  serviceSlaKey,
  type WeekDay,
} from "@/stores/serviceSettingsStore";
import { cn } from "@/lib/utils";
import { useCnpjLookup } from "@/services/hooks/useCnpjLookup";
import { canLookupCnpj, sanitizeCnpjInput } from "@/lib/cnpj-input";
import { normalizeCnpj } from "../../backend/shared/src/cnpj";
import { BrandingApiClient } from "@/services/branding.service";
import { useSettingsStore } from "@/stores/settingsStore";
import { roleLabel } from "@/lib/role-label";
import { BusinessTimezoneField } from "./settings/BusinessTimezoneField";
import { ModulesSettings } from "./settings/ModulesSettings";
import { ACCESS_PROFILES_PATH, normalizeSettingsSection, visibleSettingsPageLinks } from "./settings/settings-navigation";

/*
 * F1-FIX4 item 3: `personal` marca as seções de cada pessoa (abertas a todo membro autenticado;
 * o servidor decide por usuário: perfil, senha, 2FA, sessões, passkeys, alertas do dispositivo).
 * As demais são da EMPRESA e exigem settings.view (o mesmo que o servidor pede para ver configurações).
 */
/** Fuso padrão até o servidor responder (o mesmo que a empresa nova recebe). */
const DEFAULT_BUSINESS_TIMEZONE = "America/Sao_Paulo";

const SECTIONS = [
  { id: "perfil", label: "Minha conta", icon: User, personal: true },
  // R-F6-77: abre para toda pessoa da empresa; as missões que aparecem são só as que o acesso dela permite (o servidor filtra).
  { id: "primeiros-passos", label: "Primeiros passos", icon: ListChecks, personal: true },
  { id: "empresa", label: "Dados da empresa", icon: Building2 },
  { id: "equipe", label: "Equipe", icon: Users },
  { id: "menu", label: "Menu", icon: PanelLeft },
  { id: "preferencias", label: "Preferências", icon: SlidersHorizontal, personal: true },
  { id: "notificacoes", label: "Notificações", icon: Bell, personal: true },
  { id: "atendimento", label: "Atendimento", icon: Wand2 },
  { id: "whatsapp", label: "WhatsApp", icon: MessageCircle },
  { id: "billing", label: "Plano e cobrança", icon: CreditCard },
  { id: "seguranca", label: "Segurança", icon: Shield, personal: true },
  { id: "privacidade", label: "Privacidade e LGPD", icon: FileLock2 },
  
  { id: "pwa", label: "App instalável (PWA)", icon: Smartphone, personal: true },
  { id: "api-keys", label: "Chaves de integração", icon: KeyRound },
] as const;

const RELATED_SETTINGS = [
  { label: "Integrações", to: "/dashboard/configuracoes/integracoes", icon: Plug },
  { label: "Sofia", to: "/dashboard/sofia", icon: Bot },
  { label: "API para desenvolvedores", to: "/dashboard/desenvolvedores", icon: Code2 },
] as const;

const SETTINGS_GROUPS = [
  { label: "Minha conta", sections: ["perfil", "seguranca", "notificacoes", "preferencias", "pwa", "primeiros-passos"] },
  { label: "Conta e empresa", sections: ["empresa", "equipe", "menu"] },
  { label: "Atendimento e canais", sections: ["atendimento", "whatsapp"] },
  { label: "Sofia e automações", links: [
    { label: "Configurar Sofia", to: "/dashboard/sofia", icon: Bot },
  ] },
  // "Operação" nasce das páginas próprias (SETTINGS_PAGE_LINKS): Fiscal e certificado, com o acesso conferido.
  { label: "Operação", links: [] },
  { label: "Integrações", sections: ["api-keys"], links: [
    { label: "Integrador", to: "/dashboard/configuracoes/integracoes", icon: Plug },
    { label: "API para desenvolvedores", to: "/dashboard/desenvolvedores", icon: Code2 },
  ] },
  { label: "Segurança e privacidade", sections: ["privacidade"] },
  { label: "Plano e sistema", sections: ["billing"] },
] as const;

export type SectionId = (typeof SECTIONS)[number]["id"];

const VALID_SECTION_IDS = new Set<string>(SECTIONS.map((s) => s.id));
const PERSONAL_SECTION_IDS = new Set<string>(SECTIONS.filter((s) => "personal" in s && s.personal).map((s) => s.id));

/** Seção pessoal (todo membro) ou da empresa (settings.view). */
function isPersonalSettingsSection(section: string): boolean {
  return PERSONAL_SECTION_IDS.has(section);
}

/** settings.view: o mesmo acesso que o servidor exige para as configurações da empresa. */
function useCanSeeCompanySettings(): boolean {
  const { can } = useAccess();
  return can("settings", "view");
}
const DEFAULT_SECTION: SectionId = "perfil";

function normalizeSection(value: unknown): SectionId {
  return normalizeSettingsSection(value, VALID_SECTION_IDS, DEFAULT_SECTION);
}

export function SettingsSectionNavigation({ active, onChange }: { active: SectionId; onChange: (section: SectionId) => void }) {
  const sectionById = new Map(SECTIONS.map((section) => [section.id, section]));
  // F1-C5: páginas próprias (ex.: "Usuários e perfis"), só para quem o servidor deixa abrir.
  const { can } = useAccess();
  const pageLinks = visibleSettingsPageLinks(can);
  // F1-FIX4 item 3: sem settings.view, só as seções pessoais (e as páginas que o acesso abrir).
  const canCompany = can("settings", "view");
  const visibleSections = SECTIONS.filter((section) => canCompany || isPersonalSettingsSection(section.id));
  const relatedLinks = canCompany ? RELATED_SETTINGS : [];
  return (
    <aside className="lg:sticky lg:top-4 lg:self-start" aria-label="Central de configurações">
      <div className="md:hidden">
        <Label htmlFor="settings-section">O que você quer configurar?</Label>
        <Select value={active} onValueChange={(value) => onChange(value as SectionId)}>
          <SelectTrigger id="settings-section" className="mt-2 w-full" aria-label="Escolher seção de configurações"><SelectValue /></SelectTrigger>
          <SelectContent>{visibleSections.map((section) => <SelectItem key={section.id} value={section.id}>{section.label}</SelectItem>)}</SelectContent>
        </Select>
        {/*
          The shared Button is whitespace-nowrap. In a two-column grid at 390px a
          cell is about 180px wide, so "API para desenvolvedores" ran straight
          past its own border. Wrapping here rather than in the shared component,
          which every other button depends on staying on one line.
        */}
        <div className="mt-3 grid grid-cols-2 gap-2">{[...pageLinks, ...relatedLinks].map((item) => { const Icon = item.icon; return <Button key={item.to} asChild size="sm" variant="outline" className="h-auto min-h-[36px] whitespace-normal py-2 text-left"><Link to={item.to}><Icon className="mr-2 h-4 w-4 shrink-0" /><span className="min-w-0 break-words">{item.label}</span></Link></Button>; })}</div>
      </div>
      <nav className="hidden max-h-[calc(100vh-8rem)] space-y-4 overflow-y-auto rounded-xl border bg-card p-3 shadow-sm md:block">
        <div className="px-2 pb-1"><p className="font-semibold">Central de configurações</p><p className="mt-1 text-xs text-muted-foreground">Escolha o assunto que deseja configurar.</p></div>
        {SETTINGS_GROUPS.map((group) => {
          const groupSections = ('sections' in group ? group.sections ?? [] : []).filter((sectionId) => canCompany || isPersonalSettingsSection(sectionId));
          const groupLinks = canCompany && 'links' in group ? group.links ?? [] : [];
          const groupPageLinks = pageLinks.filter((item) => item.group === group.label);
          if (groupSections.length + groupLinks.length + groupPageLinks.length === 0) return null;
          return <section key={group.label} aria-label={group.label}>
          <p className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{group.label}</p>
          <div className="space-y-0.5">
            {groupSections.map((sectionId) => {
              const section = sectionById.get(sectionId as SectionId); if (!section) return null;
              const Icon = section.icon; const isActive = section.id === active;
              return <button key={section.id} type="button" onClick={() => onChange(section.id)} className={cn(
                "flex min-h-10 w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
                isActive ? "bg-primary text-primary-foreground font-medium" : "text-muted-foreground hover:bg-secondary hover:text-foreground",
              )} aria-current={isActive ? "page" : undefined}><Icon className="h-4 w-4 shrink-0" /><span>{section.label}</span></button>;
            })}
            {groupPageLinks.map((item) => { const Icon = item.icon; return <Link key={item.to} to={item.to} className="flex min-h-10 items-center gap-2 rounded-md px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><Icon className="h-4 w-4 shrink-0" />{item.label}</Link>; })}
            {groupLinks.map((item) => { const Icon = item.icon; return <Link key={item.to} to={item.to} className="flex min-h-10 items-center gap-2 rounded-md px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><Icon className="h-4 w-4 shrink-0" />{item.label}</Link>; })}
          </div>
        </section>;
        })}
      </nav>
    </aside>
  );
}

export function SettingsPage() {
  usePageTitle("Configurações");
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedSection = searchParams.get("section");
  const active = normalizeSection(requestedSection);
  const setActive = (value: SectionId | string) => {
    const next = normalizeSection(value);
    setSearchParams(next === DEFAULT_SECTION ? {} : { section: next }, { replace: true });
  };

  // F1-FIX4 item 3: seção da empresa sem settings.view não abre (nem pelo endereço). Falha fechada
  // enquanto o acesso não chegou.
  const { status: accessStatus } = useAccess();
  const canCompany = useCanSeeCompanySettings();
  const blocked = !isPersonalSettingsSection(active) && !canCompany;

  // F1-C5: a antiga seção "Papéis e permissões" virou a página "Usuários e perfis".
  if (requestedSection === "papeis") return <Navigate to={ACCESS_PROFILES_PATH} replace />;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Configurações"
        description="Encontre por assunto os dados da sua conta, empresa, canais, segurança, integrações e cobrança."
      />

      <div className="grid gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
        <SettingsSectionNavigation active={active} onChange={setActive} />

        <div className="w-full space-y-5">
          {blocked && (accessStatus === "loading"
            ? <ScreenState kind="loading" title="Conferindo o seu acesso…" />
            : <ScreenState
                kind="forbidden"
                description="Esta parte das configurações é da empresa. Peça a quem administra a empresa para liberar em Configurações › Usuários e perfis."
                action={{ label: "Ir para Minha conta", to: "/dashboard/configuracoes" }}
              />)}
          {!blocked && <>
          {active === "perfil" && <PerfilSection />}
          {active === "primeiros-passos" && <MissionsPanel showWhenComplete />}
          {active === "empresa" && <EmpresaSection />}
          {active === "equipe" && <EquipeSection />}
          {active === "menu" && <ModulesSettings />}
          {active === "preferencias" && <PreferenciasSection />}
          {active === "notificacoes" && <NotificacoesSection />}
          {active === "atendimento" && <AtendimentoSection />}
          {active === "whatsapp" && <WhatsappSection />}
          {active === "billing" && <BillingSection />}
          {active === "seguranca" && <SegurancaSection />}
          {active === "privacidade" && <PrivacySection />}
          
          {active === "pwa" && <PwaSection />}
          {active === "api-keys" && <ApiKeysSection />}
          </>}
        </div>
      </div>
    </div>
  );
}

/* ---------------- Perfil ---------------- */

function PerfilSection() {
  const profile = useProfileStore();
  const authUser = useAuthStore((s) => s.user);
  const effectiveRole = useAuthStore((s) => s.effectiveRole);
  const backendRequired = runtime.USE_REST_API;
  const backendProfile = useMemo(
    () =>
      authUser
        ? {
            name: authUser.name,
            email: authUser.email,
            phone: "",
            role: effectiveRole ?? authUser.role,
            avatarDataUrl: authUser.avatarUrl,
            language: profile.language,
            timezone: profile.timezone,
          }
        : null,
    [authUser, effectiveRole, profile.language, profile.timezone],
  );
  const localProfile: UserProfile = {
    name: profile.name,
    email: profile.email,
    phone: profile.phone,
    role: profile.role,
    avatarDataUrl: profile.avatarDataUrl,
    language: profile.language,
    timezone: profile.timezone,
  };
  const [form, setForm] = useState<UserProfile>(localProfile);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  // F1-B7: o perfil vem do servidor por uma consulta, e é ela que decide o estado da seção
  // (carregando, erro com "Tentar de novo", sem permissão). Sem servidor (modo local), o perfil é o
  // guardado neste aparelho.
  const profileQuery = useQuery({
    queryKey: ["profile", authUser?.id ?? "local"],
    queryFn: async (): Promise<Pick<UserProfile, "name" | "email" | "phone" | "language" | "timezone"> & { avatarDataUrl?: string | null }> =>
      backendRequired ? ProfileApiClient.get() : localProfile,
    retry: false,
  });
  const remote = profileQuery.data;

  useEffect(() => {
    if (backendRequired && backendProfile) setForm(backendProfile);
  }, [backendRequired, backendProfile]);

  useEffect(() => {
    if (!backendRequired || !remote) return;
    setForm({ name: remote.name, email: remote.email, phone: remote.phone, role: effectiveRole ?? authUser?.role ?? "", avatarDataUrl: remote.avatarDataUrl ?? undefined, language: remote.language, timezone: remote.timezone });
  }, [authUser?.role, backendRequired, effectiveRole, remote]);

  const onFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) return toast.error("Use uma imagem PNG, JPG ou WebP.");
    if (file.size > 512_000) return toast.error("A foto deve ter no máximo 500 KB.");
    const reader = new FileReader();
    reader.onload = () => setForm((f) => ({ ...f, avatarDataUrl: String(reader.result) }));
    reader.readAsDataURL(file);
  };

  const save = async () => {
    if (!form.name.trim()) return toast.error("Nome é obrigatório");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.email)) return toast.error("E-mail inválido");
    if (backendRequired) {
      setSaving(true);
      try {
        const saved = await ProfileApiClient.update({ displayName: form.name.trim(), ...(form.phone.trim() ? { phone: form.phone.trim() } : {}), avatarDataUrl: form.avatarDataUrl ?? null, locale: form.language, timezone: form.timezone.trim() });
        setForm((current) => ({ ...current, name: saved.name, email: saved.email, phone: saved.phone, avatarDataUrl: saved.avatarDataUrl ?? undefined, language: saved.language, timezone: saved.timezone }));
        const currentUser = useAuthStore.getState().user;
        if (currentUser) useAuthStore.getState().setSession({ user: { ...currentUser, name: saved.name, avatarUrl: saved.avatarDataUrl ?? undefined } });
        toast.success("Perfil atualizado");
      } catch { toast.error("Não foi possível atualizar o perfil."); }
      finally { setSaving(false); }
      return;
    }
    profile.update(form);
    toast.success("Perfil atualizado");
  };

  return (
    <SettingsSection title="Minha conta" description={backendRequired ? "Dados pessoais da conta autenticada." : "Seus dados pessoais e preferências de acesso."}>
      <ScreenBody
        query={profileQuery}
        loadingTitle="Carregando o seu perfil…"
        errorTitle="Não foi possível carregar o seu perfil"
        isEmpty={(data) => !(data as { name?: string } | undefined)?.name?.trim()}
        keepContentWhenEmpty
        empty={{
          title: "Complete o seu perfil",
          description: "Informe o seu nome para a equipe saber quem fez cada alteração.",
          action: { label: "Preencher meu nome", onClick: () => document.getElementById("perfil-nome")?.focus() },
        }}
      >
      <div className="flex items-center gap-4">
        <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-full bg-secondary text-lg font-semibold text-muted-foreground">
          {form.avatarDataUrl ? (
            <img src={form.avatarDataUrl} alt="Avatar" className="h-full w-full object-cover" />
          ) : (
            form.name.slice(0, 1).toUpperCase()
          )}
        </div>
        <div>
          <Label
            htmlFor="avatar"
            className={cn(
              "cursor-pointer text-sm font-medium text-primary",
              saving && "pointer-events-none cursor-not-allowed opacity-60",
            )}
          >
            Trocar foto
          </Label>
          <Input id="avatar" type="file" accept="image/png,image/jpeg,image/webp" className="hidden" disabled={saving} onChange={onFile} />
          <p className="text-xs text-muted-foreground">
            PNG, JPG ou WebP, até 500 KB. Recomendado 512x512 px.
          </p>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Nome">
          <Input id="perfil-nome" disabled={saving} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="E-mail">
          <Input disabled={backendRequired} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </Field>
        <Field label="Telefone">
          <Input disabled={saving} value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        </Field>
        {/*
          Not a form field: this is the permission role the account was granted,
          which nobody edits by typing over it. It was rendered as a disabled
          Input showing the raw identifier ("operator"), which looked broken and
          meant nothing to the person reading it.
        */}
        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-muted-foreground">Cargo</span>
          <p className="text-sm">{roleLabel(form.role)}</p>
        </div>
        <Field label="Idioma">
          <Select disabled={saving} value={form.language} onValueChange={(v) => setForm({ ...form, language: v as typeof form.language })}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="pt-BR">Português (Brasil)</SelectItem>
              <SelectItem value="en-US">English (US)</SelectItem>
              <SelectItem value="es-ES">Español</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="Fuso horário">
          <Input disabled={saving} value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
        </Field>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button variant="outline" onClick={() => setPwdOpen(true)}>
          <KeyRound className="h-4 w-4" /> Alterar senha
        </Button>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            disabled={backendRequired || saving}
            onClick={() => {
              profile.reset();
              const next = useProfileStore.getState();
              setForm({
                name: next.name,
                email: next.email,
                phone: next.phone,
                role: next.role,
                avatarDataUrl: next.avatarDataUrl,
                language: next.language,
                timezone: next.timezone,
              });
              toast.message("Dados restaurados");
            }}
          >
            Restaurar dados
          </Button>
          <Button disabled={saving} onClick={() => void save()}>{saving ? "Salvando..." : "Salvar alterações"}</Button>
        </div>
      </div>
      </ScreenBody>

      <ChangePasswordDialog open={pwdOpen} onOpenChange={setPwdOpen} />
    </SettingsSection>
  );
}

function ChangePasswordDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [data, setData] = useState({ current: "", next: "", confirm: "" });
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    if (data.next.length < 12) return toast.error("A nova senha deve ter ao menos 12 caracteres");
    if (data.next !== data.confirm) return toast.error("Confirmação não confere");
    if (!runtime.USE_REST_API) return toast.error("A alteração segura de senha exige conexão com o servidor.");
    setSaving(true);
    try {
      const result = await AuthApiClient.changePassword({ currentPassword: data.current, newPassword: data.next });
      toast.success("Senha alterada com segurança", {
        description: result.revokedOtherSessions > 0
          ? `${result.revokedOtherSessions} outra(s) sessão(ões) foram encerradas.`
          : "Esta sessão foi mantida; não havia outras sessões abertas.",
      });
      setData({ current: "", next: "", confirm: "" });
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível alterar a senha.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Alterar senha</DialogTitle>
          <DialogDescription>A alteração de senha é processada pelo serviço oficial de autenticação.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Field label="Senha atual"><Input autoComplete="current-password" disabled={saving} type="password" value={data.current} onChange={(e) => setData({ ...data, current: e.target.value })} /></Field>
          <Field label="Nova senha"><Input autoComplete="new-password" disabled={saving} type="password" value={data.next} onChange={(e) => setData({ ...data, next: e.target.value })} /></Field>
          <Field label="Confirmar nova senha"><Input autoComplete="new-password" disabled={saving} type="password" value={data.confirm} onChange={(e) => setData({ ...data, confirm: e.target.value })} /></Field>
          <p className="text-xs text-muted-foreground">Use pelo menos 12 caracteres. Ao confirmar, outros dispositivos conectados serão desconectados automaticamente.</p>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button
            disabled={saving || !data.current || !data.next || !data.confirm}
            onClick={() => void submit()}
          >
            {saving ? "Alterando..." : "Confirmar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Empresa ---------------- */

function EmpresaSection() {
  const company = useCompanyStore();
  const { tenant } = useTenant();
  const [form, setForm] = useState<CompanyInfo>(() => toCompanyInfo(company));
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [logoAssetId, setLogoAssetId] = useState<string>();
  const [logoUrl, setLogoUrl] = useState<string>();
  // F3-FIX-TELAS2 item 5: fuso de negócio da empresa. `loadedTimezone` é o que o servidor tem; só vai no PATCH se mudar.
  const [timezone, setTimezone] = useState(DEFAULT_BUSINESS_TIMEZONE);
  const [loadedTimezone, setLoadedTimezone] = useState<string>();
  const [timezoneBlocked, setTimezoneBlocked] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const logoInput = useRef<HTMLInputElement>(null);
  const canUseApi = runtime.USE_REST_API && !!tenant.company.id;
  const cnpjLookup = useCnpjLookup((data) => setForm((current) => ({
    ...current,
    cnpj: data.cnpj,
    name: data.nomeFantasia || data.razaoSocial,
    legalName: data.razaoSocial,
    tradeName: data.nomeFantasia || data.razaoSocial,
    registrationStatus: data.situacao ?? current.registrationStatus,
    legalNature: data.naturezaJuridica ?? current.legalNature,
    cnae: data.atividadePrincipal ?? current.cnae,
    email: data.email ?? current.email,
    phone: data.telefone ?? current.phone,
    address: data.logradouro ?? current.address,
    addressNumber: data.numero ?? current.addressNumber,
    complement: data.complemento ?? current.complement,
    neighborhood: data.bairro ?? current.neighborhood,
    postalCode: data.cep?.replace(/\D/g, "") ?? current.postalCode,
    city: data.municipio ?? current.city,
    municipalityCode: data.codigoMunicipioIbge ?? current.municipalityCode,
    state: data.uf ?? current.state,
    country: "Brasil",
  })));

  useEffect(() => {
    if (!canUseApi) {
      setForm(toCompanyInfo(useCompanyStore.getState()));
      return;
    }

    let active = true;
    setLoading(true);
    CompanySettingsApiClient.get(tenant.company.id)
      .then((settings) => {
        if (!active) return;
        const next = mergeCompanySettings(tenant.company.name, company, settings);
        company.update(next);
        setForm(next);
        setTimezone(settings.businessTimezone ?? DEFAULT_BUSINESS_TIMEZONE);
        setLoadedTimezone(settings.businessTimezone);
      })
      .catch(() => {
        if (!active) return;
        const fallback = { ...toCompanyInfo(useCompanyStore.getState()), name: tenant.company.name };
        company.update({ name: tenant.company.name });
        setForm(fallback);
        toast.error("Não foi possível carregar os dados da empresa.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
    // Recarrega apenas quando troca a empresa ativa; o store local é espelho.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canUseApi, tenant.company.id, tenant.company.name]);

  useEffect(() => {
    if (!canUseApi) return;
    let active = true;
    void BrandingApiClient.get(tenant.company.id).then((branding) => {
      if (!active) return;
      setLogoAssetId(branding.logoAssetId);
      setLogoUrl(branding.logoUrl);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [canUseApi, tenant.company.id]);

  const uploadLogo = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !canUseApi) return;
    setSaving(true);
    let uploadedId: string | undefined;
    try {
      const previousId = logoAssetId;
      const uploaded = await BrandingApiClient.uploadLogo(tenant.company.id, file);
      uploadedId = uploaded.assetId;
      const branding = await BrandingApiClient.update(tenant.company.id, {
        brandName: form.tradeName || form.name,
        primaryColor: tenant.company.branding?.accent ?? "#0f766e",
        logoAssetId: uploaded.assetId,
      });
      setLogoAssetId(branding.logoAssetId);
      setLogoUrl(branding.logoUrl);
      useSettingsStore.getState().set({ logoDataUrl: branding.logoUrl, brandName: branding.brandName });
      if (previousId && previousId !== uploaded.assetId) await BrandingApiClient.deleteAsset(tenant.company.id, previousId).catch(() => undefined);
      toast.success("Logomarca salva para notas, PDV e documentos.");
    } catch (error) {
      if (uploadedId) await BrandingApiClient.deleteAsset(tenant.company.id, uploadedId).catch(() => undefined);
      toast.error(error instanceof Error ? error.message : "Não foi possível salvar a logomarca.");
    } finally { setSaving(false); }
  };

  const save = async () => {
    if (!form.name.trim()) return toast.error("Nome da empresa é obrigatório");

    if (!canUseApi) {
      company.update(form);
      toast.success("Empresa salva");
      return;
    }

    setSaving(true);
    setTimezoneBlocked(null);
    try {
      // R-DIN-08: as configurações vão antes do nome; se o servidor recusar a troca de fuso, nada desta tela foi salvo.
      const saved = await CompanySettingsApiClient.update(tenant.company.id, {
        ...toCompanySettingsPatch(form),
        ...(timezone !== (loadedTimezone ?? DEFAULT_BUSINESS_TIMEZONE) ? { businessTimezone: timezone } : {}),
      });
      const savedCompany = await CompanySettingsApiClient.updateCompany(tenant.company.id, {
        name: form.name.trim(),
      });
      setLoadedTimezone(saved.businessTimezone ?? timezone);
      // FUSO-TELAS: o "hoje" das telas lê este fuso (`useBusinessDay`); trocou, as telas passam a usar o novo na hora.
      void queryClient.invalidateQueries({ queryKey: financeSettingsKeys.timezone(tenant.company.id) });
      setTimezone(saved.businessTimezone ?? timezone);
      const next = mergeCompanySettings(savedCompany.name, form, saved);
      const auth = useAuthStore.getState();
      const currentTenant = auth.tenant;
      const updatedCompany = {
        ...tenant.company,
        ...savedCompany,
        plan: tenant.company.plan,
        branding: {
          ...tenant.company.branding,
          ...savedCompany.branding,
          brandName: savedCompany.branding?.brandName ?? savedCompany.name,
        },
        createdAt: savedCompany.createdAt ?? tenant.company.createdAt,
      };
      auth.setSession({
        companies: auth.companies.map((item) => (item.id === updatedCompany.id ? updatedCompany : item)),
        tenant: currentTenant && currentTenant.company.id === updatedCompany.id
          ? {
              ...currentTenant,
              company: updatedCompany,
              workspace: {
                ...currentTenant.workspace,
                name: `${updatedCompany.name} Workspace`,
                slug: `${updatedCompany.slug}-workspace`,
              },
            }
          : currentTenant,
      });
      company.update(next);
      setForm(next);
      toast.success("Empresa salva");
    } catch (error) {
      if (isTimezoneLocked(error)) {
        setTimezoneBlocked(error.message);
        toast.error("O fuso horário não pode mudar agora. Nada foi salvo.");
        return;
      }
      toast.error("Não foi possível salvar os dados da empresa.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection title="Dados da empresa" description="Dados legais, fiscais e de contato usados em documentos, e-mails e operações.">
      {loading ? (
        <div className="rounded-md border border-border bg-secondary/30 p-3 text-sm text-muted-foreground">
          Carregando dados da empresa...
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-4 rounded-lg border bg-secondary/20 p-4">
        <div className="flex h-20 w-20 items-center justify-center overflow-hidden rounded-lg border bg-background text-xl font-semibold">
          {logoUrl ? <img src={logoUrl} alt="Logomarca da empresa" className="h-full w-full object-contain" /> : (form.tradeName || form.name || "E").slice(0, 1).toUpperCase()}
        </div>
        <div className="space-y-2">
          <p className="text-sm font-medium">Logomarca da empresa</p>
          <p className="text-xs text-muted-foreground">Usada automaticamente nas notas fiscais, PDV, contratos e documentos.</p>
          <Button type="button" variant="outline" disabled={!canUseApi || saving} onClick={() => logoInput.current?.click()}><Upload className="mr-2 h-4 w-4" />Enviar logomarca</Button>
          <input ref={logoInput} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(event) => void uploadLogo(event)} />
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="CNPJ">
          <div className="flex gap-2">
            <Input value={form.cnpj} autoCapitalize="characters" placeholder="00.000.000/0000-00" disabled={saving || cnpjLookup.isPending} onChange={(e) => setForm({ ...form, cnpj: sanitizeCnpjInput(e.target.value) })} />
            <Button type="button" variant="outline" disabled={!canLookupCnpj(form.cnpj) || cnpjLookup.isPending} onClick={() => cnpjLookup.mutate(normalizeCnpj(form.cnpj) ?? form.cnpj)}><SearchCheck className="mr-2 h-4 w-4" />{cnpjLookup.isPending ? "Consultando" : "Buscar dados"}</Button>
          </div>
        </Field>
        {(
          [
            ["name", "Nome da empresa"],
            ["legalName", "Razão social"],
            ["tradeName", "Nome fantasia"],
            ["stateRegistration", "Inscrição estadual"],
            ["municipalRegistration", "Inscrição municipal"],
            ["legalNature", "Natureza jurídica"],
            ["cnae", "Atividade principal (CNAE)"],
            ["registrationStatus", "Situação cadastral"],
            ["segment", "Segmento"],
            ["phone", "Telefone"],
            ["email", "E-mail comercial"],
            ["website", "Site"],
            ["address", "Logradouro"],
            ["addressNumber", "Número"],
            ["complement", "Complemento"],
            ["neighborhood", "Bairro"],
            ["postalCode", "CEP"],
            ["city", "Cidade"],
            ["municipalityCode", "Código IBGE do município"],
            ["state", "Estado"],
            ["country", "País"],
            ["businessHours", "Horário de funcionamento"],
          ] as const
        ).map(([key, label]) => (
          <Field key={key} label={label}>
            <Input
              value={form[key]}
              disabled={saving}
              onChange={(e) => setForm({ ...form, [key]: e.target.value })}
            />
          </Field>
        ))}
        <Field label="Regime tributário">
          <Select value={form.taxRegime || undefined} disabled={saving} onValueChange={(taxRegime) => setForm({ ...form, taxRegime })}>
            <SelectTrigger><SelectValue placeholder="Selecione" /></SelectTrigger>
            <SelectContent><SelectItem value="mei">MEI</SelectItem><SelectItem value="simples_nacional">Simples Nacional</SelectItem><SelectItem value="lucro_presumido">Lucro Presumido</SelectItem><SelectItem value="lucro_real">Lucro Real</SelectItem><SelectItem value="imune_isenta">Imune / Isenta</SelectItem></SelectContent>
          </Select>
        </Field>
        {canUseApi ? <BusinessTimezoneField value={timezone} disabled={saving || loading} blockedReason={timezoneBlocked} onChange={(zone) => { setTimezone(zone); setTimezoneBlocked(null); }} /> : null}
      </div>
      <div className="flex justify-end gap-2 border-t border-border pt-4">
        <Button
          variant="ghost"
          disabled={saving}
          onClick={() => {
            company.reset();
            setForm({ ...toCompanyInfo(useCompanyStore.getState()), ...(canUseApi ? { name: tenant.company.name } : {}) });
            toast.message("Empresa restaurada");
          }}
        >
          Restaurar padrão
        </Button>
        <Button disabled={loading || saving} onClick={() => void save()}>
          {saving ? "Salvando..." : "Salvar empresa"}
        </Button>
      </div>
    </SettingsSection>
  );
}

function toCompanyInfo(value: CompanyInfo): CompanyInfo {
  return {
    name: value.name,
    legalName: value.legalName,
    tradeName: value.tradeName,
    cnpj: value.cnpj,
    stateRegistration: value.stateRegistration,
    municipalRegistration: value.municipalRegistration,
    taxRegime: value.taxRegime,
    legalNature: value.legalNature,
    cnae: value.cnae,
    registrationStatus: value.registrationStatus,
    segment: value.segment,
    phone: value.phone,
    email: value.email,
    website: value.website,
    address: value.address,
    addressNumber: value.addressNumber,
    complement: value.complement,
    neighborhood: value.neighborhood,
    postalCode: value.postalCode,
    city: value.city,
    municipalityCode: value.municipalityCode,
    state: value.state,
    country: value.country,
    businessHours: value.businessHours,
  };
}

function mergeCompanySettings(
  companyName: string,
  current: CompanyInfo,
  settings: CompanySettingsDto,
): CompanyInfo {
  return {
    ...current,
    name: companyName,
    cnpj: settings.cnpj ?? current.cnpj,
    legalName: settings.legalName ?? current.legalName,
    tradeName: settings.tradeName ?? current.tradeName,
    stateRegistration: settings.stateRegistration ?? current.stateRegistration,
    municipalRegistration: settings.municipalRegistration ?? current.municipalRegistration,
    taxRegime: settings.taxRegime ?? current.taxRegime,
    legalNature: settings.legalNature ?? current.legalNature,
    cnae: settings.cnae ?? current.cnae,
    registrationStatus: settings.registrationStatus ?? current.registrationStatus,
    segment: settings.segment ?? current.segment,
    phone: settings.phone ?? current.phone,
    email: settings.email ?? current.email,
    website: settings.website ?? current.website,
    address: settings.address ?? current.address,
    addressNumber: settings.addressNumber ?? current.addressNumber,
    complement: settings.complement ?? current.complement,
    neighborhood: settings.neighborhood ?? current.neighborhood,
    postalCode: settings.postalCode ?? current.postalCode,
    city: settings.city ?? current.city,
    municipalityCode: settings.municipalityCode ?? current.municipalityCode,
    state: settings.state ?? current.state,
    country: settings.country ?? current.country,
    businessHours: settings.businessHours ?? current.businessHours,
  };
}

function toCompanySettingsPatch(form: CompanyInfo): CompanySettingsPatch {
  return {
    cnpj: form.cnpj,
    legalName: form.legalName,
    tradeName: form.tradeName,
    stateRegistration: form.stateRegistration,
    municipalRegistration: form.municipalRegistration,
    taxRegime: form.taxRegime || undefined,
    legalNature: form.legalNature,
    cnae: form.cnae,
    registrationStatus: form.registrationStatus,
    segment: form.segment,
    phone: form.phone,
    email: form.email,
    website: form.website,
    address: form.address,
    addressNumber: form.addressNumber,
    complement: form.complement,
    neighborhood: form.neighborhood,
    postalCode: form.postalCode,
    city: form.city,
    municipalityCode: form.municipalityCode,
    state: form.state,
    country: form.country,
    businessHours: form.businessHours,
  };
}

/* ---------------- Equipe ---------------- */

export function TeamMemberMobileList({ members, roles, savingId, onRoleChange, onStatusChange, onDelete }: {
  members: TeamMember[];
  roles: TeamRole[];
  savingId: string | null;
  onRoleChange: (member: TeamMember, role: TeamRole) => void;
  onStatusChange: (member: TeamMember, status: TeamMember["status"]) => void;
  onDelete: (memberId: string) => void;
}) {
  return (
    <div className="space-y-3 md:hidden" data-testid="settings-team-mobile-list">
      {members.map((member) => {
        const isProtected = member.role === "Dono";
        const isSaving = savingId === member.id;
        return (
          <article key={member.id} className="rounded-lg border bg-card p-4">
            <p className="font-medium">{member.name}</p>
            <p className="break-all text-sm text-muted-foreground">{member.email}</p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <Field label="Papel">
                <Select value={member.role} disabled={isProtected || isSaving} onValueChange={(value) => onRoleChange(member, value as TeamRole)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>{(isProtected ? ["Dono"] : roles).map((role) => <SelectItem key={role} value={role}>{role}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
              <Field label="Status">
                <Select value={member.status} disabled={isProtected || isSaving} onValueChange={(value) => onStatusChange(member, value as TeamMember["status"])}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="Ativo">Ativo</SelectItem><SelectItem value="Pendente">Pendente</SelectItem><SelectItem value="Bloqueado">Bloqueado</SelectItem></SelectContent>
                </Select>
              </Field>
            </div>
            <Button className="mt-4 w-full" size="sm" variant="outline" disabled={isProtected || isSaving} onClick={() => onDelete(member.id)}>
              <Trash2 className="mr-1 h-4 w-4 text-destructive" />Remover da equipe
            </Button>
          </article>
        );
      })}
    </div>
  );
}

function EquipeSection() {
  const { members, invite, update, remove, setStatus } = useTeamStore();
  const { tenant } = useTenant();
  const [apiMembers, setApiMembers] = useState<TeamMember[]>([]);
  const [loading, setLoading] = useState(runtime.USE_REST_API);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [form, setForm] = useState<{ name: string; email: string; role: TeamRole }>({
    name: "",
    email: "",
    role: "Atendente",
  });
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const apiMode = runtime.USE_REST_API;
  const visibleMembers = apiMode ? apiMembers : members;
  // F1-FIX4 item 5: Vendedor e Financeiro com papel próprio no servidor.
  const ROLES: TeamRole[] = apiMode
    ? [...INVITABLE_TEAM_ROLES]
    : ["Dono", ...INVITABLE_TEAM_ROLES];

  useEffect(() => {
    if (!apiMode) return;

    let active = true;
    setLoading(true);
    TeamApiClient.list()
      .then((items) => {
        if (active) setApiMembers(items);
      })
      .catch(() => toast.error("Não foi possível carregar a equipe real."))
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [apiMode, tenant.company.id]);

  async function updateApiMember(id: string, patch: Partial<TeamMember>) {
    const role = patch.role ? toBackendMembershipRole(patch.role) : undefined;
    if (patch.role && !role) {
      toast.error("Este papel é protegido e não pode ser aplicado por esta tela.");
      return;
    }

    setSavingId(id);
    try {
      const updated = await TeamApiClient.updateMembership(id, {
        companyId: tenant.company.id,
        ...(role ? { role } : {}),
        ...(patch.status ? { status: toBackendMembershipStatus(patch.status) } : {}),
      });
      setApiMembers((current) => current.map((member) => (member.id === id ? updated : member)));
      toast.success("Equipe atualizada.");
    } catch {
      toast.error("Não foi possível atualizar este membro.");
    } finally {
      setSavingId(null);
    }
  }

  function handleRoleChange(member: TeamMember, role: TeamRole) {
    if (apiMode) {
      void updateApiMember(member.id, { role });
      return;
    }

    update(member.id, { role });
  }

  function handleStatusChange(member: TeamMember, status: TeamMember["status"]) {
    if (apiMode) {
      void updateApiMember(member.id, { status });
      return;
    }

    setStatus(member.id, status);
  }

  return (
    <SettingsSection
      title="Equipe"
      description="Gerencie papéis e status dos membros reais do workspace."
      action={
        <Button
          onClick={() => {
            setInviteOpen(true);
          }}
        >
          <Plus className="h-4 w-4" /> Convidar usuário
        </Button>
      }
    >
      <div className="hidden overflow-x-auto rounded-md border border-border md:block" data-testid="settings-team-desktop-table">
        <table className="w-full text-sm">
          <thead className="bg-secondary/60 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left">Nome</th>
              <th className="px-3 py-2 text-left">E-mail</th>
              <th className="px-3 py-2 text-left">Papel</th>
              <th className="px-3 py-2 text-left">Status</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td className="px-3 py-6 text-center text-muted-foreground" colSpan={5}>
                  Carregando equipe real...
                </td>
              </tr>
            ) : visibleMembers.length === 0 ? (
              <tr>
                <td className="px-3 py-6 text-center text-muted-foreground" colSpan={5}>
                  Nenhum membro retornado pelo backend para esta empresa.
                </td>
              </tr>
            ) : visibleMembers.map((m) => {
              const isProtected = m.role === "Dono";
              const isSaving = savingId === m.id;

              return (
                <tr key={m.id} className="border-t border-border">
                  <td className="px-3 py-2 font-medium">{m.name}</td>
                  <td className="px-3 py-2 text-muted-foreground">{m.email}</td>
                  <td className="px-3 py-2">
                    <Select
                      value={m.role}
                      disabled={isProtected || isSaving}
                      onValueChange={(v) => handleRoleChange(m, v as TeamRole)}
                    >
                      <SelectTrigger className="h-8 w-[160px]"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {(isProtected ? ["Dono"] : ROLES).map((r) => <SelectItem key={r} value={r}>{r}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </td>
                  <td className="px-3 py-2">
                    <Select
                      value={m.status}
                      disabled={isProtected || isSaving}
                      onValueChange={(v) => handleStatusChange(m, v as TeamMember["status"])}
                    >
                      <SelectTrigger className="h-8 w-[130px]"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="Ativo">Ativo</SelectItem>
                        <SelectItem value="Pendente">Pendente</SelectItem>
                        <SelectItem value="Bloqueado">Bloqueado</SelectItem>
                      </SelectContent>
                    </Select>
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Excluir"
                      disabled={isProtected || isSaving}
                      onClick={() => setConfirmId(m.id)}
                    >
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!loading && visibleMembers.length > 0 ? (
        <TeamMemberMobileList members={visibleMembers} roles={ROLES} savingId={savingId} onRoleChange={handleRoleChange} onStatusChange={handleStatusChange} onDelete={setConfirmId} />
      ) : null}

      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Convidar usuário</DialogTitle>
            <DialogDescription>O convite fica em status Pendente até aceite do usuário.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Field label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="E-mail"><Input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
            <Field label="Papel">
              <Select value={form.role} onValueChange={(v) => setForm({ ...form, role: v as TeamRole })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {ROLES.map((r) => <SelectItem key={r} value={r}>{r}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setInviteOpen(false)}>Cancelar</Button>
            <Button
              onClick={async () => {
                if (!form.name.trim() || !form.email.trim()) return toast.error("Preencha nome e e-mail");
                if (apiMode) {
                  const role = toBackendMembershipRole(form.role);
                  if (!role) return toast.error("Este papel exige fluxo administrativo dedicado.");
                  try {
                    const invited = await TeamApiClient.invite({
                      email: form.email.trim(),
                      name: form.name.trim(),
                      companyId: tenant.company.id,
                      role,
                    });
                    setApiMembers((current) => {
                      const others = current.filter((member) => member.id !== invited.member.id);
                      return [...others, invited.member].sort((a, b) => a.name.localeCompare(b.name));
                    });
                    if (invited.invitation.acceptUrl && navigator.clipboard) {
                      await navigator.clipboard.writeText(invited.invitation.acceptUrl);
                      toast.success("Convite criado e link copiado para a area de transferencia.");
                    } else {
                      toast.success("Convite registrado para " + form.email);
                    }
                  } catch {
                    return toast.error("Não foi possível registrar este convite.");
                  }
                } else {
                  invite(form);
                  toast.success("Convite enviado para " + form.email);
                }
                setForm({ name: "", email: "", role: "Atendente" });
                setInviteOpen(false);
              }}
            >
              Enviar convite
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!confirmId}
        onOpenChange={(v) => !v && setConfirmId(null)}
        title="Bloquear usuário"
        description="O usuário perderá acesso por esta empresa. Donos e administradores protegidos exigem fluxo administrativo dedicado."
        destructive
        confirmLabel={apiMode ? "Bloquear" : "Remover"}
        onConfirm={() => {
          if (confirmId) {
            if (apiMode) {
              void updateApiMember(confirmId, { status: "Bloqueado" });
            } else {
              remove(confirmId);
              toast.success("Usuário removido");
            }
          }
          setConfirmId(null);
        }}
      />
    </SettingsSection>
  );
}


/* ---------------- Preferências ---------------- */

function PreferenciasSection() {
  const prefs = usePreferencesStore();
  return (
    <SettingsSection title="Preferências" description="Formatos, densidade e atalhos locais deste dispositivo.">
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Formato de data">
          <Select value={prefs.dateFormat} onValueChange={(v) => prefs.update({ dateFormat: v as typeof prefs.dateFormat })}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="dd/MM/yyyy">31/12/2026</SelectItem>
              <SelectItem value="MM/dd/yyyy">12/31/2026</SelectItem>
              <SelectItem value="yyyy-MM-dd">2026-12-31</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="Moeda padrão">
          <Select value={prefs.currency} onValueChange={(v) => prefs.update({ currency: v as typeof prefs.currency })}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="BRL">Real (R$)</SelectItem>
              <SelectItem value="USD">Dólar (US$)</SelectItem>
              <SelectItem value="EUR">Euro (€)</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="Página inicial">
          <Select value={prefs.homePage} onValueChange={(v) => prefs.update({ homePage: v as typeof prefs.homePage })}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="/dashboard">Início</SelectItem>
              <SelectItem value="/crm">CRM</SelectItem>
              <SelectItem value="/whatsapp">WhatsApp</SelectItem>
              <SelectItem value="/finance">Financeiro</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="Densidade">
          <Select value={prefs.density} onValueChange={(v) => prefs.update({ density: v as typeof prefs.density })}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="compact">Compacta</SelectItem>
              <SelectItem value="normal">Normal</SelectItem>
              <SelectItem value="comfortable">Confortável</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <ShortcutsPreference />
      <div className="flex justify-end gap-2 border-t border-border pt-4">
        <Button variant="ghost" onClick={() => { prefs.reset(); toast.message("Preferências locais restauradas"); }}>Restaurar</Button>
        <Button onClick={() => toast.success("Preferências locais salvas neste dispositivo")}>Salvar</Button>
      </div>
    </SettingsSection>
  );
}

/* ---------------- Notificações ---------------- */

function NotificacoesSection() {
  // F1-FIX4 item 3: alertas deste dispositivo são da pessoa; avisos para outros sistemas
  // (webhooks) são da empresa e pedem settings.view.
  const canCompany = useCanSeeCompanySettings();
  return (
    <div className="space-y-5">
      <SettingsSection
        title="Central de notificações"
        description="Configure somente canais com entrega confirmada pelo servidor. Alertas do navegador e avisos para sistemas externos ficam reunidos aqui."
      >
        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-lg border border-border p-4">
            <div className="flex items-center gap-2 font-medium"><BellRing className="h-4 w-4" /> Alertas neste dispositivo</div>
            <p className="mt-1 text-sm text-muted-foreground">Notificações push vinculadas ao navegador ou celular atual.</p>
          </div>
          {canCompany && <div className="rounded-lg border border-border p-4">
            <div className="flex items-center gap-2 font-medium"><Webhook className="h-4 w-4" /> Avisos para outros sistemas</div>
            <p className="mt-1 text-sm text-muted-foreground">Webhooks assinados, com histórico de entrega e tentativa novamente.</p>
          </div>}
        </div>
      </SettingsSection>
      <PushSection />
      {canCompany && <WebhooksSection />}
    </div>
  );
}

/* ---------------- Atendimento (Wave 5) ---------------- */

const CHANNELS: InboxChannel[] = ["WhatsApp", "Chat"];
const PRIORITIES: InboxPriority[] = ["Alta", "Média", "Baixa"];
const WEEKDAYS: WeekDay[] = [1, 2, 3, 4, 5, 6, 0];

function AtendimentoSection() {
  if (runtime.USE_REST_API) {
    return <AtendimentoBackendSection />;
  }

  return <AtendimentoLocalSection />;
}

function AtendimentoBackendSection() {
  const companyZone = useCompanyZone();
  const { tenant } = useTenant();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void CompanySettingsApiClient.get(tenant.company.id).then((settings) => {
      if (!active) return;
      if (settings.inboxMode) useWhatsappStore.getState().setMode(settings.inboxMode);
      if (settings.serviceSettings) {
        const { macros, ...serviceSettings } = settings.serviceSettings;
        useServiceSettingsStore.setState(sanitizeServiceChannels(serviceSettings as Partial<ReturnType<typeof useServiceSettingsStore.getState>>));
        if (Array.isArray(macros)) useInboxStore.setState({ macros: macros as ReturnType<typeof useInboxStore.getState>["macros"] });
      }
    }).catch(() => toast.error("Não foi possível carregar as regras de atendimento.")).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [tenant.company.id]);

  const save = async () => {
    // FUSO-3: sem fuso escolhido, o horário de atendimento vale no fuso da empresa (e é ele que fica gravado).
    const timezone = useServiceSettingsStore.getState().timezone.trim() || companyZone;
    if (!timezone) { toast.error("Não consegui ler o fuso horário da empresa. Escolha o fuso do atendimento ou tente de novo."); return; }
    setSaving(true);
    try {
      const service = useServiceSettingsStore.getState();
      await CompanySettingsApiClient.update(tenant.company.id, {
        inboxMode: useWhatsappStore.getState().mode,
        serviceSettings: {
          hours: service.hours, timezone, autoAssign: service.autoAssign, queueOrder: service.queueOrder,
          sla: service.sla, awayMessage: service.awayMessage, autoReplyOutside: service.autoReplyOutside,
          autoReplyFirstContact: service.autoReplyFirstContact, firstContactMessage: service.firstContactMessage,
          sectors: service.sectors, channels: service.channels, density: service.density,
          showPreview: service.showPreview, showSlaBadges: service.showSlaBadges,
          macros: useInboxStore.getState().macros,
        },
      });
      toast.success("Regras de atendimento salvas e auditáveis no backend.");
    } catch { toast.error("Não foi possível salvar as regras de atendimento."); }
    finally { setSaving(false); }
  };

  if (loading) return <SettingsSection title="Atendimento" description="Carregando regras reais desta empresa."><p className="text-sm text-muted-foreground">Carregando...</p></SettingsSection>;
  return <div className="space-y-5"><SettingsSection title="Configuração operacional" description="SLA, filas, setores, horários e macros são persistidos por empresa."><div className="flex justify-end"><Button disabled={saving} onClick={() => void save()}>{saving ? "Salvando..." : "Salvar todas as regras"}</Button></div></SettingsSection><AtendimentoLocalSection /></div>;
}

function AtendimentoLocalSection() {
  const companyZone = useCompanyZone();
  const wa = useWhatsappStore();
  const svc = useServiceSettingsStore();
  const team = useTeamStore((s) => s.members);
  const macros = useInboxStore((s) => s.macros);
  const addMacro = useInboxStore((s) => s.addMacro);
  const updateMacro = useInboxStore((s) => s.updateMacro);
  const removeMacro = useInboxStore((s) => s.removeMacro);
  const [newSector, setNewSector] = useState("");
  const [macroTitle, setMacroTitle] = useState("");
  const [macroBody, setMacroBody] = useState("");

  return (
    <div className="space-y-5">
      <SettingsSection title="Modo de atendimento" description="Como o time e a Sofia dividem as conversas.">
        <Field label="Modo padrão">
          <Select value={wa.mode} onValueChange={(v) => wa.setMode(v as typeof wa.mode)}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="sofia">Sofia responde primeiro</SelectItem>
              <SelectItem value="human">Humano responde primeiro</SelectItem>
              <SelectItem value="hybrid">Híbrido</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </SettingsSection>

      <SettingsSection title="Horário de atendimento" description="Fora deste horário as regras de ausência são aplicadas.">
        <Field label="Fuso horário">
          <Input value={svc.timezone || companyZone || ""} onChange={(e) => svc.setTimezone(e.target.value)} placeholder="Fuso da empresa" />
        </Field>
        <div className="space-y-2">
          {WEEKDAYS.map((d) => {
            const cfg = svc.hours[d];
            return (
              <div key={d} className="grid grid-cols-[110px_60px_1fr_1fr] items-center gap-2 rounded-md border border-border bg-secondary/30 p-2">
                <span className="text-sm">{WEEKDAY_LABELS[d]}</span>
                <Switch checked={cfg.enabled} onCheckedChange={(v) => svc.setHours(d, { enabled: v })} />
                <Input type="time" value={cfg.from} disabled={!cfg.enabled} onChange={(e) => svc.setHours(d, { from: e.target.value })} />
                <Input type="time" value={cfg.to} disabled={!cfg.enabled} onChange={(e) => svc.setHours(d, { to: e.target.value })} />
              </div>
            );
          })}
        </div>
      </SettingsSection>

      <SettingsSection title="Mensagens automáticas" description="Enviadas conforme regras de horário e primeiro contato.">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <ToggleRow label="Enviar aviso fora do horário" checked={svc.autoReplyOutside} onChange={(v) => svc.toggleAutoReply("outside", v)} />
            <Field label="Mensagem de ausência">
              <Textarea rows={3} value={svc.awayMessage} onChange={(e) => svc.setAwayMessage(e.target.value)} />
            </Field>
          </div>
          <div className="space-y-2">
            <ToggleRow label="Responder no primeiro contato" checked={svc.autoReplyFirstContact} onChange={(v) => svc.toggleAutoReply("firstContact", v)} />
            <Field label="Mensagem de primeiro contato">
              <Textarea rows={3} value={svc.firstContactMessage} onChange={(e) => svc.setFirstContactMessage(e.target.value)} />
            </Field>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title="SLA por canal e prioridade" description="Tempo máximo (em minutos) para o primeiro retorno.">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[420px] text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="p-2">Canal</th>
                {PRIORITIES.map((p) => <th key={p} className="p-2">{p}</th>)}
              </tr>
            </thead>
            <tbody>
              {CHANNELS.map((c) => (
                <tr key={c} className="border-t border-border">
                  <td className="p-2 font-medium">{c}</td>
                  {PRIORITIES.map((p) => (
                    <td key={p} className="p-2">
                      <Input
                        type="number"
                        min={1}
                        className="h-8 w-24"
                        value={svc.sla[serviceSlaKey(c, p)] ?? 60}
                        onChange={(e) => svc.setSla(c, p, Number(e.target.value) || 1)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SettingsSection>

      <SettingsSection title="Fila e distribuição" description="Como conversas novas são atribuídas ao time.">
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Estratégia de auto-atribuição">
            <Select value={svc.autoAssign} onValueChange={(v) => svc.setAutoAssign(v as typeof svc.autoAssign)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="off">Desligada (atribuição manual)</SelectItem>
                <SelectItem value="round-robin">Round-robin</SelectItem>
                <SelectItem value="least-busy">Menos ocupado</SelectItem>
                <SelectItem value="sector">Setor do canal (fallback round-robin)</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Ordenação da fila">
            <Select value={svc.queueOrder} onValueChange={(v) => svc.setQueueOrder(v as typeof svc.queueOrder)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="recent">Atividade mais recente primeiro</SelectItem>
                <SelectItem value="fifo">Ordem de chegada (FIFO)</SelectItem>
                <SelectItem value="priority">Por prioridade</SelectItem>
                <SelectItem value="sla">Por SLA mais próximo do estouro</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </div>

        <div className="space-y-2 pt-2">
          <p className="text-sm font-medium">Canais e setor padrão</p>
          {svc.channels.map((cp) => (
            <div key={cp.channel} className="grid grid-cols-[110px_60px_1fr] items-center gap-2 rounded-md border border-border bg-secondary/30 p-2">
              <span className="text-sm">{cp.channel}</span>
              <Switch checked={cp.enabled} onCheckedChange={(v) => svc.setChannel(cp.channel, { enabled: v })} />
              <Select
                value={cp.sectorId ?? "none"}
                onValueChange={(v) => svc.setChannel(cp.channel, { sectorId: v === "none" ? null : v })}
              >
                <SelectTrigger className="h-8"><SelectValue placeholder="Sem setor" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Sem setor</SelectItem>
                  {svc.sectors.map((s) => (
                    <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection title="Setores / equipes de atendimento" description="Agrupamentos de membros da Equipe (não duplica cadastros).">
        <div className="flex gap-2">
          <Input placeholder="Nome do setor (ex.: Suporte, Vendas)" value={newSector} onChange={(e) => setNewSector(e.target.value)} />
          <Button
            onClick={() => {
              if (!newSector.trim()) return;
              svc.addSector(newSector);
              setNewSector("");
              toast.success("Setor criado");
            }}
          >
            <Plus className="mr-1 h-4 w-4" /> Adicionar
          </Button>
        </div>
        {svc.sectors.length === 0 ? (
          <EmptyState title="Nenhum setor criado" description="Crie setores para direcionar canais a grupos específicos do time." />
        ) : (
          <div className="space-y-2">
            {svc.sectors.map((sec) => (
              <div key={sec.id} className="rounded-md border border-border bg-secondary/30 p-3">
                <div className="flex items-center gap-2">
                  <Input
                    className="h-8 flex-1"
                    value={sec.name}
                    onChange={(e) => svc.updateSector(sec.id, { name: e.target.value })}
                  />
                  <Button variant="ghost" size="icon" aria-label="Excluir" onClick={() => { svc.removeSector(sec.id); toast.message("Setor removido"); }}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                <p className="mt-2 text-xs text-muted-foreground">Membros do setor</p>
                <div className="mt-1 grid gap-1 sm:grid-cols-2">
                  {team.length === 0 ? (
                    <p className="text-xs text-muted-foreground">Cadastre membros em Equipe.</p>
                  ) : team.map((m) => {
                    // F0-B8: setor antigo pode vir sem memberIds válido; trata como vazio.
                    const memberIds = Array.isArray(sec.memberIds) ? sec.memberIds : [];
                    const checked = memberIds.includes(m.id);
                    return (
                      <label key={m.id} className="flex items-center gap-2 rounded-md border border-border bg-background p-2 text-xs">
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(v) => {
                            const next = v
                              ? Array.from(new Set([...memberIds, m.id]))
                              : memberIds.filter((x) => x !== m.id);
                            svc.updateSector(sec.id, { memberIds: next });
                          }}
                        />
                        <span className="flex-1 truncate">{m.name}</span>
                        <Badge variant="outline" className="h-5 px-1.5 text-[10px]">{m.role}</Badge>
                      </label>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      <SettingsSection title="Respostas rápidas / Macros" description="Compartilhadas com toda a Inbox deste tenant.">
        <div className="grid gap-2 md:grid-cols-[1fr_2fr_auto]">
          <Input placeholder="Título" value={macroTitle} onChange={(e) => setMacroTitle(e.target.value)} />
          <Input placeholder="Mensagem" value={macroBody} onChange={(e) => setMacroBody(e.target.value)} />
          <Button
            onClick={() => {
              if (!macroTitle.trim() || !macroBody.trim()) return;
              addMacro({ title: macroTitle.trim(), body: macroBody.trim() });
              setMacroTitle("");
              setMacroBody("");
              toast.success("Macro adicionada");
            }}
          >
            <Plus className="mr-1 h-4 w-4" /> Adicionar
          </Button>
        </div>
        {macros.length === 0 ? (
          <EmptyState title="Sem macros" description="Crie respostas rápidas reutilizáveis pelo time." />
        ) : (
          <div className="space-y-2">
            {macros.map((m) => (
              <div key={m.id} className="grid gap-2 rounded-md border border-border bg-secondary/30 p-2 md:grid-cols-[1fr_2fr_auto]">
                <Input value={m.title} onChange={(e) => updateMacro(m.id, { title: e.target.value })} />
                <Input value={m.body} onChange={(e) => updateMacro(m.id, { body: e.target.value })} />
                <Button variant="ghost" size="icon" aria-label="Excluir" onClick={() => { removeMacro(m.id); toast.message("Macro removida"); }}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      <SettingsSection title="Preferências visuais da Inbox" description="Aplicadas à lista de conversas.">
        <div className="grid gap-4 md:grid-cols-3">
          <Field label="Densidade">
            <Select value={svc.density} onValueChange={(v) => svc.setDensity(v as typeof svc.density)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="cozy">Confortável</SelectItem>
                <SelectItem value="compact">Compacta</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <ToggleRow label="Mostrar prévia da última mensagem" checked={svc.showPreview} onChange={svc.setShowPreview} />
          <ToggleRow label="Mostrar badges de SLA" checked={svc.showSlaBadges} onChange={svc.setShowSlaBadges} />
        </div>
      </SettingsSection>

      <div className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">
        Estas regras usam o estado atual do inbox. Auto-atribuicao de eventos externos, envio efetivo de mensagens automaticas e escalonamento cross-canal dependem das integracoes ativas no backend.
      </div>
    </div>
  );
}

/* ---------------- WhatsApp ---------------- */

function WhatsappSection() {
  const wa = useWhatsappStore();
  const backendMode = runtime.USE_REST_API;
  const [runtimeStatus, setRuntimeStatus] = useState<WhatsAppRuntimeStatus | null>(null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);

  useEffect(() => {
    if (!backendMode) return;
    let active = true;
    setRuntimeLoading(true);
    WhatsAppRuntimeApiClient.getStatus()
      .then((status) => { if (active) setRuntimeStatus(status); })
      .catch(() => { if (active) setRuntimeStatus(null); })
      .finally(() => { if (active) setRuntimeLoading(false); });
    return () => { active = false; };
  }, [backendMode]);

  const outboundConfigured = Boolean(runtimeStatus?.meta.outboundConfigured || runtimeStatus?.evolution.connection.connected);
  const activeChannel = runtimeStatus?.meta.outboundConfigured
    ? "Meta WhatsApp Cloud API"
    : runtimeStatus?.evolution.connection.connected
      ? "Evolution API"
      : "Sem canal configurado";
  const evolutionState = runtimeStatus?.evolution.connection.state;
  const evolutionStateLabel = evolutionState === "open"
    ? "Conectado"
    : evolutionState === "connecting"
      ? "Aguardando QR Code"
      : evolutionState === "close"
        ? "Desconectado"
        : "Desconhecido";
  const sofiaRouteLabel = runtimeStatus?.sofia.inboundCanReply
    ? "Rota ativa"
    : runtimeStatus
      ? "Rota pendente"
      : "Consultando";

  return (
    <SettingsSection title="WhatsApp" description="Conexão e operação do número.">
      {backendMode ? (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            <InfoTile label="Status" value={runtimeLoading ? "Consultando…" : outboundConfigured ? "Conectado" : "Desconectado"} />
            <InfoTile label="Canal ativo" value={activeChannel} />
            <InfoTile label="Evolution" value={runtimeLoading ? "Consultando…" : evolutionStateLabel} />
            <InfoTile label="Modo" value={wa.mode === "sofia" ? "Sofia" : wa.mode === "human" ? "Humano" : "Híbrido"} />
            <InfoTile label="Sofia" value={sofiaRouteLabel} />
          </div>
          <div className="flex flex-wrap gap-2 border-t border-border pt-4">
            <Button asChild>
              <Link to="/dashboard/whatsapp">{outboundConfigured ? "Gerenciar conexão" : "Conectar WhatsApp"}</Link>
            </Button>
          </div>
        </>
      ) : (
        <div className="rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          A conexão do WhatsApp está indisponível sem o backend. Ative o modo API para obter QR Code e estado reais do provedor.
        </div>
      )}
    </SettingsSection>
  );
}

/* ---------------- Segurança ---------------- */

function SegurancaSection() {
  const backendRequired = runtime.USE_REST_API;
  const [tfa, setTfa] = useState(false);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const sessions = backendRequired ? [] : [
    { id: "1", device: "Chrome · macOS", where: "São Paulo, BR", current: true },
    { id: "2", device: "iPhone Safari", where: "São Paulo, BR", current: false },
    { id: "3", device: "Chrome · Windows", where: "Belo Horizonte, BR", current: false },
  ];
  const logs = backendRequired ? [] : [
    { at: "Hoje 09:12", what: "Login bem-sucedido" },
    { at: "Ontem 18:40", what: "Permissões alteradas em Equipe" },
    { at: "Sex 14:22", what: "Tentativa de login falhou" },
  ];
  if (backendRequired) return <div className="space-y-5"><SecurityTotpCard /><PasskeysSection /><SessionsSection /><SecurityActivitySection /></div>;
  return (
    <SettingsSection title="Segurança" description="Senha, sessões ativas e autenticação.">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-4">
        <div>
          <p className="text-sm font-medium">Autenticação em duas etapas</p>
          <p className="text-xs text-muted-foreground">Adiciona um código extra no login.</p>
        </div>
        <Switch
          checked={tfa}
          disabled={backendRequired}
          onCheckedChange={(v) => {
            if (backendRequired) return toast.error("2FA requer contrato backend oficial.");
            setTfa(v); toast.success(v ? "2FA ativado" : "2FA desativado");
          }}
        />
      </div>

      <Button variant="outline" onClick={() => setPwdOpen(true)}><KeyRound className="h-4 w-4" /> Alterar senha</Button>

      <div className="rounded-md border border-border">
        <div className="flex items-center justify-between border-b border-border p-3">
          <p className="text-sm font-medium">Sessões ativas</p>
          <Button size="sm" variant="ghost" disabled={backendRequired} onClick={() => setLogoutOpen(true)}>Sair de outras sessões</Button>
        </div>
        <ul className="divide-y divide-border text-sm">
          {sessions.map((s) => (
            <li key={s.id} className="flex items-center justify-between p-3">
              <span>{s.device} · <span className="text-muted-foreground">{s.where}</span></span>
              {s.current ? <Badge variant="secondary">Atual</Badge> : null}
            </li>
          ))}
        </ul>
      </div>

      <div className="rounded-md border border-border">
        <p className="border-b border-border p-3 text-sm font-medium">Logs de acesso</p>
        <ul className="divide-y divide-border text-sm">
          {logs.map((l, i) => (
            <li key={i} className="flex items-center justify-between p-3">
              <span>{l.what}</span>
              <span className="text-muted-foreground">{l.at}</span>
            </li>
          ))}
        </ul>
      </div>

      <ChangePasswordDialog open={pwdOpen} onOpenChange={setPwdOpen} />
      <ConfirmDialog
        open={logoutOpen}
        onOpenChange={setLogoutOpen}
        title="Encerrar outras sessões?"
        description="Esta ação encerra todas as sessões exceto a atual."
        confirmLabel="Encerrar"
        onConfirm={() => { toast.success("Outras sessões encerradas"); setLogoutOpen(false); }}
      />
    </SettingsSection>
  );
}



/* ---------------- helpers ---------------- */

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  // O rótulo envolve o campo em vez de apontar para ele: sem htmlFor e sem id,
  // os dois nunca ficavam associados e um leitor de tela anunciava só "editar
  // texto". Envolver associa sem exigir id em cada uso.
  return (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function ToggleRow({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between rounded-md border border-border bg-secondary/30 p-3">
      <span className="text-sm">{label}</span>
      <Switch checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

function InfoTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border bg-secondary/40 p-3">
      <p className="text-xs uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 text-sm font-semibold">{value}</p>
    </div>
  );
}
