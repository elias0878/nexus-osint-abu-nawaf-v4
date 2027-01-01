// جسر الأدوات الخارجية (CLI) + عميل MCP عبر stdio — P-12 «المحركات البعيدة» منفّذة لا واجهة ميتة.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { settings } from "@/db/schema";
import { RT_BIN, RT_VENV } from "./runtime-tools";
import { DOWNLOADABLE_PACKS, getPacksStateSync } from "./downloadable-packs";

/* =============================== كشف أدوات CLI =============================== */

export interface ExternalTool {
  bin: string;
  name: string;
  catalog: number[];
  accepts: string[];
  install: string;
}

/** الأدوات المدعومة بالجسر (من الكتالوج) */
export const EXTERNAL_TOOLS: ExternalTool[] = [
  { bin: "maigret", name: "Maigret", catalog: [3], accepts: ["username"], install: "pip install maigret" },
  { bin: "sherlock", name: "Sherlock", catalog: [6], accepts: ["username"], install: "pip install sherlock-project" },
  { bin: "blackbird", name: "Blackbird", catalog: [2], accepts: ["username", "email"], install: "pip install git+https://github.com/antoniaci/blackbird" },
  { bin: "socialscan", name: "socialscan", catalog: [10], accepts: ["username", "email"], install: "pip install socialscan" },
  { bin: "holehe", name: "Holehe", catalog: [29], accepts: ["email"], install: "pip install holehe" },
  { bin: "ignorant", name: "Ignorant", catalog: [38], accepts: ["phone"], install: "pip install ignorant" },
  { bin: "phoneinfoga", name: "PhoneInfoga", catalog: [37], accepts: ["phone"], install: "go install github.com/sundowndev/phoneinfoga/v2@latest" },
  { bin: "dnstwist", name: "dnstwist", catalog: [45], accepts: ["domain"], install: "pip install dnstwist" },
  { bin: "theHarvester", name: "theHarvester", catalog: [43], accepts: ["domain"], install: "pip install theHarvester" },
  { bin: "subfinder", name: "subfinder", catalog: [44], accepts: ["domain"], install: "go install github.com/projectdiscovery/subfinder/v2/cmd/subfinder@latest" },
  { bin: "waymore", name: "waymore", catalog: [50], accepts: ["domain"], install: "pip install waymore" },
  { bin: "gau", name: "gau", catalog: [51], accepts: ["domain"], install: "go install github.com/lc/gau/v2/cmd/gau@latest" },
  { bin: "yt-dlp", name: "yt-dlp", catalog: [61, 62], accepts: ["youtube_channel", "url"], install: "pip install yt-dlp" },
  { bin: "gallery-dl", name: "gallery-dl", catalog: [70], accepts: ["url"], install: "pip install gallery-dl" },
  { bin: "exiftool", name: "ExifTool", catalog: [75], accepts: ["image"], install: "apt install libimage-exiftool-perl" },
];

function searchDirs(): string[] {
  // turbopackIgnore: مسارات تشغيلية تُحلّ وقت التنفيذ فقط — لا يتتبّعها المُجمِّع (وإلا حاول ضمّ .venv)
  const cwd = /* turbopackIgnore: true */ process.cwd();
  const home = process.env.HOME ?? "/home/user";
  const extra = (process.env.NEXUS_TOOLS_PATH ?? "").split(":").filter(Boolean);
  return [
    ...extra,
    RT_BIN,
    path.join(RT_VENV, "bin"),
    path.join(/* turbopackIgnore: true */ cwd, [".venv", "bin"].join(path.sep)),
    path.join(home, ".local", "bin"),
    path.join(home, "go", "bin"),
    ...(process.env.PATH ?? "").split(":"),
  ].filter(Boolean);
}

let toolCache: { at: number; v: Record<string, string | null> } | null = null;

