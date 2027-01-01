// MeshCore driver, server half (pure). The edge half is `@atalaya/driver-meshcore/edge`.
export { meshcore, firmwareFromVer } from "./definition";
export {
  ACL_ADMIN,
  classifyReply,
  boardFromReply,
  cliName,
  fitsBoard,
  COMPANION_FIRMWARE,
  FIELDS,
  REPEATER_FIRMWARE,
  stripReplyPrefix,
} from "./cli-table";
export { MAX_REGION_COMMANDS, MAX_REGIONS, regionCommands } from "./regions";
export { OBSERVER_SERVICES, serviceAudience, type ObserverService } from "./observer-services";
export { FLASH_BOARDS, type FlashBoard } from "./flash-boards";
export { RADIO_PRESETS, type RadioPreset } from "./radio-presets";
