import path from "node:path";
import { catalog } from "./catalog.js";
import { config } from "./config.js";
import { Gatekeeper } from "./gatekeeper.js";
import { SandboxClient } from "./sandbox/client.js";
import { Store } from "./store.js";

export interface Runtime {
  store: Store;
  sandbox: SandboxClient;
  gatekeeper: Gatekeeper;
  close: () => Promise<void>;
}

export function createRuntime(opts: { audit?: boolean; ttlMs?: number; now?: () => number; timeScale?: number } = {}): Runtime {
  const store = new Store({
    confirmationTtlMs: opts.ttlMs ?? config.confirmationTtlMs,
    auditFile: opts.audit === false ? undefined : path.join(config.logDir, "audit.jsonl"),
    now: opts.now,
    timeScale: opts.timeScale ?? config.orderTimeScale,
  });
  const sandbox = new SandboxClient(catalog);
  const gatekeeper = new Gatekeeper({ store, sandbox, snapshot: catalog });
  return {
    store,
    sandbox,
    gatekeeper,
    close: async () => {
      await sandbox.close();
    },
  };
}
