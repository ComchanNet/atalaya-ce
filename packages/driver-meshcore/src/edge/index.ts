// MeshCore driver, edge half. Imports serialport and meshcore.js: never import it on the server.
import type { RuntimeFactory } from "@atalaya/driver-core";
import type { TransportConfig } from "@atalaya/protocol";
import { createMeshcoreFactory } from "./runtime";
import { SimulatedCompanion } from "./simulator";
import { TcpCompanion, UsbCompanion } from "./transports";

function connection(transport: TransportConfig) {
  switch (transport.kind) {
    case "usb":
      return new UsbCompanion(transport.path);
    case "tcp":
      return new TcpCompanion(transport.host, transport.port);
    case "simulated":
      return new SimulatedCompanion(transport);
    case "onboard":
      throw new Error("This edge has no radio of its own.");
  }
}

/** Real radios over USB or TCP, and simulated ones (which answer quickly). */
export const meshcoreFactory: RuntimeFactory = (() => {
  const real = createMeshcoreFactory({ createConnection: connection });
  const simulated = createMeshcoreFactory({
    createConnection: connection,
    selfInfoTimeoutMs: 1500,
    minReplyMs: 1500,
    maxReplyMs: 4000,
  });
  const pick = (t: TransportConfig) => (t.kind === "simulated" ? simulated : real);
  return {
    probe: (transport, signal) => pick(transport).probe(transport, signal),
    create: (transport) => pick(transport).create(transport),
  };
})();

export { CONTACT_REFRESH, createMeshcoreFactory, MAX_NEIGHBOURS, type MeshcoreOptions } from "./runtime";
export {
  authToken,
  observerTopic,
  packetMessage,
  parsePacket,
  rawMessage,
  statusMessage,
  type ObserverOrigin,
} from "../observer";
export {
  configureSimulator,
  setSimulatedNetwork,
  type SimNetwork,
  SIM_ADMIN_PASSWORD,
  SimulatedCompanion,
  simulateAdvert,
  simulateInstall,
  simulateNeighbourHeard,
  simulateNewer,
  simulatedSigningKey,
  simulateRadio,
  simulateSigning,
  simulatedRepeaterKeys,
} from "./simulator";
