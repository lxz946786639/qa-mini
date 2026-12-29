"use strict";
// v2 数据层（多用户/多智能体体系）：全部表的预编译 CRUD + 增量写入。
//  - 唯一允许触碰 data/ 下数据库文件的模块（lib/config.js 只管配置引导）。
//  - 时间一律 ISO-8601 字符串；布尔存 INTEGER；JSON 存 TEXT（PG 兼容口径）。
//  - 历史上限 100 条/会话（与现状一致的环形语义，改为增量删除最旧）。
//  - 打开时断言 schema v2；建表/迁移见 lib/migrations.js。

const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const { tokenHash } = require("./auth");

const PROTOCOLS = ["openai", "dify", "generic", "ragflow"];
const HISTORY_MAX = 100;
const ANON_CODE = "ANON"; // 匿名共享桶特殊访问码（非 6 位数字，登录端点不可用）

function isObj(v) { return typeof v === "object" && v !== null && !Array.isArray(v); }
function nowISO() { return new Date().toISOString(); }
function genId(bytes) {
  bytes = bytes || 4;
  return crypto.randomBytes(bytes).toString("hex");
}
function parseJSON(v, fallback) {
  if (typeof v !== "string" || v === "") return fallback;
  try {
    const o = JSON.parse(v);
    return isObj(o) ? o : fallback;
  } catch { return fallback; }
}

function sessionFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    token: row.token,
    protocol: row.protocol,
    continue_session: Number(row.continue_session) === 1,
    protocol_config: parseJSON(row.protocol_config, {}),
    // audio_remote 归一化：v1 历史行可能是 '{}'（ALTER 默认值）→ 按默认对象兜底，显式字段优先
    audio_remote: Object.assign({ enabled: false, preferred_device: "" }, parseJSON(row.audio_remote, {})),
    dify_conversation_id: row.dify_conversation_id || "",
    ragflow_session_id: row.ragflow_session_id || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
    // v2 归属字段
    user_id: row.user_id || null,
    agent_id: row.agent_id || null,
    access_mode: row.access_mode || "user",
    access_code_id: row.access_code_id || null
  };
}

function recordFromRow(row) {
  if (!row) return null;
  return {
    seq: Number(row.seq),
    session_id: row.session_id,
    id: row.id,
    question: row.question,
    answer: row.answer,
    protocol: row.protocol,
    protocol_name: row.protocol_name,
    source: row.source,
    started_at: row.started_at,
    finished_at: row.finished_at || null,
    first_token_at: row.first_token_at || null, // P8.116 首包时间戳（回复耗时 = first_token_at - started_at；NULL = 无首包/遗留记录）
    ok: Number(row.ok) === 1,
    detail: row.detail || "",
    // P8.12：持久化记录回读时补齐状态字段（内存记录在 QaRunner 内维护 status）；
    // P8.21：ok=1 的成功记录即使 finished_at 为空（迁移遗留空串/NULL）也视为 done，
    // 避免前端把历史卡永远显示为「生成中」；运行期记录仅在完成时落库并带 finished_at，
    // 故库中无 finished_at 且 ok=0 的行（理论不出现）仍按 running 回读
    status: (row.finished_at || row.ok) ? "done" : "running"
  };
}

function userFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name || "",
    role: row.role || "user",
    status: row.status || "active",
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_login_at: row.last_login_at || null,
    agent_scope: parseAgentScope(row.agent_scope) // P8.40/P8.51 权限范围（null = 全部；[] = 无；[ids] = 仅列出）
  }; // 不映射 password_hash（listUsers 视图天然剥离）
}

// P8.40/P8.51 主体权限范围三态：null = 允许全部（存量 ''）；[] = 不允许任何
// （最小权限，P8.51 起新建主体默认）；非空数组 = 仅列出的 agent id
function parseAgentScope(v) {
  if (typeof v !== "string" || v === "") return null;
  try {
    const a = JSON.parse(v);
    if (!Array.isArray(a)) return null;
    return a.filter((x) => typeof x === "string" && x !== "");
  } catch { return null; }
}

// P8.93 匿名开放时段（agents.anon_window JSON：start/end 本地日期 YYYY-MM-DD，
// dayStart/dayEnd 本地时间 HH:MM；NULL/缺字段 = 永久/全天）
function parseAnonWindow(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    const out = {};
    for (const k of ["start", "end", "dayStart", "dayEnd"]) {
      if (typeof o[k] === "string" && o[k]) out[k] = o[k];
    }
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}

function agentFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description || "",
    icon: row.icon || "",
    enabled: Number(row.enabled) === 1,
    sort: Number(row.sort) || 0,
    prompt: row.prompt || "",
    // P8.8 访问控制（缺列/缺值 = 允许，兼容迁移前读取）
    allow_anon: Number(row.allow_anon ?? 1) === 1,
    allow_code: Number(row.allow_code ?? 1) === 1,
    allow_user: Number(row.allow_user ?? 1) === 1,
    anon_window: parseAnonWindow(row.anon_window), // P8.93（null = 永久开放）
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function codeFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    agent_id: row.agent_id || null,
    status: row.status || "active",
    created_at: row.created_at,
    expires_at: row.expires_at,
    created_by: row.created_by || null,
    agent_scope: parseAgentScope(row.agent_scope) // P8.40 权限范围（null = 全部）
  };
}

