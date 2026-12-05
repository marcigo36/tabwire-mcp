import { LOOPBACK_HOSTS } from "./protocol.js";
import { fill } from "./strings.js";
import type { Tabwire, TabwireState } from "./tabwire.js";

const CSS = `
  :host { all: initial; }
  dialog { border: none; border-radius: 14px; padding: 0; width: min(420px, calc(100vw - 32px)); color: var(--fg); background: var(--bg);
    box-shadow: 0 20px 60px rgba(0,0,0,.3); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    --fg: #1d1d1f; --muted: #6e6e73; --bg: #fff; --card: #f5f5f7; --accent: #2b59c3; --warn: #a15c00; --bad: #b3261e; --ok: #1e7d32; }
  @media (prefers-color-scheme: dark) { dialog { --fg: #f5f5f7; --muted: #a1a1a6; --bg: #1c1c1e; --card: #2c2c2e; --accent: #7ea2ff; --warn: #ffb35c; --bad: #ff8a80; --ok: #7bd389; } }
  dialog::backdrop { background: rgba(0,0,0,.35); }
  .body { padding: 20px; }
  header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  h2 { font-size: 18px; margin: 0; }
  p { margin: 0 0 12px; }
  .muted { color: var(--muted); font-size: 13px; }
  .warn { color: var(--warn); } .bad { color: var(--bad); } .ok { color: var(--ok); font-weight: 600; }
  input { width: 100%; box-sizing: border-box; font: inherit; padding: 9px 11px; border-radius: 8px; border: 1px solid var(--muted); background: var(--bg); color: var(--fg); margin-bottom: 10px; }
  code, pre { font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .copy-row { display: flex; gap: 8px; align-items: stretch; background: var(--card); border-radius: 8px; padding: 8px 8px 8px 12px; margin-bottom: 10px; }
  .copy-row code { flex: 1; word-break: break-all; align-self: center; }
  pre { background: var(--card); border-radius: 8px; padding: 10px 12px; max-height: 180px; overflow: auto; white-space: pre-wrap; word-break: break-word; margin: 0 0 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
  button { font: inherit; font-weight: 600; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--muted); background: transparent; color: var(--fg); cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.link { border: none; padding: 0; font-weight: 400; color: var(--accent); text-decoration: underline; }
  button.icon { border: none; padding: 4px 8px; font-size: 18px; line-height: 1; }
  button:disabled, button[aria-disabled="true"] { opacity: .5; cursor: default; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
`;

type Child = Node | string | false | null | undefined;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: className, ...rest } = props;
  if (className) el.className = className;
  Object.assign(el, rest);
  for (const child of children) if (child) el.append(child);
  return el;
}

function mount(): { root: ShadowRoot; dialog: HTMLDialogElement; remove: () => void } {
  const host = document.createElement("tabwire-dialog");
  const root = host.attachShadow({ mode: "open" });
  // A constructed stylesheet isn't subject to the page's style-src policy; an inline <style> is.
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];
  } catch {
    root.append(h("style", { textContent: CSS }));
  }
  const dialog = h("dialog");
  dialog.setAttribute("aria-labelledby", "tabwire-title");
  root.append(dialog);
  document.body.append(host);
  return { root, dialog, remove: () => host.remove() };
}

function isLoopback(relay: string | undefined): boolean {
  if (!relay) return false;
  try {
    return LOOPBACK_HOSTS.includes(new URL(relay).hostname);
  } catch {
    return false;
  }
}

/** The Worker name in a workers.dev address (https://<name>.<account>.workers.dev), if it is one. */
function workersDevName(relay: string | undefined): string | undefined {
  if (!relay) return undefined;
  try {
    const host = new URL(relay).hostname;
    return host.endsWith(".workers.dev") && host.split(".").length === 4 ? host.split(".")[0] : undefined;
  } catch {
    return undefined;
  }
}

function copyButton(tw: Tabwire, text: string, announce: (message: string) => void): HTMLButtonElement {
  const button = h("button", { type: "button", textContent: tw.strings.copy });
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = tw.strings.copied;
      announce(tw.strings.copied);
      setTimeout(() => (button.textContent = tw.strings.copy), 1500);
    } catch {
      // clipboard blocked: the text stays selectable
    }
  });
  return button;
}

/**
 * The connect dialog: one view per status. It's rebuilt only when something it
 * shows changes, and keeps keyboard focus on the same control when it is.
 */
export class ConnectDialog {
  private readonly root: ShadowRoot;
  private readonly dialog: HTMLDialogElement;
  /** Announces status changes to screen readers. Never re-attached: a live region that moves can go silent. */
  private readonly live: HTMLParagraphElement;
  /** Where each render goes, next to the live region. */
  private readonly content: HTMLDivElement;
  private readonly unmount: () => void;
  private readonly unsubscribe: () => void;
  private editingRelay = false;
  private relayError: string | undefined;
  /** What the user typed, kept across re-renders. */
  private relayDraft: string | undefined;
  /** The relay address is being checked: Continue stays disabled. */
  private submitting = false;
  /** What the last render showed, to skip renders that would change nothing. */
  private shown = "";
  private shownView = "";

