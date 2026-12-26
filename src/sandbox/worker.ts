/**
 * Sandbox worker — trusted, deterministic computation only.
 *
 * Runs the dish filter and price/total/ETA math inside an isolated Worker
 * thread with restricted resources (no env, memory limits, terminated on
 * timeout by the client). It never decides whether untrusted input is
 * malicious — that is the Input Firewall / Sentinel's job.
 */
import { parentPort, workerData } from "node:worker_threads";
import type { CatalogSnapshot, Constraints } from "../types.ts";
import type { CartInput } from "../policy.js";
import { filterDishes, priceCart } from "../policy.ts";
import type { CartEvalConstraints } from "../policy.ts";

interface InitData {
  snapshot: CatalogSnapshot;
  speedKph: number;
}

const init = workerData as InitData;
const snapshot = init.snapshot;

type Request =
  | { id: number; op: "filter"; constraints: Constraints }
  | { id: number; op: "price"; payload: CartInput }
  | { id: number; op: "validateCart"; payload: CartInput & { constraints?: CartEvalConstraints } }
  | { id: number; op: "ping" };

if (!parentPort) throw new Error("sandbox worker must run inside a Worker");

parentPort.on("message", (msg: Request) => {
  try {
    let result: unknown;
    switch (msg.op) {
      case "filter":
        result = filterDishes(snapshot, msg.constraints ?? {}, init.speedKph);
        break;
      case "price":
        result = priceCart(snapshot, msg.payload, init.speedKph);
        break;
      case "validateCart":
        result = priceCart(snapshot, msg.payload, init.speedKph, msg.payload.constraints);
        break;
      case "ping":
        result = { pong: true };
        break;
      default:
        throw new Error(`unknown sandbox op`);
    }
    parentPort!.postMessage({ id: msg.id, ok: true, result });
  } catch (err) {
    parentPort!.postMessage({
      id: msg.id,
      ok: false,
      error: { code: "SANDBOX_ERROR", message: err instanceof Error ? err.message : String(err) },
    });
  }
});