export function resolveBin(bin: string): string | null {
  for (const d of searchDirs()) {
    const p = path.join(d, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

export function detectTools(force = false): Record<string, string | null> {
  if (!force && toolCache && Date.now() - toolCache.at < 5_000) return toolCache.v;
  const v: Record<string, string | null> = {};
  const packSt = getPacksStateSync();
  for (const t of EXTERNAL_TOOLS) v[t.bin] = resolveBin(t.bin);
  for (const p of DOWNLOADABLE_PACKS) {
    if (packSt[p.id]?.installed && packSt[p.id]?.enabled !== false) {
      v[p.bin] = `pack://${p.id}`;
      v[p.id] = `pack://${p.id}`;
    }
  }
  toolCache = { at: Date.now(), v };
  return v;
}

export function runCli(
  file: string,
  args: string[],
  o: { timeoutMs?: number; signal?: AbortSignal; cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      {
        timeout: o.timeoutMs ?? 120_000,
        maxBuffer: 20 * 1024 * 1024,
        cwd: o.cwd,
        env: {
          ...process.env,
          PYTHONIOENCODING: "utf-8",
          NO_COLOR: "1",
          TERM: "dumb",
          HOME: process.env.HOME ?? "/tmp",
          // مكتبات aiohttp/requests بلا تجميع SSL خارجي (بيئة serverless)
          PYTHONUNBUFFERED: "1",
        },
        signal: o.signal,
      },
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : err ? 1 : 0;
        // أخطاء الحاويات الفرعية (vthread/ThreadPool) لا تعني أن الأداة لم تعمل — نحفظ كل المخرجات
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") + (err && !stdout ? ` ${err.message}` : "") });
      },
    );
    child.stdin?.end();
  });
}

/* =============================== عميل MCP (stdio JSON-RPC) =============================== */

export interface McpEngineConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  /** أدوات آمنة بلا مفتاح يُسمح للمحرّك باستدعائها تلقائياً */
  autoTools?: string[];
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
}

function defaultMcpCommand(): { command: string; args: string[] } {
  // نسخة مجمّعة بملف واحد (تُبنى في prebuild) — تعمل على Vercel حيث لا يُتتبّع node_modules للعمليات الفرعية
  const vendored = path.join(/* turbopackIgnore: true */ process.cwd(), ["vendor", "osint-mcp-server.mjs"].join(path.sep));
  if (fs.existsSync(vendored)) return { command: process.execPath, args: [vendored] };
  const local = path.join(/* turbopackIgnore: true */ process.cwd(), ["node_modules", "osint-mcp-server", "dist", "index.js"].join(path.sep));
  if (fs.existsSync(local)) return { command: process.execPath, args: [local] };
  return { command: "npx", args: ["-y", "osint-mcp-server"] };
}

export function defaultEngines(): McpEngineConfig[] {
  const d = defaultMcpCommand();
  return [
    {
      id: "osint-mcp-server",
      name: "osint-mcp-server (badchars) — 21 أداة بلا مفتاح",
      command: d.command,
      args: d.args,
      enabled: true,
      autoTools: [
        "osint_domain_recon",
        "dns_email_security",
        "dns_spf_chain",
        "dns_srv_discover",
        "dns_wildcard_check",
        "m365_tenant",
        "m365_userrealm",
        "bgp_ip",
        "geoip_lookup",
        "hackertarget_reverseip",
        "hackertarget_aslookup",
      ],
    },
  ];
}

export async function loadEngines(): Promise<McpEngineConfig[]> {
  try {
    const r = await db.select().from(settings).where(eq(settings.key, "MCP_ENGINES")).limit(1);
    if (r.length) {
      const arr = JSON.parse(r[0].value) as McpEngineConfig[];
      if (Array.isArray(arr) && arr.length) return arr;
    }
  } catch {
    /* default */
  }
  return defaultEngines();
}

export async function saveEngines(list: McpEngineConfig[]) {
  const clean = list
    .filter((e) => e && typeof e.id === "string" && typeof e.command === "string")
    .slice(0, 10)
    .map((e) => ({
      id: e.id.replace(/[^\w.\-]/g, "").slice(0, 40),
      name: String(e.name ?? e.id).slice(0, 120),
      command: String(e.command).slice(0, 300),
      args: Array.isArray(e.args) ? e.args.map(String).slice(0, 20) : [],
      enabled: e.enabled !== false,
      autoTools: Array.isArray(e.autoTools) ? e.autoTools.map(String).slice(0, 50) : [],
    }));
  const v = JSON.stringify(clean);
  await db.insert(settings).values({ key: "MCP_ENGINES", value: v }).onConflictDoUpdate({ target: settings.key, set: { value: v } });
  for (const c of MCP_CLIENTS.values()) c.close();
  MCP_CLIENTS.clear();
}

