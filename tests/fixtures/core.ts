import { Clock } from "effect";

export const readClock = Clock.currentTimeMillis;
