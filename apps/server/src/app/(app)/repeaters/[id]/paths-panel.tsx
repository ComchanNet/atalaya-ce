import type { Database, StoredRoute } from "@atalaya/db";
import { ActionButton } from "@/components/action-button";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { TimeAgo } from "@/components/time-ago";
import { viewerDigits } from "@/server/locale";
import { FAILURES_BEFORE_SWITCH, routeKey, routesOf, splitHops } from "@/server/services/routes";
import {
  chooseRouteAction,
  floodNextAction,
  forgetRouteAction,
  keepRouteAction,
  testRouteAction,
} from "../actions";
import { AddPathForm } from "./add-path-form";

interface Props {
  db: Database;
  repeater: {
    id: string;
    radioId: string;
    route: StoredRoute | null;
    routeReportedAt: Date | null;
    routeNext: StoredRoute | null;
    routeNextReason: string | null;
    routeFailStreak: number;
  };
  radioName: string;
  /** The hop hash size the radio uses for floods, so for the paths it learns: as it reports it. */
  radioHashSize?: number;
  canManage: boolean;
  /** Commands need a trusted radio. */
  canTest: boolean;
  /** The edge does not report or set paths: a path chosen here waits until it is updated. */
  edgeTooOld: boolean;
}

/** A route as hops: each hop's hash, and the node's name when the radio knows one that fits. */
function Hops({ route, names }: { route: StoredRoute; names: Map<string, string> }) {
  if (route.kind === "flood") return <span>Flood</span>;
  const hops = splitHops(route.path, route.hashSize);
  if (!hops.length) return <span>Direct, no relay</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
      {hops.map((h, i) => (
        <span key={i} className="inline-flex items-center gap-1.5">
          {i > 0 ? (
            <span aria-hidden className="text-muted-foreground">
              →
            </span>
          ) : null}
          <span className="font-mono text-xs uppercase">{h}</span>
          {names.get(h) ? <span className="text-foreground-2">{names.get(h)}</span> : null}
        </span>
      ))}
    </span>
  );
}

const hopCount = (r: StoredRoute) => (r.kind === "flood" ? "—" : String(r.path.length / 2 / r.hashSize));

/** Hops, and the hash size where there is a hop to hash. */
function hopsCell(r: StoredRoute) {
  const n = hopCount(r);
  if (r.kind === "flood" || n === "0") return n;
  return (
    <span>
      {n} <span className="text-muted-foreground">· {r.hashSize}-byte</span>
    </span>
  );
}

function rate(successes: number, failures: number) {
  const n = successes + failures;
  if (!n) return <span className="text-muted-foreground">Not used yet</span>;
  return (
    <span>
      {Math.round((successes / n) * 100)}%{" "}
      <span className="text-muted-foreground">
        ({successes} of {n})
      </span>
    </span>
  );
}

const SOURCE: Record<string, string> = {
  flood: "Always there",
  learned: "Learned from a flood",
  added: "Added by hand",
};

