import { timingSafeEqual } from "node:crypto";
import * as grpc from "@grpc/grpc-js";
import { isConversationAction, WORKER_PROTOCOL_VERSION, workerServiceDefinition } from "@tandoor/protocol";
import type { AgentEvent, WorkerHandlers } from "@tandoor/protocol";
import type { WorkerConfig } from "./config.js";
import { DurableWorkerRuntime } from "./runtime.js";
import { InvalidAgentMessage } from "./conversation/messages.js";
import { ConversationIndexError } from "./conversation/conversation-index.js";
import { IncompleteInstructionBlock } from "./conversation/instructions.js";
import { parseMcpLoginIntent } from "@tandoor/shared/integration-connect";

function hasValidToken(metadata: grpc.Metadata, expected: string): boolean {
  const value = metadata.get("authorization")[0];
  if (typeof value !== "string" || !value.startsWith("Bearer ")) return false;
  const actual = Buffer.from(value.slice("Bearer ".length));
  const expectedBuffer = Buffer.from(expected);
  return actual.length === expectedBuffer.length && timingSafeEqual(actual, expectedBuffer);
}

function safeErrorDetail(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current !== undefined; depth++) {
    if (current instanceof Error) {
      messages.push(`${current.name}: ${current.message}`);
      current = current.cause;
    } else {
      messages.push(String(current));
      break;
    }
  }
  return messages
    .join(" | ")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(
      /([?&](?:access_token|refresh_token|id_token|client_secret|api_key|token|code|state)=)[^&#\s]+/gi,
      "$1[redacted]",
    )
    .replace(
      /(["']?(?:access_token|refresh_token|id_token|client_secret|api_key|authorization|password)["']?\s*[:=]\s*["']?)[^"',\s}]+/gi,
      "$1[redacted]",
    )
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,})\b/g, "[redacted]")
    .slice(0, 600);
}

