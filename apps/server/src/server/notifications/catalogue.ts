// The notification events: what each one is called on the settings page, who receives it, its
// default channels, and its wording. Adding an event is one entry here plus the code that emits it
// (docs/notifications-plan.md §2). Pure, so it can be tested and imported anywhere.
import { DEFAULT_LOCALE } from "@/lib/locale";
import type { Capability } from "@atalaya/auth-policy";

export const CHANNELS = ["email", "push"] as const;
export type Channel = (typeof CHANNELS)[number];
export type Channels = Record<Channel, boolean>;

export type ResourceRef = { type: "repeater" | "property" | "edge" | "radio"; id: string };

/** Hours a repeater may stay quiet before `repeater.unreachable`, unless the user chose otherwise. */
export const DEFAULT_UNREACHABLE_HOURS = 12;
/** The choices offered for that threshold, in hours. */
export const UNREACHABLE_HOUR_CHOICES = [2, 4, 6, 12, 24, 48, 72, 168] as const;

/** What each event carries from where it was emitted to where it is written. */
export interface EventDetails {
  "repeater.unreachable": { repeaterName: string; since: string };
  "repeater.battery_low": { repeaterName: string; percent: number };
  "repeater.config_changed": {
    repeaterName: string;
    changedBy: string;
    fields: string[];
    status: ApplyStatus;
  };
  "repeater.apply_failed": { repeaterName: string; fields: string[]; status: ApplyStatus };
  "edge.offline": { edgeName: string; since: string };
  "radio.disconnected": { radioName: string; edgeName: string; edgeId: string; since: string };
  "radio.update_available": {
    radioName: string;
    edgeId: string;
    /** What it runs now, if it said. */
    firmware?: string;
    version: string;
    /** Only a cable can install it. */
    cable: boolean;
  };
  "share.received": { sharedBy: string; resourceName: string; role: "admin" | "editor" | "viewer" };
  "admin.audit_chain_broken": { rowId: number; reason: string };
}

type ApplyStatus = "applied" | "partial" | "failed";

export type NotificationEvent = keyof EventDetails;

/**
 * Who an event goes to when the emitter does not name the people:
 * - `repeater`: the owner and everyone with a grant on the repeater or its property;
 * - `owner`: the owner of the edge (or the radio's edge);
 * - `site_admins`: every site admin;
 * - `given`: only the people the emitter names.
 */
export type Audience = "repeater" | "owner" | "site_admins" | "given";

/** How it is worded for one reader. */
export interface RenderContext {
  resource: ResourceRef | undefined;
  /** `cleared`: the "back to normal" message of a paired event. */
  phase: "raised" | "cleared";
  /** The reader's time zone, for clock times. */
  timeZone: string;
  /** The reader's, for the date and time. British English unless given. */
  locale?: string;
  now: Date;
}

/** A notification's wording, stored with each copy. */
export interface Rendered {
  /** A short headline: the push title and the email's heading. */
  title: string;
  /** One sentence: the push body and the email's first paragraph. */
  body: string;
  /** A path inside the app. */
  link: string | null;
  email: { subject: string; more: string[]; action: string };
}

interface EventDef<E extends NotificationEvent> {
  label: string;
  description: string;
  defaults: Channels;
  audience: Audience;
  /**
   * What a recipient must still be allowed to do on a repeater or property when it is sent: "view"
   * is seeing it; anything else is a repeater capability. Edges and radios need ownership.
   */
  needs?: "view" | Capability;
  /** Sends a "back to normal" message when the condition ends. */
  paired?: boolean;
  siteAdminOnly?: boolean;
  render(details: EventDetails[E], ctx: RenderContext): Rendered;
}

const pathOf = (r: ResourceRef | undefined) =>
  !r
    ? null
    : r.type === "property"
      ? `/properties/${r.id}`
      : r.type === "repeater"
        ? `/repeaters/${r.id}`
        : r.type === "edge"
          ? `/edges/${r.id}`
          : null;

const ROLE = { admin: "an Admin", editor: "an Editor", viewer: "a Viewer" } as const;
const CAN = {
  admin: "You can change every setting, reboot, use most CLI commands and share it with others.",
  editor: "You can view telemetry and change settings that cannot strand a repeater.",
  viewer: "You can view its telemetry and status.",
} as const;

/** A clock time in the reader's zone, with the zone's short name: "21 Dec, 03:12 CST". */
export function clockTime(iso: string, timeZone: string, locale = DEFAULT_LOCALE): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(iso));
}

/** A length of time in words: "45 minutes", "14 hours", "3 days". */
export function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 72) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

