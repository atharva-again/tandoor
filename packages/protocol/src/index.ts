import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import type { ProtoGrpcType } from "../generated/worker.js";
import type { AgentEvent__Output } from "../generated/tandoor/v1/AgentEvent.js";
import type { WorkerClient } from "../generated/tandoor/v1/Worker.js";
import type { MessageReceipt__Output } from "../generated/tandoor/v1/MessageReceipt.js";
import type { GoogleLoginCancelResponse__Output } from "../generated/tandoor/v1/GoogleLoginCancelResponse.js";

export type { WorkerClient, WorkerHandlers } from "../generated/tandoor/v1/Worker.js";
export type { AgentMessage__Output as AgentMessage } from "../generated/tandoor/v1/AgentMessage.js";
export type { AgentEvent, AgentEvent__Output as WireAgentEvent } from "../generated/tandoor/v1/AgentEvent.js";
export type { TelegramAttachment__Output as TelegramAttachment } from "../generated/tandoor/v1/TelegramAttachment.js";
export type { MessageReference__Output as MessageReference } from "../generated/tandoor/v1/MessageReference.js";
export type { MessageReceipt__Output as MessageReceipt } from "../generated/tandoor/v1/MessageReceipt.js";
export type { HealthResponse__Output as HealthResponse } from "../generated/tandoor/v1/HealthResponse.js";
export type { IntegrationRequest__Output as IntegrationRequest } from "../generated/tandoor/v1/IntegrationRequest.js";
export type { IntegrationRequestResolution__Output as IntegrationRequestResolution } from "../generated/tandoor/v1/IntegrationRequestResolution.js";
export type { GoogleLoginStartResponse__Output as GoogleLoginStartResponse } from "../generated/tandoor/v1/GoogleLoginStartResponse.js";
export type { GoogleLoginCancelResponse__Output as GoogleLoginCancelResponse } from "../generated/tandoor/v1/GoogleLoginCancelResponse.js";

const conversationActions = ["session", "reset", "abort", "compact"] as const;
export type ConversationAction = (typeof conversationActions)[number];
const actions: ReadonlySet<string> = new Set(conversationActions);
export const isConversationAction = (value: string): value is ConversationAction => actions.has(value);

export type GoogleLoginCancelStatus = Exclude<GoogleLoginCancelResponse__Output["status"], "unspecified">;

export function isAdmitted({ status }: MessageReceipt__Output): boolean {
  return status === "queued" || status === "running" || status === "completed" || status === "unanswered";
}

/** Narrow the generated oneof once, rather than having feature code guess from optional fields. */
export function decodeEvent(wire: AgentEvent__Output) {
  switch (wire.event) {
    case "started":
      if (wire.started != null) return { type: wire.event, data: wire.started } as const;
      break;
    case "textUpdate":
      if (wire.textUpdate != null) return { type: wire.event, data: wire.textUpdate } as const;
      break;
    case "completed":
      if (wire.completed != null) return { type: wire.event, data: wire.completed } as const;
      break;
    case "failed":
      if (wire.failed != null) return { type: wire.event, data: wire.failed } as const;
      break;
    case "attachment":
      if (wire.attachment != null) return { type: wire.event, data: wire.attachment } as const;
      break;
  }
  throw new Error("The worker sent an incomplete event.");
}

export const WORKER_PROTOCOL_VERSION = "13";

const protoPath = fileURLToPath(import.meta.resolve("@tandoor/protocol/worker.proto"));
const definition = protoLoader.loadSync(protoPath, {
  longs: Number, enums: String, defaults: true, oneofs: true,
});
const { Worker } = (grpc.loadPackageDefinition(definition) as unknown as ProtoGrpcType).tandoor.v1;
const clientMetadata = new WeakMap<WorkerClient, grpc.Metadata>();

export function createWorkerClient(address: string, token: string): WorkerClient {
  const client = new Worker(address, grpc.credentials.createInsecure(), {
    "grpc.max_send_message_length": 32 * 1024 * 1024,
    "grpc.max_receive_message_length": 64 * 1024 * 1024,
  });
  const metadata = new grpc.Metadata();
  metadata.set("authorization", `Bearer ${token}`);
  clientMetadata.set(client, metadata);
  return client;
}

export function workerMetadata(client: WorkerClient): grpc.Metadata {
  const metadata = clientMetadata.get(client);
  if (!metadata) throw new Error("Missing worker authentication metadata.");
  return metadata;
}

export const workerServiceDefinition = Worker.service;
