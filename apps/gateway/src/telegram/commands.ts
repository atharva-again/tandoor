import type { Context } from "grammy";
import type { ConversationAction } from "@tandoor/protocol";
import { MCP_SIGN_IN_NAMES, type McpSignInService } from "@tandoor/shared/mcp-config";
import { conversationKey, workerScope, type TelegramMessageIdentity } from "@tandoor/shared/scope";
import { sendRichMarkdownMessage, splitTelegramText } from "./message-formatting.js";
import type { HearMessageOptions } from "./base.js";
import { unary, type ConnectWorker } from "../workers/worker-client.js";
import type { TelegramUI } from "./ui.js";
import type { TelegramGoogleAuth } from "./google-auth.js";
import type { TelegramSchedulingIntegration } from "./scheduling-integration.js";
import type { TelegramMcpAuth } from "./mcp-auth.js";
import type { BrowserService } from "../browser/browser-service.js";
import { startCommandDraft, startTyping, type UpdateCommandDraft } from "./response-presenter.js";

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
  { command: "login_posthog", description: "Connect PostHog" },
  { command: "logout_posthog", description: "Disconnect PostHog" },
  { command: "cancel_login_posthog", description: "Cancel PostHog Sign-In" },
];

const MCP_DISCONNECT_MESSAGES: Record<McpSignInService, string> = {
  github: "GitHub is disconnected from Tandoor. To revoke the grant on GitHub too, remove the app in your GitHub settings.",
  metakip: "Metakip is disconnected. To remove Tandoor’s access completely, remove it from your connected apps in Metakip.",
  cloudflare: "Cloudflare is disconnected from Tandoor. To revoke the grant on Cloudflare too, go to Manage OAuth authorizations in your Cloudflare dashboard profile.",
  posthog: "PostHog is disconnected from Tandoor. To revoke the grant completely, remove Tandoor from your connected apps in PostHog.",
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
    let updateDraft: UpdateCommandDraft | undefined;
    const reply = async (text: string) => {
      await updateDraft?.(text);
      await ui.reply(ctx, identity, text);
    };
    const worker = () => connectWorker(workerScope(identity));
    const startDraft = async () => {
      if (ctx.message) updateDraft = await startCommandDraft(ui, identity.chatId, ctx.message.message_id);
    };
    const runMcpTask = async (task: (start: () => Promise<void>) => Promise<void>) => {
      let stopTyping: (() => void) | undefined;
      try {
        await task(async () => {
          stopTyping = startTyping(ui, identity.chatId);
          await startDraft();
        });
      } catch (error) {
        await reply(`Tandoor: ${error instanceof Error ? error.message : "The MCP command failed."}`).catch(() => undefined);
      } finally {
        stopTyping?.();
      }
    };
    const control = async (action: ConversationAction) => {
      const client = await worker();
      return unary(client, "controlConversation", { conversationKey: key, action, instructions: args });
    };
    const loginMcp = (service: McpSignInService) => {
      const label = MCP_SIGN_IN_NAMES[service];
      void runMcpTask(async (start) => {
        await start();
        if (await mcpAuth.begin(identity, service, "explicit", updateDraft) === "connected") {
          await reply(`${label} is already connected.`);
        }
      });
    };
    const logoutMcp = (service: McpSignInService) => {
      const label = MCP_SIGN_IN_NAMES[service];
      void runMcpTask(async (start) => {
        const { wasConnected, cancelledLogin } = await mcpAuth.logout(identity, service, start);
        await reply(wasConnected
          ? MCP_DISCONNECT_MESSAGES[service]
          : cancelledLogin
            ? `${label} sign-in cancelled; it was not connected.`
            : `${label} was not connected to Tandoor.`);
      });
    };
    const cancelLoginMcp = (service: McpSignInService) => {
      const label = MCP_SIGN_IN_NAMES[service];
      void runMcpTask(async (start) => {
        const cancelled = await mcpAuth.cancel(identity, service, start);
        await reply(cancelled === "cancelled"
          ? `${label} sign-in cancelled.`
          : `No ${label} sign-in is pending; it may already have completed.`);
      });
    };
    const handlers: Record<string, () => void | Promise<void>> = {
      start: () => reply("Hi! I’m Tandoor, your AI assistant in Telegram. Send a question, file, image, or a task to schedule.\n\nConnect Google Workspace with /login_google, Metakip with /login_metakip, GitHub with /login_github, Cloudflare with /login_cloudflare, or PostHog with /login_posthog. Use /help for commands."),
      help: () => reply(["Send Tandoor a private message to chat.", "", ...TELEGRAM_COMMANDS.map((item) => `/${item.command}: ${item.description}`)].join("\n")),
      scheduled: async () => {
        const text = await scheduling.command(workerScope(identity), identity, args);
        for (const chunk of splitTelegramText(text)) await reply(chunk);
      },
      browser_disconnect: async () => {
        if (!this.options.browser) return reply("Tandoor’s hosted browser is not configured.");
        await startDraft();
        await reply(await this.options.browser.disconnect(String(identity.senderId), args));
      },
      login_google: async () => {
        if (!this.options.googleLoginEnabled) {
          await reply("Google sign in needs TANDOOR_GOOGLE_OAUTH_WEB_CLIENT_FILE configured. Restart Tandoor after setting it.");
        } else {
          await startDraft();
          await google.beginGoogleLoginPrompt(identity, await worker(), undefined, updateDraft);
        }
      },
      logout_google: async () => {
        await startDraft();
        await google.showGoogleLogoutAccounts(identity, undefined, updateDraft);
      },
      login_metakip: () => loginMcp("metakip"),
      logout_metakip: () => logoutMcp("metakip"),
      cancel_login_metakip: () => cancelLoginMcp("metakip"),
      login_github: () => loginMcp("github"),
      logout_github: () => logoutMcp("github"),
      login_cloudflare: () => loginMcp("cloudflare"),
      logout_cloudflare: () => logoutMcp("cloudflare"),
      login_posthog: () => loginMcp("posthog"),
      logout_posthog: () => logoutMcp("posthog"),
      cancel_login_posthog: () => cancelLoginMcp("posthog"),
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
