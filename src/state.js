import { invoke } from './api.js';

/** 历史命令保留条数：内存与持久化都只留最近 20 条 */
export const HISTORY_MAX = 20;

/** 命令执行统计：只保留近 30 天，逐条记录上限 2000 条，常用命令取 Top 10 */
export const COMMAND_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const COMMAND_LOG_MAX = 2000;
export const FREQUENT_TOP_N = 10;

export const DEFAULT_SETTINGS = {
  theme: 'dark',
  pure: true,
  material: 'auto',     // auto(Mica→亚克力) | acrylic | solid
  fontFamily: "Consolas, 'Cascadia Mono', 'JetBrains Mono', 'Sarasa Mono SC', monospace",
  fontSize: 13,
  bufferLines: 5000,
  prefixMode: 'name',   // name | ip  多控前缀显示
  multiGuard: true,     // 多控拦截不适合广播的命令（全屏/二次交互/输出不稳定）
  showQuickBar: true,   // 底部快捷命令栏
  showHistoryBar: true, // 底部历史命令栏
  showFrequentBar: true,// 底部常用命令栏（近 30 天高频 Top 10）
  showSessionPreview: true, // 工作台会话卡片预览窗
  autoReconnect: true,  // 断线后自动重连
  restoreCwd: true,     // 重连后恢复原工作目录
  reconnectHint: true,  // 重连后探测 tmux / screen 并给出 attach 提示
  filesWidth: 302,      // 文件面板宽度（可拖拽调节）
  sessionsWidth: 246    // 会话栏宽度（可拖拽调节，180–560）
};

export const state = {
  mode: 'workbench',
  servers: [],
  groups: [],
  proxies: [],
  quickCommands: [],
  settings: { ...DEFAULT_SETTINGS },
  sessions: [],          // { id, serverId, index, name, ip, user, port, status, cwd, unread, host, splitter }
  activeId: null,
  completionBaseId: null,// 运行时解析出的补全基准会话 id（不落盘）
  multiSelected: [],     // serverId[]
  multiFilter: 'all',
  collapsedGroups: new Set(),
  collapsedCols: new Set(),
  history: [],           // 用户输入的命令历史
  commandLog: [],        // 近 30 天命令执行记录 { cmd, at }
  files: { open: false, path: '/', entries: [], loading: false, sid: null },
  started: Date.now()
};

/* 旧版本曾内置演示数据；这里对已存在的配置做一次性精确清理，
   只移除确定属于种子的条目，不触碰用户自己创建的主机 / 分组 / 快捷命令。 */
const LEGACY_SEED = {
  serverIds: new Set(['srv-web01', 'srv-web02', 'srv-db01']),
  groupNames: new Set(['Web 服务器', 'DB 服务器', '中间件', '默认分组']),
  quickCmds: new Set([
    'df -h', 'free -m', 'ss -tlnp',
    'ps aux --sort=-%mem | head -20', 'tail -n 100 /var/log/syslog'
  ])
};

function stripLegacySeed({ servers, groups, quickCommands }) {
  let dirty = false;
  const keptServers = servers.filter((s) => {
    if (s && LEGACY_SEED.serverIds.has(s.id)) { dirty = true; return false; }
    return true;
  });
  const usedGroups = new Set(keptServers.map((s) => s.group).filter(Boolean));
  const keptGroups = groups.filter((g) => {
    if (LEGACY_SEED.groupNames.has(g) && !usedGroups.has(g)) { dirty = true; return false; }
    return true;
  });
  const keptQuick = quickCommands.filter((q) => {
    if (q && LEGACY_SEED.quickCmds.has(q.cmd)) { dirty = true; return false; }
    return true;
  });
  return { servers: keptServers, groups: keptGroups, quickCommands: keptQuick, dirty };
}

/**
 * 设置项类型兜底。
 * 配置文件可能被手工编辑 / 来自旧版本，fontSize 一旦是字符串，xterm 的
 * new Terminal() 会直接抛异常（表现为会话卡片永久停在「连接中…」）。
 */
function sanitizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const num = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  s.fontSize = Math.round(num(s.fontSize, DEFAULT_SETTINGS.fontSize, 8, 40));
  s.bufferLines = Math.round(num(s.bufferLines, DEFAULT_SETTINGS.bufferLines, 500, 200000));
  s.filesWidth = Math.round(num(s.filesWidth, DEFAULT_SETTINGS.filesWidth, 220, 680));
  s.sessionsWidth = Math.round(num(s.sessionsWidth, DEFAULT_SETTINGS.sessionsWidth, 180, 560));
  s.fontFamily =
    typeof s.fontFamily === 'string' && s.fontFamily.trim()
      ? s.fontFamily
      : DEFAULT_SETTINGS.fontFamily;
  s.theme = s.theme === 'light' ? 'light' : 'dark';
  s.prefixMode = s.prefixMode === 'ip' ? 'ip' : 'name';
  s.material = ['auto', 'acrylic', 'solid'].includes(s.material) ? s.material : 'auto';
  delete s.completionBase;   // 旧版本设置项已移除，加载时顺手清掉磁盘残留
  for (const k of ['pure', 'multiGuard', 'showQuickBar', 'showHistoryBar', 'showFrequentBar',
    'showSessionPreview', 'autoReconnect', 'restoreCwd', 'reconnectHint']) {
    s[k] = typeof s[k] === 'boolean' ? s[k] : DEFAULT_SETTINGS[k];
  }
  return s;
}

export function loadConfig(cfg) {
  if (!cfg) return;
  let servers = Array.isArray(cfg.servers) ? cfg.servers : [];
  let groups = Array.isArray(cfg.groups) ? cfg.groups : [];
  let quickCommands = Array.isArray(cfg.quickCommands) ? cfg.quickCommands : [];
  const settings = sanitizeSettings(cfg.settings);

  // 旧种子清理只执行一次。
  // 早期实现每次启动都跑，于是用户自己添加的快捷命令只要命令文本撞上种子
  // （df -h / free -m / ss -tlnp 这类最常见），下次启动就会被静默删掉，
  // 表现成「快捷命令没有持久化」。用 settings 里的标记把它变成一次性迁移。
  let dirty = false;
  if (!settings.legacySeedCleared) {
    const r = stripLegacySeed({ servers, groups, quickCommands });
    servers = r.servers;
    groups = r.groups;
    quickCommands = r.quickCommands;
    settings.legacySeedCleared = true;
    dirty = true;
  }

  state.servers = servers;
  state.groups = groups;
  state.proxies = Array.isArray(cfg.proxies) ? cfg.proxies : [];
  state.quickCommands = quickCommands;
  state.settings = settings;

  // 历史命令持久化：只保留最近 HISTORY_MAX 条
  const hist = Array.isArray(cfg.history) ? cfg.history : [];
  state.history = hist.filter((x) => typeof x === 'string' && x.trim()).slice(-HISTORY_MAX);
  if (state.history.length !== hist.length) dirty = true;

  // 命令执行统计：启动即淘汰超过 30 天 / 非法 / 超限的记录
  const rawLog = Array.isArray(cfg.commandLog) ? cfg.commandLog : [];
  state.commandLog = cleanCommandLog(rawLog);
  if (state.commandLog.length !== rawLog.length) dirty = true;

  if (dirty) persistSoon();
}

export function snapshotConfig() {
  // 每次落盘前再清洗一次：磁盘上永远只有近 30 天的执行数据
  state.commandLog = cleanCommandLog(state.commandLog);
  const demoGroups = new Set(state.servers.filter((s) => s.__demo).map((s) => s.group));
  return {
    servers: state.servers.filter((s) => !s.__demo),
    groups: state.groups.filter((g) => !demoGroups.has(g) && !g.startsWith('__demo__')),
    proxies: state.proxies,
    quickCommands: state.quickCommands,
    history: state.history.slice(-HISTORY_MAX),
    commandLog: state.commandLog,
    settings: state.settings
  };
}

