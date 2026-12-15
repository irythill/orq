/** Serves a read only local web view of the board snapshot. */
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Snapshot } from "./board.js";
import { boardScope, snapshot } from "./board.js";

export const USAGE = "orq dash [-w <workspace>]... [--port N] [--host 127.0.0.1] [--open]   read-only local web dashboard";
const DEFAULT_PORT = 4747;

/** Escapes text inserted into HTML markup. */
export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export const DASH_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>orq dashboard</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6f8;--panel:#fff;--ink:#18212b;--muted:#687583;--line:#dce2e8;--accent:#3869a8;--good:#22835a;--warn:#b87918;--bad:#c04444} @media(prefers-color-scheme:dark){:root{--bg:#11161b;--panel:#1a222a;--ink:#e7edf2;--muted:#9aa7b3;--line:#303c47;--accent:#8bb8f0;--good:#66c99b;--warn:#edbd66;--bad:#f08080}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif}header{position:sticky;top:0;background:var(--panel);border-bottom:1px solid var(--line);padding:14px max(20px,calc((100vw - 1280px)/2));display:flex;justify-content:space-between;align-items:center;z-index:2}h1{margin:0;font-size:20px}h2{font-size:17px;margin:0 0 12px}main{max-width:1280px;margin:auto;padding:20px;display:grid;gap:16px;grid-template-columns:repeat(2,minmax(0,1fr))}section{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px;min-width:0}.wide{grid-column:1/-1}.muted,.sub{color:var(--muted)}.status{font-size:13px;color:var(--muted)}#offline{display:none;color:var(--bad);font-weight:650}.cards{display:grid;gap:8px}.row{padding:10px 0;border-top:1px solid var(--line)}.row:first-child{border-top:0}.pill{display:inline-block;padding:2px 8px;border-radius:99px;background:var(--bg);font-size:12px;margin-right:5px}.ok{color:var(--good)}.warn{color:var(--warn)}.bad{color:var(--bad)}.bar{height:8px;background:var(--bg);border-radius:10px;overflow:hidden;min-width:70px}.bar i{display:block;height:100%;background:var(--accent)}.meter{display:grid;grid-template-columns:minmax(100px,1fr) 3fr auto;gap:10px;align-items:center;padding:8px 0;border-top:1px solid var(--line)}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;border-top:1px solid var(--line);padding:8px 6px;vertical-align:top}th{color:var(--muted);font-weight:600} .scroll{overflow:auto}@media(max-width:760px){main{grid-template-columns:1fr;padding:12px}.wide{grid-column:auto}header{padding:12px}.meter{grid-template-columns:1fr 2fr auto}}
</style></head><body><header><h1>orq dashboard</h1><div class="status"><span id="offline">Offline · reconnecting</span><span id="updated">Waiting for data…</span></div></header><main>
<section id="queue"><h2>Test queue</h2><div class="cards"></div></section><section id="agents"><h2>Agents</h2><div class="cards"></div></section><section id="quota"><h2>Quota</h2><div class="cards"></div></section><section id="ci"><h2>CI</h2><div class="cards"></div></section><section id="scoreboard" class="wide"><h2>Scoreboard · 7 days</h2><div class="scroll"></div></section>
</main><script>
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=String(text);return n}, cell=(row,v)=>row.append(el('td','',v??'—'));
function replace(id,build){const box=document.querySelector('#'+id+' .cards')||document.querySelector('#'+id+' .scroll');box.replaceChildren();build(box)}
function update(s){replace('queue',box=>{const q=s.queue||{};for(const [name,items] of [['Running',q.holders||[]],['Waiting',q.waiters||[]]]){box.append(el('div','sub',name+' · '+items.length));for(const x of items){const r=el('div','row');r.append(el('b','',x.label),el('span','muted',' · '+x.secs+'s'));box.append(r)}}if(!(q.holders||[]).length&&!(q.waiters||[]).length)box.append(el('div','muted','No tests in queue'))});
replace('agents',box=>{const list=s.agents||[], groups=new Map();for(const a of list){const k=(a.workspace||'Workspace')+' · '+(a.title||'No conductor');if(!groups.has(k))groups.set(k,[]);groups.get(k).push(a)}for(const [name,items] of groups){box.append(el('div','sub',name));for(const a of items){const r=el('div','row');r.append(el('b','',a.agent||'?'),el('span','muted',' '+(a.model||'')+' · '+a.state+' · '+a.age+'s'));r.append(el('div','muted',a.issue+'/'+a.label+(a.activity?' · '+a.activity:'')));if((s.fronts||[]).some(f=>f.unreviewed&&f.workspace===a.workspace&&f.name===a.issue))r.append(el('span','pill warn','Unreviewed'));box.append(r)}}if(!list.length)box.append(el('div','muted','No agents'))});
replace('quota',box=>{for(const q of (s.quota?.lines||[])){const r=el('div','meter'),name=el('span','',q.name),bar=el('div','bar'),fill=el('i'),pct=parseInt(q.five,10);fill.style.width=Math.max(0,Math.min(100,Number.isFinite(pct)?pct:0))+'%';bar.append(fill);r.append(name,bar,el('span','muted',(q.off?'off · ':'')+q.five+' / '+q.week));box.append(r)}if(!(s.quota?.lines||[]).length)box.append(el('div','muted','No quota data'))});
replace('ci',box=>{const entries=s.ci?.entries||[];for(const c of entries){const r=el('div','row'),state=c.state?.conclusion||c.state?.status||c.state||'unknown';r.append(el('b','',c.issue+' · '+(c.repo||'')),el('span',String(state).toLowerCase().includes('fail')?'bad':'muted',' · '+String(state)));box.append(r)}if(!entries.length)box.append(el('div','muted','No CI data'))});
drawStats(s.scoreboard||[]);
document.querySelector('#updated').textContent='Last updated · '+new Date(s.at).toLocaleTimeString();document.querySelector('#offline').style.display='none'}
function drawStats(rows){const score=document.querySelector('#scoreboard .scroll');score.replaceChildren();const table=el('table'),head=el('tr');for(const h of ['Role','Agent','Model','Runs','OK %','Approved %','Minutes'])head.append(el('th','',h));table.append(head);for(const x of rows){const r=el('tr');for(const v of [x.role,x.agent,x.model,x.n,x.ok,x.approved==null?'—':x.approved,x.min??'—'])cell(r,v);table.append(r)}if(!rows.length)score.append(el('div','muted','No runs yet'));else score.append(table)}
async function poll(){try{const r=await fetch('/api/board',{cache:'no-store'});if(!r.ok)throw Error();update(await r.json())}catch{document.querySelector('#offline').style.display='inline';document.querySelector('#updated').textContent='';setTimeout(poll,3000);return}setTimeout(poll,3000)}
async function pollStats(){try{const r=await fetch('/api/stats',{cache:'no-store'});if(r.ok)drawStats(await r.json())}catch{}setTimeout(pollStats,15000)}poll();pollStats();
</script></body></html>`;

export interface DashServerOptions {
  port: number;
  getBoard: () => Promise<Snapshot>;
  getStats?: () => Promise<unknown>;
}

function loopbackHost(req: IncomingMessage): boolean {
  const header = req.headers.host;
  if (!header) return false;
  try {
    const url = new URL(`http://${header}`), hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const port = Number(req.socket.localPort);
    return ["localhost", "127.0.0.1", "::1"].includes(hostname) && Number(url.port || 80) === port;
  } catch { return false; }
}

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => k === "tokens" || !/(?:password|secret|api[_-]?key|token)/i.test(k)).map(([k, v]) => [k, scrub(v)]));
  if (typeof value === "string") return value.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]").replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]").replace(/(--(?:api-?)?key|--token|--password|--secret)\s+[^\s]+/gi, "$1 [redacted]");
  return value;
}

