import type { Context } from "grammy";
import type { ConversationAction } from "../../shared/src/grpc.js";
import { conversationKey, workerScope, type TelegramMessageIdentity } from "../../shared/src/scope.js";
import { sendRichMarkdownMessage } from "./telegram-message-formatting.js";
import type { HearMessageOptions } from "./telegram-base.js";
import { unary, type ConnectWorker } from "./worker-client.js";
import type { TelegramUI } from "./telegram-ui.js";
import type { TelegramGoogleAuth } from "./telegram-google-auth.js";
import type { TelegramSchedulingIntegration } from "./telegram-scheduling-integration.js";
import type { TelegramMcpAuth } from "./telegram-mcp-auth.js";

export const TELEGRAM_COMMANDS = [
  { command: "start", description: "Start Tandoor" },
  { command: "help", description: "Show Help" },
  { command: "new", description: "Start A Fresh Conversation" },
  { command: "compact", description: "Compact Conversation Context" },
  { command: "abort", description: "Stop The Current Run" },
  { command: "session", description: "Show Session Details And Usage" },
  { command: "scheduled", description: "View Or Cancel Scheduled Work" },
  { command: "login_google", description: "Connect A Google Account" },
  { command: "logout_google", description: "Disconnect A Google Account" },
  { command: "cancel_google_login", description: "Cancel Google Sign-In" },
  { command: "login_metakip", description: "Connect Metakip" },
  { command: "logout_metakip", description: "Disconnect Metakip" },
  { command: "cancel_login_metakip", description: "Cancel Metakip Sign-In" },
];

export class TelegramCommands {
  constructor(private readonly options: {
    ui: TelegramUI;
    connectWorker: ConnectWorker;
    google: TelegramGoogleAuth;
    scheduling: TelegramSchedulingIntegration;
    mcpAuth: TelegramMcpAuth;
    googleLoginEnabled: boolean;
    playback?: HearMessageOptions;
  }) {}

  async handle(
    ctx: Context, identity: TelegramMessageIdentity, command: { name: string; args: string },
  ): Promise<boolean> {
    const { ui, connectWorker, google, scheduling, mcpAuth } = this.options;
    const { name, args } = command;
    const key = conversationKey(identity);
    const reply = (text: string) => ui.reply(ctx, identity, text);
    const worker = () => connectWorker(workerScope(identity));
    const runMcpTask = (
      startingMessage: string,
      task: (announceStarting: () => Promise<void>) => Promise<void>,
    ) => {
      void (async () => {
        try {
          await task(() =>
            ui.bot.api.sendMessage(identity.chatId, startingMessage).then(() => undefined).catch(() => undefined),
          );
        } catch (error) {
          await ui.bot.api.sendMessage(
            identity.chatId,
            `Tandoor: ${error instanceof Error ? error.message : "The MCP command failed."}`,
          ).catch(() => undefined);
        }
      })();
    };
    const control = async (action: ConversationAction) => {
      const client = await worker();
      return unary(client, "controlConversation", { conversationKey: key, action, instructions: args });
    };
    const handlers: Record<string, () => Promise<void>> = {
      start: () => reply("Hi! I’m Tandoor, your AI assistant in Telegram. Send a question, file, image, or a task to schedule.\n\nConnect Google Workspace with /login_google. Connect Metakip with /login_metakip. Use /help for commands."),
      help: () => reply(["Send Tandoor a private message to chat.", "", ...TELEGRAM_COMMANDS.map((item) => `/${item.command}: ${item.description}`)].join("\n")),
      scheduled: async () => reply(await scheduling.command(workerScope(identity), identity, args)),
      login_google: async () => {
        if (!this.options.googleLoginEnabled) {
          await reply("Google sign in needs TANDOOR_GOOGLE_OAUTH_WEB_CLIENT_FILE configured. Restart Tandoor after setting it.");
        } else {
          await google.beginGoogleLoginPrompt(identity, await worker());
        }
      },
      logout_google: async () => google.showGoogleLogoutAccounts(identity),
      login_metakip: async () => {
        runMcpTask("Starting Metakip sign-in…", (announce) => mcpAuth.begin(identity, "metakip", announce));
      },
      logout_metakip: async () => {
        runMcpTask("Disconnecting Metakip…", async (announce) => {
          const result = await mcpAuth.logout(identity, "metakip", announce);
          await ui.bot.api.sendMessage(identity.chatId, result.wasConnected
            ? "Metakip is disconnected. To remove Tandoor’s access completely, remove it from your connected apps in Metakip."
            : result.cancelledLogin
              ? "Metakip sign-in cancelled; it was not connected."
              : "Metakip was not connected to Tandoor.");
        });
      },
      cancel_login_metakip: async () => {
        runMcpTask("Cancelling Metakip sign-in…", async (announce) => {
          const cancelled = await mcpAuth.cancel(identity, "metakip", announce);
          await ui.bot.api.sendMessage(identity.chatId, cancelled === "cancelled"
            ? "Metakip sign-in cancelled."
            : "No Metakip sign-in is pending; it may already have completed.");
        });
      },
      cancel_google_login: () => reply("No Google sign-in is waiting for input. Use /login_google to connect Google."),
    };
    const actions: Record<string, ConversationAction> = { new: "reset", compact: "compact", abort: "abort", session: "session" };
    const action = actions[name];
    if (!handlers[name] && !action) return false;
    try {
      if (action) {
        const result = await control(action);
        if (result.accepted && action === "session") await sendRichMarkdownMessage(ctx, identity, result.message, this.options.playback);
        else await reply(result.accepted ? result.message : `Tandoor: ${result.message}`);
      } else {
        await handlers[name]!();
      }
    } catch (error) {
      await reply(`Tandoor: ${error instanceof Error ? error.message : "The command failed."}`);
    }
    return true;
  }
}
