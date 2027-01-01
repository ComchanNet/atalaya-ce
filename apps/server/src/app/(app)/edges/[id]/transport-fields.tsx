import { Input, Select } from "@/components/ui/input";
import { Field } from "@/components/ui/label";

export type Port = { path: string; byId?: string; manufacturer?: string; product?: string };

/** Where a radio is, by how it is connected: its serial port, or its address. */
export function TransportFields({
  kind,
  ports,
  errors,
  prefix = "",
  now,
}: {
  kind: string;
  ports: Port[];
  errors: Record<string, string>;
  /** Keeps the fields' ids apart when a page has several of these. */
  prefix?: string;
  /** What it is set to now. */
  now?: { path?: string; host?: string; port?: number };
}) {
  const id = (name: string) => `${prefix}${name}`;
  return (
    <>
      {kind === "usb" ? (
        <Field
          label="Serial port"
          htmlFor={id("path")}
          hint={
            errors.path ??
            (ports.length
              ? "Ports the edge can see. Stable /dev/serial/by-id names are preferred."
              : "The edge reports no USB serial ports. Enter a path or plug the radio in.")
          }
        >
          {ports.length ? (
            <Select id={id("path")} name="path" defaultValue={now?.path} aria-invalid={!!errors.path}>
              {now?.path && !ports.some((p) => (p.byId ?? p.path) === now.path) ? (
                <option value={now.path}>{now.path} — not seen now</option>
              ) : null}
              {ports.map((p) => (
                <option key={p.path} value={p.byId ?? p.path}>
                  {(p.byId ?? p.path) +
                    (p.product || p.manufacturer ? ` — ${p.product ?? p.manufacturer}` : "")}
                </option>
              ))}
            </Select>
          ) : (
            <Input
              id={id("path")}
              name="path"
              defaultValue={now?.path}
              placeholder="/dev/ttyACM0"
              required
              aria-invalid={!!errors.path}
            />
          )}
        </Field>
      ) : null}
      {kind === "tcp" ? (
        <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
          <Field label="Host" htmlFor={id("host")} hint={errors.host}>
            <Input
              id={id("host")}
              name="host"
              defaultValue={now?.host}
              placeholder="192.168.1.50"
              required
              aria-invalid={!!errors.host}
            />
          </Field>
          <Field label="Port" htmlFor={id("port")} hint={errors.port}>
            <Input
              id={id("port")}
              name="port"
              type="number"
              defaultValue={now?.port ?? 5000}
              min={1}
              max={65535}
              required
              aria-invalid={!!errors.port}
            />
          </Field>
        </div>
      ) : null}
    </>
  );
}
