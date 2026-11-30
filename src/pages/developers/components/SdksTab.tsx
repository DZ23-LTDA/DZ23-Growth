import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SDK_EXAMPLES } from "@/services/developer.service";
import { CopyButton } from "../_shared";

function Block({ title, code }: { title: string; code: string }) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <div className="text-xs font-medium text-muted-foreground">{title}</div>
        <CopyButton value={code} label="Copiar" />
      </div>
      <pre className="overflow-auto rounded-md border bg-muted/40 p-2 text-xs"><code>{code}</code></pre>
    </div>
  );
}

export function SdksTab() {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {SDK_EXAMPLES.map((s) => (
        <Card key={s.language}>
          <CardHeader><CardTitle className="text-base">{s.label}</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <Block title="Autenticação" code={s.auth} />
            <Block title="Mensagem para a Sofia" code={s.request} />
            <Block title="Verificação de webhook" code={s.webhookVerification} />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
