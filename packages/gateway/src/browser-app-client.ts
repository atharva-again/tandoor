/// <reference lib="dom" />
import { createElement as h, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { KernelManagedAuth, type Appearance, type ColorScheme } from "@onkernel/managed-auth-react";
import type { BrowserAppStart, BrowserAppStatus, BrowserHandoffFinish } from "../../shared/src/browser-contract.js";
import "@onkernel/managed-auth-react/styles.css";

type AppView = Extract<BrowserAppStart, { kind: "login" | "handoff" }>
  | { kind: "status" | "verifying"; title: string; detail?: string };

const signedIn: AppView = {
  kind: "status", title: "Signed In", detail: "Return to Telegram and tell Tandoor what you’d like to do next.",
};

const request = new URL(location.href).searchParams.get("request");
const launch = new URLSearchParams(location.hash.slice(1));
const initData = launch.get("tgWebAppData");
const theme = telegramTheme(launch.get("tgWebAppThemeParams"));
if (theme !== "auto") document.documentElement.dataset.theme = theme;

/** Presentation only; Telegram identity is verified separately on the gateway. */
function telegramTheme(raw: string | null): ColorScheme {
  if (!raw) return "auto";
  try {
    const color: unknown = JSON.parse(raw)?.bg_color;
    if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) return "auto";
    const rgb = parseInt(color.slice(1), 16);
    const r = rgb >> 16, g = (rgb >> 8) & 255, b = rgb & 255;
    return (r * 299 + g * 587 + b * 114) / 1000 < 128 ? "dark" : "light";
  } catch { return "auto"; }
}

const appearance: Appearance = {
  theme,
  variables: {
    colorPrimary: "var(--text)",
    colorPrimaryForeground: "var(--page)",
    colorBackground: "var(--page)",
    colorForeground: "var(--text)",
    colorMuted: "var(--subtle)",
    colorMutedForeground: "var(--muted)",
    colorCard: "var(--page)",
    colorCardForeground: "var(--text)",
    colorBorder: "var(--border)",
    colorInput: "var(--page)",
    colorInputForeground: "var(--text)",
    colorRing: "var(--focus)",
    colorDanger: "var(--text)",
    colorDangerForeground: "var(--page)",
    colorSuccess: "var(--text)",
    colorSuccessForeground: "var(--page)",
    colorWarning: "var(--text)",
    colorWarningForeground: "var(--page)",
    borderRadius: ".5rem",
    fontSize: "1rem",
    fontFamily: "var(--brand-font-sans)",
    shadow: "none",
  },
  // The user has already chosen Sign In in Telegram.
  layout: { skipPrimeStep: true, showSecurityCard: false, poweredByKernel: false },
};

type AppResponses = { start: BrowserAppStart; status: BrowserAppStatus; finish: BrowserHandoffFinish };

async function call<Endpoint extends keyof AppResponses>(endpoint: Endpoint): Promise<AppResponses[Endpoint]> {
  const response = await fetch(`/browser/app/${endpoint}`, {
    method: "POST", credentials: "omit", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ request, initData }),
  });
  const data = await response.json();
  if (!response.ok) {
    const failure = data as { error?: string; code?: string };
    const error = new Error(failure.error || "This browser request is no longer available.");
    if (failure.code === "sign_in_capacity") error.name = "SignInCapacity";
    throw error;
  }
  return data as AppResponses[Endpoint];
}

function App() {
  const [view, setView] = useState<AppView>({ kind: "status", title: "Opening…" });
  const [returning, setReturning] = useState(false);
  const verifying = view.kind === "verifying";
  useEffect(() => {
    if (!request || !initData) {
      setView({ kind: "status", title: "Open in Telegram", detail: "Use the button in your chat with Tandoor." });
      return;
    }
    void call("start").then((app) => {
      if (app.kind === "connected") setView(signedIn);
      else if (app.kind === "login_wait") setView({ kind: "verifying", title: `Signing In to ${app.host}…` });
      else setView(app);
    }, (error: Error) =>
      setView({ kind: "status", title: error.name === "SignInCapacity" ? "Sign-In Slots in Use" : "Request Unavailable", detail: error.message }));
  }, []);
  useEffect(() => {
    if (!verifying) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const { state } = await call("status");
        if (stopped) return;
        if (state === "connected") {
          setView(signedIn);
          return;
        }
        if (["expired_link", "expired_session", "failed", "capacity", "cancelled", "unavailable"].includes(state)) {
          setView({ kind: "status", title: state.startsWith("expired") ? "Sign-In Timed Out" : "Sign-In Not Confirmed",
            detail: "Return to Telegram and tap Try Again if available, or ask for a fresh link." });
          return;
        }
      } catch {
        if (!stopped) {
          setView({ kind: "status", title: "Sign-In Status Unavailable", detail: "Return to Telegram to check the task." });
        }
        return;
      }
      if (!stopped) timer = setTimeout(() => { void check(); }, 2_000);
    };
    void check();
    return () => { stopped = true; clearTimeout(timer); };
  }, [verifying]);

  if (view.kind !== "login" && view.kind !== "handoff") return h("section", { className: "browser-status", role: "status" },
    h("h1", null, view.title), view.detail && h("p", null, view.detail));
  if (view.kind === "handoff") {
    return h("section", { className: "browser-handoff" },
      h("h1", { className: "browser-title" }, `Open ${view.host}`),
      h("p", null, "Return here and tap Done when you’re finished."),
      h("div", { className: "browser-actions" },
        h("a", { className: "browser-button browser-button--primary", href: view.url, target: "_blank", rel: "noopener noreferrer" }, "Open Browser"),
        h("button", { className: "browser-button", type: "button", disabled: returning, onClick: () => {
          setReturning(true);
          void call("finish").then(({ state }) => {
            setView(state === "closed"
              ? { kind: "status", title: "Browser Closed", detail: "Return to Telegram to continue your task." }
              : { kind: "status", title: "Browser Is Closing", detail: "Return to Telegram. Tandoor will continue once the browser closes or let you know if it couldn’t confirm closure." });
          }, (error: Error) => {
            setView({ kind: "status", title: "Handoff Could Not Finish", detail: error.message });
          });
        } }, returning ? "Closing…" : "Done"),
      ),
    );
  }
  return h("section", null,
    h("h1", { className: "browser-title" }, `Sign In to ${view.host}`),
    h("div", { className: "browser-auth" }, h(KernelManagedAuth, {
      sessionId: view.sessionId,
      handoffCode: view.code,
      appearance,
      localization: {
        loginTitle: () => "",
        discoveringMessage: "Opening Sign-In…",
        expiredDescription: "Return to Telegram and tap Try Again if available, or ask for a fresh link.",
        credentialSafetyNotice: "Login details are encrypted when saved.",
      },
      onSuccess: () => {
        setView({ kind: "verifying", title: "Confirming Sign-In…" });
      },
      onError: () => {
        setView({ kind: "status", title: "Sign-In Didn’t Finish", detail: "Return to Telegram and tap Try Again if available, or ask for a fresh link." });
      },
    })),
  );
}

createRoot(document.getElementById("app")!).render(h(App));
