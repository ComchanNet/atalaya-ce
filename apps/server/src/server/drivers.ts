// Technology definitions by id. Pure planning code: the server never talks to a radio.
import { DriverRegistry, type TechnologyDefinition } from "@atalaya/driver-core";
import { meshcore } from "@atalaya/driver-meshcore";

export const definitions = new DriverRegistry<TechnologyDefinition>([["meshcore", meshcore]]);
