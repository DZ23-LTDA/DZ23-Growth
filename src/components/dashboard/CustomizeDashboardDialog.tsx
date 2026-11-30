import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import {
  DASHBOARD_WIDGETS,
  useDashboardPrefsStore,
} from "@/stores/dashboardPrefsStore";

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}

export function CustomizeDashboardDialog({ open, onOpenChange }: Props) {
  const enabled = useDashboardPrefsStore((s) => s.enabled);
  const toggle = useDashboardPrefsStore((s) => s.toggle);
  const reset = useDashboardPrefsStore((s) => s.reset);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Personalizar dashboard</DialogTitle>
          <DialogDescription>
            Ative ou desative widgets neste dispositivo. A sincronização entre dispositivos ainda não está disponível.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[60vh] space-y-2 overflow-y-auto pr-1">
          {DASHBOARD_WIDGETS.map((w) => {
            const isOn = enabled.includes(w.id);
            return (
              <div
                key={w.id}
                className="flex items-start justify-between gap-4 rounded-lg border border-border bg-card p-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">{w.label}</p>
                  <p className="text-xs text-muted-foreground">{w.description}</p>
                </div>
                <Switch
                  checked={isOn}
                  onCheckedChange={() => toggle(w.id)}
                  aria-label={`${isOn ? "Desativar" : "Ativar"} ${w.label}`}
                />
              </div>
            );
          })}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={() => reset()}>
            Restaurar padrão
          </Button>
          <Button onClick={() => onOpenChange(false)}>Concluir</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