  constructor(private readonly tw: Tabwire) {
    const { root, dialog, remove } = mount();
    this.root = root;
    this.dialog = dialog;
    this.unmount = remove;
    this.live = h("p", { class: "sr-only", role: "status" });
    this.content = h("div");
    this.dialog.replaceChildren(this.content, this.live);
    this.dialog.addEventListener("close", () => {
      this.editingRelay = false;
      this.relayError = undefined;
      this.relayDraft = undefined;
      this.shown = "";
      this.shownView = "";
    });
    this.unsubscribe = tw.subscribe(() => {
      if (this.dialog.open) this.render();
    });
  }

  private readonly announce = (message: string) => {
    this.live.textContent = message;
  };

  destroy(): void {
    this.unsubscribe();
    this.unmount();
  }

  open(): void {
    // Shown first, then rendered as a new view: the field or the main button gets the focus, not ×.
    if (!this.dialog.open) this.dialog.showModal();
    this.shownView = "";
    this.render(true);
    // Opening the dialog is a good moment to look again: the relay may be back, updated, or the
    // app's catalog trimmed since.
    const { status } = this.tw.getState();
    if (status === "unreachable" || status === "relay-outdated") void this.tw.connect();
  }

  private render(force = false): void {
    const s = this.tw.strings;
    const state = this.tw.getState();
    const view = state.status === "needs-relay" || this.editingRelay ? "relay" : state.status;
    const shown = JSON.stringify([view, state.notice, state.relay, state.connector, this.relayError, this.submitting]);
    if (!force && shown === this.shown) return;
    this.shown = shown;

    const focused = (this.root.activeElement as HTMLElement | null)?.dataset.focus;
    const close = h("button", { type: "button", className: "icon", textContent: "×", title: s.close, ariaLabel: s.close });
    close.dataset.focus = "close";
    close.addEventListener("click", () => this.dialog.close());
    const body = h("div", { class: "body" }, h("header", {}, h("h2", { id: "tabwire-title", textContent: s.dialogTitle }), close));
    body.append(...this.view(state));
    this.content.replaceChildren(body);
    for (const control of body.querySelectorAll<HTMLElement>("button, input")) control.dataset.focus ??= control.textContent || control.id;

    const same = focused ? [...body.querySelectorAll<HTMLElement>("[data-focus]")].find((el) => el.dataset.focus === focused) : undefined;
    if (view !== this.shownView || !same) {
      if (view !== this.shownView) this.live.textContent = this.announcement(state);
      this.shownView = view;
      // A new view (or the focused control is gone): the field, else the main button, else Close.
      (body.querySelector<HTMLElement>("input") ?? body.querySelector<HTMLElement>("button.primary") ?? close).focus();
    } else {
      same.focus();
    }
  }

  /** One sentence for screen readers when the view changes. */
  private announcement(state: TabwireState): string {
    const s = this.tw.strings;
    switch (state.status) {
      case "connected":
        return s.statusConnected;
      case "connecting":
        return s.statusConnecting;
      case "unreachable":
        return state.notice === "too-large" ? s.catalogTooLarge : s.statusUnreachable;
      case "disconnected":
        return s.statusDisconnected;
      case "in-use-elsewhere":
        return s.statusInUse;
      case "relay-outdated":
        return s.outdatedTitle;
      case "needs-enrollment":
        return s.enrollPrompt;
      default:
        return "";
    }
  }

