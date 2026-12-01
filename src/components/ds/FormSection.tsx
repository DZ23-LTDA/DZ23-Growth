import { useId, type ReactNode } from "react";

export interface FormSectionProps {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}

/** Bloco de formulário (F1-B2): região nomeada pelo `<h2>`, para leitor de tela navegar por seção. */
export function FormSection({ title, description, children }: FormSectionProps) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <section
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      className="space-y-4 rounded-lg border border-border bg-background p-4 sm:p-6"
    >
      <div className="space-y-1">
        <h2 id={titleId} className="text-lg font-semibold text-foreground">
          {title}
        </h2>
        {description ? (
          <p id={descriptionId} className="text-sm text-muted-foreground">
            {description}
          </p>
        ) : null}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}
