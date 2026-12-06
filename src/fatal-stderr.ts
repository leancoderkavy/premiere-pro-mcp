import { writeSync } from "node:fs";

/**
 * Write one line to stderr synchronously. Use it right before process.exit:
 * stderr to a pipe can be asynchronous, so console.error output may be lost
 * when the process exits immediately after it (#1034).
 */
export function writeStderrLineSync(message: string): void {
  const line = message.endsWith("\n") ? message : `${message}\n`;
  try {
    writeSync(2, line);
  } catch {
    try {
      process.stderr.write(line);
    } catch {
      // Nothing else can report it.
    }
  }
}
