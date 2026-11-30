import { useRef, useState } from "react";
import { Send, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SofiaApiClient } from "@/services/sofia-api-client";
import { SofiaMascot } from "./SofiaMascot";

interface Msg {
  id: string;
  role: "user" | "sofia";
  text: string;
}

const DEFAULT_SUGGESTIONS = [
  "Resumir os leads de hoje",
  "Quais clientes estao em risco?",
  "Sugerir proxima acao no funil",
  "Gerar relatorio de vendas",
];

interface Props {
  open: boolean;
  onClose: () => void;
  contextTitle?: string;
  contextHint?: string;
  suggestions?: string[];
}

export function SofiaAssistantPanel({
  open,
  onClose,
  contextTitle = "DZ23",
  contextHint = "Estou aqui para ajudar voce a vender, atender e gerenciar melhor.",
  suggestions = DEFAULT_SUGGESTIONS,
}: Props) {
  const [messages, setMessages] = useState<Msg[]>([
    { id: "1", role: "sofia", text: "Ola, sou a Sofia. Estou pronta para agir com o contexto desta tela." },
  ]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const conversationId = useRef(`panel-${crypto.randomUUID()}`);

  if (!open) return null;

  const send = async (text: string) => {
    const cleanText = text.trim();
    if (!cleanText || sending) return;

    const userMsg: Msg = { id: crypto.randomUUID(), role: "user", text: cleanText };
    setMessages((current) => [...current, userMsg]);
    setInput("");
    setSending(true);

    try {
      const result = await SofiaApiClient.chat({
        type: "text",
        contactId: conversationId.current,
        contactName: contextTitle,
        text: `[${contextTitle}] ${cleanText}`,
        history: messages
          .filter((message) => message.id !== "1")
          .slice(-12)
          .map((message) => ({
            role: message.role === "sofia" ? "assistant" as const : "user" as const,
            content: message.text.slice(0, 2000),
          })),
      });
      const reply = firstReplyText(result);
      setMessages((current) => [
        ...current,
        { id: result.replies[0]?.messageId ?? crypto.randomUUID(), role: "sofia", text: reply },
      ]);
    } catch {
      setMessages((current) => [
        ...current,
        {
          id: crypto.randomUUID(),
          role: "sofia",
          text: "Nao consegui acessar o cerebro da Sofia agora. Tente novamente em instantes.",
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="pointer-events-auto fixed bottom-20 right-3 z-50 flex h-[min(580px,calc(100vh-6rem))] w-[min(400px,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl sm:right-4 md:bottom-24 md:right-6">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <SofiaMascot variant="icon" state={sending ? "talking" : "happy"} size="sm" animated />
          <div className="leading-tight">
            <p className="text-sm font-semibold text-foreground">Sofia</p>
            <p className="text-[11px] text-muted-foreground">Interagindo com {contextTitle} - online</p>
          </div>
        </div>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="Fechar painel da Sofia">
          <X className="h-4 w-4" />
        </Button>
      </div>

      <div className="border-b border-border bg-muted/40 px-4 py-3">
        <div className="flex items-center gap-3">
          <SofiaMascot variant="bust" state={sending ? "loading" : "thinking"} size="md" animated showLightbulb />
          <div>
            <p className="text-sm font-semibold text-foreground">Estou acompanhando {contextTitle}</p>
            <p className="mt-1 text-xs text-muted-foreground">{contextHint}</p>
          </div>
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
        {messages.map((message) => (
          <div
            key={message.id}
            className={message.role === "user" ? "flex justify-end" : "flex justify-start"}
          >
            <div
              className={
                message.role === "user"
                  ? "max-w-[80%] rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-sm text-primary-foreground"
                  : "max-w-[80%] rounded-2xl rounded-bl-sm bg-muted px-3 py-2 text-sm text-foreground"
              }
            >
              {message.text}
            </div>
          </div>
        ))}

        {sending && (
          <div className="flex items-start justify-start gap-2">
            <SofiaMascot variant="icon" state="talking" size="sm" animated className="mt-1 h-8 w-8 shrink-0" />
            <div className="max-w-[80%] rounded-2xl rounded-bl-sm bg-muted px-3 py-2 text-sm text-muted-foreground">
              Sofia esta pensando...
            </div>
          </div>
        )}

        <div className="pt-2">
          <p className="mb-2 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            <Sparkles className="h-3 w-3" /> Sugestoes
          </p>
          <div className="flex flex-wrap gap-1.5">
            {suggestions.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                onClick={() => void send(suggestion)}
                disabled={sending}
                className="rounded-full border border-border bg-background px-2.5 py-1 text-[11px] text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
              >
                {suggestion}
              </button>
            ))}
          </div>
        </div>
      </div>

      <form
        className="flex items-center gap-2 border-t border-border p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void send(input);
        }}
      >
        <Input
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Pergunte algo a Sofia..."
          aria-label="Mensagem para a Sofia"
          disabled={sending}
        />
        <Button type="submit" size="icon" aria-label="Enviar" disabled={sending}>
          <Send className="h-4 w-4" />
        </Button>
      </form>
    </div>
  );
}

function firstReplyText(result: Awaited<ReturnType<typeof SofiaApiClient.chat>>): string {
  if (result.replies[0]?.text) return result.replies[0].text;
  if (result.handoffQueued) {
    return "Encaminhei isso para a fila humana e mantive o contexto registrado.";
  }
  if (result.duplicateMessages) {
    return "Essa mensagem ja foi processada. Mantive a conversa sem duplicar a acao.";
  }
  if (result.reasonCode) {
    return `Recebi sua mensagem, mas o fluxo terminou com status ${result.reasonCode}.`;
  }
  return "Recebi sua mensagem, mas nao consegui gerar uma resposta agora.";
}
