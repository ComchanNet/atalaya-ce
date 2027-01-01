import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { Alert } from "@/components/ui/alert";
import type { DeviceRadio } from "@/server/services/device-radio";
import { attachDeviceRadioAction } from "../actions";

/** Why a device's own radio is not attached, and what its owner can do. Nothing while it is. */
export function DeviceRadioCard({ edgeId, radio }: { edgeId: string; radio: DeviceRadio }) {
  if (radio.state === "attached") return null;
  if (radio.state === "changed")
    return (
      <Alert variant="destructive">
        <strong>This device has another public key than its radio here.</strong> It has a new identity, or
        this edge&apos;s key is on another device. Repeaters trust the old key. Give the device its old
        identity back, or disable and remove the radio below to attach the new one.
      </Alert>
    );
  const here = radio.state === "elsewhere" && radio.edgeId === edgeId;
  return (
    <Alert variant="info" className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-60 flex-1">
        {radio.state === "elsewhere" ? (
          here ? (
            <>
              <strong>{radio.name} now runs this edge itself.</strong> Use its built-in connection to keep it
              here, with its repeaters.
            </>
          ) : (
            <>
              <strong>
                This device&apos;s radio is {radio.name}, on{" "}
                <Link href={`/edges/${radio.edgeId}`} className="underline">
                  {radio.edgeName}
                </Link>
                .
              </strong>{" "}
              Move it here to use it through this device. Its repeaters come with it, and need no password.
            </>
          )
        ) : radio.state === "removed" ? (
          <>
            <strong>You removed this device&apos;s radio.</strong> The device stays connected without it.
          </>
        ) : (
          <>
            <strong>This device&apos;s radio is not attached yet.</strong>
          </>
        )}
      </p>
      <ActionButton action={attachDeviceRadioAction} fields={{ edgeId }} variant="default" size="default">
        {radio.state !== "elsewhere"
          ? "Attach this device\u2019s radio"
          : here
            ? "Use the built-in connection"
            : `Move ${radio.name} here`}
      </ActionButton>
    </Alert>
  );
}
