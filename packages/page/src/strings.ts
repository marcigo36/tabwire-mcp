/**
 * Every piece of UI text, in one table an app can translate
 * (`new Tabwire({ strings: { … } })`). `{name}` placeholders are filled in.
 */
export interface Strings {
  dialogTitle: string;
  close: string;
  // Relay address
  relayPrompt: string;
  relayHelp: string;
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
  statusConnected: string;
  statusUnreachable: string;
  retry: string;
  // Connected view
  connectorLabel: string;
  connectorHelp: string;
  copy: string;
  copied: string;
  forget: string;
  forgetConfirm: string;
  // Outdated relay
  outdatedTitle: string;
  outdatedHelp: string;
  // Confirmation
  confirmTitle: string;
  confirmBody: string;
  confirmArguments: string;
  allow: string;
  alwaysAllow: string;
  deny: string;
  // Tool results
  declined: string;
  noResult: string;
  failed: string;
  tooLarge: string;
}

export const defaultStrings: Strings = {
  dialogTitle: "Connect Claude",
  close: "Close",
  relayPrompt: "Paste your relay address",
  relayHelp: "Setting up a relay prints its address, for example https://tabwire-relay.you.workers.dev. You only paste it once in this browser.",
  relayPlaceholder: "https://tabwire-relay.you.workers.dev",
  relaySave: "Continue",
  relayInvalid: "That isn't a web address.",
  relayUnreachable: "Couldn't reach a relay at that address.",
  relayNotARelay: "That address answers, but it isn't a Tabwire relay.",
  changeRelay: "Use a different relay",
  enrollPrompt: "Connect this browser to your relay. You'll be asked for your owner passphrase once.",
  enrollButton: "Connect this browser",
  enrollWaiting: "Finish in the window that opened…",
  enrollPopupBlocked: "Your browser blocked the window. Allow pop-ups for this site and try again.",
  enrollRejected: "Your relay no longer knows this browser. Connect it again.",
  statusConnecting: "Connecting to your relay…",
  statusConnected: "Connected to your relay",
  statusUnreachable: "Can't reach your relay right now.",
  retry: "Try again",
  connectorLabel: "Add this connector in Claude",
  connectorHelp: "In Claude on the web or the desktop app, open Settings › Connectors › Add custom connector and paste this address. It then works in Claude's mobile apps too.",
  copy: "Copy",
  copied: "Copied",
  forget: "Forget this browser",
  forgetConfirm: "Disconnect this browser from your relay? You'll need the passphrase to connect it again.",
  outdatedTitle: "This app needs a newer relay",
  outdatedHelp: "Next time you're at your computer, run:",
  confirmTitle: "Allow this action?",
  confirmBody: "{client} wants to run “{tool}” in this app.",
  confirmArguments: "Details",
  allow: "Allow once",
  alwaysAllow: "Always allow for {client}",
  deny: "Deny",
  declined: "The user declined this action in the app.",
  noResult: "Done.",
  failed: "The app reported an error: {message}",
  tooLarge: "The result was too large to send ({size}). Ask for less, for example fewer fields.",
};

export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? `{${key}}`);
}
