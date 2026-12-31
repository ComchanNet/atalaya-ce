import { Alert } from "@/components/ui/alert";
import type { EdgeVersion } from "@/lib/edge-version";

const HOW_DEVICE = "Install the newest MeshCore firmware on the device.";
const HOW_IMAGE = "Pull the new edge image and re-create the container: a restart keeps the old one.";

/** Says that the edge and the server do not match, what that costs, and which one to upgrade. */
export function VersionNotice({ version, device }: { version: EdgeVersion; device: boolean }) {
  const how = device ? HOW_DEVICE : HOW_IMAGE;
  if (version.state === "newer")
    return (
      <Alert variant="destructive">
        <strong>This edge is newer than the server, which refuses it.</strong> Upgrade the server. The{" "}
        {device ? "device" : "edge"} then connects within an hour, or at once when you restart it.
      </Alert>
    );
  if (version.state === "refused")
    return (
      <Alert variant="destructive">
        <strong>This edge is too old for the server, which refuses it.</strong> {how}
      </Alert>
    );
  return (
    <Alert className="grid gap-1.5">
      <p>
        <strong>This edge is out of date.</strong> It keeps working, but:
      </p>
      <ul className="list-disc pl-5">
        {version.missing.map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
      <p>{how}</p>
    </Alert>
  );
}
