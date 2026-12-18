import { workspace as openWorkspace, normalizePath, globToRegExp, type Workspace } from "./workspace.js";

/**
 * Shell: controlled command execution for agents.
 *
 * shell({ workspace })  A virtual shell over a Workspace. Familiar commands (ls, cat,
 *                       grep, find, head, sed ...), pipes, redirects, globs, && / || / ;.
 *                       No processes are started, so it is safe and runs on every adapter.
 * shell.host()          Real processes on Node and Bun, limited to the commands listed in
 *                       defineServer({ shell: { allow } }), confined to a working directory,
 *                       with timeouts and output limits. Never runs through /bin/sh.
 */

export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ShellOptions {
  /** Workspace id (or Workspace) the virtual shell operates on. */
  workspace: string | Workspace;
  /** Starting directory inside the workspace. */
  cwd?: string;
  env?: Record<string, string>;
  /** Maximum bytes kept per stream. Default 1 MB. */
  maxOutput?: number;
}

export interface HostShellConfig {
  /** Executables that may be run (by name, e.g. "git", "node"). Nothing else is allowed. */
  allow: string[];
  /** Working directory for every command. Default: the process cwd. */
  cwd?: string;
  /** Per-command timeout. Default 30000 ms. */
  timeoutMs?: number;
  /** Environment variables passed through from the server's environment. Default: PATH, HOME, LANG. */
  passEnv?: string[];
  maxOutput?: number;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type Op = "|" | "&&" | "||" | ";";
interface Word {
  text: string;
  /** Unquoted text may be glob-expanded. */
  glob: boolean;
}
interface Redirect {
  op: ">" | ">>" | "<";
  target: string;
}
interface Command {
  argv: Word[];
  redirects: Redirect[];
}
interface Pipeline {
  commands: Command[];
}
interface Sequence {
  items: Array<{ pipeline: Pipeline; next: Exclude<Op, "|"> | null }>;
}

export class ShellSyntaxError extends Error {}

type Token = { kind: "word"; word: Word } | { kind: "op"; op: Op | ">" | ">>" | "<" };

function tokenize(input: string, env: Record<string, string>): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const expandVar = (): string => {
    // At "$"
    i++;
    if (input[i] === "{") {
      const end = input.indexOf("}", i);
      if (end === -1) throw new ShellSyntaxError("Unterminated ${");
      const name = input.slice(i + 1, end);
      i = end + 1;
      return env[name] ?? "";
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*|^\?/.exec(input.slice(i));
    if (!m) return "$";
    i += m[0].length;
    return env[m[0]] ?? "";
  };
  while (i < input.length) {
    const c = input[i]!;
    if (c === " " || c === "\t" || c === "\n") {
      if (c === "\n") tokens.push({ kind: "op", op: ";" });
      i++;
      continue;
    }
    if (c === "#") {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === ">>") {
      tokens.push({ kind: "op", op: two as Op });
      i += 2;
      continue;
    }
    if (c === "|" || c === ";" || c === ">" || c === "<") {
      tokens.push({ kind: "op", op: c as Op });
      i++;
      continue;
    }
    if (c === "&") throw new ShellSyntaxError("Background jobs (&) are not supported");
    if (input.startsWith("$(", i) || c === "`") throw new ShellSyntaxError("Command substitution is not supported");
    let text = "";
    let glob = true;
    while (i < input.length && !/[\s|;&<>]/.test(input[i]!)) {
      const ch = input[i]!;
      if (ch === "'") {
        const end = input.indexOf("'", i + 1);
        if (end === -1) throw new ShellSyntaxError("Unterminated single quote");
        text += input.slice(i + 1, end);
        glob = false;
        i = end + 1;
      } else if (ch === '"') {
        i++;
        glob = false;
        while (i < input.length && input[i] !== '"') {
          if (input[i] === "\\" && /["\\$`]/.test(input[i + 1] ?? "")) {
            text += input[i + 1];
            i += 2;
          } else if (input[i] === "$") text += expandVar();
          else text += input[i++];
        }
        if (input[i] !== '"') throw new ShellSyntaxError("Unterminated double quote");
        i++;
      } else if (ch === "\\") {
        text += input[i + 1] ?? "";
        i += 2;
      } else if (ch === "$") {
        text += expandVar();
      } else {
        text += ch;
        i++;
      }
    }
    tokens.push({ kind: "word", word: { text, glob: glob && /[*?{]/.test(text) } });
  }
  return tokens;
}

export function parse(input: string, env: Record<string, string> = {}): Sequence {
  const tokens = tokenize(input, env);
  const seq: Sequence = { items: [] };
  let pipeline: Pipeline = { commands: [] };
  let cmd: Command = { argv: [], redirects: [] };
  const endCommand = () => {
    if (!cmd.argv.length) throw new ShellSyntaxError("Missing command");
    pipeline.commands.push(cmd);
    cmd = { argv: [], redirects: [] };
  };
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]!;
    if (tok.kind === "word") {
      cmd.argv.push(tok.word);
      continue;
    }
    if (tok.op === ">" || tok.op === ">>" || tok.op === "<") {
      const target = tokens[++t];
      if (!target || target.kind !== "word") throw new ShellSyntaxError(`Missing file after ${tok.op}`);
      cmd.redirects.push({ op: tok.op, target: target.word.text });
      continue;
    }
    if (tok.op === "|") {
      endCommand();
      continue;
    }
    // ; && ||
    if (!cmd.argv.length && !pipeline.commands.length && tok.op === ";") continue;
    endCommand();
    seq.items.push({ pipeline, next: tok.op });
    pipeline = { commands: [] };
  }
  if (cmd.argv.length || cmd.redirects.length) endCommand();
  if (pipeline.commands.length) seq.items.push({ pipeline, next: null });
  else if (seq.items.length && seq.items[seq.items.length - 1]!.next !== ";") throw new ShellSyntaxError("Missing command");
  return seq;
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

interface Io {
  stdin: string;
  out: string;
  err: string;
}

interface Session {
  cwd: string;
  env: Record<string, string>;
  dirs: Set<string>;
}

type Runner = (argv: string[], io: Io, session: Session) => Promise<number>;

class Output {
  constructor(private max: number) {}
  cap(s: string) {
    return s.length > this.max ? s.slice(0, this.max) + "\n[output truncated]\n" : s;
  }
}

async function runSequence(
  seq: Sequence,
  session: Session,
  run: Runner,
  expand: (w: Word, s: Session) => Promise<string[]>,
  redirect: Redirector,
  output: Output,
): Promise<ShellResult> {
  let stdout = "";
  let stderr = "";
  let code = 0;
  let skip = false;
  for (const item of seq.items) {
    if (!skip) {
      let stdin = "";
      for (const command of item.pipeline.commands) {
        const argv: string[] = [];
        for (const w of command.argv) argv.push(...(await expand(w, session)));
        const io: Io = { stdin, out: "", err: "" };
        for (const r of command.redirects) if (r.op === "<") io.stdin = await redirect.read(r.target, session);
        try {
          code = await run(argv, io, session);
        } catch (err) {
          io.err += `${argv[0]}: ${(err as Error).message}\n`;
          code = 1;
        }
        let out = io.out;
        for (const r of command.redirects) {
          if (r.op === ">" || r.op === ">>") {
            await redirect.write(r.target, out, r.op === ">>", session);
            out = "";
          }
        }
        stderr = output.cap(stderr + io.err);
        stdin = out;
      }
      stdout = output.cap(stdout + stdin);
      session.env["?"] = String(code);
    }
    if (item.next === "&&") skip = code !== 0;
    else if (item.next === "||") skip = code === 0;
    else skip = false;
  }
  return { stdout, stderr, exitCode: code };
}

interface Redirector {
  read(path: string, s: Session): Promise<string>;
  write(path: string, data: string, append: boolean, s: Session): Promise<void>;
}

// ---------------------------------------------------------------------------
// Virtual commands
// ---------------------------------------------------------------------------

function resolve(cwd: string, p: string): string {
  return normalizePath(p.startsWith("/") ? p : (cwd ? cwd + "/" : "") + p);
}

function flags(argv: string[], known: string, withValue = ""): { f: Set<string>; v: Record<string, string>; rest: string[] } {
  const f = new Set<string>();
  const v: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (/^-\d+$/.test(a) && withValue.includes("n")) {
      v.n = a.slice(1);
      continue;
    }
    if (a.startsWith("-") && a.length > 1 && !rest.length) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (withValue.includes(ch)) {
          v[ch] = a.slice(j + 1) || argv[++i] || "";
          break;
        }
        if (!known.includes(ch)) throw new Error(`invalid option -- '${ch}'`);
        f.add(ch);
      }
      continue;
    }
    rest.push(a);
  }
  return { f, v, rest };
}

