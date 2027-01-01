import type { ReactNode } from "react";
import { Alert } from "@/components/ui/alert";
import { problemText, type Problem } from "@/lib/device-setup";

export function ProblemAlert({
  problem,
  variant = "destructive",
  children,
}: {
  problem: Problem;
  variant?: "destructive" | "warning";
  children?: ReactNode;
}) {
  const { title, text } = problemText(problem);
  return (
    <Alert variant={variant} className="grid gap-3 [overflow-wrap:anywhere]">
      <p>
        <strong className="block">{title}</strong>
        {text}
      </p>
      {children}
    </Alert>
  );
}