class McpClient {
  proc: ChildProcessWithoutNullStreams | null = null;
  buf = "";
  nextId = 1;
  pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void; timer: NodeJS.Timeout }>();
  ready: Promise<void> | null = null;
  tools: McpTool[] = [];
  lastError = "";
  startedAt = 0;
  stderrTail = "";

  constructor(public cfg: McpEngineConfig) {}

  private send(msg: Record<string, unknown>) {
    this.proc?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`MCP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { res, rej, timer });
      this.send({ id, method, params });
    });
  }

  start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = new Promise<void>((resolve, reject) => {
      try {
        this.proc = spawn(this.cfg.command, this.cfg.args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
        this.ready = null;
        return reject(e);
      }
      this.startedAt = Date.now();
      this.proc.on("error", (e) => {
        this.lastError = e.message;
        this.fail(e);
      });
      this.proc.on("exit", (code) => {
        this.lastError = this.lastError || `exited (${code})`;
        this.fail(new Error(this.lastError));
      });
      this.proc.stderr.on("data", (d) => {
        this.stderrTail = (this.stderrTail + String(d)).slice(-600);
      });
      this.proc.stdout.on("data", (d) => {
        this.buf += String(d);
        let i: number;
        while ((i = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, i).trim();
          this.buf = this.buf.slice(i + 1);
          if (!line) continue;
          try {
            const m = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
            if (typeof m.id === "number" && this.pending.has(m.id)) {
              const p = this.pending.get(m.id)!;
              clearTimeout(p.timer);
              this.pending.delete(m.id);
              if (m.error) p.rej(new Error(m.error.message ?? "MCP error"));
              else p.res(m.result);
            }
          } catch {
            /* ليس JSON */
          }
        }
      });
      this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "nexus-osint", version: "2.0" } }, 45_000)
        .then(async () => {
          this.send({ method: "notifications/initialized" });
          const r = (await this.request("tools/list", {}, 20_000)) as { tools?: McpTool[] };
          this.tools = r?.tools ?? [];
          this.lastError = "";
          resolve();
        })
        .catch((e) => {
          this.lastError = e instanceof Error ? e.message : String(e);
          this.close();
          reject(e);
        });
    });
    return this.ready;
  }

  private fail(e: Error) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.rej(e);
    }
    this.pending.clear();
    this.ready = null;
    this.proc = null;
  }

  async call(name: string, args: Record<string, unknown>, timeoutMs = 45_000): Promise<{ text: string; json: unknown; isError: boolean }> {
    await this.start();
    const r = (await this.request("tools/call", { name, arguments: args }, timeoutMs)) as {
      content?: { type: string; text?: string }[];
      isError?: boolean;
    };
    const text = (r?.content ?? []).map((c) => c.text ?? "").join("\n");
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { text, json, isError: Boolean(r?.isError) };
  }

  close() {
    try {
      this.proc?.kill();
    } catch {
      /* ignore */
    }
    this.proc = null;
    this.ready = null;
  }
}

const gm = globalThis as typeof globalThis & { __nexusMcp?: Map<string, McpClient> };
const MCP_CLIENTS: Map<string, McpClient> = (gm.__nexusMcp ??= new Map());

export async function mcpClient(id: string): Promise<McpClient | null> {
  const list = await loadEngines();
  const cfg = list.find((e) => e.id === id && e.enabled);
  if (!cfg) return null;
  let c = MCP_CLIENTS.get(id);
  if (!c || c.cfg.command !== cfg.command || c.cfg.args.join(" ") !== cfg.args.join(" ")) {
    c?.close();
    c = new McpClient(cfg);
    MCP_CLIENTS.set(id, c);
  }
  c.cfg = cfg;
  return c;
}

export async function engineStatuses(connect = false) {
  const list = await loadEngines();
  const out = [];
  for (const e of list) {
    const c = MCP_CLIENTS.get(e.id);
    let connected = Boolean(c?.proc && c.tools.length);
    let error = c?.lastError ?? "";
    let tools = c?.tools ?? [];
    if (connect && e.enabled && !connected) {
      try {
        const cl = await mcpClient(e.id);
        await cl?.start();
        connected = Boolean(cl?.tools.length);
        tools = cl?.tools ?? [];
        error = "";
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    out.push({
      ...e,
      connected,
      error,
      toolCount: tools.length,
      keyless: tools.filter((t) => !/requires? .*(api|key)|shodan|virustotal|securitytrails|censys/i.test(`${t.name} ${t.description ?? ""}`)).map((t) => t.name),
      tools: tools.map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 160) })),
    });
  }
  return out;
}
