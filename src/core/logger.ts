import pino from "pino";
import { config } from "../config/env.js";

const prettyTransport = process.env.NODE_ENV === "production"
  ? {}
  : { transport: { target: "pino-pretty" } };

export const logger = pino({
  level: config.logLevel,
  ...prettyTransport,
});
