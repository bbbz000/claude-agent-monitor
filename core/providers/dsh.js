// core/providers/dsh.js
// DeepSeek Harness（dsh）适配器 —— 读 dsh 的会话投影缓存（纯 JSON，零依赖）。
//
// dsh 把每个会话存成：
//   <DSH_HOME>/sessions/--<cwd>--/<sessionId>/session.v4.jsonl.zstd   ← 权威数据（zstd 压缩）
// 同时维护一份【纯 JSON 的实时投影缓存】供它自己的会话列表 UI 用：
//   <DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json    ← 投影缓存（未压缩）
//
// 本 provider 以投影缓存为【主数据源】，因为它是纯 JSON、任何 Node 版本都能读，而且
// 覆盖每个会话、随会话实时更新，里面直接带判活所需的语义字段：
//   rows.approvalState.val.turnOpen        → 本轮是否进行中（false=已结束）
//   rows.userQuestions.val.questions.active → 是否有待回答的问题（非空=等你确认）
//   rows.title.val / rows.modelSelection / rows.contextPressure → 标题/模型/上下文占用
//   顶层 identity.cwd / rows.workingDirectory.val → 工作目录
//
// 判活的新鲜度（WORKING/RECENT 分档）用【会话 jsonl 文件的 mtime】：活跃时 dsh 每 ~200ms
// 追加一批新帧，mtime 持续刷新，与 Claude 读 .jsonl 的 mtime 方案同构（只 stat，不解压）。
//
// 代价与兜底：投影缓存是「投影」，偶发极端情况下可能缺某个会话 → 此时若有 Node 内置 zstd
// （Node >= 22.15），退回直接解压 jsonl 取标题/活动；没有 zstd 则该会话跳过。zstd 还用于
// 给终端面板补「细粒度活动」（执行命令/AI 思考中…）——没有 zstd 时活动退化为粗粒度
// （工作中/已回复），不影响判活、不影响屏幕板（屏幕板本就不显示活动字段）。
import fs from "fs";
import path from "path";
import os from "os";
import zlib from "node:zlib";
import { extractText } from "./_shared.js";

const zstdDecompressSync = zlib.zstdDecompressSync; // Node < 22.15 时为 undefined
const hasZstd = typeof zstdDecompressSync === "function";

const MAX_COMPRESSED = 32 * 1024 * 1024; // 单文件超过此值不解压（超大会话，罕见）
const TAIL_BYTES = 256 * 1024;           // 细粒度活动只解压最后 256KB 尾窗（≈ 数千条事件，足够尾部判活）

// 简单 FIFO 淘汰：缓存只增不删会让长驻进程（小条/终端）内存随时间无界增长。
function evict(map, cap) {
  while (map.size > cap) map.delete(map.keys().next().value);
}

// ── 路径发现 ─────────────────────────────────────────
// DSH 数据根（~/.dsh，可被 DSH_HOME 环境变量重定向）。sessions 与 projcache 都在它下面。
function dshHome() {
  const env = process.env.DSH_HOME && process.env.DSH_HOME.trim();
  return env || path.join(os.homedir(), ".dsh");
}

// sessions 根目录（优先级：手动覆盖 > DSH_HOME > 默认）。
function resolveSessionsRoot(override) {
  if (typeof override === "string" && override.trim()) return { root: override.trim(), source: "manual" };
  const base = dshHome();
  const root = path.join(base, "sessions");
  return { root, source: process.env.DSH_HOME && process.env.DSH_HOME.trim() ? "env" : "default" };
}

// 投影缓存目录（固定相对 DSH 数据根，不随 sessionsRoot 覆盖走）。
function projcacheDir() {
  return path.join(dshHome(), "storages", "session_projcache", "sessions");
}