export async function startWorkerServer(config: WorkerConfig): Promise<{
  close(): Promise<void>;
}> {
  const runtime = await DurableWorkerRuntime.open(config);
  const server = new grpc.Server({
    "grpc.max_receive_message_length": 32 * 1024 * 1024,
    "grpc.max_send_message_length": 64 * 1024 * 1024,
    interceptors: [(_method, call) => new grpc.ServerInterceptingCall(call, {
      start(next) {
        next({
          onReceiveMetadata(metadata, forward) {
            if (hasValidToken(metadata, config.authToken)) forward(metadata);
            else call.sendStatus({ code: grpc.status.UNAUTHENTICATED, details: "Unauthenticated" });
          },
        });
      },
    })],
  });

  const implementation: WorkerHandlers = {
    Health: (_call, callback) => {
      callback(null, { ready: true, version: WORKER_PROTOCOL_VERSION });
    },
    ControlConversation: async (call, callback) => {
      if (!isConversationAction(call.request.action)) {
        callback(null, {
          accepted: false,
          message: `Unsupported conversation action: ${call.request.action}`,
        });
        return;
      }
      try {
        const message = await runtime.controlConversation(
          call.request.conversationKey,
          call.request.action,
          call.request.instructions,
        );
        callback(null, { accepted: true, message });
      } catch (error) {
        callback(null, {
          accepted: false,
          message: error instanceof Error ? error.message : "The conversation action failed.",
        });
      }
    },
    StartGoogleLogin: async (call, callback) => {
      try {
        const result = await runtime.google.startGoogleLogin(call.request.email);
        callback(null, { accepted: true, error: "", ...result });
      } catch (error) {
        callback(null, {
          accepted: false,
          error: error instanceof Error ? error.message : "Could not start Google sign in.",
          sessionId: "",
          email: "",
          authUrl: "",
        });
      }
    },
    CompleteGoogleLogin: async (call, callback) => {
      try {
        await runtime.google.completeGoogleLogin(call.request.sessionId, call.request.authUrl);
        callback(null, { accepted: true, error: "" });
      } catch (error) {
        console.error(`Google sign-in completion failed: ${safeErrorDetail(error)}`);
        callback(null, {
          accepted: false,
          error: error instanceof Error ? error.message : "Could not finish Google sign in.",
        });
      }
    },
    CancelGoogleLogin: (call, callback) => {
      callback(null, { status: runtime.google.cancelGoogleLogin(call.request.sessionId) });
    },
    ListGoogleAccounts: async (_call, callback) => {
      try {
        const emails = await runtime.google.listGoogleAccounts();
        callback(null, { accepted: true, error: "", emails });
      } catch (error) {
        callback(null, { accepted: false, error: safeErrorDetail(error), emails: [] });
      }
    },
    DisconnectGoogleAccount: async (call, callback) => {
      try {
        await runtime.google.disconnectGoogleAccount(call.request.email);
        callback(null, { accepted: true, message: "" });
      } catch (error) {
        callback(null, { accepted: false, message: safeErrorDetail(error) });
      }
    },
    StartMcpLogin: async (call, callback) => {
      try {
        const result = await runtime.mcp.startLogin(call.request.serverName, parseMcpLoginIntent(call.request.intent));
        callback(null, {
          accepted: true,
          error: "",
          status: result.kind,
          ...(result.kind === "redirect" ? { authorizationUrl: result.authorizationUrl, state: result.state } : {}),
        });
      } catch (error) {
        callback(null, {
          accepted: false,
          error: safeErrorDetail(error),
        });
      }
    },
    CompleteMcpLogin: async (call, callback) => {
      try {
        if (call.request.oauthError) {
          await runtime.mcp.cancelLogin(call.request.serverName, call.request.state);
          throw new Error(call.request.oauthErrorDescription || call.request.oauthError);
        }
        await runtime.mcp.completeLogin(
          call.request.serverName,
          call.request.state,
          call.request.code,
          call.request.issuer || undefined,
        );
        callback(null, { accepted: true, error: "" });
      } catch (error) {
        await runtime.mcp.cancelLogin(call.request.serverName, call.request.state).catch(() => undefined);
        callback(null, {
          accepted: false,
          error: safeErrorDetail(error),
        });
      }
    },
    CancelMcpLogin: async (call, callback) => {
      try {
        const cancelled = await runtime.mcp.cancelLogin(call.request.serverName, call.request.state);
        callback(null, {
          status: cancelled ? "cancelled" : "not_pending",
          error: "",
        });
      } catch (error) {
        callback(null, { status: "unspecified", error: safeErrorDetail(error) });
      }
    },
    LogoutMcp: async (call, callback) => {
      try {
        const result = await runtime.mcp.logout(call.request.serverName);
        callback(null, {
          accepted: true,
          error: "",
          wasConnected: result.wasConnected,
          cancelledLogin: result.cancelledLogin,
        });
      } catch (error) {
        callback(null, {
          accepted: false,
          error: safeErrorDetail(error),
          wasConnected: false,
          cancelledLogin: false,
        });
      }
    },
    ReloadGitHubMcp: async (_call, callback) => {
      try {
        await runtime.mcp.reloadGitHub();
        callback(null, { accepted: true, message: "" });
      } catch (error) {
        callback(null, { accepted: false, message: safeErrorDetail(error) });
      }
    },
    WatchIntegrationRequests: (call) => {
      const detach = runtime.integrations.subscribe((request) => {
        if (!call.destroyed) call.write(request);
      });
      let detached = false;
      const stop = () => {
        if (detached) return;
        detached = true;
        detach();
      };
      call.on("cancelled", stop);
      call.on("close", stop);
    },
    ResolveIntegrationRequest: (call, callback) => {
      callback(null, { accepted: runtime.integrations.resolve(call.request) });
    },
    AdmitMessage: async (call, callback) => {
      const { message, onlyIfIdle } = call.request;
      if (!message?.requestId || !message.conversationKey) {
        callback({ code: grpc.status.INVALID_ARGUMENT, message: "A message and its request and conversation IDs are required." });
        return;
      }
      try {
        callback(null, await runtime.messages.admit(message, onlyIfIdle));
      } catch (error) {
        // Persisted data needs repair; don't retry or include raw JSON parser output in the RPC.
        if (error instanceof ConversationIndexError || error instanceof IncompleteInstructionBlock) {
          callback({ code: grpc.status.FAILED_PRECONDITION, message: error.message });
          return;
        }
        callback({
          code: error instanceof InvalidAgentMessage ? grpc.status.INVALID_ARGUMENT : grpc.status.INTERNAL,
          message: safeErrorDetail(error),
        });
      }
    },
    InspectMessage: async (call, callback) => {
      try { callback(null, await runtime.messages.inspect(call.request)); }
      catch (error) { callback({ code: grpc.status.INTERNAL, message: safeErrorDetail(error) }); }
    },
    CancelMessage: async (call, callback) => {
      try { callback(null, { accepted: await runtime.messages.cancel(call.request, call.request.queuedOnly) }); }
      catch (error) { callback({ code: grpc.status.INTERNAL, message: safeErrorDetail(error) }); }
    },
    WatchMessage: (call) => {
      const requestId = call.request.requestId;
      const controller = new AbortController();
      const emit = (event: AgentEvent) => { if (!call.destroyed) call.write(event); };
      call.on("cancelled", () => controller.abort(new Error("Response observer disconnected.")));
      emit({ requestId, started: {} });
      void runtime.messages
        .watch(call.request, (text) => emit({ requestId, textUpdate: { text } }), controller.signal)
        .then(({ attachments, ...completed }) => {
          for (const attachment of attachments) emit({ requestId, attachment });
          emit({ requestId, completed });
        })
        .catch((error: unknown) => {
          if (!call.destroyed) {
            const detail = safeErrorDetail(error);
            console.error(`Agent submission ${requestId} failed: ${detail}`);
            emit({
              requestId,
              failed: {
                message: detail
                  ? `The agent could not complete this request. ${detail}`
                  : "The agent could not complete this request.",
                code: "agent_error",
              },
            });
          }
        })
        .finally(() => {
          if (!call.destroyed) call.end();
        });
    },
  };

  server.addService(workerServiceDefinition, implementation);
  await new Promise<void>((resolve, reject) => {
    server.bindAsync(
      `0.0.0.0:${config.port}`,
      grpc.ServerCredentials.createInsecure(),
      (error) => (error ? reject(error) : resolve()),
    );
  });
  return {
    async close() {
      // Long-lived integration/response observers must not hold shutdown open.
      server.forceShutdown();
      await runtime.close();
    },
  };
}
