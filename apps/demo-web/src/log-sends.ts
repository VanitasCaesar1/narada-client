import type { Client } from "@narada/core";

/** The kit answers a rejected send with "Couldn't send" and keeps the error to itself: this says what it was, so a run that ends there can be read. */
export function logRejectedSends(client: Client): void {
  const send = client.send;
  client.send = async (roomId, text, opts) => {
    try {
      await send(roomId, text, opts);
    } catch (error) {
      const { name, message } = error instanceof Error ? error : { name: "thrown", message: String(error) };
      const code = (error as { code?: unknown } | null)?.code;
      console.error(`demo: a send was rejected: ${name}${typeof code === "string" ? ` (${code})` : ""}: ${message}`);
      throw error;
    }
  };
}