// 会话目录里找当前代次的日志文件：优先高版本、同版本优先 .zstd。
function findLogFile(dir) {
  let best = null, bestV = -1, bestZstd = false;
  let names; try { names = fs.readdirSync(dir); } catch { return null; }
  for (const fn of names) {
    const m = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(fn);
    if (!m) continue;
    const v = m[1] ? Number(m[1]) : 0;
    const isZstd = !!m[2];
    if (v > bestV || (v === bestV && isZstd && !bestZstd)) {
      best = fn; bestV = v; bestZstd = isZstd;
    }
  }
  return best;
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

// 兜底：把 projects 目录名（--C--Users-...--）尽力还原成可读路径（有投影缓存 cwd 时不用它）。
function decodeProjectKey(name) {
  let s = name.replace(/^--/, "").replace(/--$/, "");
  s = s.replace(/~([0-9A-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return s.replace(/-/g, "/");
}

function clampPct(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return null;
  return n < 0 ? 0 : n > 100 ? 100 : n;
}

// 模型短名：deepseek-v4-pro → "V4 Pro"、deepseek-chat → "Chat"。
function shortModel(id) {
  if (!id || typeof id !== "string") return "";
  const parts = id.trim().replace(/^deepseek-/i, "").split("-").filter(Boolean);
  return parts.map((p) => (/^v\d/i.test(p) ? p.replace(/^v/i, "V") : p.charAt(0).toUpperCase() + p.slice(1))).join(" ");
}

// ── 投影缓存（主数据源，纯 JSON）───────────────────────
// 会话 id → { key: mtime:size, rec }。文件没变就复用，避免每 2s 重复读盘解析。
const pcCache = new Map();

function loadProjcache(sessionId) {
  const file = path.join(projcacheDir(), `${sessionId}.json`);
  let st; try { st = fs.statSync(file); } catch { return null; }
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = pcCache.get(sessionId);
  if (hit && hit.key === key) return hit.rec;

  let rec = null;
  try {
    rec = extractFromProjcache(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch { rec = null; }
  pcCache.set(sessionId, { key, rec });
  evict(pcCache, 512);
  return rec;
}

// 从投影缓存 JSON 抽出 provider 需要的一切 + 判活原始信号。
function extractFromProjcache(pc) {
  const rows = pc?.record?.rows || {};
  const identity = pc?.record?.identity || {};

  const title = rows.title?.val || "";
  const cwd = identity.cwd || rows.workingDirectory?.val || "";
  const model = rows.modelSelection?.val?.lastUsed?.model || null;
  const firstMsg = rows.titleInput?.val?.first?.text || "";

  // 判活信号
  const turnOpen = rows.approvalState?.val?.turnOpen === true;
  const openStep = rows.sessionStats?.val?.openStep != null;
  const lastStepKind = rows.turnBoundary?.val?.lastStepBoundary?.kind;
  const activeQ = (rows.userQuestions?.val?.questions?.active || []).length > 0;

  let waiting = false, done = false, activity = "";
  if (activeQ) { waiting = true; activity = "等待你确认/回答"; }
  else if (turnOpen || openStep || lastStepKind === "start") { activity = "工作中"; }
  else { done = true; activity = "已回复"; }

  // 上下文占用%：pressureTokens / contextWindow（投影缓存直接给好）。
  const ctx = rows.contextPressure?.val;
  const ctxPct = ctx && ctx.contextWindow ? clampPct((ctx.pressureTokens / ctx.contextWindow) * 100) : null;

  return { title, cwd, model, firstMsg, waiting, done, activity, ctxPct };
}

// ── zstd jsonl 兜底 / 活动细节增强（有 zstd 时用）───────
// dsh 的 .zstd 是「拼接多帧」容器（每批 append 一帧），一次性 zstdDecompressSync 只解
// 第一帧，必须按帧边界逐个解。帧扫描照搬 dsh 自己的 scanZstdFrames。
const ZSTD_MAGIC = 4247762216; // 0xFD2FB528 小端

function scanZstdFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    const start = offset;
    if (buf.length - offset < 4) break;
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    if (offset === buf.length) break;
    const descriptor = buf.readUInt8(offset); offset += 1;
    if ((descriptor & 24) !== 0) break;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag);
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buf.length - offset < remainingHeaderBytes) break;
    offset += remainingHeaderBytes;
    for (;;) {
      if (buf.length - offset < 3) return frames;
      const blockHeader = buf.readUIntLE(offset, 3); offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) return frames;
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buf.length - offset < payloadBytes) return frames;
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buf.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

function decodeZstdText(buf) {
  if (!hasZstd) return null;
  const frames = scanZstdFrames(buf);
  let out = "";
  for (const f of frames) {
    try { out += zstdDecompressSync(buf.subarray(f.start, f.end)).toString("utf8"); } catch { /* 跳过坏帧 */ }
  }
  return out;
}

// jsonl 记录缓存：file -> { key, header, events, title, model, firstMsg }（zstd 增强用）。
const jsonlCache = new Map();

function loadJsonlRecord(file) {
  if (!hasZstd || !file.endsWith(".zstd")) return null;
  let st; try { st = fs.statSync(file); } catch { return null; }
  if (st.size > MAX_COMPRESSED) return null;
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = jsonlCache.get(file);
  if (hit && hit.key === key) return hit;

  const rec = { key, header: null, events: [], title: "", model: null, firstMsg: "" };
  let buf; try { buf = fs.readFileSync(file); } catch { buf = null; }
  if (buf) {
    const text = decodeZstdText(buf);
    if (text != null) {
      for (const line of text.split("\n")) {
        if (!line) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (!o || typeof o !== "object") continue;
        if (o.type === "session" && rec.header == null) { rec.header = o; continue; }
        rec.events.push(o);
        if (o.type === "session/title" && o.data?.title) rec.title = o.data.title;
        else if (o.type === "request/header" && o.data?.header?.config?.model) rec.model = o.data.header.config.model;
        else if (o.type === "user/message" && !rec.firstMsg) {
          const t = extractText(o.data?.content).trim();
          if (t) rec.firstMsg = t;
        }
      }
    }
  }
  jsonlCache.set(file, rec);
  evict(jsonlCache, 24);
  return rec;
}

// 尾部活动缓存（热路径）：key = mtime:size。活跃时 mtime 每 ~200ms 变 → 每 tick 重算，
// 但只读/只解压最后 TAIL_BYTES，开销从「全文件几百 ms」降到几 ms。
const tailCache = new Map();
const MAGIC_BYTES = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]); // 0xFD2FB528 小端（zstd 帧魔数）

function loadJsonlTail(file) {
  if (!hasZstd || !file.endsWith(".zstd")) return [];
  let st; try { st = fs.statSync(file); } catch { return []; }
  const size = st.size;
  if (!size) return [];
  const key = `${st.mtimeMs}:${size}`;
  const hit = tailCache.get(file);
  if (hit && hit.key === key) return hit.events;

  // 只读尾部窗口。窗口开头大概率落在某帧中间：逐候选魔数定位帧起点、逐段试解压，
  // 失败（首/尾残帧或压缩数据内误命中魔数）即跳过——丢个别帧不影响判活。
  const want = Math.min(size, TAIL_BYTES);
  const fd = fs.openSync(file, "r");
  let buf = null;
  try {
    buf = Buffer.alloc(want);
    fs.readSync(fd, buf, 0, want, size - want);
  } catch { /* 文件被删/缩短 */ } finally {
    fs.closeSync(fd);
  }
  const events = [];
  if (buf) {
    const starts = [];
    let i = 0;
    while ((i = buf.indexOf(MAGIC_BYTES, i)) !== -1) { starts.push(i); i += 4; }
    let text = "";
    for (let k = 0; k < starts.length; k++) {
      const span = buf.subarray(starts[k], k + 1 < starts.length ? starts[k + 1] : buf.length);
      try { text += zstdDecompressSync(span).toString("utf8"); } catch { /* 残帧/误命中 */ }
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o && typeof o === "object" && o.type) events.push(o);
    }
  }
  tailCache.set(file, { key, events });
  evict(tailCache, 32);
  return events;
}

