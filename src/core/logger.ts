import pino from "pino";
import { config } from "../config/env.js";

// Use Pino's built-in JSON output in every environment. This keeps the
// production runtime independent from the pino-pretty development package.
export const logger = pino({
  level: config.logLevel,
});
