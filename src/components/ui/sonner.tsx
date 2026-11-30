import { Toaster as Sonner } from "sonner";

type ToasterProps = React.ComponentProps<typeof Sonner>;

const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      className="toaster group max-w-[calc(100vw-2rem)]"
      // sonner's richColors palette lands at 4.25:1 (success) and 4.34:1 (error)
      // against its own tinted surfaces, just under the 4.5:1 the text needs.
      // Darkening only the text keeps the colour language and clears AA.
      style={{
        "--success-text": "#046c2e",
        "--error-text": "#b40000",
        "--warning-text": "#7a4a00",
        "--info-text": "#0b4a8f",
      } as React.CSSProperties}
      toastOptions={{
        classNames: {
          toast:
            "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
          description: "group-[.toast]:text-muted-foreground",
          actionButton: "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton: "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
