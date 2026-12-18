interface Note { id: number; title: string; body: string; summary: string | null; created_at: string }
interface User { id: string; email: string }

const root = document.querySelector<HTMLElement>("#app")!;

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init.headers } });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as any).message ?? `Request failed (${res.status})`);
  return (res.status === 204 ? null : await res.json()) as T;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function render() {
  const { user } = await api<{ user: User | null }>("/api/me");
  if (!user) return renderAuth();
  const notes = await api<Note[]>("/api/notes");
  root.innerHTML = `
    <div class="row"><h1>Agent Notebook</h1><button class="link" id="out">Sign out ${esc(user.email)}</button></div>
    <p class="muted">Notes are summarized in the background by a queue job through the AI gateway.</p>
    <form id="add"><input name="title" placeholder="Title" required /><textarea name="body" rows="3" placeholder="Body"></textarea><button>Add note</button></form>
    <ul>${notes
      .map(
        (n) => `<li><div class="row"><strong>${esc(n.title)}</strong><button class="link" data-del="${n.id}">Delete</button></div>
        ${n.body ? `<div>${esc(n.body)}</div>` : ""}<small>${n.summary ? "Summary: " + esc(n.summary) : "Summarizing…"}</small></li>`,
      )
      .join("")}</ul>`;
  root.querySelector("#out")!.addEventListener("click", async () => (await api("/api/auth/signout", { method: "POST" }), render()));
  root.querySelector<HTMLFormElement>("#add")!.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(ev.target as HTMLFormElement));
    await api("/api/notes", { method: "POST", body: JSON.stringify(data) });
    render();
    setTimeout(render, 2500);
  });
  root.querySelectorAll<HTMLButtonElement>("[data-del]").forEach((b) =>
    b.addEventListener("click", async () => (await api(`/api/notes/${b.dataset.del}`, { method: "DELETE" }), render())),
  );
}

function renderAuth(error = "") {
  root.innerHTML = `
    <h1>Agent Notebook</h1><p class="muted">Built with Plinth: one codebase, deployable to Node or Cloudflare.</p>
    <form id="auth"><input name="email" type="email" placeholder="Email" required /><input name="password" type="password" placeholder="Password (8+ characters)" required />
    <div class="row"><button name="mode" value="signin">Sign in</button><button name="mode" value="signup">Create account</button></div>
    ${error ? `<p class="error">${esc(error)}</p>` : ""}</form>`;
  root.querySelector<HTMLFormElement>("#auth")!.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const mode = ((ev as SubmitEvent).submitter as HTMLButtonElement).value;
    const { email, password } = Object.fromEntries(new FormData(form)) as Record<string, string>;
    try {
      await api(`/api/auth/${mode}`, { method: "POST", body: JSON.stringify({ email, password }) });
      render();
    } catch (err) {
      renderAuth((err as Error).message);
    }
  });
}

render();