class Store {
  constructor(db, { dbFile } = {}) {
    this.db = db;
    this.dbFile = dbFile || null;
  }

  /** 打开 v2 数据库（文件须已由 migrations.initDataDir 初始化）。 */
  static open(dbFile) {
    const db = new DatabaseSync(dbFile);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 3000;");
    db.exec("PRAGMA foreign_keys = ON;");
    const v = Number(db.prepare("PRAGMA user_version").get().user_version);
    if (v < 2) {
      db.close();
      throw new Error("数据库 schema 版本过低（" + v + " < 2），请先运行 migrations.initDataDir");
    }
    return new Store(db, { dbFile });
  }

  close() { try { this.db.close(); } catch { /* 忽略 */ } }

  // ================= users =================

  createUser({ username, passwordHash, displayName, role, status, agentScope }) {
    const id = genId(4);
    const t = nowISO();
    // P8.51 最小权限：新建用户默认不允许任何智能体（agent_scope = '[]'；显式 '' = 全部）
    this.db.prepare(
      "INSERT INTO users (id, username, password_hash, display_name, role, status, created_at, updated_at, agent_scope) VALUES (?,?,?,?,?,?,?,?,?)"
    ).run(id, String(username), passwordHash, displayName || "", role || "user", status || "active", t, t,
      agentScope === "" ? "" : "[]");
    return this.getUser(id);
  }

