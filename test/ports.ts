import net from "node:net";
import type { AddressInfo } from "node:net";

/** A port the OS has just confirmed free; tests run in parallel, so fixed ranges collide. */
export function freePort(): Promise<number> {
  const s = net.createServer();
  return new Promise((resolve, reject) => {
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}
