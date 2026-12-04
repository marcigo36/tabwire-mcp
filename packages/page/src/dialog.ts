import { fill } from "./strings";
import type { Tabwire, TabwireState } from "./tabwire";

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
  button:disabled { opacity: .5; cursor: default; }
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

function mount(): { dialog: HTMLDialogElement; remove: () => void } {
  const host = document.createElement("tabwire-dialog");
  const root = host.attachShadow({ mode: "open" });
  root.append(h("style", { textContent: CSS }));
  const dialog = h("dialog");
  root.append(dialog);
  document.body.append(host);
  return { dialog, remove: () => host.remove() };
}

function copyButton(tw: Tabwire, text: string): HTMLButtonElement {
  const button = h("button", { type: "button", textContent: tw.strings.copy });
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = tw.strings.copied;
      setTimeout(() => (button.textContent = tw.strings.copy), 1500);
    } catch {
      // clipboard blocked: the text stays selectable
    }
  });
  return button;
}

/** The connect dialog: one view per status, re-rendered on every state change. */
export class ConnectDialog {
  private readonly dialog: HTMLDialogElement;
  private readonly unmount: () => void;
  private readonly unsubscribe: () => void;
  private editingRelay = false;
  private relayError: string | undefined;
  /** What the user typed, kept across re-renders. */
  private relayDraft: string | undefined;

  constructor(private readonly tw: Tabwire) {
    const { dialog, remove } = mount();
    this.dialog = dialog;
    this.unmount = remove;
    this.dialog.addEventListener("close", () => {
      this.editingRelay = false;
      this.relayError = undefined;
      this.relayDraft = undefined;
    });
    this.unsubscribe = tw.subscribe(() => {
      if (this.dialog.open) this.render();
    });
  }

  destroy(): void {
    this.unsubscribe();
    this.unmount();
  }

  open(): void {
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    if (this.tw.getState().status === "unreachable") void this.tw.connect();
  }

  private render(): void {
    const s = this.tw.strings;
    const state = this.tw.getState();
    const close = h("button", { type: "button", className: "icon", textContent: "×", title: s.close, ariaLabel: s.close });
    close.addEventListener("click", () => this.dialog.close());
    const body = h("div", { class: "body" }, h("header", {}, h("h2", { textContent: s.dialogTitle }), close));
    body.append(...this.view(state));
    this.dialog.replaceChildren(body);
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
          state.notice === "popup-blocked" ? h("p", { class: "bad", textContent: s.enrollPopupBlocked }) :
          state.notice === "rejected" ? h("p", { class: "warn", textContent: s.enrollRejected }) : null;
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
          nodes.push(h("p", { class: "warn", textContent: s.statusStuck }), h("div", { class: "actions" }, reload));
        }
        nodes.push(...relayLine());
        return nodes;
      }
      case "in-use-elsewhere": {
        const useHere = h("button", { type: "button", class: "primary", textContent: s.useHere });
        useHere.addEventListener("click", () => this.tw.takeOver());
        return [h("p", { textContent: s.statusInUse }), h("div", { class: "actions" }, useHere), ...relayLine()];
      }
      case "unreachable": {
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
        const command = "npx tabwire-relay@latest deploy";
        return [
          h("p", { class: "warn", textContent: s.outdatedTitle }),
          h("p", { textContent: s.outdatedHelp }),
          h("div", { class: "copy-row" }, h("code", { textContent: command }), copyButton(this.tw, command)),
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
          h("div", { class: "copy-row" }, h("code", { textContent: connector }), copyButton(this.tw, connector)),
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
    const input = h("input", { type: "url", placeholder: s.relayPlaceholder, value: this.relayDraft ?? this.tw.relay ?? "", spellcheck: false });
    input.addEventListener("input", () => (this.relayDraft = input.value));
    const save = h("button", { type: "submit", class: "primary", textContent: s.relaySave });
    const error = this.relayError ? h("p", { class: "bad", textContent: this.relayError, role: "alert" }) : null;
    const form = h("form", {}, h("p", { textContent: s.relayPrompt }), input, error, h("p", { class: "muted", textContent: s.relayHelp }), h("div", { class: "actions" }, save));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      save.disabled = true;
      const problem = await this.tw.setRelay(input.value);
      save.disabled = false;
      if (problem) {
        this.relayError = problem === "invalid" ? s.relayInvalid : problem === "unreachable" ? s.relayUnreachable : s.relayNotARelay;
        this.render();
        return;
      }
      this.editingRelay = false;
      this.relayError = undefined;
      this.relayDraft = undefined;
      this.render();
    });
    queueMicrotask(() => input.focus());
    return [form];
  }
}

