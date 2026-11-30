import { ArrowRight, LockKeyhole } from "lucide-react";
import { Link } from "react-router";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

interface DependencyNoticeProps {
  title: string;
  description: string;
  actionLabel: string;
  actionTo: string;
}

export function DependencyNotice({ title, description, actionLabel, actionTo }: DependencyNoticeProps) {
  return (
    <Alert className="border-amber-300 bg-amber-50 text-amber-950">
      <LockKeyhole className="h-4 w-4" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <span>{description}</span>
        <Button asChild size="sm" variant="outline" className="shrink-0">
          <Link to={actionTo}>{actionLabel}<ArrowRight className="ml-2 h-4 w-4" /></Link>
        </Button>
      </AlertDescription>
    </Alert>
  );
}