// 工具名 → 人话活动（终端面板的细粒度活动）。
function toolActivity(name) {
  if (name === "pwsh" || name === "bash" || name === "shell") return "执行命令";
  if (name === "read" || name === "grep" || name === "glob" || name === "fs_search") return "读取/搜索";
  if (name === "edit" || name === "write" || name === "str_replace_editor") return "写文件";
  if (name === "web_search" || name === "web_fetch") return "联网";
  if (name === "subagent" || name === "task" || /^task/i.test(name || "")) return "子任务";
  if (name === "skill") return "加载技能";
  if (name === "todo_write" || name === "todo") return "更新任务";
  if (name === "ask_user_question") return "等待你确认/回答";
  return name ? `调用 ${name}` : "调用工具";
}

const WAITING_TOOL = "ask_user_question";

// 从 jsonl 尾部事件流推断细粒度活动（只用于 activity 字符串，done/waiting 由投影缓存决定）。
function classifyTailActivity(events) {
  const callName = new Map();
  for (const o of events) if (o.type === "tool/call" && o.data?.callId) callName.set(o.data.callId, o.data.name);

  const NOISE = new Set([
    "step/start", "step/end", "job/registered", "job/settled",
    "session-log-deepseek/delivery-accepted", "agent/inbox/spliced",
    "permission/preset", "sandbox/mode", "approval/policy",
    "request/header", "request/context", "session/title", "session/title-llm-request", "system/message",
    "model/selection", "team/mode",
  ]);

  for (let i = events.length - 1; i >= 0; i--) {
    const o = events[i], t = o.type;
    if (NOISE.has(t)) continue;
    if (t === "turn/end") return "已回复";
    if (t === "turn/start") return "开始新一轮";
    if (t === "approval/request") return "等待你批准/确认";
    if (t === "assistant/message") {
      const c = o.data?.message?.content;
      const last = Array.isArray(c) && c.length ? c[c.length - 1] : null;
      if (last?.type === "reasoning") return "AI 思考中";
      if (last?.type === "tool-call") return "调用工具";
      return "AI 回复中";
    }
    if (t === "tool/call") {
      const name = o.data?.name;
      if (name === WAITING_TOOL) return "等待你确认/回答";
      return toolActivity(name);
    }
    if (t === "tool/result") {
      const callId = o.data?.message?.source?.callId || o.data?.callId;
      if (callId && callName.get(callId) === WAITING_TOOL) return "等待你确认/回答";
      return "工具执行中";
    }
    if (t === "user/message") return "等待 AI";
  }
  return "";
}

