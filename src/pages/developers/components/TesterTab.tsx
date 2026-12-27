import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useApiTester } from "@/services/hooks/useDeveloper";
import type { DeveloperEnvironment, HttpMethod } from "@/types/developer";
import { CopyButton, JsonViewer, Labeled } from "../_shared";
import { ENVIRONMENT_NAME } from "../_shared-constants";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

export function TesterTab() {
  const tester = useApiTester();
  const [environment, setEnvironment] = useState<DeveloperEnvironment>("sandbox");
  const [method] = useState<HttpMethod>("POST");
  const [endpoint] = useState("/api/sofia/message");
  const [apiKey, setApiKey] = useState("");
  const [body, setBody] = useState(`{\n  "channelKey": "seu-canal-publico",\n  "contactId": "teste-console",\n  "type": "text",\n  "text": "Olá, Sofia!"\n}`);
  const [result, setResult] = useState<Awaited<ReturnType<typeof tester.mutateAsync>> | null>(null);

  async function send() {
    if (!apiKey.trim()) return toast.error("Informe a chave de integração");
    try { JSON.parse(body || "{}"); }
    catch { return toast.error("O corpo do pedido não é um JSON válido"); }
    const parsedHeaders = { Authorization: `Bearer ${apiKey.trim()}`, "Content-Type": "application/json" };
    try {
      const r = await tester.mutateAsync({ method, endpoint, headers: parsedHeaders, body, environment });
      setResult(r);
      if (r.status >= 400) toast.error(`A API respondeu ${r.status}`);
      else toast.success(`${r.status} em ${r.durationMs}ms`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível testar o endpoint");
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>Testador de endpoints</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <Alert><AlertTitle>Chave protegida</AlertTitle><AlertDescription>A chave fica apenas na memória desta aba, não é salva e é substituída por <code>$DZ23_API_KEY</code> no cURL exibido.</AlertDescription></Alert>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-[120px_120px_1fr_auto]">
          <Select value={environment} onValueChange={(v: DeveloperEnvironment) => setEnvironment(v)}>
            <SelectTrigger aria-label="Tipo de chave"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="sandbox">{ENVIRONMENT_NAME.sandbox}</SelectItem>
              <SelectItem value="production">{ENVIRONMENT_NAME.production}</SelectItem>
            </SelectContent>
          </Select>
          <Input value={method} readOnly aria-label="Método HTTP" />
          <Input value={endpoint} readOnly aria-label="Endpoint permitido" />
          <Button disabled={tester.isPending} onClick={send}>{tester.isPending ? "Enviando..." : "Enviar"}</Button>
        </div>
        <Labeled label="Chave de integração">{(field) => <Input {...field} type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="dz23_test_... ou dz23_live_..." />}</Labeled>
        {method !== "GET" && method !== "DELETE" && (
          <Labeled label="Corpo do pedido (JSON)">{(field) => <Textarea {...field} rows={8} value={body} onChange={(e) => setBody(e.target.value)} />}</Labeled>
        )}
        {result && (
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-sm">
              <Badge variant={result.status >= 400 ? "destructive" : "default"}>{result.status}</Badge>
              <span className="text-muted-foreground">{result.durationMs}ms</span>
              <CopyButton value={result.curl} label="Copiar cURL" />
            </div>
            <JsonViewer value={result.body} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