  private view(state: TabwireState): Node[] {
    const s = this.tw.strings;
    if (state.status === "needs-relay" || this.editingRelay) return this.relayView();

    // An app with its own relay doesn't let the user pick another.
    const changeRelay = this.tw.relayIsFixed ? null : h("button", { type: "button", class: "link", textContent: s.changeRelay });
    changeRelay?.addEventListener("click", () => {
      this.editingRelay = true;
      this.render();
    });
    const relayLine = (...before: (Node | string)[]) => {
      const parts: (Node | string)[] = [...before];
      if (before.length && changeRelay) parts.push(" · ");
      if (changeRelay) parts.push(changeRelay);
      return parts.length ? [h("p", { class: "muted" }, ...parts)] : [];
    };

    switch (state.status) {
      case "needs-enrollment":
      case "enrolling": {
        const connect = h("button", { type: "button", class: "primary", textContent: s.enrollButton });
        connect.addEventListener("click", () => this.tw.startEnrollment()); // must stay synchronous: popup
        const notice =
          state.notice === "popup-blocked" ? h("p", { class: "bad", textContent: s.enrollPopupBlocked, role: "alert" }) :
          state.notice === "rejected" ? h("p", { class: "warn", textContent: s.enrollRejected, role: "alert" }) : null;
        const nodes: Node[] = [h("p", { textContent: s.enrollPrompt })];
        if (notice) nodes.push(notice);
        if (state.status === "enrolling") nodes.push(h("p", { class: "muted", textContent: s.enrollWaiting }));
        nodes.push(h("div", { class: "actions" }, connect), ...relayLine(h("code", { textContent: state.relay ?? "" })));
        return nodes;
      }
      case "connecting": {
        const nodes: Node[] = [h("p", { class: "muted", textContent: s.statusConnecting })];
        if (state.notice === "stuck") {
          const reload = h("button", { type: "button", class: "primary", textContent: s.reload });
          reload.addEventListener("click", () => location.reload());
          nodes.push(h("p", { class: "warn", textContent: s.statusStuck, role: "alert" }), h("div", { class: "actions" }, reload));
        }
        nodes.push(...relayLine());
        return nodes;
      }
      case "in-use-elsewhere": {
        const useHere = h("button", { type: "button", class: "primary", textContent: s.useHere });
        useHere.addEventListener("click", () => this.tw.takeOver());
        return [h("p", { textContent: s.statusInUse }), h("div", { class: "actions" }, useHere), ...relayLine()];
      }
      case "disconnected": {
        const reconnect = h("button", { type: "button", class: "primary", textContent: s.reconnect });
        reconnect.addEventListener("click", () => void this.tw.connect());
        return [h("p", { textContent: s.statusDisconnected }), h("div", { class: "actions" }, reconnect), ...relayLine()];
      }
      case "unreachable": {
        if (state.notice === "too-large") return [h("p", { class: "warn", textContent: s.catalogTooLarge, role: "alert" }), ...relayLine()];
        const retry = h("button", { type: "button", class: "primary", textContent: s.retry });
        retry.addEventListener("click", () => void this.tw.connect());
        return [
          h("p", { class: "warn", textContent: s.statusUnreachable }),
          h("p", { class: "muted" }, h("code", { textContent: state.relay ?? "" })),
          h("div", { class: "actions" }, retry),
          ...relayLine(),
        ];
      }
      case "relay-outdated": {
        // A relay deployed under another name is updated under that name: its address starts with it.
        // A relay on this computer is a `dev` relay: restarting it with the latest version updates it.
        const name = workersDevName(state.relay);
        const command = isLoopback(state.relay)
          ? "npx tabwire-relay@latest dev"
          : `npx tabwire-relay@latest deploy${name && name !== "tabwire-relay" ? ` --name ${name}` : ""}`;
        return [
          h("p", { class: "warn", textContent: s.outdatedTitle }),
          h("p", { textContent: s.outdatedHelp }),
          h("div", { class: "copy-row" }, h("code", { textContent: command }), copyButton(this.tw, command, this.announce)),
          ...relayLine(),
        ];
      }
      case "connected": {
        const connector = state.connector ?? "";
        const forget = h("button", { type: "button", textContent: s.forget });
        forget.addEventListener("click", () => {
          if (confirm(s.forgetConfirm)) this.tw.forgetBrowser();
        });
        return [
          h("p", { class: "ok", textContent: `● ${s.statusConnected}` }),
          h("p", { textContent: s.connectorLabel }),
          h("div", { class: "copy-row" }, h("code", { textContent: connector }), copyButton(this.tw, connector, this.announce)),
          h("p", { class: "muted", textContent: s.connectorHelp }),
          h("div", { class: "actions" }, forget),
          ...relayLine(),
        ];
      }
      default:
        return [];
    }
  }

  private relayView(): Node[] {
    const s = this.tw.strings;
    // type="text": the browser's URL check would refuse addresses without https://, which are fine here.
    const input = h("input", { id: "relay", type: "text", inputMode: "url", autocapitalize: "off", placeholder: s.relayPlaceholder, value: this.relayDraft ?? this.tw.relay ?? "", spellcheck: false });
    input.setAttribute("aria-label", s.relayPrompt);
    input.addEventListener("input", () => (this.relayDraft = input.value));
    // aria-disabled rather than disabled: a disabled button would drop keyboard focus while the address is checked.
    const save = h("button", { type: "submit", class: "primary", textContent: s.relaySave });
    if (this.submitting) save.setAttribute("aria-disabled", "true");
    const error = this.relayError ? h("p", { class: "bad", textContent: this.relayError, role: "alert" }) : null;
    const form = h("form", {}, h("p", { textContent: s.relayPrompt }), input, error, h("p", { class: "muted", textContent: s.relayHelp }), h("div", { class: "actions" }, save));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (this.submitting) return;
      this.submitting = true;
      this.render();
      const problem = await this.tw.setRelay(this.relayDraft ?? input.value);
      this.submitting = false;
      // Closed while the address was checked: don't bring back an error the user never saw.
      if (!this.dialog.open) return;
      if (problem) {
        this.relayError = problem === "invalid" ? s.relayInvalid : problem === "unreachable" ? s.relayUnreachable : s.relayNotARelay;
      } else {
        this.editingRelay = false;
        this.relayError = undefined;
        this.relayDraft = undefined;
      }
      this.render();
    });
    return [form];
  }
}

