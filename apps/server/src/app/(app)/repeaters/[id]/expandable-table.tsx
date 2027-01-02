"use client";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Table, TBody, THead } from "@/components/ui/table";

/** A table that starts with its first `limit` rows; a button shows the rest, or folds them again. */
export function ExpandableTable({
  head,
  rows,
  limit,
  className,
}: {
  head: ReactNode;
  /** One keyed row each. */
  rows: ReactNode[];
  limit: number;
  className?: string;
}) {
  const [all, setAll] = useState(false);
  const more = rows.length - limit;
  return (
    <>
      <Table {...(className ? { className } : {})}>
        <THead>{head}</THead>
        <TBody>{all ? rows : rows.slice(0, limit)}</TBody>
      </Table>
      {more > 0 ? (
        <div className="flex justify-center border-t border-border-soft pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={all}
            onClick={() => setAll((v) => !v)}
          >
            {all ? "Show fewer" : `Show ${more} more`}
          </Button>
        </div>
      ) : null}
    </>
  );
}
