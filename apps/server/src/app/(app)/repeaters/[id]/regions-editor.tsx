"use client";
import {
  flattenRegions,
  parseRegions,
  REGION_ROOT,
  RegionTextError,
  canonicalRegions,
} from "@atalaya/driver-core";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

interface Row {
  id: number;
  name: string;
  depth: number;
  floods: boolean;
}

interface Outline {
  rootFloods: boolean;
  /** A row's id, or 0 for the root. */
  home: number;
  rows: Row[];
}

let nextId = 1;

function outlineOf(text: string): Outline {
  try {
    const tree = parseRegions(text);
    const rows = flattenRegions(tree).map((r) => ({
      id: nextId++,
      name: r.name,
      depth: r.depth,
      floods: r.floods,
    }));
    return { rootFloods: tree.floods, home: rows.find((r) => r.name === tree.home)?.id ?? 0, rows };
  } catch {
    return { rootFloods: true, home: 0, rows: [] };
  }
}

/** The outline as region text: what the repeater prints, in the order shown here. */
function textOf(o: Outline): string {
  const line = (name: string, depth: number, home: boolean, floods: boolean) =>
    `${" ".repeat(depth)}${name}${home ? "^" : ""}${floods ? " F" : ""}`;
  return [
    line(REGION_ROOT, 0, o.home === 0, o.rootFloods),
    ...o.rows.map((r) => line(r.name.trim(), r.depth, o.home === r.id, r.floods)),
  ].join("\n");
}

/** The rows of a region's branch: it, and the rows after it that are deeper. */
function branch(rows: Row[], i: number): number {
  let end = i + 1;
  while (end < rows.length && rows[end]!.depth > rows[i]!.depth) end++;
  return end;
}

/** Whether region text is the same tree as `base`, however it is ordered. */
export function sameRegions(text: string, base: string | undefined): boolean {
  try {
    return canonicalRegions(text) === base;
  } catch {
    return false;
  }
}

/**
 * Region scopes as an outline: each region indented under its parent, as the repeater's `region`
 * command prints them. Emits region text; the server checks it and keeps it in canonical order.
 */