// ── 发现会话文件 ─────────────────────────────────────
function discover(cfg = {}) {
  const { root } = resolveSessionsRoot(cfg.sessionsRoot);
  const out = [];
  if (!fs.existsSync(root)) return out;

  for (const proj of safeReaddir(root)) {
    const pdir = path.join(root, proj);
    let st; try { st = fs.statSync(pdir); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const sid of safeReaddir(pdir)) {
      const sdir = path.join(pdir, sid);
      let sst; try { sst = fs.statSync(sdir); } catch { continue; }
      if (!sst.isDirectory()) continue;
      const log = findLogFile(sdir);
      if (!log) continue;
      const file = path.join(sdir, log);
      let fst; try { fst = fs.statSync(file); } catch { continue; }

      // 富信息优先投影缓存；缺了再用 jsonl 头兜底（有 zstd 时）。
      const pc = loadProjcache(sid);
      let project = pc?.cwd || "";
      if (!project && hasZstd && log.endsWith(".zstd")) {
        project = loadJsonlRecord(file)?.header?.cwd || "";
      }
      if (!project) project = decodeProjectKey(proj);

      out.push({
        file,
        sessionId: sid,
        project,
        mtimeMs: fst.mtimeMs, // 新鲜度用权威 jsonl 的 mtime（活跃时每 ~200ms 刷新）
        size: fst.size,
      });
    }
  }
  return out;
}

