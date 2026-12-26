import { Worker } from "node:worker_threads";
import { config } from "../config.js";
import type {
  CartValidationResult,
  CatalogSnapshot,
  Constraints,
  FilterResult,
  PriceResult,
} from "../types.js";
import type { CartEvalConstraints } from "../policy.js";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  op: string;
}

export class SandboxError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Client for the computation sandbox. The worker gets a frozen snapshot of
 * structured catalog fields only (never free-text descriptions, never env,
 * never network/DB handles). Every call has a hard timeout; on timeout the
 * worker is terminated.
 */
export class SandboxClient {
  private worker: Worker | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(
    private snapshot: CatalogSnapshot,
    private timeoutMs: number = config.sandboxTimeoutMs,
    private speedKph: number = config.travelSpeedKph,
  ) {}

  private spawn(): Worker {
    // Structured fields only — strip restaurant descriptions from the snapshot
    // before it crosses into the sandbox.
    const safeSnapshot: CatalogSnapshot = {
      ...this.snapshot,
      restaurants: this.snapshot.restaurants.map((r) => ({
        ...r,
        description: "",
      })),
    };
    const isTs = import.meta.url.endsWith(".ts");
    const url = new URL(isTs ? "./worker.ts" : "./worker.js", import.meta.url);
    const worker = new Worker(url, {
      workerData: { snapshot: safeSnapshot, speedKph: this.speedKph },
      resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    });
    worker.on("message", (msg: { id: number; ok: boolean; result?: unknown; error?: { code: string; message: string } }) => {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new SandboxError(msg.error?.code ?? "SANDBOX_ERROR", msg.error?.message ?? "sandbox error"));
    });
    const failAll = (err: Error) => {
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
        this.pending.delete(id);
      }
      if (this.worker === worker) this.worker = null;
    };
    worker.on("error", (err) => failAll(new SandboxError("SANDBOX_CRASH", err.message)));
    worker.on("exit", (code) => {
      if (code !== 0) failAll(new SandboxError("SANDBOX_EXIT", `sandbox exited with code ${code}`));
      if (this.worker === worker) this.worker = null;
    });
    this.worker = worker;
    return worker;
  }

  private call<T>(op: string, payload: Record<string, unknown>): Promise<T> {
    if (!this.worker) this.spawn();
    const worker = this.worker!;
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SandboxError("SANDBOX_TIMEOUT", `sandbox op '${op}' exceeded ${this.timeoutMs}ms`));
        // A timed-out worker may be stuck in a loop: kill and respawn lazily.
        void worker.terminate().finally(() => {
          if (this.worker === worker) this.worker = null;
        });
        for (const [pid, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new SandboxError("SANDBOX_TIMEOUT", `sandbox op '${p.op}' aborted after worker timeout`));
          this.pending.delete(pid);
        }
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, op });
      worker.postMessage({ id, op, ...payload });
    });
  }

  filter(constraints: Constraints): Promise<FilterResult> {
    return this.call<FilterResult>("filter", { constraints });
  }

  price(payload: { items: { dishId: string; quantity: number }[]; restaurantId?: string; city?: string; address?: string }): Promise<PriceResult> {
    return this.call<PriceResult>("price", { payload });
  }

  validateCart(payload: {
    items: { dishId: string; quantity: number }[];
    restaurantId?: string;
    city?: string;
    address?: string;
    constraints?: CartEvalConstraints;
  }): Promise<CartValidationResult> {
    return this.call<CartValidationResult>("validateCart", { payload });
  }

  async ping(): Promise<boolean> {
    const r = await this.call<{ pong: boolean }>("ping", {});
    return r.pong === true;
  }

  async close(): Promise<void> {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new SandboxError("SANDBOX_CLOSED", "sandbox closed"));
    }
    this.pending.clear();
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      await w.terminate();
    }
  }
}
