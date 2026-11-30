import type { WorkerScope } from "../../shared/src/scope.js";

export type VoiceEndpointLease = {
  url: string;
  token: string;
  invalidate(reason: "network" | "authorization"): void;
};

export type VoiceServiceConnection = (scope: WorkerScope) => Promise<VoiceEndpointLease>;

/** The current configuration cannot serve a job; polling will not make it ready. */
export class VoiceServiceNotConfigured extends Error {}
