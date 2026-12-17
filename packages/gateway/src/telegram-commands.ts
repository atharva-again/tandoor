import type { Context } from "grammy";
import type { ConversationAction } from "../../shared/src/grpc.js";
import { MCP_SIGN_IN_NAMES, type McpSignInService } from "../../shared/src/mcp-config.js";
import { conversationKey, workerScope, type TelegramMessageIdentity } from "../../shared/src/scope.js";
import { sendRichMarkdownMessage, splitTelegramText } from "./telegram-message-formatting.js";
import type { HearMessageOptions } from "./telegram-base.js";
import { unary, type ConnectWorker } from "./worker-client.js";
import type { TelegramUI } from "./telegram-ui.js";
import type { TelegramGoogleAuth } from "./telegram-google-auth.js";
import type { TelegramSchedulingIntegration } from "./telegram-scheduling-integration.js";
import type { TelegramMcpAuth } from "./telegram-mcp-auth.js";
import type { BrowserService } from "./browser-service.js";

export const TELEGRAM_COMMANDS = [
  { command: "start", description: "Start Tandoor" },
  { command: "help", description: "Show Help" },
  { command: "new", description: "Start A Fresh Conversation" },
  { command: "compact", description: "Compact Conversation Context" },
  { command: "abort", description: "Stop The Current Run" },
  { command: "session", description: "Show Session Details And Usage" },
  { command: "scheduled", description: "View And Manage Scheduled Work" },
  { command: "browser_disconnect", description: "View Or Disconnect Website Accounts" },
  { command: "login_google", description: "Connect A Google Account" },
  { command: "logout_google", description: "Disconnect A Google Account" },
  { command: "cancel_google_login", description: "Cancel Google Sign-In" },
  { command: "login_metakip", description: "Connect Metakip" },
  { command: "logout_metakip", description: "Disconnect Metakip" },
  { command: "cancel_login_metakip", description: "Cancel Metakip Sign-In" },
  { command: "login_github", description: "Connect A GitHub Account" },
  { command: "logout_github", description: "Disconnect A GitHub Account" },
  { command: "login_cloudflare", description: "Connect A Cloudflare Account" },
  { command: "logout_cloudflare", description: "Disconnect A Cloudflare Account" },
];

const MCP_DISCONNECT_MESSAGES: Record<McpSignInService, string> = {
  github: "GitHub is disconnected from Tandoor. To revoke the grant on GitHub too, remove the app in your GitHub settings.",
  metakip: "Metakip is disconnected. To remove Tandoor’s access completely, remove it from your connected apps in Metakip.",
  cloudflare: "Cloudflare is disconnected from Tandoor. To revoke the grant on Cloudflare too, go to Manage OAuth authorizations in your Cloudflare dashboard profile.",
};

export class TelegramCommands {
  constructor(private readonly options: {
    ui: TelegramUI;
    connectWorker: ConnectWorker;
    google: TelegramGoogleAuth;
    scheduling: TelegramSchedulingIntegration;
    mcpAuth: TelegramMcpAuth;
    googleLoginEnabled: boolean;
    browser?: BrowserService;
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
    const loginMcp = (service: McpSignInService) => {
      const label = MCP_SIGN_IN_NAMES[service];
      runMcpTask(`Starting ${label} sign-in…`, async (announce) => {
        await announce();
        if (await mcpAuth.begin(identity, service, "explicit") === "connected") {
          await ui.bot.api.sendMessage(identity.chatId, `${label} is already connected.`);
        }
      });
    };
    const logoutMcp = (service: McpSignInService) => {
      const label = MCP_SIGN_IN_NAMES[service];
      runMcpTask(`Disconnecting ${label}…`, async (announce) => {
        const { wasConnected, cancelledLogin } = await mcpAuth.logout(identity, service, announce);
        await ui.bot.api.sendMessage(identity.chatId, wasConnected
          ? MCP_DISCONNECT_MESSAGES[service]
          : cancelledLogin
            ? `${label} sign-in cancelled; it was not connected.`
            : `${label} was not connected to Tandoor.`);
      });
    };
    const handlers: Record<string, () => void | Promise<void>> = {
      start: () => reply("Hi! I’m Tandoor, your AI assistant in Telegram. Send a question, file, image, or a task to schedule.\n\nConnect Google Workspace with /login_google, Metakip with /login_metakip, GitHub with /login_github, or Cloudflare with /login_cloudflare. Use /help for commands."),
      help: () => reply(["Send Tandoor a private message to chat.", "", ...TELEGRAM_COMMANDS.map((item) => `/${item.command}: ${item.description}`)].join("\n")),
      scheduled: async () => {
        const text = await scheduling.command(workerScope(identity), identity, args);
        for (const chunk of splitTelegramText(text)) await reply(chunk);
      },
      browser_disconnect: async () => reply(this.options.browser
        ? await this.options.browser.disconnect(String(identity.senderId), args)
        : "Tandoor’s hosted browser is not configured."),
      login_google: async () => {
        if (!this.options.googleLoginEnabled) {
          await reply("Google sign in needs TANDOOR_GOOGLE_OAUTH_WEB_CLIENT_FILE configured. Restart Tandoor after setting it.");
        } else {
          await google.beginGoogleLoginPrompt(identity, await worker());
        }
      },
      logout_google: async () => google.showGoogleLogoutAccounts(identity),
      login_metakip: () => loginMcp("metakip"),
      logout_metakip: () => logoutMcp("metakip"),
      cancel_login_metakip: async () => {
        runMcpTask("Cancelling Metakip sign-in…", async (announce) => {
          const cancelled = await mcpAuth.cancel(identity, "metakip", announce);
          await ui.bot.api.sendMessage(identity.chatId, cancelled === "cancelled"
            ? "Metakip sign-in cancelled."
            : "No Metakip sign-in is pending; it may already have completed.");
        });
      },
      login_github: () => loginMcp("github"),
      logout_github: () => logoutMcp("github"),
      login_cloudflare: () => loginMcp("cloudflare"),
      logout_cloudflare: () => logoutMcp("cloudflare"),
      cancel_google_login: () => reply("No Google sign-in is waiting for input. Use /login_google to connect Google."),
    };
    const actions: Record<string, ConversationAction> = { new: "reset", compact: "compact", abort: "abort", session: "session" };
    const action = actions[name];
    if (!handlers[name] && !action) return false;
    try {
      if (action) {
        if (action === "abort" || action === "reset") await this.options.browser?.cancel(String(identity.senderId));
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
