"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { auditUserAction } from "@/server/audit";
import { actionCtx, actionFailure } from "@/server/action-context";
import type { ActionState } from "@/server/errors";
import * as brokers from "@/server/services/brokers";

const id = z.uuid();
const authKind = z.enum(["none", "password", "token"]);

const text = (formData: FormData, name: string) => {
  const v = formData.get(name);
  return typeof v === "string" ? v : "";
};

function input(formData: FormData): brokers.BrokerInput | null {
  const auth = authKind.safeParse(formData.get("auth"));
  if (!auth.success) return null;
  return {
    name: text(formData, "name"),
    url: text(formData, "url"),
    auth: auth.data,
    username: text(formData, "username"),
    // Blank keeps the stored password; a broker without one gets none.
    password: text(formData, "password"),
    tokenAudience: text(formData, "tokenAudience"),
  };
}

/** What the audit keeps of a broker: never its password. */
const auditDetails = (b: { name: string; url: string; auth: string }, passwordChanged = false) => ({
  name: b.name,
  url: b.url,
  auth: b.auth,
  ...(passwordChanged ? { passwordChanged: true } : {}),
});

export async function saveBrokerAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  const data = input(formData);
  if (!data) return { ok: false, message: "Choose how the observer logs in." };
  const brokerId = formData.get("brokerId");
  try {
    if (brokerId) {
      const b = await brokers.updateBroker(c, id.parse(brokerId), data);
      await auditUserAction(c.userId, {
        action: "broker.changed",
        resourceType: "mqtt_broker",
        resourceId: b.id,
        details: auditDetails(b, Boolean(data.password)),
      });
    } else {
      const b = await brokers.createBroker(c, data);
      await auditUserAction(c.userId, {
        action: "broker.created",
        resourceType: "mqtt_broker",
        resourceId: b.id,
        details: auditDetails(b),
      });
    }
  } catch (error) {
    return actionFailure(error);
  }
  revalidatePath("/settings/brokers");
  return { ok: true, message: brokerId ? "Saved. Radios using it reconnect to it." : "Broker added." };
}

export async function deleteBrokerAction(formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  try {
    const b = await brokers.deleteBroker(c, id.parse(formData.get("brokerId")));
    await auditUserAction(c.userId, {
      action: "broker.removed",
      resourceType: "mqtt_broker",
      resourceId: b.id,
      details: auditDetails(b),
    });
  } catch (error) {
    return actionFailure(error);
  }
  revalidatePath("/settings/brokers");
  return { ok: true };
}

export async function setObserverAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  const radioId = id.parse(formData.get("radioId"));
  const off = formData.get("off") === "1";
  const brokerIds = formData.getAll("brokerId").map((b) => id.parse(b));
  const service = off ? "" : text(formData, "service");
  try {
    const r = service
      ? await brokers.setRadioObserverWithService(c, radioId, {
          region: text(formData, "region"),
          brokerIds,
          service,
        })
      : {
          ...(await brokers.setRadioObserver(c, radioId, {
            region: off ? null : text(formData, "region"),
            brokerIds: off ? [] : brokerIds,
          })),
          added: null,
        };
    if (r.added)
      await auditUserAction(c.userId, {
        action: "broker.created",
        resourceType: "mqtt_broker",
        resourceId: r.added.id,
        details: auditDetails(r.added),
      });
    await auditUserAction(c.userId, {
      action: "radio.observer_changed",
      resourceType: "radio",
      resourceId: radioId,
      details: { region: r.region, brokers: r.brokerIds.length },
    });
  } catch (error) {
    return actionFailure(error);
  }
  revalidatePath("/edges/[id]", "page");
  if (service) revalidatePath("/settings/brokers");
  return { ok: true, message: off ? "Observer off." : "Saved. The edge starts publishing." };
}