const lines = (s: string) => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));
const joinLines = (l: string[]) => (l.length ? l.join("\n") + "\n" : "");

function virtualCommands(ws: Workspace): Record<string, Runner> {
  const readInputs = async (files: string[], io: Io, s: Session): Promise<Array<{ name: string; text: string }>> => {
    if (!files.length) return [{ name: "(standard input)", text: io.stdin }];
    const out: Array<{ name: string; text: string }> = [];
    for (const f of files) {
      if (f === "-") {
        out.push({ name: "(standard input)", text: io.stdin });
        continue;
      }
      const text = await ws.read(resolve(s.cwd, f));
      if (text === null) {
        const st = await ws.stat(resolve(s.cwd, f));
        io.err += st?.type === "dir" ? `${f}: Is a directory\n` : `${f}: No such file or directory\n`;
        continue;
      }
      out.push({ name: f, text });
    }
    return out;
  };
  const isDir = async (p: string, s: Session) => p === "" || s.dirs.has(p) || (await ws.stat(p))?.type === "dir";

  const cmds: Record<string, Runner> = {
    true: async () => 0,
    false: async () => 1,
    pwd: async (_a, io, s) => {
      io.out += "/" + s.cwd + "\n";
      return 0;
    },
    cd: async (argv, io, s) => {
      const target = resolve(s.cwd, argv[1] ?? "/");
      if (!(await isDir(target, s))) {
        io.err += `cd: ${argv[1]}: No such directory\n`;
        return 1;
      }
      s.cwd = target;
      return 0;
    },
    echo: async (argv, io) => {
      const { f, rest } = argv[1] === "-n" || argv[1] === "-e" ? flags(argv.slice(1), "ne") : { f: new Set<string>(), rest: argv.slice(1) };
      let text = rest.join(" ");
      if (f.has("e")) text = text.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
      io.out += text + (f.has("n") ? "" : "\n");
      return 0;
    },
    cat: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "n");
      const inputs = await readInputs(rest, io, s);
      let n = 0;
      for (const { text } of inputs) io.out += f.has("n") ? joinLines(lines(text).map((l) => `${String(++n).padStart(6)}\t${l}`)) : text;
      return inputs.length === Math.max(rest.length, 1) ? 0 : 1;
    },
    ls: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "laR1h");
      const targets = rest.length ? rest : ["."];
      let code = 0;
      for (const t of targets) {
        const p = resolve(s.cwd, t);
        const st = await ws.stat(p);
        if (!st && !s.dirs.has(p)) {
          io.err += `ls: ${t}: No such file or directory\n`;
          code = 1;
          continue;
        }
        const entries = st?.type === "file" ? [st] : await ws.list(p, { recursive: f.has("R") });
        if (targets.length > 1 && st?.type !== "file") io.out += `${t}:\n`;
        for (const e of entries) {
          const name = st?.type === "file" ? t : e.path.slice(p ? p.length + 1 : 0) + (e.type === "dir" ? "/" : "");
          io.out += f.has("l") ? `${e.type === "dir" ? "d" : "-"} ${String(e.size).padStart(8)} ${e.updatedAt ?? "-".padEnd(24)} ${name}\n` : name + "\n";
        }
      }
      return code;
    },
    mkdir: async (argv, _io, s) => {
      for (const d of flags(argv.slice(1), "p").rest) s.dirs.add(resolve(s.cwd, d));
      return 0;
    },
    touch: async (argv, _io, s) => {
      for (const f of argv.slice(1)) {
        const p = resolve(s.cwd, f);
        await ws.write(p, (await ws.read(p)) ?? "");
      }
      return 0;
    },
    rm: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "rfR");
      let code = 0;
      for (const t of rest) {
        const p = resolve(s.cwd, t);
        if (!p) {
          io.err += "rm: refusing to remove the workspace root\n";
          code = 1;
          continue;
        }
        const st = await ws.stat(p);
        if (!st) {
          if (!f.has("f")) {
            io.err += `rm: ${t}: No such file or directory\n`;
            code = 1;
          }
          continue;
        }
        if (st.type === "dir" && !f.has("r") && !f.has("R")) {
          io.err += `rm: ${t}: is a directory\n`;
          code = 1;
          continue;
        }
        await ws.delete(p, { recursive: true });
      }
      return code;
    },
    cp: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "rR");
      if (rest.length < 2) throw new Error("missing destination");
      const dest = rest.pop()!;
      const destPath = resolve(s.cwd, dest);
      const destIsDir = rest.length > 1 || (await isDir(destPath, s));
      for (const src of rest) {
        const p = resolve(s.cwd, src);
        const st = await ws.stat(p);
        if (!st) {
          io.err += `cp: ${src}: No such file or directory\n`;
          return 1;
        }
        if (st.type === "dir" && !f.has("r") && !f.has("R")) {
          io.err += `cp: ${src} is a directory (not copied)\n`;
          return 1;
        }
        await ws.copy(p, destIsDir ? (destPath ? destPath + "/" : "") + p.split("/").pop() : destPath);
      }
      return 0;
    },
    mv: async (argv, io, s) => {
      const rest = argv.slice(1);
      if (rest.length < 2) throw new Error("missing destination");
      const dest = rest.pop()!;
      const destPath = resolve(s.cwd, dest);
      const destIsDir = rest.length > 1 || (await isDir(destPath, s));
      for (const src of rest) {
        const p = resolve(s.cwd, src);
        if (!(await ws.stat(p))) {
          io.err += `mv: ${src}: No such file or directory\n`;
          return 1;
        }
        await ws.move(p, destIsDir ? (destPath ? destPath + "/" : "") + p.split("/").pop() : destPath);
      }
      return 0;
    },
    head: async (argv, io, s) => {
      const { v, rest } = flags(argv.slice(1), "", "nc");
      for (const { text } of await readInputs(rest, io, s)) {
        io.out += v.c ? text.slice(0, Number(v.c)) : joinLines(lines(text).slice(0, Number(v.n ?? 10)));
      }
      return 0;
    },
    tail: async (argv, io, s) => {
      const { v, rest } = flags(argv.slice(1), "", "n");
      for (const { text } of await readInputs(rest, io, s)) {
        const n = v.n ?? "10";
        const all = lines(text);
        io.out += joinLines(n.startsWith("+") ? all.slice(Number(n.slice(1)) - 1) : all.slice(-Number(n)));
      }
      return 0;
    },
    wc: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "lwc");
      const show = f.size ? f : new Set(["l", "w", "c"]);
      for (const { name, text } of await readInputs(rest, io, s)) {
        const cols: number[] = [];
        if (show.has("l")) cols.push((text.match(/\n/g) ?? []).length);
        if (show.has("w")) cols.push(text.split(/\s+/).filter(Boolean).length);
        if (show.has("c")) cols.push(new TextEncoder().encode(text).byteLength);
        io.out += cols.join(" ") + (rest.length ? ` ${name}` : "") + "\n";
      }
      return 0;
    },
    grep: async (argv, io, s) => {
      const { f, v, rest } = flags(argv.slice(1), "nivclrRFEwqHo", "e");
      const pattern = v.e ?? rest.shift();
      if (pattern === undefined) throw new Error("missing pattern");
      let source = f.has("F") ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : f.has("E") ? pattern : pattern.replace(/\\\|/g, "|").replace(/\\([(){}+?])/g, "$1");
      if (f.has("w")) source = `\\b(?:${source})\\b`;
      const re = new RegExp(source, f.has("i") ? "gi" : "g");
      let files = rest;
      if (f.has("r") || f.has("R")) {
        const roots = rest.length ? rest : ["."];
        files = [];
        for (const r of roots) {
          const p = resolve(s.cwd, r);
          const st = await ws.stat(p);
          if (st?.type === "file") files.push(r);
          else for (const e of await ws.list(p, { recursive: true })) files.push(e.path.slice(s.cwd ? s.cwd.length + 1 : 0));
        }
      }
      const inputs = await readInputs(files, io, s);
      const showName = f.has("H") || inputs.length > 1;
      let matched = false;
      for (const { name, text } of inputs) {
        let count = 0;
        lines(text).forEach((line, idx) => {
          re.lastIndex = 0;
          const hit = re.test(line) !== f.has("v");
          if (!hit) return;
          count++;
          matched = true;
          if (f.has("l") || f.has("c") || f.has("q")) return;
          const prefix = (showName ? `${name}:` : "") + (f.has("n") ? `${idx + 1}:` : "");
          if (f.has("o") && !f.has("v")) {
            re.lastIndex = 0;
            for (const m of line.matchAll(re)) io.out += prefix + m[0] + "\n";
          } else io.out += prefix + line + "\n";
        });
        if (f.has("l") && count) io.out += name + "\n";
        if (f.has("c")) io.out += (showName ? `${name}:` : "") + count + "\n";
      }
      if (f.has("q")) io.out = "";
      return matched ? 0 : 1;
    },
    find: async (argv, io, s) => {
      const args = argv.slice(1);
      const roots: string[] = [];
      while (args.length && !args[0]!.startsWith("-")) roots.push(args.shift()!);
      let name: RegExp | null = null;
      let type: string | null = null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "-name" || args[i] === "-iname") name = new RegExp(globToRegExp(args[++i] ?? "*").source, args[i - 1] === "-iname" ? "i" : "");
        else if (args[i] === "-type") type = args[++i] ?? null;
        else throw new Error(`unsupported expression ${args[i]}`);
      }
      for (const root of roots.length ? roots : ["."]) {
        const p = resolve(s.cwd, root);
        const base = root.replace(/\/$/, "");
        const files = (await ws.stat(p))?.type === "file" ? [{ path: p, type: "file" as const }] : await ws.list(p, { recursive: true });
        const found = new Set<string>();
        if (type !== "f" && (!name || name.test(base.split("/").pop() ?? ""))) found.add(base);
        for (const e of files) {
          const rel = e.path.slice(p ? p.length + 1 : 0);
          const parts = rel.split("/");
          // Directories implied by the file paths.
          for (let k = 1; k < parts.length; k++) {
            const dir = parts.slice(0, k).join("/");
            if (type !== "f" && (!name || name.test(parts[k - 1]!))) found.add(`${base}/${dir}`);
          }
          if (type !== "d" && (!name || name.test(parts[parts.length - 1]!))) found.add(`${base}/${rel}`);
        }
        io.out += joinLines([...found].sort());
      }
      return 0;
    },
    sort: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "rnu");
      let all = (await readInputs(rest, io, s)).flatMap((x) => lines(x.text));
      all.sort(f.has("n") ? (a, b) => parseFloat(a) - parseFloat(b) : (a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (f.has("r")) all.reverse();
      if (f.has("u")) all = [...new Set(all)];
      io.out += joinLines(all);
      return 0;
    },
    uniq: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "c");
      const out: Array<[string, number]> = [];
      for (const l of (await readInputs(rest, io, s)).flatMap((x) => lines(x.text))) {
        const last = out[out.length - 1];
        if (last && last[0] === l) last[1]++;
        else out.push([l, 1]);
      }
      io.out += joinLines(out.map(([l, n]) => (f.has("c") ? `${String(n).padStart(7)} ${l}` : l)));
      return 0;
    },
    sed: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "inE");
      const script = rest.shift();
      const m = script && /^s(.)(.*?)\1(.*?)\1([gi]*)$/.exec(script);
      if (!m) throw new Error("only s/pattern/replacement/[gi] scripts are supported");
      const re = new RegExp(m[2]!, m[4]!.includes("i") ? (m[4]!.includes("g") ? "gi" : "i") : m[4]!.includes("g") ? "g" : "");
      const repl = m[3]!.replace(/\\(\d)/g, "$$$1").replace(/&/g, "$$&");
      for (const { name, text } of await readInputs(rest, io, s)) {
        const result = joinLines(lines(text).map((l) => l.replace(re, repl)));
        if (f.has("i") && name !== "(standard input)") await ws.write(resolve(s.cwd, name), result);
        else io.out += result;
      }
      return 0;
    },
    tee: async (argv, io, s) => {
      const { f, rest } = flags(argv.slice(1), "a");
      for (const file of rest) {
        const p = resolve(s.cwd, file);
        await ws.write(p, (f.has("a") ? ((await ws.read(p)) ?? "") : "") + io.stdin);
      }
      io.out += io.stdin;
      return 0;
    },
    basename: async (argv, io) => {
      io.out += (argv[1] ?? "").replace(/\/+$/, "").split("/").pop()!.replace(argv[2] ?? "\0", "") + "\n";
      return 0;
    },
    dirname: async (argv, io) => {
      const parts = (argv[1] ?? "").replace(/\/+$/, "").split("/");
      io.out += (parts.length > 1 ? parts.slice(0, -1).join("/") || "/" : ".") + "\n";
      return 0;
    },
    env: async (_a, io, s) => {
      io.out += joinLines(Object.entries(s.env).filter(([k]) => k !== "?").map(([k, v]) => `${k}=${v}`));
      return 0;
    },
    export: async (argv, _io, s) => {
      for (const a of argv.slice(1)) {
        const eq = a.indexOf("=");
        if (eq > 0) s.env[a.slice(0, eq)] = a.slice(eq + 1);
      }
      return 0;
    },
  };
  return cmds;
}

