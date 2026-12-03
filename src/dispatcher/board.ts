/**
 * Queue read model for `/admin/queues` (issue #34).
 *
 * A minimal local read model over `DispatchQueue.stats()`: the same route
 * Bull Board serves, JSON-only for now. Full Bull Board UI mounting rides a
 * later phase (#52's HTTP surface); this keeps operator visibility available
 * in the current long-lived `npm run dispatch` process without adding a web
 * framework dependency.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DispatchQueue } from "./queue.js";

export interface QueueBoardOptions {
  queue: DispatchQueue;
  queueName: string;
  port: number;
  host?: string;
}

export interface QueueBoardHandle {
  /** The actually-bound port (use 0 to let the OS choose). */
  port: number;
  close(): Promise<void>;
}

export async function startQueueBoard(options: QueueBoardOptions): Promise<QueueBoardHandle> {
  const server: Server = createServer((request, response) => {
    void handle(request, response);
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method !== "GET" || (url.pathname !== "/admin/queues" && url.pathname !== "/admin/queues/")) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    try {
      const stats = await options.queue.stats();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ queues: [{ name: options.queueName, ...stats }] }, null, 2),
      );
    } catch (err) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "127.0.0.1", () => resolve());
  });

  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : options.port;

  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