export function RegionsEditor({
  value,
  onChange,
  maxRegions,
  maxName,
  invalid,
}: {
  value: string;
  onChange: (text: string) => void;
  maxRegions: number;
  maxName: number;
  invalid?: boolean;
}) {
  const [outline, setOutline] = useState(() => outlineOf(value));
  // The row just added: its name field takes the focus.
  const [added, setAdded] = useState<number | null>(null);
  const homeName = useId();
  const problemId = useId();
  const update = (next: Outline) => {
    setOutline(next);
    onChange(textOf(next));
  };
  const setRows = (rows: Row[]) => update({ ...outline, rows });
  const patch = (id: number, p: Partial<Row>) =>
    setRows(outline.rows.map((r) => (r.id === id ? { ...r, ...p } : r)));

  const shift = (i: number, by: 1 | -1) => {
    const end = branch(outline.rows, i);
    setRows(outline.rows.map((r, j) => (j >= i && j < end ? { ...r, depth: r.depth + by } : r)));
  };
  const add = (after?: number) => {
    const rows = [...outline.rows];
    const row = { id: nextId++, name: "", depth: 1, floods: true };
    if (after === undefined) rows.push(row);
    else {
      row.depth = rows[after]!.depth + 1;
      rows.splice(branch(rows, after), 0, row);
    }
    setRows(rows);
    setAdded(row.id);
  };
  const remove = (i: number) => {
    const end = branch(outline.rows, i);
    const gone = outline.rows.slice(i, end);
    const home = gone.some((r) => r.id === outline.home) ? 0 : outline.home;
    update({ ...outline, home, rows: outline.rows.filter((_, j) => j < i || j >= end) });
  };

  let problem: string | null = null;
  const names = outline.rows.map((r) => r.name.trim());
  if (names.some((n) => !n)) problem = "Give every region a name.";
  else
    try {
      parseRegions(textOf(outline), { maxRegions, maxName });
    } catch (err) {
      if (!(err instanceof RegionTextError)) throw err;
      problem = err.message.replace(/^Line \d+: /, "");
    }

  return (
    <div className="grid gap-2">
      <div
        role="list"
        aria-label="Region scopes"
        aria-describedby={problem ? problemId : undefined}
        data-invalid={invalid || !!problem || undefined}
        className="@container overflow-hidden rounded-xl border border-border"
      >
        <RowLayout role="listitem" className="bg-muted">
          <span className="flex-1 font-mono text-sm font-semibold" title="Floods with no region scope">
            * <span className="font-sans text-xs font-normal text-muted-foreground">no scope</span>
          </span>
          <FloodSwitch
            on={outline.rootFloods}
            label="Allow floods with no scope"
            onChange={(on) => update({ ...outline, rootFloods: on })}
          />
          <HomeChoice
            name={homeName}
            on={outline.home === 0}
            label="No home region"
            pick={() => update({ ...outline, home: 0 })}
          />
          <span className="hidden @2xl:block" />
        </RowLayout>
        {outline.rows.map((r, i) => {
          const prev = outline.rows[i - 1];
          const canIndent = !!prev && prev.depth >= r.depth;
          const label = r.name.trim() || "new region";
          // What the indentation says: the nearest region above it that is one level out.
          const parent = outline.rows.slice(0, i).findLast((x) => x.depth < r.depth);
          const where = parent ? `level ${r.depth}, inside ${parent.name.trim() || "new region"}` : "level 1";
          return (
            <RowLayout key={r.id} role="listitem">
              {/* Indented by level, but never so far that the arrows and a short name do not fit. */}
              <div
                className="flex w-full min-w-0 items-center gap-1 pl-[min(var(--depth)*0.75rem,100%-12rem)] @2xl:pl-[min(var(--depth)*1.25rem,100%-12rem)]"
                style={{ "--depth": r.depth } as React.CSSProperties}
              >
                <IconButton
                  label={`Move ${label} out a level`}
                  disabled={r.depth <= 1}
                  onClick={() => shift(i, -1)}
                >
                  ←
                </IconButton>
                <IconButton
                  label={`Move ${label} under the region above`}
                  disabled={!canIndent}
                  onClick={() => shift(i, 1)}
                >
                  →
                </IconButton>
                <Input
                  aria-label={`Region name, ${where}`}
                  autoFocus={r.id === added}
                  value={r.name}
                  maxLength={maxName + 1}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="name"
                  onChange={(e) => patch(r.id, { name: e.target.value.replace(/\s/g, "") })}
                  className="h-8 min-w-24 font-mono text-sm"
                />
              </div>
              <FloodSwitch
                on={r.floods}
                label={`Allow floods in ${label}`}
                onChange={(on) => patch(r.id, { floods: on })}
              />
              <HomeChoice
                name={homeName}
                on={outline.home === r.id}
                label={`Make ${label} home`}
                pick={() => update({ ...outline, home: r.id })}
              />
              <div className="ml-auto flex justify-end gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="@max-2xl:px-2"
                  onClick={() => add(i)}
                  aria-label={`Add inside ${label}`}
                >
                  Add inside
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="@max-2xl:px-2"
                  onClick={() => remove(i)}
                  aria-label={`Remove ${label}${branch(outline.rows, i) - i > 1 ? " and the regions inside it" : ""}`}
                >
                  Remove
                </Button>
              </div>
            </RowLayout>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => add()}
          disabled={outline.rows.length >= maxRegions}
        >
          Add region
        </Button>
        <span className="text-xs text-muted-foreground">
          {outline.rows.length} of {maxRegions} · F allows floods · home marks this repeater&apos;s own region
        </span>
      </div>
      {problem ? (
        <p id={problemId} role="alert" className="text-xs text-destructive-fg">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

/** One line where there is room; on a phone, the name on a line of its own and the controls under it. */
function RowLayout({ className, children, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...rest}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-soft py-1.5 pl-3 pr-2 last:border-b-0 @2xl:grid @2xl:grid-cols-[minmax(0,1fr)_auto_auto_auto]",
        className,
      )}
    >
      {children}
    </div>
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-7 shrink-0 place-items-center rounded-md text-foreground-2 hover:bg-muted disabled:opacity-30"
    >
      {children}
    </button>
  );
}

function FloodSwitch({
  on,
  label,
  onChange,
}: {
  on: boolean;
  label: string;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={label}
      onClick={() => onChange(!on)}
      className={cn(
        "rounded-md border px-2 py-0.5 font-mono text-xs font-semibold",
        on
          ? "border-primary-line bg-primary-soft text-primary-strong"
          : "border-border text-muted-foreground line-through",
      )}
    >
      F
    </button>
  );
}

function HomeChoice({
  name,
  on,
  label,
  pick,
}: {
  name: string;
  on: boolean;
  label: string;
  pick: () => void;
}) {
  return (
    <label className="flex items-center gap-1 text-xs text-muted-foreground" title={label}>
      <input
        type="radio"
        name={name}
        checked={on}
        onChange={pick}
        aria-label={label}
        className="accent-primary"
      />
      home
    </label>
  );
}