  getUser(id) {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!row) return null;
    const u = userFromRow(row);
    u.password_hash = row.password_hash;
    return u;
  }

  getUserByUsername(username) {
    const row = this.db.prepare("SELECT * FROM users WHERE username = ?").get(String(username));
    if (!row) return null;
    const u = userFromRow(row);
    u.password_hash = row.password_hash;
    return u;
  }

  listUsers() {
    return this.db.prepare("SELECT * FROM users ORDER BY created_at ASC, id ASC").all().map(userFromRow);
  }

  countAdmins() {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'").get().n);
  }

  updateUser(id, patch) {
    const sets = [];
    const vals = [];
    for (const k of ["display_name", "role", "status", "password_hash", "last_login_at"]) {
      if (patch[k] !== undefined) { sets.push(k + " = ?"); vals.push(patch[k]); }
    }
    if (patch.agent_scope !== undefined) { // P8.40/P8.51 三态：[] = 全部；null = 无（最小权限）；[ids] = 仅列出
      sets.push("agent_scope = ?");
      vals.push(patch.agent_scope === null ? "[]" : Array.isArray(patch.agent_scope) && patch.agent_scope.length ? JSON.stringify(patch.agent_scope) : "");
    }
    if (!sets.length) return this.getUser(id);
    sets.push("updated_at = ?");
    vals.push(nowISO());
    vals.push(id);
    this.db.prepare("UPDATE users SET " + sets.join(", ") + " WHERE id = ?").run(...vals);
    return this.getUser(id);
  }

  removeUser(id) { this.db.prepare("DELETE FROM users WHERE id = ?").run(id); }

  // ================= agents =================

  createAgent({ code, name, description, icon, enabled, sort, prompt, allow_anon, allow_code, allow_user, anon_window }) {
    const id = genId(4);
    const t = nowISO();
    this.db.prepare(
      "INSERT INTO agents (id, code, name, description, icon, enabled, sort, prompt, allow_anon, allow_code, allow_user, anon_window, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(id, String(code), String(name), description || "", icon || "",
      enabled === false ? 0 : 1, Number(sort) || 0, prompt || "",
      allow_anon === false ? 0 : 1, allow_code === false ? 0 : 1, allow_user === false ? 0 : 1,
      anon_window ? JSON.stringify(anon_window) : null, t, t);
    return this.getAgent(id);
  }

  getAgent(id) { const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id); return agentFromRow(row); }
  getAgentByCode(code) { const row = this.db.prepare("SELECT * FROM agents WHERE code = ?").get(String(code)); return agentFromRow(row); }
  listAgents(opts) {
    opts = opts || {};
    let sql = "SELECT * FROM agents";
    if (opts.enabledOnly) sql += " WHERE enabled = 1";
    sql += " ORDER BY sort ASC, created_at ASC";
    return this.db.prepare(sql).all().map(agentFromRow);
  }
  countAgents() { return Number(this.db.prepare("SELECT COUNT(*) AS n FROM agents").get().n); }

  updateAgent(id, patch) {
    const sets = [];
    const vals = [];
    for (const k of ["name", "description", "icon", "prompt"]) {
      if (patch[k] !== undefined) { sets.push(k + " = ?"); vals.push(patch[k]); }
    }
    if (patch.enabled !== undefined) { sets.push("enabled = ?"); vals.push(patch.enabled ? 1 : 0); }
    if (patch.sort !== undefined) { sets.push("sort = ?"); vals.push(Number(patch.sort) || 0); }
    // P8.8 访问控制（布尔 → INTEGER 1/0）
    for (const k of ["allow_anon", "allow_code", "allow_user"]) {
      if (patch[k] !== undefined) { sets.push(k + " = ?"); vals.push(patch[k] ? 1 : 0); }
    }
    if (patch.anon_window !== undefined) {
      // P8.93：对象 = 限时开放；null = 清空（永久开放）
      sets.push("anon_window = ?"); vals.push(patch.anon_window ? JSON.stringify(patch.anon_window) : null);
    }
    if (!sets.length) return this.getAgent(id);
    sets.push("updated_at = ?");
    vals.push(nowISO());
    vals.push(id);
    this.db.prepare("UPDATE agents SET " + sets.join(", ") + " WHERE id = ?").run(...vals);
    return this.getAgent(id);
  }

  removeAgent(id) { this.db.prepare("DELETE FROM agents WHERE id = ?").run(id); }

  // ================= agent_configs =================

  getAgentConfig(agentId) {
    const row = this.db.prepare("SELECT * FROM agent_configs WHERE agent_id = ?").get(agentId);
    if (!row) return null;
    return { agent_id: row.agent_id, protocol: row.protocol, config: parseJSON(row.config_json, {}), updated_at: row.updated_at };
  }

  setAgentConfig(agentId, protocol, configObj) {
    if (!PROTOCOLS.includes(protocol)) throw new Error("未知协议: " + protocol);
    const t = nowISO();
    const json = JSON.stringify(configObj || {});
    this.db.prepare(
      "INSERT INTO agent_configs (agent_id, protocol, config_json, created_at, updated_at) VALUES (?,?,?,?,?) " +
      "ON CONFLICT(agent_id) DO UPDATE SET protocol = excluded.protocol, config_json = excluded.config_json, updated_at = excluded.updated_at"
    ).run(agentId, protocol, json, t, t);
    return this.getAgentConfig(agentId);
  }

  // ================= protocol_defaults =================

  getProtocolDefaults() {
    const out = {};
    for (const row of this.db.prepare("SELECT * FROM protocol_defaults").all()) {
      out[row.name] = parseJSON(row.config_json, {});
    }
    return out;
  }

  setProtocolDefault(name, configObj) {
    if (!PROTOCOLS.includes(name)) throw new Error("未知协议: " + name);
    const t = nowISO();
    this.db.prepare(
      "INSERT INTO protocol_defaults (name, config_json, updated_at) VALUES (?,?,?) " +
      "ON CONFLICT(name) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at"
    ).run(name, JSON.stringify(configObj || {}), t);
  }

  // ================= system_configs =================

  getSystemConfig(key) {
    const row = this.db.prepare("SELECT value_json FROM system_configs WHERE key = ?").get(key);
    if (!row) return null;
    try { return JSON.parse(row.value_json); } catch { return null; }
  }

  setSystemConfig(key, value) {
    const t = nowISO();
    this.db.prepare(
      "INSERT INTO system_configs (key, value_json, updated_at) VALUES (?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).run(String(key), JSON.stringify(value === undefined ? null : value), t);
  }

  listSystemConfigs() {
    const out = {};
    for (const row of this.db.prepare("SELECT * FROM system_configs").all()) {
      try { out[row.key] = JSON.parse(row.value_json); } catch { out[row.key] = null; }
    }
    return out;
  }

  // ================= access_codes =================

  createAccessCode({ code, agentId, expiresAt, createdBy, agentScope }) {
    const id = genId(4);
    const t = nowISO();
    // P8.51 最小权限：新建访问码默认不允许任何智能体（agent_scope = '[]'；显式 '' = 全部）
    this.db.prepare(
      "INSERT INTO access_codes (id, code, agent_id, status, created_at, expires_at, created_by, agent_scope) VALUES (?,?,?,?,?,?,?,?)"
    ).run(id, String(code), agentId || null, "active", t,
      expiresAt || new Date(Date.now() + 8 * 3600e3).toISOString(), createdBy || null,
      agentScope === "" ? "" : "[]");
    return this.getAccessCode(id);
  }

  getAccessCode(id) { const row = this.db.prepare("SELECT * FROM access_codes WHERE id = ?").get(id); return codeFromRow(row); }
  getAccessCodeByCode(code) { const row = this.db.prepare("SELECT * FROM access_codes WHERE code = ?").get(String(code)); return codeFromRow(row); }
  listAccessCodes() {
    return this.db.prepare("SELECT * FROM access_codes ORDER BY created_at DESC").all().map(codeFromRow);
  }

  // 有效码 = active 且未过期（登录用；atMs 缺省 = 当前时间）
  findValidAccessCode(code, atMs) {
    const c = this.getAccessCodeByCode(code);
    if (!c || c.status !== "active") return null;
    const at = atMs === undefined ? Date.now() : atMs;
    if (Date.parse(c.expires_at) <= at) return null;
    return c;
  }

  // 延期：max(当前到期, now) + hours（与现状 renew 语义一致）
  renewAccessCode(id, hours) {
    const c = this.getAccessCode(id);
    if (!c) return null;
    const base = Math.max(Date.parse(c.expires_at), Date.now());
    const exp = new Date(base + Number(hours) * 3600e3).toISOString();
    this.db.prepare("UPDATE access_codes SET expires_at = ? WHERE id = ?").run(exp, id);
    return this.getAccessCode(id);
  }

  updateAccessCode(id, patch) {
    const sets = [];
    const vals = [];
    if (patch.status !== undefined) { sets.push("status = ?"); vals.push(patch.status); }
    if (patch.expires_at !== undefined) { sets.push("expires_at = ?"); vals.push(patch.expires_at); }
    if (patch.agent_id !== undefined) { sets.push("agent_id = ?"); vals.push(patch.agent_id || null); }
    if (patch.agent_scope !== undefined) { // P8.40/P8.51 三态：[] = 全部；null = 无（最小权限）；[ids] = 仅列出
      sets.push("agent_scope = ?");
      vals.push(patch.agent_scope === null ? "[]" : Array.isArray(patch.agent_scope) && patch.agent_scope.length ? JSON.stringify(patch.agent_scope) : "");
    }
    if (!sets.length) return this.getAccessCode(id);
    vals.push(id);
    this.db.prepare("UPDATE access_codes SET " + sets.join(", ") + " WHERE id = ?").run(...vals);
    return this.getAccessCode(id);
  }

  removeAccessCode(id) { this.db.prepare("DELETE FROM access_codes WHERE id = ?").run(id); }
  removeExpiredAccessCodes(atMs) {
    const exp = new Date(atMs === undefined ? Date.now() : atMs).toISOString();
    const r = this.db.prepare("DELETE FROM access_codes WHERE expires_at <= ? AND status = 'active'").run(exp);
    return Number(r.changes);
  }
  hasAccessCodeCode(code) {
    return !!this.db.prepare("SELECT 1 AS x FROM access_codes WHERE code = ?").get(String(code));
  }

  // ================= auth_sessions =================

  createAuthSession({ token, principalType, userId, accessCodeId, ip, userAgent, ttlMs }) {
    const id = genId(4);
    const t = nowISO();
    const exp = new Date(Date.now() + (ttlMs || 12 * 3600e3)).toISOString();
    this.db.prepare(
      "INSERT INTO auth_sessions (id, token_hash, principal_type, user_id, access_code_id, ip, user_agent, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).run(id, tokenHash(token), principalType, userId || null, accessCodeId || null,
      String(ip || ""), String(userAgent || "").slice(0, 256), t, exp);
    return this.getAuthSession(id);
  }

  getAuthSession(id) {
    const row = this.db.prepare("SELECT * FROM auth_sessions WHERE id = ?").get(id);
    return row || null;
  }

  // 有效会话 = 哈希命中 + 未吊销 + 未过期
  getValidAuthSessionByToken(token) {
    if (!token) return null;
    const row = this.db.prepare(
      "SELECT * FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?"
    ).get(tokenHash(String(token)), nowISO());
    return row || null;
  }

  revokeAuthSessionByToken(token) {
    if (!token) return 0;
    const r = this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL").run(nowISO(), tokenHash(String(token)));
    return Number(r.changes);
  }

  revokeAuthSessionsForUser(userId) {
    const r = this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(nowISO(), userId);
    return Number(r.changes);
  }

  revokeAuthSessionsForCode(accessCodeId) {
    const r = this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE access_code_id = ? AND revoked_at IS NULL").run(nowISO(), accessCodeId);
    return Number(r.changes);
  }

  countAuthSessions() {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ?").get(nowISO()).n);
  }

  // P8.35：有效会话枚举（访问控制在线列表：登录用户/访问码用户按会话统计）
  listAuthSessions() {
    return this.db.prepare("SELECT * FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC").all(nowISO());
  }

  revokeAuthSessionById(id) {
    if (!id) return 0;
    const r = this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(nowISO(), String(id));
    return Number(r.changes);
  }

  pruneAuthSessions() {
    const r = this.db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(nowISO());
    return Number(r.changes);
  }

  // ================= audit_logs =================

  insertAudit({ actorType, actorId, action, targetType, targetId, detail, ip, userAgent }) {
    this.db.prepare(
      "INSERT INTO audit_logs (actor_type, actor_id, action, target_type, target_id, detail_json, ip, user_agent, created_at)" +
      " VALUES (?,?,?,?,?,?,?,?,?)"
    ).run(
      actorType || "system", actorId || null, String(action),
      targetType || null, targetId || null,
      JSON.stringify(detail || {}), String(ip || ""), String(userAgent || "").slice(0, 256), nowISO()
    );
  }

  listAuditLogs(opts) {
    opts = opts || {};
    const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
    const offset = Math.max(Number(opts.offset) || 0, 0);
    return this.db.prepare(
      "SELECT * FROM audit_logs ORDER BY id DESC LIMIT ? OFFSET ?"
    ).all(limit, offset).map((r) => ({
      id: Number(r.id), actor_type: r.actor_type, actor_id: r.actor_id || null,
      action: r.action, target_type: r.target_type || null, target_id: r.target_id || null,
      detail: parseJSON(r.detail_json, {}), ip: r.ip || "", user_agent: r.user_agent || "", created_at: r.created_at
    }));
  }

  // ================= sessions（v2） =================

  createSession(opts) {
    const t = nowISO();
    const s = {
      id: opts.id || genId(4),
      name: opts.name || "新会话",
      token: opts.token || ("kaasr_" + crypto.randomBytes(24).toString("hex")),
      protocol: opts.protocol || "ragflow",
      continue_session: opts.continue_session !== false,
      protocol_config: opts.protocol_config || {},
      audio_remote: isObj(opts.audio_remote) ? opts.audio_remote : { enabled: false, preferred_device: "" },
      dify_conversation_id: opts.dify_conversation_id || "",
      ragflow_session_id: opts.ragflow_session_id || "",
      user_id: opts.user_id || null,
      agent_id: opts.agent_id || null,
      access_mode: opts.access_mode || "user",
      access_code_id: opts.access_code_id || null,
      created_at: opts.created_at || t,
      updated_at: opts.updated_at || t
    };
    this.db.prepare(
      "INSERT INTO sessions (id, name, token, protocol, continue_session, protocol_config, audio_remote, " +
      "dify_conversation_id, ragflow_session_id, created_at, updated_at, user_id, agent_id, access_mode, access_code_id) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(
      s.id, s.name, s.token, s.protocol, s.continue_session ? 1 : 0,
      JSON.stringify(s.protocol_config), JSON.stringify(s.audio_remote),
      s.dify_conversation_id, s.ragflow_session_id, s.created_at, s.updated_at,
      s.user_id, s.agent_id, s.access_mode, s.access_code_id
    );
    return this.getSession(s.id);
  }

  getSession(id) {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id);
    return sessionFromRow(row);
  }

  getSessionByToken(token) {
    if (!token) return null;
    const row = this.db.prepare("SELECT * FROM sessions WHERE token = ?").get(String(token));
    return sessionFromRow(row);
  }

  /**
   * 列表（桶语义）：
   *  - { accessCodeId, agentId }      → 共享桶 (access_code_id, agent_id)
   *  - { userId, agentId }            → 私有桶 (user_id, agent_id)
   *  - { agentId } / {}               → 全部（管理端，可按 agent 过滤）
   * 排序：updated_at 倒序（现状语义），id 升序兜底。
   */
  listSessions(opts) {
    opts = opts || {};
    const where = [];
    const vals = [];
    if (opts.accessCodeId) {
      where.push("access_mode = 'access_code' AND access_code_id = ?");
      vals.push(opts.accessCodeId);
      if (opts.agentId) { where.push("agent_id = ?"); vals.push(opts.agentId); }
    } else if (opts.userId) {
      where.push("access_mode = 'user' AND user_id = ?");
      vals.push(opts.userId);
      if (opts.agentId) { where.push("agent_id = ?"); vals.push(opts.agentId); }
    } else if (opts.agentId) {
      where.push("agent_id = ?");
      vals.push(opts.agentId);
    }
    let sql = "SELECT * FROM sessions";
    if (where.length) sql += " WHERE " + where.join(" AND ");
    sql += " ORDER BY updated_at DESC, id ASC";
    return this.db.prepare(sql).all(...vals).map(sessionFromRow);
  }

  countSessions(opts) { return this.listSessions(opts).length; }

  // 会话归属判定（IDOR 防护核心）：
  //  admin → 任意；user → (user_id, agent_id) 私有桶；code → (access_code_id, agent_id) 共享桶。
  //  返回会话或 null（不区分"不存在"与"不属于你"，防探测）。
  canViewSession(principal, session) {
    if (!session) return null;
    if (!principal) return null;
    if (principal.kind === "admin") return session;
    if (principal.kind === "user") {
      if (session.access_mode === "user" && session.user_id === principal.userId) return session;
      return null;
    }
    if (principal.kind === "access_code") {
      if (session.access_mode === "access_code" && session.access_code_id === principal.codeId) return session;
      return null;
    }
    return null;
  }

  /**
   * 更新会话字段。opts.updatedAt：显式指定 updated_at（缺省 = 当前时间）。
   * 用于「内存事实源 → DB」差异同步：仅持久化内存中的时间戳，不额外刷新。
   */
  updateSession(id, patch, opts) {
    const sets = [];
    const vals = [];
    for (const k of ["name", "protocol", "token", "dify_conversation_id", "ragflow_session_id"]) {
      if (patch[k] !== undefined) { sets.push(k + " = ?"); vals.push(patch[k]); }
    }
    for (const k of ["user_id", "agent_id", "access_mode", "access_code_id"]) {
      if (patch[k] !== undefined) { sets.push(k + " = ?"); vals.push(patch[k] == null ? null : String(patch[k])); }
    }
    if (patch.continue_session !== undefined) { sets.push("continue_session = ?"); vals.push(patch.continue_session ? 1 : 0); }
    if (patch.protocol_config !== undefined) { sets.push("protocol_config = ?"); vals.push(JSON.stringify(patch.protocol_config)); }
    if (patch.audio_remote !== undefined) { sets.push("audio_remote = ?"); vals.push(JSON.stringify(patch.audio_remote)); }
    if (!sets.length) return this.getSession(id);
    sets.push("updated_at = ?");
    vals.push(opts && opts.updatedAt ? String(opts.updatedAt) : nowISO());
    vals.push(id);
    this.db.prepare("UPDATE sessions SET " + sets.join(", ") + " WHERE id = ?").run(...vals);
    return this.getSession(id);
  }

  touchSession(id) {
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(nowISO(), id);
  }

  // P3 首启一次性回填：v1/v2 存量会话（access_mode='user' 双轨形态）→ 'shared' 共享桶。
  // 幂等：system_configs['p3.scoped_migrated'] 标记；返回回填行数。
  migrateLegacyToShared() {
    if (this.getSystemConfig("p3.scoped_migrated")) return 0;
    const r = this.db.prepare("UPDATE sessions SET access_mode = 'shared' WHERE access_mode = 'user'").run();
    this.setSystemConfig("p3.scoped_migrated", new Date().toISOString());
    return Number(r.changes);
  }

  removeSession(id) {
    this.db.prepare("DELETE FROM records WHERE session_id = ?").run(id);
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  // ================= records =================

  /** 追加一条问答记录，并保持每会话最多 100 条（环形语义，增量删除最旧）。 */
  appendRecord(sessionId, rec) {
    this.db.prepare(
      "INSERT INTO records (session_id, id, question, answer, protocol, protocol_name, source, started_at, finished_at, first_token_at, ok, detail) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(
      sessionId, rec.id, rec.question, rec.answer || "", rec.protocol || "", rec.protocol_name || "",
      rec.source || "", rec.started_at || nowISO(), rec.finished_at || null, rec.first_token_at || null,
      rec.ok ? 1 : 0, rec.detail || ""
    );
    // 删除超出上限的最旧行（保留最新 HISTORY_MAX 条）
    this.db.prepare(
      "DELETE FROM records WHERE session_id = ? AND " +
      "(SELECT COUNT(*) FROM records r2 WHERE r2.session_id = records.session_id AND r2.seq > records.seq) >= ?"
    ).run(sessionId, HISTORY_MAX);
  }

  listRecords(sessionId) {
    return this.db.prepare("SELECT * FROM records WHERE session_id = ? ORDER BY seq DESC").all(sessionId).map(recordFromRow);
  }

  removeRecord(sessionId, recId) {
    this.db.prepare("DELETE FROM records WHERE session_id = ? AND id = ?").run(sessionId, recId);
  }

  countRecords() { return Number(this.db.prepare("SELECT COUNT(*) AS n FROM records").get().n); }

  // P8.21：归一化遗留中断记录——迁移前的旧数据 finished_at 可能为空串/NULL（运行期记录
  // 仅在完成时落库，故空值只可能是遗留数据）→ 回填 started_at（时长 ≈ 0s，detail 保留原文），
  // 启动时调用一次；幂等（第二次起 changes = 0）
  normalizeLegacyFinished() {
    const r = this.db.prepare("UPDATE records SET finished_at = started_at WHERE finished_at IS NULL OR finished_at = ''").run();
    return Number(r.changes);
  }

  // ================= 统计（管理端仪表盘） =================

  stats() {
    const today = new Date().toISOString().slice(0, 10);
    return {
      users: Number(this.db.prepare("SELECT COUNT(*) AS n FROM users").get().n),
      admins: this.countAdmins(),
      agents: this.countAgents(),
      agents_enabled: Number(this.db.prepare("SELECT COUNT(*) AS n FROM agents WHERE enabled = 1").get().n),
      sessions: this.countSessions({}),
      records: this.countRecords(),
      qa_today: Number(this.db.prepare("SELECT COUNT(*) AS n FROM records WHERE started_at >= ?").get(today + "T00:00:00").n),
      access_codes: Number(this.db.prepare("SELECT COUNT(*) AS n FROM access_codes WHERE status = 'active' AND expires_at > ?").get(nowISO()).n),
      auth_sessions: this.countAuthSessions()
    };
  }

  // P8.48 仪表盘聚合：窗口 [fromIso, now) 内的 GROUP BY 原始行（时间桶用 localtime）；
  // principal 归类（admin/user/code/anon）、零填充、百分比等在路由层完成
  // P8.114：可选上界 toIso（排他，ISO 字符串）——自定义日期区间；缺省 = 无上界（原语义不变）
  getDashboardStats(fromIso, toIso) {
    const db = this.db;
    const all = (sql, p) => db.prepare(sql).all(...(p || []));
    const one = (sql, p) => db.prepare(sql).get(...(p || []));
    const up = (col) => (toIso ? " AND " + col + " < ?" : "");
    const wp = () => (toIso ? [fromIso, toIso] : [fromIso]);
    const todayL = one("SELECT date('now', 'localtime') AS d").d;
    const prevL = one("SELECT date('now', '-1 day', 'localtime') AS d").d;
    return {
      // 每日提问（窗口）：日期 × 桶 × user —— 路由层按 users.role 归并四主体
      dailyQuestions: all(
        "SELECT date(r.started_at, 'localtime') d, COALESCE(s.access_mode, 'shared') m, s.user_id uid, " +
        "COUNT(*) n, SUM(CASE WHEN r.ok = 1 THEN 1 ELSE 0 END) okn " +
        "FROM records r JOIN sessions s ON s.id = r.session_id " +
        "WHERE r.started_at >= ?" + up("r.started_at") + " GROUP BY d, m, uid",
        wp()
      ),
      // 每日平均耗时（秒；仅聚合有 finished_at 的记录）
      dailyDuration: all(
        "SELECT date(started_at, 'localtime') d, " +
        "AVG((julianday(finished_at) - julianday(started_at)) * 86400.0) avg_s " +
        "FROM records WHERE started_at >= ?" + up("started_at") + " AND finished_at IS NOT NULL AND finished_at <> '' GROUP BY d",
        wp()
      ),
      // 窗口整体平均耗时
      rangeDuration: Number(one(
        "SELECT AVG((julianday(finished_at) - julianday(started_at)) * 86400.0) AS avg_s " +
        "FROM records WHERE started_at >= ?" + up("started_at") + " AND finished_at IS NOT NULL AND finished_at <> ''",
        wp()
      ).avg_s || 0),
      // 近 7 天小时分布（固定口径，供「活跃时段」图）
      hours: all(
        "SELECT CAST(strftime('%H', started_at, 'localtime') AS INTEGER) h, COUNT(*) n " +
        "FROM records WHERE started_at >= ? GROUP BY h",
        [new Date(Date.now() - 7 * 86400000).toISOString()]
      ),
      // 按智能体（窗口）
      byAgent: all(
        "SELECT s.agent_id aid, COUNT(*) n, SUM(CASE WHEN r.ok = 1 THEN 1 ELSE 0 END) okn, " +
        "AVG(CASE WHEN r.finished_at IS NOT NULL AND r.finished_at <> '' " +
        "THEN (julianday(r.finished_at) - julianday(r.started_at)) * 86400.0 END) avg_s, " +
        "MAX(r.started_at) last_at " +
        "FROM records r JOIN sessions s ON s.id = r.session_id " +
        "WHERE r.started_at >= ?" + up("r.started_at") + " GROUP BY s.agent_id",
        wp()
      ),
      // 按协议（窗口）
      byProtocol: all(
        "SELECT protocol, COUNT(*) n, SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) okn, " +
        "AVG(CASE WHEN finished_at IS NOT NULL AND finished_at <> '' " +
        "THEN (julianday(finished_at) - julianday(started_at)) * 86400.0 END) avg_s " +
        "FROM records WHERE started_at >= ?" + up("started_at") + " GROUP BY protocol",
        wp()
      ),
      // 错误 Top8（窗口）
      errors: all(
        "SELECT protocol, substr(detail, 1, 80) detail, COUNT(*) n FROM records " +
        "WHERE ok = 0 AND started_at >= ?" + up("started_at") + " GROUP BY protocol, detail ORDER BY n DESC, detail LIMIT 8",
        wp()
      ),
      // 每日登录（auth_sessions）/ 每日新建会话
      dailyLogins: all(
        "SELECT date(created_at, 'localtime') d, principal_type, COUNT(*) n " +
        "FROM auth_sessions WHERE created_at >= ?" + up("created_at") + " GROUP BY d, principal_type",
        wp()
      ),
      dailyNewSessions: all(
        "SELECT date(created_at, 'localtime') d, COALESCE(access_mode, 'shared') m, COUNT(*) n " +
        "FROM sessions WHERE created_at >= ?" + up("created_at") + " GROUP BY d, m",
        wp()
      ),
      // 总量
      totals: {
        records_total: Number(one("SELECT COUNT(*) AS n FROM records").n),
        sessions_total: Number(one("SELECT COUNT(*) AS n FROM sessions").n),
        users_active: Number(one("SELECT COUNT(*) AS n FROM users WHERE status = 'active'").n),
        codes_active: Number(one("SELECT COUNT(*) AS n FROM access_codes WHERE status = 'active' AND expires_at > ?", [nowISO()]).n),
        agents_total: Number(one("SELECT COUNT(*) AS n FROM agents").n),
        records_today: Number(one("SELECT COUNT(*) AS n FROM records WHERE date(started_at, 'localtime') = ?", [todayL]).n),
        records_today_prev: Number(one("SELECT COUNT(*) AS n FROM records WHERE date(started_at, 'localtime') = ?", [prevL]).n)
      },
      // 维度查找表（user id → role；agent id → code/name）
      userRoles: all("SELECT id, role FROM users").map((r) => [r.id, r.role]),
      // P8.50：agent 查找表补 icon（仪表盘智能体排行展示用）
      agents: all("SELECT id, code, name, icon FROM agents").map((r) => [r.id, { code: r.code, name: r.name, icon: r.icon || "" }])
    };
  }

  // ================= ip_bans（P8.49 IP 封禁）=================

  addBan({ ip, reason, createdBy, minutes }) {
    const m = Number(minutes) || 0; // 0 = 永久
    const expires_at = m > 0 ? new Date(Date.now() + m * 60000).toISOString() : null;
    this.db.prepare(
      "INSERT INTO ip_bans (ip, reason, created_by, created_at, expires_at) VALUES (?,?,?,?,?) " +
      "ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, created_by = excluded.created_by, " +
      "created_at = excluded.created_at, expires_at = excluded.expires_at"
    ).run(String(ip), String(reason || "").slice(0, 200), createdBy || null, nowISO(), expires_at);
    return this.getBan(ip);
  }

  getBan(ip) {
    const r = this.db.prepare("SELECT * FROM ip_bans WHERE ip = ?").get(String(ip));
    return r ? this.banFromRow(r) : null;
  }

  banFromRow(r) {
    return {
      ip: r.ip, reason: r.reason || "", created_by: r.created_by || null, created_at: r.created_at,
      expires_at: r.expires_at || null, permanent: !r.expires_at,
      active: !r.expires_at || Date.parse(r.expires_at) > Date.now()
    };
  }

  // 生效 + 近 includeExpiredDays 天过期的封禁（列表用）
  listBans(opts) {
    opts = opts || {};
    const cutoff = new Date(Date.now() - (Number(opts.includeExpiredDays) || 0) * 86400000).toISOString();
    const rows = this.db.prepare(
      "SELECT * FROM ip_bans WHERE expires_at IS NULL OR expires_at > ? ORDER BY created_at DESC LIMIT 200"
    ).all(cutoff);
    return rows.map((r) => this.banFromRow(r));
  }

  removeBan(ip) {
    return Number(this.db.prepare("DELETE FROM ip_bans WHERE ip = ?").run(String(ip)).changes);
  }

  hasActiveBan(ip) {
    return !!this.db.prepare(
      "SELECT 1 AS x FROM ip_bans WHERE ip = ? AND (expires_at IS NULL OR expires_at > ?)"
    ).get(String(ip), nowISO());
  }

  // ================= P8.49 安全监控聚合（纯查询；localtime 桶；路由层整形）=================

  getSecurityOverview(fromIso, hours24Iso) {
    const db = this.db;
    const all = (sql, p) => db.prepare(sql).all(...(p || []));
    const one = (sql, p) => db.prepare(sql).get(...(p || []));
    const LOGIN_OK = "('auth.login','access.login','admin.login')";
    const LOGIN_FAIL = "('auth.login_failed','admin.login_failed','access.login_failed')";
    const todayL = one("SELECT date('now', 'localtime') AS d").d;
    const d24 = new Date(Date.now() - 86400000).toISOString();
    const d7 = new Date(Date.now() - 7 * 86400000).toISOString();
    return {
      // 每日提问（窗口）
      dailyQa: all(
        "SELECT date(started_at, 'localtime') d, COUNT(*) n, SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) okn " +
        "FROM records WHERE started_at >= ? GROUP BY d",
        [fromIso]
      ),
      // 每日登录成功/失败（审计口径，窗口）
      dailyLogins: all(
        "SELECT date(created_at, 'localtime') d, COUNT(*) n FROM audit_logs WHERE action IN " + LOGIN_OK +
        " AND created_at >= ? GROUP BY d",
        [fromIso]
      ),
      dailyFails: all(
        "SELECT date(created_at, 'localtime') d, COUNT(*) n FROM audit_logs WHERE action IN " + LOGIN_FAIL +
        " AND created_at >= ? GROUP BY d",
        [fromIso]
      ),
      // 近 24 小时按小时（路由层零填充 24 桶）
      hourLogins: all(
        "SELECT strftime('%Y-%m-%d %H', created_at, 'localtime') h, COUNT(*) n FROM audit_logs WHERE action IN " + LOGIN_OK +
        " AND created_at >= ? GROUP BY h",
        [hours24Iso]
      ),
      hourFails: all(
        "SELECT strftime('%Y-%m-%d %H', created_at, 'localtime') h, COUNT(*) n FROM audit_logs WHERE action IN " + LOGIN_FAIL +
        " AND created_at >= ? GROUP BY h",
        [hours24Iso]
      ),
      hourQa: all(
        "SELECT strftime('%Y-%m-%d %H', started_at, 'localtime') h, COUNT(*) n FROM records WHERE started_at >= ? GROUP BY h",
        [hours24Iso]
      ),
      // Top IP（近 7 天，审计口径）
      auditByIp: all(
        "SELECT ip, COUNT(*) events, " +
        "SUM(CASE WHEN action IN " + LOGIN_OK + " THEN 1 ELSE 0 END) logins, " +
        "SUM(CASE WHEN action IN " + LOGIN_FAIL + " THEN 1 ELSE 0 END) fails, " +
        "MAX(created_at) last_at " +
        "FROM audit_logs WHERE ip <> '' AND created_at >= ? GROUP BY ip ORDER BY events DESC LIMIT 20",
        [d7]
      ),
      // 近 24h 错误统计（协议错误激增告警）
      errorStats24h: (() => {
        const r = one("SELECT COUNT(*) n, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) errn FROM records WHERE started_at >= ?", [d24]);
        return { n: Number(r.n), errn: Number(r.errn || 0) };
      })(),
      // 今日数
      today: {
        qa: Number(one("SELECT COUNT(*) n FROM records WHERE date(started_at, 'localtime') = ?", [todayL]).n),
        logins: Number(one("SELECT COUNT(*) n FROM audit_logs WHERE action IN " + LOGIN_OK + " AND date(created_at, 'localtime') = ?", [todayL]).n),
        fails: Number(one("SELECT COUNT(*) n FROM audit_logs WHERE action IN " + LOGIN_FAIL + " AND date(created_at, 'localtime') = ?", [todayL]).n),
        events24h: Number(one("SELECT COUNT(*) n FROM audit_logs WHERE created_at >= ?", [d24]).n)
      },
      // 24h 单 IP 登录失败（爆破告警用）
      failsByIp24h: all(
        "SELECT ip, COUNT(*) n, MAX(created_at) last_at FROM audit_logs WHERE action IN " + LOGIN_FAIL +
        " AND created_at >= ? AND ip <> '' GROUP BY ip",
        [d24]
      )
    };
  }

  listSecurityEvents(limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const off = Math.max(Number(offset) || 0, 0);
    const IN = "('auth.login','auth.login_failed','admin.login','admin.login_failed','access.login','access.login_failed','access.kick','security.ban','security.unban','security.auto_ban')";
    const db = this.db;
    const total = Number(db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action IN " + IN).get().n);
    const rows = db.prepare("SELECT * FROM audit_logs WHERE action IN " + IN + " ORDER BY id DESC LIMIT ? OFFSET ?").all(lim, off);
    return {
      total,
      rows: rows.map((r) => ({
        id: Number(r.id), actor_type: r.actor_type, actor_id: r.actor_id || null,
        action: r.action, target_type: r.target_type || null, target_id: r.target_id || null,
        detail: parseJSON(r.detail_json, {}), ip: r.ip || "", user_agent: r.user_agent || "", created_at: r.created_at
      }))
    };
  }
}

module.exports = { Store, PROTOCOLS, HISTORY_MAX, ANON_CODE, sessionFromRow, recordFromRow };