const since = (iso: string, now: Date) => duration(now.getTime() - new Date(iso).getTime());

/** "Name, Frequency and 2 more" */
function fieldList(fields: string[]): string {
  if (fields.length <= 3) return fields.join(", ").replace(/, ([^,]*)$/, " and $1");
  return `${fields.slice(0, 2).join(", ")} and ${fields.length - 2} more`;
}

const APPLY = { applied: "applied", partial: "partly applied", failed: "not applied" } as const;

export const CATALOGUE: { [E in NotificationEvent]: EventDef<E> } = {
  "repeater.unreachable": {
    label: "A repeater stops answering",
    description:
      "It has not answered for the time you choose, while its radio was online and asking. You hear again when it answers.",
    defaults: { email: false, push: false },
    audience: "given",
    needs: "view",
    paired: true,
    render: (d, c) =>
      c.phase === "raised"
        ? {
            title: `${d.repeaterName} is not answering`,
            body: `${d.repeaterName} has not answered since ${clockTime(d.since, c.timeZone, c.locale)} (${since(d.since, c.now)}).`,
            link: pathOf(c.resource),
            email: {
              subject: `${d.repeaterName} is not answering`,
              more: ["Its radio and edge are online, and the hourly readings are not getting a reply."],
              action: "Open the repeater",
            },
          }
        : {
            title: `${d.repeaterName} is answering again`,
            body: `${d.repeaterName} answered again after ${since(d.since, c.now)} without a reply.`,
            link: pathOf(c.resource),
            email: { subject: `${d.repeaterName} is answering again`, more: [], action: "Open the repeater" },
          },
  },
  "repeater.battery_low": {
    label: "A repeater's battery is low",
    description: "Its battery reads 20% or less. You hear again when it is back to 25%.",
    defaults: { email: false, push: false },
    audience: "repeater",
    needs: "view",
    paired: true,
    render: (d, c) =>
      c.phase === "raised"
        ? {
            title: `${d.repeaterName}'s battery is low`,
            body: `${d.repeaterName}'s battery is at about ${d.percent}%.`,
            link: pathOf(c.resource),
            email: { subject: `${d.repeaterName}'s battery is low`, more: [], action: "Open the repeater" },
          }
        : {
            title: `${d.repeaterName}'s battery has recovered`,
            body: `${d.repeaterName}'s battery is back at about ${d.percent}%.`,
            link: pathOf(c.resource),
            email: {
              subject: `${d.repeaterName}'s battery has recovered`,
              more: [],
              action: "Open the repeater",
            },
          },
  },
  "repeater.config_changed": {
    label: "Someone changes a repeater's settings",
    description: "Another person applies settings to a repeater whose settings you can see.",
    defaults: { email: false, push: false },
    audience: "repeater",
    needs: "config:read",
    render: (d, c) => ({
      title: `${d.repeaterName}'s settings changed`,
      body: `${d.changedBy} changed ${fieldList(d.fields)} on ${d.repeaterName}: ${APPLY[d.status]}.`,
      link: pathOf(c.resource) && `${pathOf(c.resource)}?tab=settings`,
      email: {
        subject: `${d.changedBy} changed ${d.repeaterName}'s settings`,
        more: ["The settings history on the repeater page shows each change."],
        action: "See the settings",
      },
    }),
  },
  "repeater.apply_failed": {
    label: "Your settings change does not take",
    description: "Settings you applied to a repeater were only partly applied, or not at all.",
    defaults: { email: false, push: false },
    audience: "given",
    needs: "view",
    render: (d, c) => ({
      title: `Your change to ${d.repeaterName} was ${APPLY[d.status]}`,
      body: `Your change to ${fieldList(d.fields)} on ${d.repeaterName} was ${APPLY[d.status]}.`,
      link: pathOf(c.resource) && `${pathOf(c.resource)}?tab=settings`,
      email: {
        subject: `Your change to ${d.repeaterName} was ${APPLY[d.status]}`,
        more: ["The settings history on the repeater page shows what happened to each setting."],
        action: "See the settings",
      },
    }),
  },
  "edge.offline": {
    label: "An edge goes offline",
    description: "One of your edges has been disconnected for 5 minutes. You hear again when it is back.",
    defaults: { email: false, push: false },
    audience: "owner",
    paired: true,
    render: (d, c) =>
      c.phase === "raised"
        ? {
            title: `${d.edgeName} is offline`,
            body: `${d.edgeName} has been disconnected since ${clockTime(d.since, c.timeZone, c.locale)}. Its radios and repeaters cannot be reached.`,
            link: pathOf(c.resource),
            email: {
              subject: `${d.edgeName} is offline`,
              more: ["Check that the edge's computer is on and has a network connection."],
              action: "Open the edge",
            },
          }
        : {
            title: `${d.edgeName} is back online`,
            body: `${d.edgeName} reconnected after ${since(d.since, c.now)} offline.`,
            link: pathOf(c.resource),
            email: { subject: `${d.edgeName} is back online`, more: [], action: "Open the edge" },
          },
  },
  "radio.disconnected": {
    label: "A radio disconnects",
    description: "A radio on one of your online edges has been disconnected for 5 minutes.",
    defaults: { email: false, push: false },
    audience: "owner",
    paired: true,
    render: (d, c) =>
      c.phase === "raised"
        ? {
            title: `${d.radioName} is disconnected`,
            body: `${d.radioName} on ${d.edgeName} has been disconnected since ${clockTime(d.since, c.timeZone, c.locale)}.`,
            link: `/edges/${d.edgeId}`,
            email: {
              subject: `${d.radioName} is disconnected`,
              more: ["Check the radio's power and its USB cable or network connection."],
              action: "Open the edge",
            },
          }
        : {
            title: `${d.radioName} is connected again`,
            body: `${d.radioName} on ${d.edgeName} reconnected after ${since(d.since, c.now)}.`,
            link: `/edges/${d.edgeId}`,
            email: { subject: `${d.radioName} is connected again`, more: [], action: "Open the edge" },
          },
  },
  "radio.update_available": {
    label: "New firmware for a device",
    description:
      "A MeshCore device that fetches its own firmware, such as an observer companion, found a newer version. You hear once for each version.",
    defaults: { email: false, push: false },
    audience: "owner",
    render: (d) => ({
      title: `New firmware for ${d.radioName}`,
      body: `${d.version} is available${d.firmware ? `. ${d.radioName} runs ${d.firmware}` : ""}.`,
      link: `/edges/${d.edgeId}`,
      email: {
        subject: `New firmware for ${d.radioName}`,
        more: [
          d.cable
            ? "This version can only be installed with a cable."
            : "You can install it from the device's page. The device is offline for about two minutes meanwhile.",
        ],
        action: "Open the device",
      },
    }),
  },
  "share.received": {
    label: "Something is shared with you",
    description: "Someone adds you to a property or repeater.",
    defaults: { email: true, push: false },
    audience: "given",
    needs: "view",
    render: (d, c) => {
      const what = `${c.resource?.type === "property" ? "the property" : "the repeater"} ${d.resourceName}`;
      return {
        title: `${d.resourceName} was shared with you`,
        body: `${d.sharedBy} added you to ${what} as ${ROLE[d.role]}.`,
        link: pathOf(c.resource),
        email: {
          subject: `${d.sharedBy} shared ${d.resourceName} with you`,
          more: [CAN[d.role]],
          action: "Open in Atalaya",
        },
      };
    },
  },
  "admin.audit_chain_broken": {
    label: "The audit log check fails",
    description: "The nightly check finds an audit entry changed or missing. Site admins only.",
    defaults: { email: false, push: false },
    audience: "site_admins",
    siteAdminOnly: true,
    render: (d) => ({
      title: "The audit log check failed",
      body: `The nightly check found audit entry ${d.rowId} ${d.reason === "missing" ? "missing" : "changed"}.`,
      link: "/admin/audit",
      email: {
        subject: "The audit log check failed",
        more: ["Someone may have changed the database directly. The audit page shows the check's result."],
        action: "Open the audit log",
      },
    }),
  },
};

/** The capability `needs` stands for on a repeater or property. */
export function capabilityFor(needs: "view" | Capability, resource: ResourceRef): Capability {
  if (needs !== "view") return needs;
  return resource.type === "property" ? "property:view" : "repeater:view";
}

export const NOTIFICATION_EVENTS = Object.keys(CATALOGUE) as NotificationEvent[];

export const isNotificationEvent = (v: string): v is NotificationEvent => Object.hasOwn(CATALOGUE, v);

/** The events a user can receive, in the order the settings page lists them. */
export function eventsFor(user: { role?: string | null }): NotificationEvent[] {
  return NOTIFICATION_EVENTS.filter((e) => !CATALOGUE[e].siteAdminOnly || user.role === "site_admin");
}

export function renderEvent<E extends NotificationEvent>(
  event: E,
  details: EventDetails[E],
  ctx: RenderContext,
): Rendered {
  return CATALOGUE[event].render(details, ctx);
}
