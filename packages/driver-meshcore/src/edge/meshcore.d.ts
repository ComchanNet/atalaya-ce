// The parts of @liamcottle/meshcore.js the edge runtime uses. The package ships no types.
declare module "@liamcottle/meshcore.js" {
  import type { Socket } from "node:net";

  type Listener = (...args: any[]) => void; // eslint-disable-line @typescript-eslint/no-explicit-any

  export interface SelfInfo {
    type: number;
    txPower: number;
    maxTxPower: number;
    publicKey: Uint8Array;
    advLat: number;
    advLon: number;
    manualAddContacts: number;
    radioFreq: number;
    radioBw: number;
    radioSf: number;
    radioCr: number;
    name: string;
  }

  export interface Contact {
    publicKey: Uint8Array;
    type: number;
    flags: number;
    outPathLen: number;
    outPath: Uint8Array;
    advName: string;
    lastAdvert: number;
    advLat: number;
    advLon: number;
    lastMod: number;
  }

  export interface ContactMessage {
    pubKeyPrefix: Uint8Array;
    pathLen: number;
    txtType: number;
    senderTimestamp: number;
    text: string;
    snr: number | null;
  }

  export interface RepeaterStats {
    batt_milli_volts: number;
    curr_tx_queue_len: number;
    noise_floor: number;
    last_rssi: number;
    n_packets_recv: number;
    n_packets_sent: number;
    total_air_time_secs: number;
    total_up_time_secs: number;
    n_sent_flood: number;
    n_sent_direct: number;
    n_recv_flood: number;
    n_recv_direct: number;
    err_events: number;
    last_snr: number;
    n_direct_dups: number;
    n_flood_dups: number;
    total_rx_air_time_secs: number | null;
    n_recv_errors: number | null;
  }

  export class Connection {
    on(event: string | number, cb: Listener): void;
    off(event: string | number, cb: Listener): void;
    once(event: string | number, cb: Listener): void;
    emit(event: string | number, ...args: unknown[]): void;
    connect(): Promise<void>;
    close(): Promise<void> | void;
    onConnected(): Promise<void>;
    onDisconnected(): void;
    onFrameReceived(frame: Uint8Array | number[]): void;
    sendToRadioFrame(data: Uint8Array): Promise<void>;
    sendCommandSendTxtMsg(
      txtType: number,
      attempt: number,
      senderTimestamp: number,
      pubKeyPrefix: Uint8Array,
      text: string,
    ): Promise<void>;
    sendCommandSendLogin(publicKey: Uint8Array, password: string): Promise<void>;
    sendCommandSendBinaryReq(publicKey: Uint8Array, requestCodeAndParams: Uint8Array): Promise<void>;
    sendCommandAppStart(): Promise<void>;
    sendCommandGetContacts(): Promise<void>;
    sendCommandSyncNextMessage(): Promise<void>;
    getSelfInfo(timeoutMillis?: number | null): Promise<SelfInfo>;
    getContacts(): Promise<Contact[]>;
    setDeviceTime(epochSecs: number): Promise<unknown>;
    getBatteryVoltage(): Promise<{ batteryMilliVolts: number }>;
    addOrUpdateContact(
      publicKey: Uint8Array,
      type: number,
      flags: number,
      outPathLen: number,
      outPath: Uint8Array,
      advName: string,
      lastAdvert: number,
      advLat: number,
      advLon: number,
    ): Promise<void>;
    syncNextMessage(): Promise<{ contactMessage?: ContactMessage } | null>;
    getStatus(publicKey: Uint8Array, extraTimeoutMillis?: number): Promise<RepeaterStats>;
    getTelemetry(
      publicKey: Uint8Array,
      extraTimeoutMillis?: number,
    ): Promise<{ pubKeyPrefix: Uint8Array; lppSensorData: Uint8Array }>;
  }

  export class SerialConnection extends Connection {
    write(bytes: Uint8Array): Promise<void>;
    onDataReceived(value: Uint8Array): Promise<void>;
  }

  export class TCPConnection extends Connection {
    constructor(host: string, port: number);
    host: string;
    port: number;
    socket: Socket;
    onSocketDataReceived(data: Buffer): void;
  }

  export const Constants: {
    ResponseCodes: Record<string, number>;
    PushCodes: Record<string, number>;
    CommandCodes: Record<string, number>;
    TxtTypes: { Plain: number; CliData: number; SignedPlain: number };
    AdvType: { None: number; Chat: number; Repeater: number; Room: number };
  };

  export class CayenneLpp {
    static parse(bytes: Uint8Array): { channel: number; type: number; value: unknown }[];
  }

  const _default: unknown;
  export default _default;
}
