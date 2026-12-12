const express = require("express");
const { initDb, getPool, addAudit } = require("./db");
const { verifyPassword, signToken, verifyToken, requireAdmin } = require("./auth");
const reminder = require("./reminder");

const app = express();
app.use(express.json({ limit: "512kb" }));
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-WX-SERVICE, X-Auth-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const PORT = Number(process.env.PORT || 8080);
const CHEESE_BASE = "https://hniu.cheese.yoga/api/v1/open";
const ADMIN_CODE = process.env.ADMIN_LOGIN_CODE || "HNIU114514";
const MEMBER_CODE = process.env.MEMBER_LOGIN_CODE || "HN2026";
const LEADER_NAMES = ["张超", "周浩", "颜晨涛", "mcdazhu", "段旭明", "雷智勋"];

function apiKey() {
  return (process.env.TIMETABLE_API_KEY || "").trim();
}

function requireUser(req, res, next) {
  const token = req.headers["x-auth-token"] || (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const user = verifyToken(token);
  if (!user) return res.status(401).json({ code: "unauthorized", message: "请先登录" });
  req.user = user;
  next();
}

function requireCron(req, res, next) {
  const secret = (process.env.CRON_SECRET || "").trim();
  const got = req.headers["x-cron-secret"] || req.query.secret || "";
  if (!secret || got !== secret) return res.status(403).json({ code: "forbidden", message: "cron secret invalid" });
  next();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function cheese(path) {
  const key = apiKey();
  if (!key) throw new Error("server missing TIMETABLE_API_KEY");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(CHEESE_BASE + path, {
      headers: {
        "Authorization": "Bearer " + key,
        "Accept": "application/json"
      },
      signal: controller.signal
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) {}
    if (!res.ok) {
      const msg = data && (data.message || data.code);
      throw new Error("Cheese API " + res.status + (msg ? "：" + msg : ""));
    }
    if (!data) throw new Error("Cheese API returned non-JSON");
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function classApiName(name) {
  const n = String(name || "").trim().replace(/班$/, "");
  return n ? n + "班" : "";
}

function normalizeClass(name, data) {
  return {
    class: name.replace(/班$/, ""),
    rawClass: data.class || classApiName(name),
    courses: Array.isArray(data.courses) ? data.courses : []
  };
}

app.get("/health", async (req, res) => {
  try {
    const pool = getPool();
    await pool.query("SELECT 1");
    res.json({ ok: true, service: "roster-api", db: "ok", time: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ ok: false, service: "roster-api", db: "error", message: String(e.message || e) });
  }
});

app.post("/api/count", (req, res) => {
  res.json({ code: 0, data: 1 });
});

app.post("/api/login", async (req, res) => {
  try {
    const body = req.body || {};
    const mode = body.mode === "account" ? "account" : "member";
    let openid = "";

    if (body.wxCode) {
      try {
        const wx = await reminder.exchangeCode(String(body.wxCode));
        openid = wx && wx.openid ? wx.openid : "";
      } catch (e) {
        console.warn("wx code exchange failed: " + String(e.message || e));
      }
    }

    const bindOpenid = async (name) => {
      if (!openid || !name) return;
      const pool = getPool();
      await pool.query(
        "INSERT INTO wx_users (openid, member_name) VALUES (?, ?) ON DUPLICATE KEY UPDATE member_name=VALUES(member_name)",
        [openid, name]
      );
    };

    if (mode === "account") {
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (!username || !password) {
        return res.status(400).json({ code: "missing", message: "请输入账号和密码" });
      }
      const pool = getPool();
      const [rows] = await pool.query(
        "SELECT username, password_hash, name, role FROM accounts WHERE username=? AND active=1 LIMIT 1",
        [username]
      );
      const account = rows[0];
      if (!account || !verifyPassword(password, account.password_hash)) {
        return res.status(401).json({ code: "bad_credentials", message: "账号或密码不正确" });
      }
      await bindOpenid(account.name);
      const token = signToken({ name: account.name, role: account.role, username: account.username, openid });
      return res.json({
        ok: true,
        token,
        user: { name: account.name, role: account.role, loginType: "account" }
      });
    }

    const code = String(body.code || "").trim();
    const name = String(body.name || "").trim();
    if (!code) return res.status(400).json({ code: "missing_code", message: "请输入邀请码" });

    if (code === ADMIN_CODE) {
      if (name && LEADER_NAMES.indexOf(name) < 0) {
        return res.status(403).json({ code: "not_leader", message: "该账号不是负责人" });
      }
      const adminName = name || (process.env.ADMIN_NAME || process.env.ADMIN_USERNAME || "mcdazhu").trim();
      await bindOpenid(adminName);
      const token = signToken({ name: adminName, role: "admin", username: adminName, openid });
      return res.json({
        ok: true,
        token,
        user: { name: adminName, role: "admin", loginType: "admin-code" }
      });
    }

    if (code !== MEMBER_CODE) {
      return res.status(401).json({ code: "bad_code", message: "邀请码不正确" });
    }
    if (!name) return res.status(400).json({ code: "missing_name", message: "请选择姓名" });
    if (LEADER_NAMES.indexOf(name) >= 0) {
      return res.status(403).json({ code: "leader_use_admin_code", message: "SL 请使用负责人口令" });
    }

    await bindOpenid(name);
    const token = signToken({ name, role: "member", username: name, openid });
    return res.json({
      ok: true,
      token,
      user: { name, role: "member", loginType: "invite" }
    });
  } catch (e) {
    res.status(500).json({ code: "login_failed", message: String(e.message || e) });
  }
});

app.get("/api/reminder/config", (req, res) => {
  res.json(Object.assign({ ok: true }, reminder.publicConfig()));
});

app.get("/api/reminder/diag", requireCron, async (req, res) => {
  try {
    res.json(await reminder.diag());
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.post("/api/reminder/subscribe", requireUser, async (req, res) => {
  try {
    const cfg = reminder.publicConfig();
    const templateId = String((req.body && req.body.templateId) || cfg.templateId || "").trim();
    if (!cfg.enabled || !templateId) {
      return res.status(400).json({ code: "no_template", message: "管理员还没有配置提醒模板" });
    }
    if (!req.user.openid) {
      return res.status(400).json({ code: "no_openid", message: "缺少微信身份，请退出重新登录" });
    }
    const result = await reminder.subscribe(req.user.openid, req.user.name, templateId, 1);
    const send = await reminder.sendTodaySummary(req.user.name);
    res.json({ ok: true, remainingAdded: result.count, reminder: send });
  } catch (e) {
    res.status(500).json({ code: "subscribe_failed", message: String(e.message || e) });
  }
});

app.post("/api/reminder/run", requireCron, async (req, res) => {
  try {
    const result = await reminder.runReminders({
      force: req.query.force === "1" || (req.body && req.body.force === true),
      member: req.query.member || (req.body && req.body.member) || ""
    });
    res.json(result);
  } catch (e) {
    res.status(500).json({ code: "reminder_failed", message: String(e.message || e) });
  }
});

app.get("/api/roster/:week", async (req, res) => {
  try {
    const week = Number(req.params.week);
    if (!Number.isInteger(week) || week < 1 || week > 30) {
      return res.status(400).json({ code: "bad_week", message: "周次不正确" });
    }
    const pool = getPool();
    const [rows] = await pool.query(
      "SELECT week, data, updated_by, updated_at FROM roster_weeks WHERE week=? LIMIT 1",
      [week]
    );
    if (!rows.length) {
      return res.json({ ok: true, week, data: { duty: {}, night: {} }, empty: true });
    }
    const row = rows[0];
    let data = { duty: {}, night: {} };
    try { data = JSON.parse(row.data); } catch (e) {}
    res.json({
      ok: true,
      week: row.week,
      data: { duty: data.duty || {}, night: data.night || {} },
      updatedBy: row.updated_by,
      updatedAt: row.updated_at
    });
  } catch (e) {
    res.status(500).json({ code: "roster_read_failed", message: String(e.message || e) });
  }
});

app.put("/api/roster/:week", requireAdmin, async (req, res) => {
  try {
    const week = Number(req.params.week);
    if (!Number.isInteger(week) || week < 1 || week > 30) {
      return res.status(400).json({ code: "bad_week", message: "周次不正确" });
    }
    const body = req.body || {};
    const data = {
      duty: body.duty && typeof body.duty === "object" ? body.duty : {},
      night: body.night && typeof body.night === "object" ? body.night : {}
    };
    const text = JSON.stringify(data);
    if (text.length > 200000) {
      return res.status(413).json({ code: "too_large", message: "排班数据过大" });
    }

    const pool = getPool();
    const [oldRows] = await pool.query("SELECT data FROM roster_weeks WHERE week=? LIMIT 1", [week]);
    const before = oldRows.length ? String(oldRows[0].data) : "";

    await pool.query(
      `INSERT INTO roster_weeks (week, data, updated_by) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE data=VALUES(data), updated_by=VALUES(updated_by)`,
      [week, text, req.user.name]
    );

    await addAudit({
      actor: req.user.name,
      action: "保存排班",
      target: "第" + week + "周",
      before,
      after: text
    });

    res.json({ ok: true, week, savedBy: req.user.name, savedAt: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ code: "roster_write_failed", message: String(e.message || e) });
  }
});

app.get("/api/audit", requireAdmin, async (req, res) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      "SELECT id, actor, action, target, before_text, after_text, created_at FROM audit_logs ORDER BY id DESC LIMIT 100"
    );
    res.json({
      ok: true,
      logs: rows.map(x => ({
        id: x.id,
        actor: x.actor,
        action: x.action,
        target: x.target,
        before: x.before_text,
        after: x.after_text,
        at: x.created_at
      }))
    });
  } catch (e) {
    res.status(500).json({ code: "audit_failed", message: String(e.message || e) });
  }
});

app.get("/api/timetable/class", async (req, res) => {
  try {
    const name = String(req.query.name || "").trim();
    if (!name) return res.status(400).json({ code: "name_required", message: "缺少班级名称" });
    const data = await cheese("/classes/schedule?name=" + encodeURIComponent(classApiName(name)));
    res.json({ ok: true, data: normalizeClass(name, data) });
  } catch (e) {
    res.status(502).json({ code: "timetable_failed", message: String(e.message || e) });
  }
});

app.get("/api/timetable/classes", async (req, res) => {
  try {
    const data = await cheese("/classes");
    res.json({ ok: true, classes: Array.isArray(data.classes) ? data.classes : [] });
  } catch (e) {
    res.status(502).json({ code: "classes_failed", message: String(e.message || e) });
  }
});

app.get("/api/timetable/cache", async (req, res) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query("SELECT data, updated_at FROM timetable_cache WHERE id=1 LIMIT 1");
    if (!rows.length) return res.json({ ok: true, classes: {}, empty: true });
    let classes = {};
    try { classes = JSON.parse(rows[0].data); } catch (e) {}
    res.json({ ok: true, classes, updatedAt: rows[0].updated_at, empty: false });
  } catch (e) {
    res.status(500).json({ code: "cache_failed", message: String(e.message || e) });
  }
});

app.post("/api/timetable/sync", async (req, res) => {
  const input = Array.isArray(req.body && req.body.classes) ? req.body.classes : [];
  const names = [...new Set(input.map(x => String(x || "").trim().replace(/班$/, "")).filter(Boolean))].slice(0, 30);
  if (!names.length) return res.status(400).json({ code: "classes_required", message: "缺少 classes" });

  const classes = {};
  const errors = [];
  for (const name of names) {
    try {
      const data = await cheese("/classes/schedule?name=" + encodeURIComponent(classApiName(name)));
      classes[name] = normalizeClass(name, data);
    } catch (e) {
      errors.push({ class: name, message: String(e.message || e) });
    }
    await sleep(260);
  }

  if (Object.keys(classes).length) {
    try {
      const pool = getPool();
      await pool.query(
        "INSERT INTO timetable_cache (id, data, updated_by) VALUES (1, ?, 'roster-sync') ON DUPLICATE KEY UPDATE data=VALUES(data), updated_by=VALUES(updated_by)",
        [JSON.stringify(classes)]
      );
    } catch (e) {
      console.error("timetable cache save failed", e);
    }
  }

  res.json({
    ok: true,
    fetchedAt: new Date().toISOString(),
    classes,
    errors
  });
});

initDb().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log("roster-api listening on " + PORT);
  });
}).catch(err => {
  console.error("db init failed", err);
  process.exit(1);
});
