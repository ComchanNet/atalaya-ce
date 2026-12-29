// The control lines of a USB serial port, where `serialport` cannot set them. Its `set` also clears the
// break signal, first, and gives up when that fails. Linux 6.8 and later refuse it for a device that
// knows no break, which is every chip with USB built in, such as the ESP32-S3. Node cannot make the
// one call that is needed, so Perl does, on the port that is open already: it is on every Debian.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const TIOCMSET = 0x5418;
const DTR = 2;
const RTS = 4;
const HELPER = `$| = 1; open(my $port, "+<&=", 3) or die; while (<STDIN>) { my $bits = pack("I", $_); print ioctl($port, ${TIOCMSET}, $bits) ? "ok\\n" : "$!\\n" }`;

export interface ControlLines {
  set(lines: { dtr: boolean; rts: boolean }): Promise<void>;
  /** Lets go of the port. */
  close(): Promise<void>;
}

/** Sets the lines of an open port, by its file descriptor. */
export function controlLines(fd: number): ControlLines {
  const child = spawn("perl", ["-e", HELPER], { stdio: ["pipe", "pipe", "ignore", fd] });
  let gone: Error | undefined;
  let waiting: ((answer: string | Error) => void)[] = [];
  const exited = new Promise<void>((resolve) => {
    const end = (err: Error) => {
      gone = err;
      for (const w of waiting) w(err);
      waiting = [];
      resolve();
    };
    child.once("error", (err) => end(new Error(`Could not run perl: ${err.message}`)));
    child.once("exit", () => end(new Error("The port was closed.")));
  });
  child.stdin!.on("error", () => undefined); // `exit` says so
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    set: ({ dtr, rts }) =>
      new Promise((resolve, reject) => {
        if (gone) return reject(gone);
        waiting.push((answer) =>
          answer === "ok" ? resolve() : reject(answer instanceof Error ? answer : new Error(answer)),
        );
        child.stdin!.write(`${(dtr ? DTR : 0) | (rts ? RTS : 0)}\n`);
      }),
    close: () => {
      child.stdin!.end();
      return exited;
    },
  };
}
