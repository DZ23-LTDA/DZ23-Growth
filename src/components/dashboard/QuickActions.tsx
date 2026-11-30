import { useNavigate } from "react-router";
import {
  Bot,
  Calendar,
  Inbox,
  ListChecks,
  MessageSquarePlus,
  Target,
  UserPlus,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

interface Props {
  onNewContact: () => void;
  onNewTask: () => void;
  onNewOpportunity: () => void;
}

export function QuickActions({ onNewContact, onNewTask, onNewOpportunity }: Props) {
  const navigate = useNavigate();

  const actions = [
    { label: "Novo lead", icon: Target, onClick: onNewOpportunity },
    { label: "Novo contato", icon: UserPlus, onClick: onNewContact },
    { label: "Nova tarefa", icon: ListChecks, onClick: onNewTask },
    { label: "Nova oportunidade", icon: MessageSquarePlus, onClick: onNewOpportunity },
    { label: "Abrir Sofia", icon: Bot, onClick: () => navigate("/dashboard/sofia") },
    { label: "Abrir mensagens", icon: Inbox, onClick: () => navigate("/dashboard/mensagens") },
    { label: "Abrir agenda", icon: Calendar, onClick: () => navigate("/dashboard/agenda") },
  ];

  return (
    <Card className="sofia-surface rounded-lg">
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Atalhos rápidos</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
          {actions.map(({ label, icon: Icon, onClick }) => (
            <Button
              key={label}
              variant="outline"
              className="h-auto flex-col gap-2 py-3"
              onClick={onClick}
            >
              <Icon className="h-4 w-4" />
              <span className="text-xs font-medium">{label}</span>
            </Button>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
