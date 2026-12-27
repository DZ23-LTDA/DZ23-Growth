import { FormEvent, useEffect, useRef, useState } from "react";
import { ArrowRight, MessageCircle, Send, X } from "lucide-react";
import { buildWhatsappLink } from "@/config/company";
import { SofiaMascot } from "@/components/sofia/SofiaMascot";
import { apiRequest } from "@/lib/api";

type Topic = "planos" | "recursos" | "implantacao" | "negocio";

const TOPICS: Array<{ id: Topic; label: string; answer: string }> = [
  { id: "planos", label: "Planos e preços", answer: "Você pode testar por 14 dias grátis sem cartão; depois vale o preço do plano e do ciclo escolhidos, que está na tabela de preços. Todos os planos têm todas as funções; muda a quantidade de usuários, empresas, números de WhatsApp, notas fiscais e mensagens da Sofia. Posso levar você aos preços." },
  { id: "recursos", label: "O que o DZ23 faz?", answer: "O DZ23 reúne CRM, atendimento, vendas, PDV, financeiro, agenda, documentos e automações em uma única operação. O WhatsApp oficial vem em breve." },
  { id: "implantacao", label: "É fácil começar?", answer: "Sim. A configuração é guiada dentro do painel. Você liga os módulos de que precisa e conecta as integrações conforme a necessidade da empresa." },
  { id: "negocio", label: "Serve para meu negócio?", answer: "O DZ23 é um ERP para empresas de serviços e comércio. Você liga os módulos de que precisa; o plano define os limites de usuários, empresas e uso da Sofia." },
];

