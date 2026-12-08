import { LOOPBACK_HOSTS } from "./protocol.js";
import type { Tabwire, TabwireState } from "./tabwire.js";

const CSS = `
  :host { all: initial; }
  dialog {
    --accent: var(--tabwire-accent, #4A55D4);
    --r: var(--tabwire-radius, 12px); /* controls; the rest scale from it */
    --fg: #17191F; --muted: #5E6472; --bg: #FFFFFF; --well: #F2F3F6; --line: #ECEDF1; --raised: #FFFFFF;
    --primary-bg: var(--accent); --primary-fg: #FFFFFF; --slot-off: #C4C8D2; --halo: color-mix(in srgb, var(--accent) 10%, var(--bg));
    --warn: #A15C00; --bad: #B3261E;
    color-scheme: light; border: none; border-radius: calc(var(--r) * 5 / 3); padding: 0; width: min(400px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow: auto;
    color: var(--fg); background: var(--bg);
    box-shadow: 0 24px 64px rgba(23,25,31,.18), 0 2px 6px rgba(23,25,31,.08);
    font: 15px/1.5 var(--tabwire-font, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif); -webkit-font-smoothing: antialiased;
  }
  /* Set from the page's color-scheme or the system's: see colorScheme(). */
  dialog[data-scheme="dark"] {
      color-scheme: dark;
      --accent: var(--tabwire-accent, #8F98FF);
      --fg: #F4F5F8; --muted: #9BA1AE; --bg: #17191F; --well: #22252D; --line: rgba(255,255,255,.07); --raised: #2E323C;
      --primary-bg: #F4F5F8; --primary-fg: #17191F; --slot-off: #3A3E4A; --halo: color-mix(in srgb, var(--accent) 14%, var(--bg));
      --warn: #FFB35C; --bad: #FF8A80;
      outline: 1px solid rgba(255,255,255,.06); box-shadow: 0 32px 80px rgba(0,0,0,.5);
  }
  dialog::backdrop { background: rgba(23,25,31,.32); }
  .body { padding: 24px 28px 28px; display: flex; flex-direction: column; gap: 20px; }
  header { display: flex; align-items: center; justify-content: space-between; }
  .mark { width: 44px; height: 44px; border-radius: calc(var(--r) * 7 / 6); background: var(--well); display: grid; place-items: center; }
  .mark path { stroke: var(--fg); }
  .mark rect { fill: var(--slot-off); }
  .mark[data-state="on"] { background: var(--halo); box-shadow: 0 0 0 6px color-mix(in srgb, var(--accent) 8%, transparent); }
  .mark[data-state="on"] rect { fill: var(--accent); animation: plug .5s cubic-bezier(.2,.8,.2,1) both; }
  .mark[data-state="on"] rect + rect { animation-delay: .08s; }
  .mark[data-state="warn"] rect { fill: var(--warn); }
  .mark[data-state="busy"] rect { animation: wait 1.6s ease-in-out infinite; }
  @keyframes plug { from { fill: var(--slot-off); transform: translateY(3px); } to { transform: none; } }
  @keyframes wait { 50% { opacity: .35; } }
  @media (prefers-reduced-motion: reduce) { .mark rect { animation: none !important; } }
  .heading { display: flex; flex-direction: column; gap: 6px; }
  h2 { margin: 0; font-size: 22px; line-height: 1.2; font-weight: 650; letter-spacing: -.02em; }
  p { margin: 0; }
  .lead { color: var(--muted); }
  .small { color: var(--muted); font-size: 13px; line-height: 1.45; }
  .warn { color: var(--warn); } .bad { color: var(--bad); }
  .stack { display: flex; flex-direction: column; gap: 8px; }
  form { display: flex; flex-direction: column; gap: 20px; }
  label { font-size: 13px; font-weight: 600; }
  input { height: 48px; box-sizing: border-box; padding: 0 14px; border-radius: var(--r); border: 1px solid transparent; background: var(--well); color: var(--fg); font: inherit; width: 100%; }
  input::placeholder { color: var(--muted); opacity: .8; }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  code { font: 13.5px/1.45 ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
  .well { display: flex; align-items: center; gap: 12px; padding: 12px 12px 12px 16px; border-radius: calc(var(--r) * 7 / 6); background: var(--well); }
  .well code { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  button { font: inherit; font-weight: 600; color: var(--fg); background: transparent; border: none; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button.primary { height: 46px; border: 1px solid transparent; border-radius: var(--r); background: var(--primary-bg); color: var(--primary-fg); }
  button.primary:hover { filter: brightness(1.08); }
  button.raised { height: 36px; padding: 0 14px; border-radius: calc(var(--r) * 5 / 6); background: var(--raised); box-shadow: 0 1px 2px rgba(23,25,31,.12); font-size: 14px; flex: none; }
  button.icon { width: 36px; height: 36px; border-radius: min(18px, calc(var(--r) * 1.5)); color: var(--muted); display: grid; place-items: center; padding: 0; }
  button.icon:hover { background: var(--well); }
  button.link { padding: 6px 0; font-weight: 400; font-size: 13px; color: var(--muted); text-decoration: underline; text-underline-offset: 3px; flex: none; }
  button.link:hover { color: var(--fg); }
  a { color: inherit; text-decoration: underline; text-underline-offset: 3px; }
  a:hover { color: var(--fg); }
  a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 2px; }
  .body > button.link { align-self: center; }
  button:disabled, button[aria-disabled="true"] { opacity: .5; cursor: default; }
  footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 28px; border-top: 1px solid var(--line); }
  footer span { font-size: 13px; color: var(--muted); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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

/** The Tabwire mark; its two slots show the connection's state. */
const SVG_NS = "http://www.w3.org/2000/svg";

/** An icon built node by node: a page with a Trusted Types policy refuses innerHTML. */
function icon(size: number, viewBox: string, shapes: [string, Record<string, string>][]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  for (const [name, value] of Object.entries({ width: String(size), height: String(size), viewBox, "aria-hidden": "true" })) svg.setAttribute(name, value);
  for (const [tag, attrs] of shapes) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attrs)) shape.setAttribute(name, value);
    svg.append(shape);
  }
  return svg;
}

const slot = (x: string) => ["rect", { x, y: "28", width: "7", height: "14", rx: "3.5" }] as [string, Record<string, string>];
const socketIcon = () =>
  icon(28, "0 0 64 64", [
    ["path", { d: "M8 24 Q8 18 14 18 H17 L19.5 12.5 Q20.5 10 23 10 H31 Q33.5 10 34.5 12.5 L37 18 H50 Q56 18 56 24 V48 Q56 54 50 54 H14 Q8 54 8 48 Z", fill: "none", "stroke-width": "5.5", "stroke-linejoin": "round" }],
    slot("20.5"),
    slot("36.5"),
  ]);
const closeIcon = () => icon(16, "0 0 16 16", [["path", { d: "M3.5 3.5 L12.5 12.5 M12.5 3.5 L3.5 12.5", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round" }]]);

type MarkState = "off" | "busy" | "on" | "warn";

/** What one view shows: its title, the mark's state, its content, and what the footer offers. */
interface View {
  title: string;
  mark: MarkState;
  lead?: string;
  body: Node[];
  /** The footer's action next to the relay address: change it, or forget this browser. */
  footer?: "change" | "forget";
}

/** An address as code that wraps after its slashes and dots, not mid-word. */
function addressCode(text: string): HTMLElement {
  const code = h("code");
  // No lookbehind: Safari before 16.4 can't parse it, and the whole library would fail to load.
  for (const part of text.replace(/[/.]/g, "$&\n").split("\n")) code.append(part, h("wbr"));
  return code;
}

/**
 * Dark or light: the page's own choice when its `color-scheme` names one (UI kits such as Chakra set
 * it from their switch), otherwise the system's. `light dark` or none leaves it to the system.
 */
function colorScheme(): "light" | "dark" {
  const schemes = (value: string | undefined) => (value ?? "").split(/\s+/).filter((word) => word === "light" || word === "dark");
  let page = schemes(getComputedStyle(document.body).colorScheme);
  // The meta tag changes how the page renders, but not the computed property, which stays "normal".
  if (page.length === 0) page = schemes(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content);
  if (page.length === 1) return page[0] as "light" | "dark";
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function hostOf(relay: string | undefined): string {
  if (!relay) return "";
  try {
    return new URL(relay).host;
  } catch {
    return relay;
  }
}

function copyButton(tw: Tabwire, text: string, announce: (message: string) => void): HTMLButtonElement {
  const button = h("button", { type: "button", class: "raised", textContent: tw.strings.copy });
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
  private readonly stopFollowingSystem: () => void;
  private editingRelay = false;
  /** "Forget this browser" was clicked: the dialog asks first (not confirm(), which freezes the page and its calls). */
  private confirmingForget = false;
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
      this.confirmingForget = false;
      this.relayError = undefined;
      this.relayDraft = undefined;
      this.shown = "";
      this.shownView = "";
    });
    this.unsubscribe = tw.subscribe(() => {
      if (this.dialog.open) this.render();
    });
    // The system switching while the dialog is open (dusk, say). On the next frame, so a UI kit that
    // follows the system has updated the page's color-scheme first.
    const system = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined;
    const follow = () => requestAnimationFrame(() => (this.dialog.dataset.scheme = colorScheme()));
    system?.addEventListener("change", follow);
    this.stopFollowingSystem = () => system?.removeEventListener("change", follow);
  }

  private readonly announce = (message: string) => {
    this.live.textContent = message;
  };

  destroy(): void {
    this.unsubscribe();
    this.stopFollowingSystem();
    this.unmount();
  }

  open(): void {
    // Shown first, then rendered as a new view: the field or the main button gets the focus, not ×.
    if (!this.dialog.open) this.dialog.showModal();
    this.shownView = "";
    this.render(true);
    // Opening the dialog is a good moment to look again: the relay may be back, or updated. (A catalog
    // the relay refused as too large is tried again by itself once the app offers less.)
    const { status, notice } = this.tw.getState();
    if ((status === "unreachable" && notice !== "too-large") || status === "relay-outdated") void this.tw.connect();
  }

  private render(force = false): void {
    const s = this.tw.strings;
    const state = this.tw.getState();
    if (state.status !== "connected") this.confirmingForget = false;
    const view = state.status === "needs-relay" || this.editingRelay ? "relay" : this.confirmingForget ? "forget" : state.status;
    this.dialog.dataset.scheme = colorScheme(); // checked on every render: the app may have switched
    const shown = JSON.stringify([view, state.notice, state.relay, state.connector, this.relayError, this.submitting]);
    if (!force && shown === this.shown) return;
    this.shown = shown;

    const focused = (this.root.activeElement as HTMLElement | null)?.dataset.focus;
    const close = h("button", { type: "button", className: "icon", title: s.close, ariaLabel: s.close }, closeIcon());
    close.dataset.focus = "close";
    close.addEventListener("click", () => this.dialog.close());
    const v = this.view(state);
    const mark = h("div", { class: "mark" }, socketIcon());
    mark.dataset.state = v.mark;
    const heading = h("div", { class: "heading" }, h("h2", { id: "tabwire-title", textContent: v.title }), v.lead !== undefined && h("p", { class: "lead", textContent: v.lead }));
    const body = h("div", { class: "body" }, h("header", {}, mark, close), heading, ...v.body);
    const footer = this.footer(v.footer, state);
    this.content.replaceChildren(body, ...(footer ? [footer] : []));
    for (const control of this.content.querySelectorAll<HTMLElement>("button, input")) control.dataset.focus ??= control.textContent || control.id;

    const same = focused ? [...this.content.querySelectorAll<HTMLElement>("[data-focus]")].find((el) => el.dataset.focus === focused) : undefined;
    // Back from the forget question: nothing changed to announce, and focus returns to the link that asked it.
    const backFromForget = view === "connected" && this.shownView === "forget";
    const link = backFromForget ? this.content.querySelector<HTMLElement>("footer button.link") : null;
    if (link) {
      this.shownView = view;
      this.live.textContent = ""; // so asking again is announced again
      link.focus();
    } else if (view !== this.shownView || !same) {
      if (view !== this.shownView) this.live.textContent = view === "forget" ? `${s.forgetTitle} ${s.forgetConfirm}` : this.announcement(state);
      this.shownView = view;
      // A new view (or the focused control is gone): the view's chosen control, the field, the main button, else Close.
      (body.querySelector<HTMLElement>("[data-default]") ?? body.querySelector<HTMLElement>("input") ?? body.querySelector<HTMLElement>("button.primary") ?? close).focus();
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

  /** The relay's address, with a way to change it (or, once connected, to forget this browser). */
  private footer(kind: View["footer"], state: TabwireState): HTMLElement | null {
    const s = this.tw.strings;
    if (!kind || !state.relay) return null;
    let action: HTMLButtonElement | null = null;
    if (kind === "forget") {
      action = h("button", { type: "button", class: "link", textContent: s.forget });
      action.addEventListener("click", () => {
        this.confirmingForget = true;
        this.render();
      });
    } else if (!this.tw.relayIsFixed) {
      // An app with its own relay doesn't let the user pick another.
      action = h("button", { type: "button", class: "link", textContent: s.changeRelay });
      action.addEventListener("click", () => {
        this.editingRelay = true;
        this.render();
      });
    }
    return h("footer", {}, h("span", { textContent: hostOf(state.relay), title: state.relay }), action);
  }

  private view(state: TabwireState): View {
    const s = this.tw.strings;
    if (state.status === "needs-relay" || this.editingRelay) return { title: s.dialogTitle, mark: "off", lead: s.relayPrompt, body: this.relayView() };
    const primary = (text: string, onClick: () => void) => {
      const button = h("button", { type: "button", class: "primary", textContent: text });
      button.addEventListener("click", onClick);
      return button;
    };
    if (this.confirmingForget) {
      const cancel = h("button", { type: "button", class: "link", textContent: s.cancel });
      cancel.dataset.default = ""; // Enter shouldn't forget by accident
      cancel.addEventListener("click", () => {
        this.confirmingForget = false;
        this.render();
      });
      const forget = primary(s.forget, () => {
        this.confirmingForget = false;
        this.tw.forgetBrowser();
      });
      return { title: s.forgetTitle, mark: "warn", lead: s.forgetConfirm, body: [forget, cancel] };
    }

    switch (state.status) {
      case "needs-enrollment":
      case "enrolling": {
        const body: Node[] = [];
        if (state.notice === "popup-blocked") body.push(h("p", { class: "bad", textContent: s.enrollPopupBlocked, role: "alert" }));
        if (state.notice === "rejected") body.push(h("p", { class: "warn", textContent: s.enrollRejected, role: "alert" }));
        if (state.status === "enrolling") body.push(h("p", { class: "small", textContent: s.enrollWaiting }));
        body.push(primary(s.enrollButton, () => this.tw.startEnrollment())); // must stay synchronous: popup
        return { title: s.dialogTitle, mark: state.status === "enrolling" ? "busy" : "off", lead: s.enrollPrompt, body, footer: "change" };
      }
      case "connecting": {
        const body: Node[] = [];
        if (state.notice === "stuck") body.push(h("p", { class: "warn", textContent: s.statusStuck, role: "alert" }), primary(s.reload, () => location.reload()));
        return { title: s.dialogTitle, mark: "busy", lead: s.statusConnecting, body, footer: "change" };
      }
      case "in-use-elsewhere":
        return { title: s.dialogTitle, mark: "off", lead: s.statusInUse, body: [primary(s.useHere, () => this.tw.takeOver())], footer: "change" };
      case "disconnected":
        return { title: s.dialogTitle, mark: "off", lead: s.statusDisconnected, body: [primary(s.reconnect, () => void this.tw.connect())], footer: "change" };
      case "unreachable": {
        if (state.notice === "too-large") return { title: s.dialogTitle, mark: "warn", body: [h("p", { class: "warn", textContent: s.catalogTooLarge, role: "alert" })], footer: "change" };
        return { title: s.dialogTitle, mark: "warn", lead: s.statusUnreachable, body: [primary(s.retry, () => void this.tw.connect())], footer: "change" };
      }
      case "relay-outdated": {
        // A relay deployed under another name is updated under that name: its address starts with it.
        // A relay on this computer is a `dev` relay: restarting it with the latest version updates it.
        const name = workersDevName(state.relay);
        const command = isLoopback(state.relay)
          ? "npx tabwire-relay@latest dev"
          : `npx tabwire-relay@latest deploy${name && name !== "tabwire-relay" ? ` --name ${name}` : ""}`;
        return {
          title: s.outdatedTitle,
          mark: "warn",
          lead: s.outdatedHelp,
          body: [h("div", { class: "well" }, h("code", { textContent: command }), copyButton(this.tw, command, this.announce))],
          footer: "change",
        };
      }
      case "connected": {
        const connector = state.connector ?? "";
        return {
          title: s.statusConnected,
          mark: "on",
          lead: s.connectorLabel,
          body: [
            h(
              "div",
              { class: "stack" },
              h("div", { class: "well" }, addressCode(connector), copyButton(this.tw, connector, this.announce)),
              h("p", { class: "small", textContent: s.connectorHelp }),
            ),
            h("p", { class: "small", textContent: s.connectedNote }),
          ],
          footer: "forget",
        };
      }
      default:
        return { title: s.dialogTitle, mark: "off", body: [] };
    }
  }

  private relayView(): Node[] {
    const s = this.tw.strings;
    // type="text": the browser's URL check would refuse addresses without https://, which are fine here.
    const input = h("input", { id: "relay", type: "text", inputMode: "url", autocapitalize: "off", placeholder: s.relayPlaceholder, value: this.relayDraft ?? this.tw.relay ?? "", spellcheck: false });
    input.addEventListener("input", () => (this.relayDraft = input.value));
    // aria-disabled rather than disabled: a disabled button would drop keyboard focus while the address is checked.
    const save = h("button", { type: "submit", class: "primary", textContent: s.relaySave });
    if (this.submitting) save.setAttribute("aria-disabled", "true");
    const error = this.relayError ? h("p", { class: "bad", textContent: this.relayError, role: "alert" }) : null;
    const guide = this.tw.setupGuide;
    const setup = guide ? h("a", { href: guide, target: "_blank", rel: "noopener", textContent: s.relaySetup }) : null;
    const help = h("p", { class: "small" }, s.relayHelp, setup && " ", setup);
    const field = h("div", { class: "stack" }, h("label", { htmlFor: "relay", textContent: s.relayLabel }), input, error, help);
    const form = h("form", {}, field, save);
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