/** 记录一条历史命令：去重、置顶，只保留最近 HISTORY_MAX 条，并异步落盘 */
export function addHistory(line) {
  const c = String(line || '').replace(/[\r\n]+$/, '');
  if (!c.trim()) return;
  recordCommand(c);   // 命令执行统计与历史同源，终端键入 / 输入行 / 多控广播都会经过这里
  state.history = state.history.filter((x) => x !== c);
  state.history.push(c);
  if (state.history.length > HISTORY_MAX) state.history = state.history.slice(-HISTORY_MAX);
  persistSoon();
}

/* ---------------- 命令执行统计（近 30 天 · 常用命令 Top 10） ---------------- */

/** 清洗记录：丢弃过期 / 未来 / 非法 / 超长 / 超限的数据，返回新数组 */
export function cleanCommandLog(log, now = Date.now()) {
  const floor = now - COMMAND_WINDOW_MS;
  const out = [];
  for (const e of Array.isArray(log) ? log : []) {
    if (!e || typeof e !== 'object') continue;
    const at = Number(e.at);
    const cmd = typeof e.cmd === 'string' ? e.cmd.trim() : '';
    if (cmd.length < 5 || cmd.length > 500) continue;
    if (!Number.isFinite(at) || at < floor || at > now + 60000) continue;
    out.push({ cmd, at: Math.round(at) });
  }
  return out.slice(-COMMAND_LOG_MAX);
}

/** 记录一次命令执行：按次数累计，不做命令去重 */
export function recordCommand(line) {
  const cmd = String(line || '').trim();
  if (cmd.length < 5 || cmd.length > 500) return;
  state.commandLog = cleanCommandLog(state.commandLog);
  state.commandLog.push({ cmd, at: Date.now() });
  if (state.commandLog.length > COMMAND_LOG_MAX) {
    state.commandLog = state.commandLog.slice(-COMMAND_LOG_MAX);
  }
  persistSoon();
}

/** 近 30 天执行频次 Top N；次数相同则最近执行的在前，再按命令文本稳定排序 */
export function topCommands(limit = FREQUENT_TOP_N) {
  const map = new Map();
  for (const e of cleanCommandLog(state.commandLog)) {
    const cur = map.get(e.cmd);
    if (cur) { cur.count++; if (e.at > cur.last) cur.last = e.at; }
    else map.set(e.cmd, { cmd: e.cmd, count: 1, last: e.at });
  }
  return [...map.values()]
    .sort((a, b) => b.count - a.count || b.last - a.last || a.cmd.localeCompare(b.cmd))
    .slice(0, Math.max(0, limit));
}

/** 右键「从常用命令中移除」：清掉该命令的全部统计记录 */
export function forgetCommand(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return;
  const before = state.commandLog.length;
  state.commandLog = state.commandLog.filter((e) => e.cmd !== c);
  if (state.commandLog.length !== before) persistSoon();
}

let saveTimer = null;
export function persistSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => persist(), 400);
}

export async function persist() {
  try { await invoke('store_save', { config: snapshotConfig() }); }
  catch (e) { console.warn('保存配置失败', e); }
}

/* ---------- 会话辅助 ---------- */
export const sessions = () => state.sessions;
export const byId = (id) => state.sessions.find((s) => s.id === id) || null;
export const byServer = (serverId) => state.sessions.filter((s) => s.serverId === serverId);
export const active = () => byId(state.activeId);
export const getServer = (id) => state.servers.find((s) => s.id === id) || null;
export const getProxy = (id) => state.proxies.find((p) => p.id === id) || null;

export function nextIndex(serverId) {
  const used = new Set(byServer(serverId).map((s) => s.index));
  let i = 0;
  while (used.has(i)) i++;
  return i;
}

export function sessionLabel(s) {
  return state.settings.prefixMode === 'ip' ? `${s.ip}[${s.index}]` : `${s.name}[${s.index}]`;
}
