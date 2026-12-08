/**
 * Every piece of UI text, in one table an app can translate
 * (`new Tabwire({ strings: { … } })`). `{name}` placeholders are filled in.
 */
export interface Strings {
  dialogTitle: string;
  close: string;
  // Relay address
  relayPrompt: string;
  relayLabel: string;
  relayHelp: string;
  /** A link to the setup guide, for users without a relay (see the `setupGuide` option). */
  relaySetup: string;
  relayPlaceholder: string;
  relaySave: string;
  relayInvalid: string;
  relayUnreachable: string;
  relayNotARelay: string;
  changeRelay: string;
  // Enrollment
  enrollPrompt: string;
  enrollButton: string;
  enrollWaiting: string;
  enrollPopupBlocked: string;
  enrollRejected: string;
  // Status
  statusConnecting: string;
  /** The browser can't open sockets although the relay answers (a WebKit bug after resuming). */
  statusStuck: string;
  reload: string;
  statusConnected: string;
  statusUnreachable: string;
  /** The relay refused this app's tools, resources and prompts as too large: the app's to fix. */
  catalogTooLarge: string;
  retry: string;
  /** After the app disconnected: the status, and the button that connects again. */
  statusDisconnected: string;
  reconnect: string;
  /** Another tab or browser holds the app's connection. */
  statusInUse: string;
  useHere: string;
  // Connected view
  connectorLabel: string;
  connectorHelp: string;
  /** Below the connector address: when the AI can use the app. */
  connectedNote: string;
  copy: string;
  copied: string;
  forget: string;
  /** Asked inside the dialog before forgetting, with `forget` as the button. */
  forgetTitle: string;
  forgetConfirm: string;
  cancel: string;
  // Outdated relay
  outdatedTitle: string;
  outdatedHelp: string;
  // Sent to the AI, not shown to the user. AI agents read any language, but keep
  // these in English unless your users' AI works in theirs.
  noResult: string;
  failed: string;
  /** `beforeAgentCall` refused the call. */
  refused: string;
  /** A result over the size limit; `{size}` is its size. */
  tooLarge: string;
}

export const defaultStrings: Strings = {
  dialogTitle: "Connect your AI",
  close: "Close",
  relayPrompt: "Let your AI app, like Claude or ChatGPT, use this app for you. It connects through a relay of your own.",
  relayLabel: "Relay address",
  relayHelp: "Setting up a relay prints this address. You only do this once in this browser.",
  relaySetup: "No relay yet? Here's how to set one up.",
  relayPlaceholder: "https://tabwire-relay.you.workers.dev",
  relaySave: "Continue",
  relayInvalid: "That isn't a relay address. Use https://, or http:// only for localhost.",
  relayUnreachable: "Couldn't reach a relay at that address. If you just set it up, give it a minute.",
  relayNotARelay: "That address answers, but it isn't a Tabwire relay.",
  changeRelay: "Use a different relay",
  enrollPrompt: "Connect this browser to your relay. You'll enter your owner passphrase once: the one you chose when you set up the relay.",
  enrollButton: "Connect this browser",
  enrollWaiting: "Finish in the window that opened…",
  enrollPopupBlocked: "Your browser blocked the window. Allow pop-ups for this site and try again.",
  enrollRejected: "Your relay no longer knows this browser. Connect it again.",
  statusConnecting: "Connecting to your relay…",
  statusStuck: "Your browser can't open a connection to the relay, although the relay is answering. Reloading the page usually fixes this.",
  reload: "Reload page",
  statusConnected: "Connected",
  statusUnreachable: "Can't reach your relay right now.",
  catalogTooLarge: "This app offers more to AI than your relay can keep. Tell the app's developer; your relay is fine.",
  retry: "Try again",
  statusDisconnected: "Not connected. AI agents can't use this app until you connect.",
  reconnect: "Connect",
  statusInUse: "Your AI is using this app in another tab or browser.",
  useHere: "Use here",
  connectorLabel: "Add this address to your AI app as a connector.",
  connectorHelp: "In Claude: Settings › Connectors › Add custom connector. In ChatGPT, VS Code or another agent, add it as a remote MCP server. Then sign in with your passphrase when it asks.",
  connectedNote: "Your AI can use this app while it's open in a tab.",
  copy: "Copy",
  copied: "Copied",
  forget: "Forget this browser",
  forgetTitle: "Forget this browser?",
  forgetConfirm: "AI apps can't use this app here until you connect this browser again with your passphrase.",
  cancel: "Cancel",
  outdatedTitle: "This app needs a newer relay",
  outdatedHelp: "Next time you're at your computer, run:",
  noResult: "Done.",
  failed: "The app reported an error: {message}",
  refused: "The app didn't run this call: {message}",
  tooLarge: "The result was too large to send ({size}). Ask for less, for example fewer fields.",
};

export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? `{${key}}`);
}