function sessionIdOf(file) {
  return path.basename(path.dirname(file));
}

// ── Provider 接口 ───────────────────────────────────
function sigOf(file) {
  const pc = loadProjcache(sessionIdOf(file));
  if (pc) return pc; // 投影缓存是主数据源
  // 兜底：投影缓存缺失时用 jsonl（有 zstd 才可能）判个粗状态。
  const rec = loadJsonlRecord(file);
  if (rec && rec.events.length) {
    const act = classifyTailActivity(rec.events);
    return { title: rec.title, cwd: rec.header?.cwd || "", model: rec.model, firstMsg: rec.firstMsg, waiting: act === "等待你确认/回答", done: act === "已回复", activity: act, ctxPct: null };
  }
  return null;
}

function parseMeta(file) {
  const sig = sigOf(file);
  if (!sig) return { title: "(无标题)" };
  const cwdBase = sig.cwd ? path.basename(sig.cwd) : "";
  return { title: sig.title || sig.firstMsg || cwdBase || "(无标题)" };
}

function parseFullMeta(file) {
  const sig = sigOf(file);
  if (!sig) return { title: "(无标题)", firstMsg: "", cwd: "", gitBranch: "", startTime: "" };
  const cwdBase = sig.cwd ? path.basename(sig.cwd) : "";
  return {
    title: sig.title || sig.firstMsg || cwdBase || "(无标题)",
    firstMsg: sig.firstMsg || "",
    cwd: sig.cwd || "",
    gitBranch: "", // dsh 会话里无 git 分支信息
    startTime: "",
  };
}

function parseActivity(file) {
  const sig = sigOf(file);
  if (!sig) return { activity: "", done: false, waiting: false };
  let activity = sig.activity || "";
  // 有 zstd 时补细粒度活动（仅 working 态补；done/waiting 仍以投影缓存为准）。
  // 只解压尾部窗口（见 loadJsonlTail），避免每 2s 全量解压数 MB 会话文件。
  if (hasZstd && !sig.waiting && !sig.done) {
    const events = loadJsonlTail(file);
    if (events.length) {
      const fine = classifyTailActivity(events);
      if (fine) activity = fine;
    }
  }
  return { activity, done: sig.done, waiting: sig.waiting, ctxPct: sig.ctxPct, model: shortModel(sig.model) };
}

// 检测（设置界面「检测」按钮）：检查 sessions 根目录 + 投影缓存 + 会话数。
function probe(cfg = {}) {
  const { root, source } = resolveSessionsRoot(cfg.sessionsRoot);
  const res = { root, source, exists: false, isDir: false, sessionCount: 0, error: null };
  try {
    const st = fs.statSync(root);
    res.exists = true;
    res.isDir = st.isDirectory();
    if (!res.isDir) { res.error = "该路径不是目录（应指向 dsh 的 sessions 目录）"; return res; }
    for (const proj of safeReaddir(root)) {
      const pdir = path.join(root, proj);
      let pst; try { pst = fs.statSync(pdir); } catch { continue; }
      if (!pst.isDirectory()) continue;
      for (const sid of safeReaddir(pdir)) {
        if (findLogFile(path.join(pdir, sid))) res.sessionCount++;
      }
    }
  } catch (e) {
    if (e && e.code !== "ENOENT") res.error = e.message;
  }
  return res;
}

/** @type {import('./types.js').Provider} */
const dshProvider = {
  id: "dsh",
  label: "DeepSeek Harness",
  configSchema: [
    { key: "sessionsRoot", type: "path", label: "会话目录", placeholder: "留空自动检测 ~/.dsh/sessions" },
  ],
  discover,
  parseMeta,
  parseFullMeta,
  parseActivity,
  probe,
};

export default dshProvider;