export function SofiaSalesAssistant() {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Topic | null>(null);
  const [question, setQuestion] = useState("");
  const [conversation, setConversation] = useState<Array<{ role: "user" | "assistant"; content: string }>>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const topic = TOPICS.find((item) => item.id === selected);

  async function submitQuestion(event: FormEvent) {
    event.preventDefault();
    const message = question.trim();
    if (message.length < 2 || sending) return;
    setSending(true);
    setError(null);
    try {
      const response = await apiRequest<{ data: { answer: string } }>("/api/public/marketing/sofia", {
        method: "POST",
        body: { message, history: conversation.slice(-6) },
        skipAuth: true,
        retry: false,
        skipGlobalErrorHandler: true,
      });
      setConversation((current) => [...current, { role: "user", content: message }, { role: "assistant", content: response.data.answer }]);
      setQuestion("");
      setSelected(null);
    } catch {
      setError("Não consegui responder agora. Você pode tentar novamente ou continuar no WhatsApp oficial.");
    } finally {
      setSending(false);
    }
  }

  useEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open]);

  const whatsappMessage = topic
    ? `Olá, vim pelo site do DZ23. A Sofia me orientou sobre “${topic.label}” e quero continuar o atendimento.`
    : "Olá, vim pelo site do DZ23 e quero ajuda para escolher a melhor solução para minha empresa.";

  return (
    <div className="fixed bottom-4 right-4 z-50 sm:bottom-6 sm:right-6">
      {open ? (
        <div
          ref={panelRef}
          id="sofia-sales-panel"
          role="dialog"
          aria-label="Atendimento comercial da Sofia"
          tabIndex={-1}
          className="mb-3 flex max-h-[min(620px,calc(100vh-6rem))] w-[min(390px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-black/10 bg-white shadow-2xl"
        >
          <header className="flex items-center justify-between bg-dz23-blue px-4 py-3 text-white">
            <div className="flex items-center gap-3">
              <span className="rounded-full bg-white p-1"><SofiaMascot variant="icon" state="happy" size="sm" animated /></span>
              <div><p className="text-sm font-semibold">Sofia</p><p className="text-xs text-white/80">Orientação comercial DZ23</p></div>
            </div>
            <button type="button" onClick={() => setOpen(false)} aria-label="Fechar atendimento da Sofia" className="rounded-full p-2 hover:bg-white/10"><X className="h-4 w-4" /></button>
          </header>

          <div className="overflow-y-auto p-4">
            <div className="rounded-2xl rounded-tl-sm bg-[#f1f6ff] p-3 text-sm leading-6 text-bolten-ink/80">
              Olá! Sou a Sofia. Posso explicar o DZ23 e ajudar você a escolher o melhor caminho para sua empresa.
            </div>
            <p className="mb-2 mt-4 text-xs font-semibold uppercase tracking-wide text-bolten-ink/50">Sobre o que quer saber?</p>
            <div className="grid gap-2">
              {TOPICS.map((item) => (
                <button key={item.id} type="button" onClick={() => setSelected(item.id)} aria-pressed={selected === item.id} className="rounded-xl border border-black/10 px-3 py-2 text-left text-sm font-medium transition hover:border-dz23-blue/40 hover:bg-[#f7faff] aria-pressed:border-dz23-blue aria-pressed:bg-[#f1f6ff]">
                  {item.label}
                </button>
              ))}
            </div>
            {topic ? <div aria-live="polite" className="mt-4 rounded-2xl rounded-tl-sm bg-[#f1f6ff] p-3 text-sm leading-6 text-bolten-ink/80">{topic.answer}</div> : null}
            {conversation.map((message, index) => (
              <div key={`${message.role}-${index}`} className={`mt-3 rounded-2xl p-3 text-sm leading-6 ${message.role === "user" ? "ml-8 rounded-tr-sm bg-dz23-blue text-white" : "mr-8 rounded-tl-sm bg-[#f1f6ff] text-bolten-ink/80"}`}>
                {message.content}
              </div>
            ))}
            <form onSubmit={submitQuestion} className="mt-4 flex gap-2">
              <label htmlFor="sofia-sales-question" className="sr-only">Digite sua dúvida para a Sofia</label>
              <input id="sofia-sales-question" value={question} onChange={(event) => setQuestion(event.target.value)} maxLength={600} placeholder="Digite sua dúvida..." className="min-h-11 min-w-0 flex-1 rounded-xl border border-black/10 px-3 text-sm outline-none focus:border-dz23-blue" />
              <button type="submit" disabled={sending || question.trim().length < 2} aria-label="Enviar dúvida para a Sofia" className="min-h-11 rounded-xl bg-dz23-blue px-3 text-white disabled:opacity-50"><Send className="h-4 w-4" /></button>
            </form>
            {sending ? <p className="mt-2 text-xs text-bolten-ink/60" role="status">Sofia está respondendo...</p> : null}
            {error ? <p className="mt-2 text-xs text-red-700" role="alert">{error}</p> : null}
          </div>

          <div className="border-t border-black/5 p-3">
            <a href={buildWhatsappLink(whatsappMessage)} target="_blank" rel="noopener noreferrer" className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-bolten-green px-4 py-2.5 text-sm font-semibold text-white hover:brightness-95">
              Continuar no WhatsApp <Send className="h-4 w-4" />
            </a>
            <p className="mt-2 text-center text-[11px] text-bolten-ink/50">Atendimento oficial: +55 61 98100-3000</p>
          </div>
        </div>
      ) : null}

      <button type="button" onClick={() => setOpen((current) => !current)} aria-expanded={open} aria-controls="sofia-sales-panel" aria-label={open ? "Fechar atendimento da Sofia" : "Fale com a Sofia"} className="ml-auto flex min-h-14 items-center gap-2 rounded-full bg-dz23-blue px-4 py-3 font-semibold text-white shadow-xl transition hover:-translate-y-0.5 hover:bg-dz23-blue-deep">
        <MessageCircle className="h-5 w-5" /><span>{open ? "Fechar atendimento da Sofia" : "Fale com a Sofia"}</span><ArrowRight className="h-4 w-4" />
      </button>
    </div>
  );
}