/** Creates the GET-only handler used by the dashboard server. */
export function createDashHandler(options: DashServerOptions) {
  let statsAt = 0, statsValue: unknown;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "GET") { res.writeHead(405, { Allow: "GET" }); res.end("Method Not Allowed"); return; }
    if (!loopbackHost(req)) { res.writeHead(403); res.end("Forbidden"); return; }
    const path = new URL(req.url ?? "/", `http://localhost:${req.socket.localPort}`).pathname;
    if (path === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(DASH_HTML); return; }
    if (path !== "/api/board" && path !== "/api/stats") { res.writeHead(404); res.end("Not Found"); return; }
    try {
      let data: unknown;
      if (path === "/api/board") data = await options.getBoard();
      else {
        if (!statsValue || Date.now() - statsAt > 5000) { statsValue = options.getStats ? await options.getStats() : (await options.getBoard()).scoreboard; statsAt = Date.now(); }
        data = statsValue;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(JSON.stringify(scrub(data)));
    } catch { res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ error: "Dashboard data unavailable" })); }
  };
}

/** Creates a server whose data sources can be replaced in tests. */
export function createDashServer(options: DashServerOptions): Server {
  const handler = createDashHandler(options);
  return createServer((req, res) => { void handler(req, res); });
}

function launch(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try { const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true }); child.on("error", () => {}); child.unref(); } catch { /* best effort */ }
}

export async function dash(argv: string[]): Promise<number> {
  const workspaces: string[] = [];
  let port = DEFAULT_PORT, host = "127.0.0.1", open = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-w") workspaces.push(resolve(argv[++i] ?? "."));
    else if (a === "--port") { const n = Number(argv[++i]); if (!Number.isInteger(n) || n < 0 || n > 65535) { console.error(USAGE); return 2; } port = n; }
    else if (a === "--host") { host = argv[++i] ?? ""; if (!host) { console.error(USAGE); return 2; } }
    else if (a === "--open") open = true;
    else if (a === "-h" || a === "--help") { console.log(USAGE); return 0; }
    else { console.error(USAGE); return 2; }
  }
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(host.toLowerCase().replace(/^\[|\]$/g, ""));
  if (!loopback) console.warn(`orq dash: warning: binding to non-loopback host ${host}`);
  let latest: Snapshot | undefined;
  const server = createDashServer({ port, getBoard: async () => latest = await snapshot(boardScope(workspaces, !workspaces.length)),
    getStats: async () => latest?.scoreboard ?? (await snapshot(boardScope(workspaces, !workspaces.length))).scoreboard });
  return await new Promise<number>((resolveExit) => {
    const stop = () => server.close(() => resolveExit(0));
    const fail = (err: Error) => { console.error(`orq dash: ${err.message}`); process.off("SIGINT", stop); process.off("SIGTERM", stop); resolveExit(1); };
    process.once("SIGINT", stop); process.once("SIGTERM", stop); server.once("error", fail);
    server.listen(port, host, () => {
      const address = server.address(); if (!address || typeof address === "string") return;
      const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
      const url = `http://${urlHost}:${address.port}/`;
      console.log(`orq dash listening at ${url}`);
      if (open) launch(url);
    });
  });
}
