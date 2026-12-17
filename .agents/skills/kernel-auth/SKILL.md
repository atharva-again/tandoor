---
name: kernel-auth
description: Implement and troubleshoot Kernel Managed Auth for Tandoor, including the React sign-in component, per-user browser profiles, verification handoffs, and reconnects.
---

# Kernel Auth For Tandoor

Use this skill when implementing website sign-in for Tandoor. Prefer an existing first-party integration when it already supports the task without a browser.

## Project Defaults

- Tandoor owns the Kernel account and keeps its API key in the gateway. Users sign in to the target website, not to Kernel.
- Use Managed Auth with the official React component on Tandoor's sign-in page. Do not route credentials through chat, worker tools, gateway requests, or telemetry. Use the component's default direct connection to Kernel.
- Scope each connection and browser profile to the Telegram user and connected site account. Show the exact hostname, verify credential destinations across redirects, and keep login recording disabled.
- Validate the Telegram user's identity and bind each one-time sign-in request to that user and site. Use Kernel-confirmed success, not a frontend callback alone, to mark access as saved. Sign-in does not resume work; the user can make a new request using the saved profile.
- Save credentials by default for eligible reauthentication. Reuse the last Kernel-confirmed profile for the same user and exact site, without requiring a retained connection. A saved profile does not prove the website session is still valid.
- Managed Auth connections are temporary: create or reuse one when the user opens the sign-in request, disable health checks and background reauthentication, and release the connection after confirmation, failure, expiry, or cancellation. Keep the saved profile and credential; link the credential by name on a later sign-in. If Kernel needs a person, send a fresh reconnect button; use Live View for human verification when needed.
- Disconnect closes active sessions and removes the stored connection, credential, and profile. A new task must not reuse the disconnected profile.
- Do not use the upstream shell setup helper or add Vault autofill to the task browser for this flow.

## References

- React component: https://www.kernel.sh/docs/auth/react
- Managed Auth: https://www.kernel.sh/docs/auth/managed-auth
- Connection options: https://www.kernel.sh/docs/auth/configuration
- Reconnect lifecycle: https://www.kernel.sh/docs/auth/connection-lifecycle
- Browser profiles: https://www.kernel.sh/docs/browsers/profiles/agent-patterns
- Upstream skill (reference only; Tandoor uses Managed Auth rather than the upstream Vault-first default): https://github.com/kernel/skills/blob/main/plugins/kernel-cli/skills/kernel-auth/SKILL.md
