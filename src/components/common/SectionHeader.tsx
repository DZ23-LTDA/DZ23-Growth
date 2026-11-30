import type { ReactNode } from "react";

interface SectionHeaderProps {
  eyebrow: string;
  title: string;
  description: string;
  action?: ReactNode;
  headingLevel?: 1 | 2;
}

export function SectionHeader({
  eyebrow,
  title,
  description,
  action,
  headingLevel = 1,
}: SectionHeaderProps) {
  const Heading = headingLevel === 1 ? "h1" : "h2";

  return (
    <header className="flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
      <div className="max-w-3xl space-y-2">
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-primary">{eyebrow}</p>
        <Heading className="text-3xl font-semibold tracking-normal text-foreground md:text-4xl">
          {title}
        </Heading>
        <p className="text-sm leading-6 text-muted-foreground md:text-base">{description}</p>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </header>
  );
}