export const VIRTUAL_COMMANDS = Object.keys(virtualCommands({} as Workspace)).sort();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface VirtualShell {
  readonly cwd: string;
  /** Runs a command line. The working directory and exported variables persist between calls. */
  exec(command: string): Promise<ShellResult>;
}

function virtualShell(options: ShellOptions): VirtualShell {
  const ws = typeof options.workspace === "string" ? openWorkspace(options.workspace) : options.workspace;
  const session: Session = { cwd: normalizePath(options.cwd ?? ""), env: { ...(options.env ?? {}) }, dirs: new Set() };
  const commands = virtualCommands(ws);
  const output = new Output(options.maxOutput ?? 1_000_000);
  const expand = async (w: Word, s: Session): Promise<string[]> => {
    if (!w.glob) return [w.text];
    const pattern = resolve(s.cwd, w.text);
    const re = globToRegExp(pattern);
    const prefix = s.cwd ? s.cwd + "/" : "";
    const all = await ws.list("", { recursive: true });
    const paths = new Set<string>();
    for (const e of all) {
      const parts = e.path.split("/");
      for (let k = 1; k <= parts.length; k++) {
        const candidate = parts.slice(0, k).join("/");
        if (re.test(candidate)) paths.add(candidate);
      }
    }
    const matches = [...paths].sort().map((p) => (w.text.startsWith("/") ? "/" + p : p.startsWith(prefix) ? p.slice(prefix.length) : p));
    return matches.length ? matches : [w.text];
  };
  const redirect: Redirector = {
    async read(path, s) {
      const text = await ws.read(resolve(s.cwd, path));
      if (text === null) throw new Error(`${path}: No such file or directory`);
      return text;
    },
    async write(path, data, append, s) {
      const p = resolve(s.cwd, path);
      await ws.write(p, (append ? ((await ws.read(p)) ?? "") : "") + data);
    },
  };
  const run: Runner = async (argv, io, s) => {
    const name = argv[0]!;
    const cmd = commands[name];
    if (!cmd) {
      io.err += `${name}: command not found\n`;
      return 127;
    }
    return cmd(argv, io, s);
  };
  return {
    get cwd() {
      return "/" + session.cwd;
    },
    async exec(command) {
      let seq: Sequence;
      try {
        seq = parse(command, session.env);
      } catch (err) {
        return { stdout: "", stderr: `syntax error: ${(err as Error).message}\n`, exitCode: 2 };
      }
      return runSequence(seq, session, run, expand, redirect, output);
    },
  };
}