export async function PathsPanel({
  db,
  repeater: rep,
  radioName,
  radioHashSize,
  canManage,
  canTest,
  edgeTooOld,
}: Props) {
  const { rows, names } = await routesOf(db, rep);
  const current = rep.route ? routeKey(rep.route) : undefined;
  const next = rep.routeNext ? routeKey(rep.routeNext) : undefined;
  const fields = { repeaterId: rep.id };
  const digits = await viewerDigits();
  const known = [...rows].sort((a, b) =>
    a.route.kind === "flood" ? 1 : b.route.kind === "flood" ? -1 : b.successes - a.successes,
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
      <Card>
        <CardHeader>
          <CardTitle className="text-[17px]">Current path</CardTitle>
          <CardDescription>How {radioName} reaches this repeater, as the radio stores it.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          {rep.route ? (
            <div className="grid gap-1">
              <div className="text-[15px] font-medium">
                <Hops route={rep.route} names={names} />
              </div>
              <p className="text-xs text-muted-foreground">
                {rep.route.kind === "flood"
                  ? "No path stored: the next command floods, and the reply teaches the radio one."
                  : hopCount(rep.route) === "0"
                    ? "Heard directly, sent direct."
                    : `${hopCount(rep.route)} hop${hopCount(rep.route) === "1" ? "" : "s"} with ${rep.route.hashSize}-byte hashes, sent direct.`}{" "}
                Read <TimeAgo date={rep.routeReportedAt} />.
              </p>
            </div>
          ) : (
            <p className="text-[13px] text-muted-foreground">
              {edgeTooOld
                ? "Not known: the edge is too old to report it."
                : "Not read yet. It appears after the next command to the repeater."}
            </p>
          )}

          {edgeTooOld ? (
            <Alert>
              The edge is out of date and cannot set paths. A path chosen here is used once the edge is
              updated.
            </Alert>
          ) : null}
          {rep.routeNext ? (
            <Alert variant="info" className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {edgeTooOld ? "Once the edge is updated, the" : "The"} next command switches to{" "}
                <Hops route={rep.routeNext} names={names} />
                {rep.routeNextReason === "failures"
                  ? `, chosen after ${FAILURES_BEFORE_SWITCH} commands in a row got no reply.`
                  : ", as chosen here."}
              </span>
              {canManage ? (
                <ActionButton action={keepRouteAction} fields={fields}>
                  Keep the current path
                </ActionButton>
              ) : null}
            </Alert>
          ) : rep.routeFailStreak > 0 ? (
            <Alert>
              {rep.routeFailStreak} command{rep.routeFailStreak === 1 ? "" : "s"} in a row got no reply. After{" "}
              {FAILURES_BEFORE_SWITCH}, the next command tries another path.
            </Alert>
          ) : null}

          {canManage ? (
            <div className="flex flex-wrap gap-2">
              <ActionButton
                action={testRouteAction}
                fields={fields}
                disabled={!canTest}
                title={canTest ? undefined : "Enroll the radio first"}
              >
                Test now
              </ActionButton>
              {rep.routeNext?.kind !== "flood" && rep.route?.kind !== "flood" ? (
                <ActionButton action={floodNextAction} fields={fields}>
                  Flood next time
                </ActionButton>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-[17px]">Known paths</CardTitle>
          <CardDescription>
            Every path the radio has used to reach the repeater, and how commands along it went. After{" "}
            {FAILURES_BEFORE_SWITCH} commands in a row get no reply, the next one uses the path with the best
            success rate that it has not tried yet. When none is left, it floods.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-2">
          {known.length === 0 ? (
            <p className="px-3 pb-2 text-[13px] text-muted-foreground">
              No paths yet. They appear as commands reach the repeater.
            </p>
          ) : (
            <Table className="min-w-[720px]">
              <THead>
                <TR>
                  <TH>Path</TH>
                  <TH>Hops</TH>
                  <TH>Got through</TH>
                  <TH>Average command</TH>
                  <TH>Last worked</TH>
                  <TH>Last failed</TH>
                  {canManage ? <TH className="text-right">Actions</TH> : null}
                </TR>
              </THead>
              <TBody>
                {known.map((r) => (
                  <TR key={r.id}>
                    <TD>
                      <div className="grid gap-1">
                        <Hops route={r.route} names={names} />
                        <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          {SOURCE[r.source] ?? r.source}
                          {r.routeKey === current ? <Badge variant="success">Current</Badge> : null}
                          {r.routeKey === next ? <Badge variant="primary">Next</Badge> : null}
                        </span>
                      </div>
                    </TD>
                    <TD className="whitespace-nowrap">{hopsCell(r.route)}</TD>
                    <TD className="whitespace-nowrap">{rate(r.successes, r.failures)}</TD>
                    <TD className="whitespace-nowrap">
                      {r.successes ? `${digits(r.replyMsTotal / r.successes / 1000, 1)} s` : "—"}
                    </TD>
                    <TD className="whitespace-nowrap">
                      {r.lastSuccessAt ? <TimeAgo date={r.lastSuccessAt} /> : "—"}
                    </TD>
                    <TD className="whitespace-nowrap">
                      {r.lastFailureAt ? <TimeAgo date={r.lastFailureAt} /> : "—"}
                    </TD>
                    {canManage ? (
                      <TD>
                        <div className="flex justify-end gap-2">
                          {r.routeKey !== current && r.routeKey !== next ? (
                            <ActionButton action={chooseRouteAction} fields={{ ...fields, routeId: r.id }}>
                              Use next
                            </ActionButton>
                          ) : null}
                          {r.route.kind === "direct" ? (
                            <ActionButton
                              action={forgetRouteAction}
                              fields={{ ...fields, routeId: r.id }}
                              variant="ghost"
                              confirm="Forget this path and its record? The radio keeps it if it is the current path."
                            >
                              Forget
                            </ActionButton>
                          ) : null}
                        </div>
                      </TD>
                    ) : null}
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {canManage ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-[17px]">Add a path</CardTitle>
            <CardDescription>
              A route you know works: each relay&apos;s hash in order, from {radioName} to the repeater.
              Hashes are the first 1, 2 or 3 bytes of a relay&apos;s public key
              {radioHashSize ? `; ${radioName} learns paths with ${radioHashSize}-byte hashes` : ""}. Leave it
              empty for a repeater heard directly.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <AddPathForm repeaterId={rep.id} hashSize={radioHashSize ?? 1} />
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
