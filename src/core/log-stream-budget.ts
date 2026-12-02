import type { Logs } from "@solana/web3.js";

export const LOG_STREAM_WINDOW_MS = 15_000;
const WINDOW_LIMIT_BYTES = 625_000;

export class LogStreamBudget {
  private windowBytes = 0;
  private receivedBytes = 0;
  private pauses = 0;

  constructor(private readonly maxWindowBytes = WINDOW_LIMIT_BYTES) {}

  consume(log: Logs, reserveBytes = 0): boolean {
    // Include a margin for the subscription response envelope and slot context.
    const bytes = Buffer.byteLength(JSON.stringify(log), "utf8") + 256;
    this.receivedBytes += bytes;
    const limit = this.maxWindowBytes - reserveBytes;
    const alreadyExhausted = this.windowBytes >= limit;
    this.windowBytes += bytes;
    if (this.windowBytes < limit) return true;
    if (!alreadyExhausted) this.pauses++;
    return false;
  }

  resetWindow(): void {
    this.windowBytes = 0;
  }

  usage() {
    return { windowBytes: this.windowBytes, receivedBytes: this.receivedBytes,
      estimatedCredits: Math.ceil(this.receivedBytes / 100_000) * 2, pauses: this.pauses };
  }
}
