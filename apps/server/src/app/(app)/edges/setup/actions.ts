"use server";
// Setting up a device in the browser (see services/device-setup.ts). Its Wi-Fi network is not among
// what these take: that goes from the page to the device.
import { FLASH_BOARDS } from "@atalaya/driver-meshcore";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { actionCtx, actionFailure } from "@/server/action-context";
import { audit } from "@/server/services/audit";
import * as brokers from "@/server/services/brokers";
import * as setup from "@/server/services/device-setup";

type Failed = { ok: false; message: string };
const id = z.uuid();

const keyInput = z.object({
  to: z.union([z.object({ edgeId: id }), z.object({ name: z.string().trim().min(1).max(80), id })]),
  install: z.object({
    board: z.enum(FLASH_BOARDS.map((b) => b.id)),
    version: z.string().max(60),
    erased: z.boolean(),
  }),
});

/** Called once the device has answered: until then an existing edge keeps its key. */
export async function deviceKeyAction(
  input: z.infer<typeof keyInput>,
): Promise<{ ok: true; edgeId: string; key: string } | Failed> {
  const c = await actionCtx();
  const { to, install } = keyInput.parse(input);
  try {
    const { edgeId, key } = await setup.keyForDevice(c, to, install);
    revalidatePath("/edges");
    return { ok: true, edgeId, key };
  } catch (error) {
    return actionFailure(error);
  }
}

export async function setupStateAction(
  edgeId: string,
): Promise<{ ok: true; state: setup.SetupState } | Failed> {
  const c = await actionCtx();
  try {
    return { ok: true, state: await setup.setupState(c, id.parse(edgeId)) };
  } catch (error) {
    return actionFailure(error);
  }
}

const observerInput = z.object({
  radioId: id,
  region: z.string().max(20),
  brokerIds: z.array(id).max(20),
  services: z.array(z.string().max(60)).max(20),
});

export async function deviceObserverAction(
  input: z.infer<typeof observerInput>,
): Promise<{ ok: true } | Failed> {
  const c = await actionCtx();
  const { radioId, ...i } = observerInput.parse(input);
  try {
    const { added, region, brokerIds } = await brokers.setRadioObserverWithServices(c, radioId, i);
    for (const b of added)
      await audit(c, {
        action: "broker.created",
        resourceType: "mqtt_broker",
        resourceId: b.id,
        details: { name: b.name, url: b.url, auth: b.auth },
      });
    await audit(c, {
      action: "radio.observer_changed",
      resourceType: "radio",
      resourceId: radioId,
      details: { region, brokers: brokerIds.length },
    });
  } catch (error) {
    return actionFailure(error);
  }
  revalidatePath("/edges/[id]", "page");
  return { ok: true };
}
