import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export function OverviewTab() {
  return (
    <Card>
      <CardHeader><CardTitle>Bem-vindo à plataforma de desenvolvedores</CardTitle></CardHeader>
      <CardContent className="space-y-3 text-sm text-muted-foreground">
        <p>Esta área permite que outros sistemas integrem com o DZ23 via API REST e webhooks.</p>
        <ul className="list-inside list-disc space-y-1">
          <li>Crie API keys com escopo de permissões em <b>Sandbox</b> ou <b>Produção</b>.</li>
          <li>Configure webhooks para receber eventos em tempo real.</li>
          <li>Dispare eventos de teste assinados para webhooks inscritos.</li>
          <li>Teste o endpoint público real da Sofia sem salvar a chave no navegador.</li>
          <li>Consulte entregas e a documentação somente das capacidades já publicadas.</li>
        </ul>
      </CardContent>
    </Card>
  );
}
