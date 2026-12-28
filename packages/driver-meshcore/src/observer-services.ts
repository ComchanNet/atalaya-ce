// The MQTT services known to MeshCore observers: the presets of the observer firmware
// (src/helpers/MQTTPresets.h there), under the same names. Left out are two whose messages or login
// Atalaya's brokers cannot describe: meshrank (its own topics, with a token in them) and mesh-chaun14
// (the username is the radio's key). `pnpm test` compares the list with a firmware checkout when
// ATALAYA_FIRMWARE_PRESETS names its MQTTPresets.h.

export interface ObserverService {
  /** The firmware's name for it. */
  name: string;
  url: string;
  auth: "none" | "password" | "token";
  /**
   * The one login all observers share, as the firmware publishes it: no secret. A `password` service
   * without it gives each user their own.
   */
  login?: { username: string; password: string };
  /** Takes no retained messages and wants short tokens. The firmware does that, an edge on a computer does not. */
  deviceOnly?: true;
}

export const OBSERVER_SERVICES: readonly ObserverService[] = [
  { name: "analyzer-us", url: "wss://mqtt-us-v1.letsmesh.net:443/mqtt", auth: "token" },
  { name: "analyzer-eu", url: "wss://mqtt-eu-v1.letsmesh.net:443/mqtt", auth: "token" },
  { name: "nz-analyzer", url: "wss://meshcore-mqtt-1.baird.io:443", auth: "token" },
  { name: "meshmapper", url: "wss://mqtt.meshmapper.net:443/mqtt", auth: "token" },
  { name: "waev", url: "wss://mqtt.waev.app:443/mqtt", auth: "token", deviceOnly: true },
  { name: "meshomatic", url: "wss://us-east.meshomatic.net:443/mqtt", auth: "token" },
  { name: "cascadiamesh", url: "wss://mqtt-v1.cascadiamesh.org:443/mqtt", auth: "token" },
  {
    name: "tennmesh",
    url: "mqtt://mqtt.tennmesh.com:1883",
    auth: "password",
    login: { username: "mqttfeed", password: "tc2live" },
  },
  {
    name: "nashmesh",
    url: "mqtt://mqtt.nashme.sh:1883",
    auth: "password",
    login: { username: "meshdev", password: "large4cats" },
  },
  {
    name: "ctmesh",
    url: "mqtt://mqtt.ctmesh.org:1883",
    auth: "password",
    login: { username: "meshdev", password: "large4cats" },
  },
  { name: "chimesh", url: "wss://mqtt.chimesh.org:443", auth: "token" },
  { name: "meshat.se", url: "wss://meshcore-mqtt.meshat.se:443", auth: "token" },
  { name: "eastidahomesh", url: "mqtt://live.eastidahomesh.com:1883", auth: "none" },
  { name: "coloradomesh", url: "wss://mqtt.meshcore.coloradomesh.org:443", auth: "token" },
  { name: "dutchmeshcore-1", url: "wss://collector1.dutchmeshcore.nl:443/mqtt", auth: "token" },
  { name: "dutchmeshcore-2", url: "wss://collector2.dutchmeshcore.nl:443/mqtt", auth: "token" },
  { name: "meshcore-ca-1", url: "wss://mqtt1.meshcore.ca:443/mqtt", auth: "token" },
  { name: "meshcore-ca-2", url: "wss://mqtt2.meshcore.ca:443/mqtt", auth: "token" },
  { name: "meshcore-fi", url: "wss://mc-mqtt.meshcore.fi:443/", auth: "token" },
  { name: "okimesh-1", url: "wss://mqtt1.okimesh.org:9002/mqtt", auth: "token" },
  { name: "okimesh-2", url: "wss://mqtt2.okimesh.org:9002/mqtt", auth: "token" },
  { name: "inwmesh", url: "mqtts://scope.inwmesh.org:8883", auth: "password" },
  { name: "bostonmesh", url: "wss://mqttmc01.bostonme.sh:443/mqtt", auth: "token" },
  { name: "rflab", url: "wss://mqtt.rflab.io:443", auth: "token" },
  { name: "ipnt.uk", url: "wss://mqtt.ipnt.uk:443", auth: "token" },
  { name: "flmesh", url: "wss://mcmqtt.jntconnections.com:443", auth: "token" },
  { name: "corecomms", url: "wss://mqtt.corecomms.net:443/mqtt", auth: "token" },
  { name: "meshtexas", url: "wss://mqtt.meshtexas.org:443/mqtt", auth: "token" },
  { name: "wcmesh", url: "wss://mqtt.wcmesh.com:443", auth: "token" },
  { name: "atvirastinklas", url: "wss://mqtt-mc.atvirastinklas.lt:443", auth: "token" },
  { name: "gomesh", url: "wss://mqtt.gomesh.dev:443", auth: "token" },
  { name: "idahomesh", url: "wss://mqtt.idahomesh.org:443/mqtt", auth: "token" },
  { name: "ntxmesh", url: "wss://ntxmesh.dhovin.me:8883", auth: "token" },
  { name: "bsmesh", url: "wss://mqtt.bsmesh.de:8885", auth: "token" },
  {
    name: "marwoj",
    url: "mqtts://mqtt.marwoj.net:8883",
    auth: "password",
    login: { username: "observer-agessaman", password: "ipRwCEclZkX47K" },
  },
  { name: "sacmesh", url: "wss://mqtt.sacmesh.org:443/", auth: "token" },
  { name: "upstatemesh", url: "wss://mqtt.upst8me.sh:443/mqtt", auth: "token" },
  { name: "comchan", url: "wss://obs.comchan.net:443/", auth: "token" },
  { name: "virginiamesh", url: "wss://mqtt.virginiamesh.com:8883", auth: "none" },
  { name: "meshcore-analyzer-eu", url: "wss://mqtt.meshcore-analyzer.eu:443", auth: "token" },
  { name: "nodakmesh", url: "wss://mqtt.nodakmesh.org:443", auth: "token" },
  { name: "westmichmesh", url: "wss://mqtt.westmichmesh.org:443", auth: "token" },
  { name: "meshsonar", url: "wss://mqtt.meshsonar.com:443/mqtt", auth: "token" },
];

/** What a service's tokens must name: its host, for every one of them. */
export const serviceAudience = (s: ObserverService): string | undefined =>
  s.auth === "token" ? new URL(s.url).hostname : undefined;
