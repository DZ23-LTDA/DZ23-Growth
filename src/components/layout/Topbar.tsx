import { Building2, ChevronDown, LogOut, Settings, User } from "lucide-react";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { CompanySwitcher } from "@/components/layout/CompanySwitcher";
import { NewRecordButton } from "@/components/layout/NewRecordButton";
import { NotificationsBell } from "@/components/layout/NotificationsBell";
import { TopbarSearch } from "@/components/layout/TopbarSearch";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { APP_ROUTES } from "@/config/routes";
import { useAuth } from "@/hooks/useAuth";
import { posService } from "@/services/pos.service";
import { useProfileStore } from "@/stores/profileStore";

/**
 * Cabeçalho do app de empresa (F1-B4): empresa → busca → "Novo" → notificações → usuário.
 *
 * O seletor de empresa (`CompanySwitcher`, F1-E2), a busca (`TopbarSearch`, F1-G2) e o "Novo"
 * (`NewRecordButton`, F1-G3) ficam em arquivos próprios: cada tarefa troca o seu bloco sem
 * conflitar com as outras neste arquivo.
 */
export function Topbar() {
  return (
    <header className="sticky top-0 z-20 border-b border-border bg-background/90 backdrop-blur-xl">
      <div className="flex min-h-16 min-w-0 items-center gap-2 px-3 sm:gap-3 md:px-6">
        <CompanySwitcher />
        <div className="min-w-0 flex-1">
          <TopbarSearch />
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          <NewRecordButton />
          <NotificationsBell />
          <UserMenu />
        </div>
      </div>
    </header>
  );
}

/* ---------------- User menu ---------------- */

function UserMenu() {
  const profile = useProfileStore();
  const { signOut, user } = useAuth();
  const navigate = useNavigate();
  async function handleSignOut() {
    // F5-D7 (junção da onda 8, ADR-0008 §2.7): o "Sair" apaga o catálogo e o turno do PDV neste aparelho (a fila com venda não
    // aceita fica) e avisa quantas vendas ainda não foram enviadas. Se a limpeza falhar, a pessoa sai do mesmo jeito.
    const pdv = await posService.offline.logout().catch(() => null);
    await signOut();
    toast.success("Sessão encerrada");
    if (pdv?.warning) toast.warning(pdv.warning);
    navigate("/auth/login", { replace: true });
  }
  // F02-FIX4 item 3: sem nome da pessoa, rótulo neutro — nunca um perfil fictício.
  const displayName = user?.name?.trim() || profile.name.trim();
  const displayEmail = user?.email?.trim() || profile.email.trim();
  const triggerLabel = displayName ? `Conta de ${displayName}` : "Sua conta";
  const shortName = displayName ? displayName.split(" ")[0] : "Sua conta";
  const initial = displayName ? displayName.slice(0, 1).toUpperCase() : undefined;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          className="h-10 shrink-0 gap-2 pl-1.5 pr-3"
          data-testid="user-menu-trigger"
          aria-label={triggerLabel}
        >
          {/* A inicial é desenhada por CSS (`content`), não por texto: o nome do botão é "Conta de …"
              e o texto visível precisa estar contido nele (WCAG 2.5.3). */}
          <span
            aria-hidden="true"
            data-initial={profile.avatarDataUrl ? undefined : initial}
            className="flex h-7 w-7 items-center justify-center overflow-hidden rounded-full bg-primary text-xs font-semibold text-primary-foreground before:content-[attr(data-initial)]"
          >
            {profile.avatarDataUrl ? (
              <img src={profile.avatarDataUrl} alt="" className="h-full w-full object-cover" />
            ) : initial ? null : (
              <User className="h-4 w-4" />
            )}
          </span>
          <span className="hidden text-sm font-medium md:inline">{shortName}</span>
          <ChevronDown className="h-3.5 w-3.5 opacity-60" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60 max-w-[calc(100vw-2rem)]">
        <DropdownMenuLabel className="space-y-0.5">
          <p className="text-sm">{displayName || "Sua conta"}</p>
          {displayEmail ? <p className="text-xs font-normal text-muted-foreground">{displayEmail}</p> : null}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate(APP_ROUTES.accountSettings)}>
          <User className="h-4 w-4" /> Minha conta
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate(APP_ROUTES.companySettings)}>
          <Building2 className="h-4 w-4" /> Dados da empresa
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate(APP_ROUTES.settings)}>
          <Settings className="h-4 w-4" /> Configurações
        </DropdownMenuItem>
        {/* F1-E2: trocar de empresa é só pelo seletor do cabeçalho (sessão no servidor, sem resíduo). */}
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="logout" onClick={handleSignOut}>
          <LogOut className="h-4 w-4" /> Sair
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
