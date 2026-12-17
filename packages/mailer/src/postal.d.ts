declare module "@atech/postal" {
  export class Client {
    constructor(host: string, serverKey: string);
  }
  export class SendMessage {
    constructor(client: Client);
    to(address: string): void;
    from(address: string): void;
    subject(subject: string): void;
    tag(tag: string): void;
    plainBody(content: string): void;
    htmlBody(content: string): void;
    header(key: string, value: string): void;
    send(): Promise<SendResult>;
  }
  export interface Message {
    id(): number | string;
    token(): string;
  }
  export interface SendResult {
    recipients(): Record<string, Message>;
  }
  const Postal: { Client: typeof Client; SendMessage: typeof SendMessage };
  export default Postal;
}
