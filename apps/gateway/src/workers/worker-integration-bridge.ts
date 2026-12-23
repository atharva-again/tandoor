import { workerMetadata, type IntegrationRequest, type WorkerClient } from "@tandoor/protocol";
import type { WorkerScope } from "@tandoor/shared/scope";
import { dispatchIntegration, type ServiceIntegration } from "../integrations/integration-routing.js";
import { unary } from "./worker-client.js";

export type { IntegrationHandler, ServiceIntegration } from "../integrations/integration-routing.js";

/** Authenticated service channel only; Telegram presentation and delivery have separate owners. */
export class WorkerIntegrationBridge {
  private readonly watchers = new Map<string, {
    worker: WorkerClient;
    stream?: ReturnType<WorkerClient["watchIntegrationRequests"]>;
    retry?: NodeJS.Timeout;
  }>();
  private stopping = false;

  private services?: ReadonlyMap<string, ServiceIntegration>;

  start(services: Record<string, ServiceIntegration>): void {
    if (this.services) throw new Error("Gateway integrations already started.");
    this.services = new Map(Object.entries(services));
  }

  watchWorker(scope: WorkerScope, worker: WorkerClient): void {
    const services = this.services;
    if (!services) throw new Error("Start gateway integrations before connecting workers.");
    const key = `${scope.kind}:${scope.id}`;
    let entry = this.watchers.get(key);
    if (entry && entry.worker !== worker) {
      entry.stream?.cancel();
      if (entry.retry) clearTimeout(entry.retry);
      entry = undefined;
    }
    if (!entry) {
      entry = { worker };
      this.watchers.set(key, entry);
    }
    const watcher = entry;
    if (this.stopping || watcher.stream || watcher.retry) return;
    const stream = worker.watchIntegrationRequests({}, workerMetadata(worker));
    watcher.stream = stream;
    const restart = () => {
      if (this.watchers.get(key) !== watcher || watcher.stream !== stream) return;
      delete watcher.stream;
      if (this.stopping) return;
      watcher.retry = setTimeout(() => {
        delete watcher.retry;
        this.watchWorker(scope, worker);
      }, 1_000);
      watcher.retry.unref?.();
    };
    stream.on("data", (request: IntegrationRequest) => {
      void this.handle(scope, worker, request, services).catch((error: unknown) =>
        console.error("Integration request failed:", error instanceof Error ? error.message : error));
    });
    stream.on("end", restart);
    stream.on("error", restart);
  }

  private async handle(
    scope: WorkerScope,
    worker: WorkerClient,
    request: IntegrationRequest,
    services: ReadonlyMap<string, ServiceIntegration>,
  ): Promise<void> {
    let resolution:
      | { accepted: true; payloadJson: string; error: "" }
      | { accepted: false; payloadJson: ""; error: string };
    try {
      const payloadJson = await dispatchIntegration(services, scope, request);
      resolution = { accepted: true, payloadJson, error: "" };
    } catch (error) {
      const message = error instanceof Error ? error.message : "The integration request failed.";
      resolution = { accepted: false, payloadJson: "", error: message };
    }
    await unary(worker, "resolveIntegrationRequest", { requestId: request.requestId, ...resolution });
  }

  stop(): void {
    this.stopping = true;
    for (const watcher of this.watchers.values()) {
      if (watcher.retry) clearTimeout(watcher.retry);
      watcher.stream?.cancel();
    }
    this.watchers.clear();
  }
}
