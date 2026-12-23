import Link from "next/link";
import { Problem } from "@/components/problem";
import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <Problem title="Not found">
      <p className="text-sm text-foreground-2">
        It was removed, the address is wrong, or it is not shared with you.
      </p>
      <Button asChild>
        <Link href="/">All repeaters</Link>
      </Button>
    </Problem>
  );
}
