import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { API_BASE_URL, ENDPOINT_DOCS } from "@/services/developer.service";
import { CopyButton, JsonViewer } from "../_shared";

export function DocsTab() {
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader><CardTitle>Introdução</CardTitle></CardHeader>
        <CardContent className="space-y-2 text-sm text-muted-foreground">
          <p><b>Base URL:</b> <code>{API_BASE_URL}</code></p>
          <p><b>Autenticação:</b> <code>Authorization: Bearer dz23_live_...</code></p>
          <p><b>Tipos de chave:</b> Teste (<code>dz23_test_*</code>) e Dados reais (<code>dz23_live_*</code>).</p>
          <p><b>Rate limit:</b> até 120 requisições por janela configurada pela plataforma.</p>
          <p><b>Escopo:</b> a chave só acessa o canal público vinculado à mesma empresa. Tentativas entre empresas são negadas e auditadas.</p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Endpoints</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          {ENDPOINT_DOCS.map((e, i) => (
            <div key={`${e.method}-${e.path}-${i}`} className="rounded-md border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Badge variant="outline" className="font-mono">{e.method}</Badge>
                  <code className="text-sm">{e.path}</code>
                </div>
                <div className="flex gap-1">
                  <CopyButton value={`curl -X ${e.method} ${API_BASE_URL}${e.path} -H "Authorization: Bearer \${DZ23_API_KEY}" -H "Content-Type: application/json"`} label="cURL" />
                </div>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{e.description} · permissões: {e.permissions.join(", ")}</p>
              {e.requestExample !== undefined && <div className="mt-2"><JsonViewer value={e.requestExample} /></div>}
              {e.responseExample !== undefined && <div className="mt-2"><JsonViewer value={e.responseExample} /></div>}
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
