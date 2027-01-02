import type { HeldReturn } from "./returns-api";

/** R27 — devolução guardada: o que o DZ23 já fez e o que falta, como o servidor escreveu. */
export function HeldReturnSteps({ held }: { held: HeldReturn }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Steps title="Já feito" lines={held.done} />
      {held.missing.length > 0 ? <Steps title="Falta" lines={held.missing} /> : null}
    </div>
  );
}

function Steps({ title, lines }: { title: string; lines: readonly string[] }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="font-medium">{title}</p>
      <ul aria-label={title} className="list-disc space-y-1 break-words pl-5">{lines.map((line) => <li key={line}>{line}</li>)}</ul>
    </div>
  );
}