let hostConfig: HostShellConfig | null = null;

export function setHostShellConfig(config: HostShellConfig | undefined): void {
  hostConfig = config ?? null;
}

export interface HostShell {
  exec(command: string | string[], options?: { stdin?: string; timeoutMs?: number }): Promise<ShellResult & { timedOut: boolean }>;
}

function hostShell(): HostShell {
  const config = hostConfig;
  if (!config) {
    throw new Error("[plinth] shell.host() needs defineServer({ shell: { allow: [...] } }) to list the commands it may run.");
  }
  const allow = new Set(config.allow);
  const max = config.maxOutput ?? 1_000_000;
  const output = new Output(max);

  async function spawnOne(argv: string[], stdin: string, timeoutMs: number) {
    const { spawn } = await import(/* @vite-ignore */ "node:child_process").catch(() => {
      throw new Error("[plinth] shell.host() needs Node or Bun; use the virtual shell on this platform.");
    });
    const env: Record<string, string> = {};
    for (const k of config!.passEnv ?? ["PATH", "HOME", "LANG"]) if (process.env[k] !== undefined) env[k] = process.env[k]!;
    return new Promise<{ out: string; err: string; code: number; timedOut: boolean }>((done) => {
      const child = spawn(argv[0]!, argv.slice(1), { cwd: config!.cwd, env, shell: false, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", (d: Buffer) => (out = out.length < max ? out + d.toString() : out));
      child.stderr.on("data", (d: Buffer) => (err = err.length < max ? err + d.toString() : err));
      child.on("error", (e: Error) => {
        clearTimeout(timer);
        done({ out, err: err + e.message + "\n", code: 127, timedOut });
      });
      child.on("close", (code: number | null) => {
        clearTimeout(timer);
        done({ out, err, code: timedOut ? 124 : (code ?? 1), timedOut });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(stdin);
    });
  }

  return {
    async exec(command, options = {}) {
      const timeoutMs = options.timeoutMs ?? config.timeoutMs ?? 30_000;
      let seq: Sequence;
      try {
        seq = Array.isArray(command)
          ? { items: [{ pipeline: { commands: [{ argv: command.map((text) => ({ text, glob: false })), redirects: [] }] }, next: null }] }
          : parse(command, {});
      } catch (err) {
        return { stdout: "", stderr: `syntax error: ${(err as Error).message}\n`, exitCode: 2, timedOut: false };
      }
      let timedOut = false;
      const session: Session = { cwd: "", env: {}, dirs: new Set() };
      let first = true;
      const run: Runner = async (argv, io) => {
        if (!allow.has(argv[0]!)) {
          io.err += `${argv[0]}: not allowed (allowed: ${[...allow].join(", ")})\n`;
          return 126;
        }
        const r = await spawnOne(argv, first && options.stdin !== undefined ? options.stdin : io.stdin, timeoutMs);
        first = false;
        timedOut ||= r.timedOut;
        io.out += r.out;
        io.err += r.err;
        return r.code;
      };
      const noRedirect: Redirector = {
        read: async () => {
          throw new Error("redirects are not supported by shell.host()");
        },
        write: async () => {
          throw new Error("redirects are not supported by shell.host()");
        },
      };
      const result = await runSequence(seq, session, run, async (w) => [w.text], noRedirect, output);
      return { ...result, timedOut };
    },
  };
}

export const shell = Object.assign((options: ShellOptions): VirtualShell => virtualShell(options), {
  host: hostShell,
});
