/**
 * Browser renderer for Plinth UI trees. Renders with the same HTML as ui.toHtml
 * and wires buttons and forms to the server's UI actions; the UI an action returns
 * replaces the current one.
 *
 *   import { mountUi } from "plinthjs/ui/client";
 *   const res = await fetch("/api/agent/turn");
 *   mountUi(document.querySelector("#panel")!, await res.json());
 */
import { toHtml, UI_CSS, type UiNode } from "./primitives/ui.js";

export type { UiNode } from "./primitives/ui.js";

export interface MountOptions {
  /** Path prefix of UI actions. Default "/__plinth/ui". */
  path?: string;
  /** Inject the default stylesheet once. Default true. */
  styles?: boolean;
  headers?: Record<string, string> | (() => Record<string, string>);
  onError?(error: unknown): void;
  /** Called after each action with the new UI (or null when the action returned nothing). */
  onUpdate?(ui: UiNode | UiNode[] | null): void;
}

let stylesInjected = false;

export function mountUi(container: HTMLElement, node: UiNode | UiNode[] | { ui: UiNode | UiNode[] }, options: MountOptions = {}): { update(n: UiNode | UiNode[]): void; destroy(): void } {
  if (options.styles !== false && !stylesInjected && typeof document !== "undefined") {
    const style = document.createElement("style");
    style.textContent = UI_CSS;
    document.head.appendChild(style);
    stylesInjected = true;
  }
  const prefix = (options.path ?? "/__plinth/ui").replace(/\/$/, "");
  const draw = (n: UiNode | UiNode[]) => {
    container.innerHTML = toHtml(n);
  };
  const call = async (action: string, payload: unknown, values: Record<string, string | boolean>, el: HTMLElement) => {
    el.setAttribute("aria-busy", "true");
    try {
      const headers = typeof options.headers === "function" ? options.headers() : (options.headers ?? {});
      const res = await fetch(`${prefix}/actions/${encodeURIComponent(action)}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ payload, values }),
      });
      if (!res.ok) throw new Error(`UI action ${action} failed: ${res.status}`);
      const body = res.status === 204 ? null : ((await res.json()) as { ui: UiNode | UiNode[] });
      if (body?.ui) draw(body.ui);
      options.onUpdate?.(body?.ui ?? null);
    } catch (err) {
      if (options.onError) options.onError(err);
      else console.error(err);
    } finally {
      el.removeAttribute("aria-busy");
    }
  };
  const onClick = (ev: Event) => {
    const btn = (ev.target as HTMLElement).closest?.("button[data-plinth-action]") as HTMLElement | null;
    if (!btn || !container.contains(btn)) return;
    ev.preventDefault();
    void call(btn.dataset.plinthAction!, JSON.parse(btn.dataset.plinthPayload ?? "null"), {}, btn);
  };
  const onSubmit = (ev: Event) => {
    const form = ev.target as HTMLFormElement;
    if (!form.matches?.("form[data-plinth-action]")) return;
    ev.preventDefault();
    const values: Record<string, string | boolean> = {};
    for (const el of Array.from(form.elements) as HTMLInputElement[]) {
      if (!el.name) continue;
      values[el.name] = el.type === "checkbox" ? el.checked : el.value;
    }
    void call(form.dataset.plinthAction!, JSON.parse(form.dataset.plinthPayload ?? "null"), values, form);
  };
  container.addEventListener("click", onClick);
  container.addEventListener("submit", onSubmit);
  draw("ui" in node && !("type" in node) ? node.ui : (node as UiNode | UiNode[]));
  return {
    update: draw,
    destroy() {
      container.removeEventListener("click", onClick);
      container.removeEventListener("submit", onSubmit);
      container.innerHTML = "";
    },
  };
}
