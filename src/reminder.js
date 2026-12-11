const dns = require("dns");
const { getPool } = require("./db");

// 云托管有时优先解析 IPv6，但容器没有 IPv6 出口，强制 IPv4
try { dns.setDefaultResultOrder("ipv4first"); } catch (e) {}

let tokenCache = { token: "", exp: 0 };

function env(name, fallback) {
  return (process.env[name] || fallback || "").trim();
}

function appid() { return env("WX_APPID"); }
function appsecret() { return env("WX_APPSECRET"); }

async function httpJson(url) {
  let res;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      res = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    const cause = e && e.cause ? (e.cause.message || e.cause.code || "") : "";
    throw new Error("wechat fetch failed" + (cause ? "：" + cause : "：" + String(e.message || e)));
  }
  const text = await res.text();
  try { return JSON.parse(text); } catch (e) { throw new Error("wechat non-json: " + text.slice(0, 120)); }
}

async function exchangeCode(code) {
  if (!code || !appid() || !appsecret()) return null;
  const url = "https://api.weixin.qq.com/sns/jscode2session?appid=" + encodeURIComponent(appid()) +
    "&secret=" + encodeURIComponent(appsecret()) + "&js_code=" + encodeURIComponent(code) +
    "&grant_type=authorization_code";
  const data = await httpJson(url);
  if (!data.openid) throw new Error("openid exchange failed: " + (data.errmsg || data.errcode || "unknown"));
  return { openid: data.openid };
}

async function accessToken(force) {
  if (!force && tokenCache.token && tokenCache.exp > Date.now() + 60000) return tokenCache.token;
  if (!appid() || !appsecret()) throw new Error("missing WX_APPID/WX_APPSECRET");
  const data = await httpJson("https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=" +
    encodeURIComponent(appid()) + "&secret=" + encodeURIComponent(appsecret()));
  if (!data.access_token) throw new Error("access_token failed: " + (data.errmsg || data.errcode || "unknown"));
  tokenCache = { token: data.access_token, exp: Date.now() + Number(data.expires_in || 7200) * 1000 };
  return tokenCache.token;
}

async function diag() {
  try {
    const token = await accessToken(true);
    return { ok: true, tokenLength: token.length, appid: appid() ? "set" : "missing" };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

function publicConfig() {
  const templateId = env("REMINDER_TEMPLATE_ID", "SmbI8gfHJLnIrHTEm9c1NCW6lS7nkY8OhUsoMD9edo4");
  return {
    enabled: !!templateId,
    templateId,
    leadMinutes: Number(env("REMINDER_LEAD_MINUTES", "30")) || 30
  };
}

async function subscribe(openid, name, templateId, count) {
  if (!openid) throw new Error("missing openid");
  if (!templateId) throw new Error("missing templateId");
  const pool = getPool();
  await pool.query(
    `INSERT INTO subscriptions (openid, template_id, remaining) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE remaining = remaining + VALUES(remaining)`,
    [openid, templateId, Math.max(1, Number(count) || 1)]
  );
  await pool.query(
    `INSERT INTO wx_users (openid, member_name) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE member_name=VALUES(member_name)`,
    [openid, name]
  );
  return { count: Math.max(1, Number(count) || 1) };
}

const PERIODS = [
  { label: "第1节", start: "08:30", end: "10:00" },
  { label: "第2节", start: "10:20", end: "11:50" },
  { label: "第3节", start: "14:00", end: "15:30" },
  { label: "第4节", start: "15:50", end: "17:20" },
  { label: "第5节", start: "18:40", end: "20:10" },
  { label: "第6节", start: "20:20", end: "21:50" },
  { label: "夜间巡逻", start: "23:00", end: "24:00" }
];

function names(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  return value ? [value] : [];
}

function hhmm(value) {
  const parts = value.split(":");
  return Number(parts[0]) * 60 + Number(parts[1] || 0);
}

async function sendOne(openid, name, templateId, dateText, workTime, shiftText) {
  const token = await accessToken(false);
  const fieldName = env("REMINDER_FIELD_NAME", "thing4");
  const fieldShift = env("REMINDER_FIELD_SHIFT", "phrase5");
  const fieldDate = env("REMINDER_FIELD_DATE", "time6");
  const fieldWorkTime = env("REMINDER_FIELD_TIME", "time12");
  const fieldShiftDate = env("REMINDER_FIELD_SHIFT_DATE", "time1");
  const data = {};
  data[fieldName] = { value: String(name).slice(0, 20) };
  data[fieldShift] = { value: String(shiftText).slice(0, 5) };
  data[fieldDate] = { value: String(dateText).slice(0, 20) };
  data[fieldWorkTime] = { value: String(workTime).slice(0, 20) };
  data[fieldShiftDate] = { value: String(dateText).slice(0, 20) };

  const body = {
    touser: openid,
    template_id: templateId,
    page: "pages/overview/overview",
    data
  };
  let res = await fetch("https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=" + encodeURIComponent(token), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  let json = await res.json();
  if (json.errcode === 42001 || json.errcode === 40001) {
    const fresh = await accessToken(true);
    res = await fetch("https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=" + encodeURIComponent(fresh), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    json = await res.json();
  }
  if (json.errcode !== 0) throw new Error(json.errmsg || ("errcode " + json.errcode));
  return json;
}

async function sendTodaySummary(name) {
  const cfg = publicConfig();
  if (!cfg.enabled) return { ok: true, skipped: "no_template" };
  if (!appid() || !appsecret()) return { ok: true, skipped: "no_app_credentials" };

  const pool = getPool();
  const now = new Date();
  const sh = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = sh.getUTCFullYear();
  const m = sh.getUTCMonth() + 1;
  const d = sh.getUTCDate();
  const dateText = y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");

  const termStart = env("TERM_START", "2026-08-31");
  const start = new Date(termStart + "T00:00:00+08:00");
  const today = new Date(dateText + "T00:00:00+08:00");
  const diffDays = Math.floor((today.getTime() - start.getTime()) / 86400000);
  if (diffDays < 0) return { ok: true, skipped: "before_term" };
  const week = Math.floor(diffDays / 7) + 1;
  const day = (diffDays % 7) + 1;
  if (week < 1 || week > 30) return { ok: true, skipped: "week_out_of_range" };

  const [rows] = await pool.query("SELECT data FROM roster_weeks WHERE week=? LIMIT 1", [week]);
  if (!rows.length) return { ok: true, skipped: "no_roster", week };
  let roster = {};
  try { roster = JSON.parse(rows[0].data); } catch (e) {}

  const todayShifts = [];
  for (let p = 0; p < 6; p++) {
    names(roster.duty && roster.duty[day + "-" + p]).forEach((n, slot) => {
      if (n === name) todayShifts.push({ p, slot });
    });
  }
  names(roster.night && roster.night["n" + (day - 1)]).forEach((n, slot) => {
    if (n === name) todayShifts.push({ p: 6, slot });
  });
  if (!todayShifts.length) return { ok: true, sent: 0, skipped: "no_shift", week, day, date: dateText };

  const [users] = await pool.query("SELECT openid FROM wx_users WHERE member_name=? LIMIT 1", [name]);
  if (!users.length) return { ok: true, sent: 0, skipped: "no_openid" };
  const openid = users[0].openid;

  const shiftKey = dateText + "-summary";
  const [done] = await pool.query(
    "SELECT id FROM reminder_logs WHERE openid=? AND shift_key=? LIMIT 1",
    [openid, shiftKey]
  );
  if (done.length) return { ok: true, sent: 0, skipped: "already_sent", date: dateText };

  const [subs] = await pool.query(
    "SELECT remaining FROM subscriptions WHERE openid=? AND template_id=? LIMIT 1",
    [openid, cfg.templateId]
  );
  if (!subs.length || subs[0].remaining <= 0) return { ok: true, sent: 0, skipped: "no_subscription" };

  todayShifts.sort((a, b) => hhmm(PERIODS[a.p].start) - hhmm(PERIODS[b.p].start));
  const labels = [...new Set(todayShifts.map(x => PERIODS[x.p].label))];
  let summaryName = name + " " + labels.join("/");
  if (summaryName.length > 20) summaryName = name;
  const allNight = todayShifts.every(x => x.p >= 4);
  const shiftText = allNight ? "夜班" : "白班";
  const workTime = PERIODS[todayShifts[0].p].start + "~" + PERIODS[todayShifts[todayShifts.length - 1].p].end;

  try {
    await sendOne(openid, summaryName, cfg.templateId, dateText, workTime, shiftText);
  } catch (e) {
    return { ok: false, sent: 0, skipped: "failed", error: String(e.message || e), date: dateText };
  }

  await pool.query(
    "UPDATE subscriptions SET remaining=GREATEST(remaining-1,0) WHERE openid=? AND template_id=?",
    [openid, cfg.templateId]
  );
  await pool.query(
    "INSERT IGNORE INTO reminder_logs (openid, member_name, shift_key, status, message) VALUES (?, ?, ?, 'sent', ?)",
    [openid, name, shiftKey, summaryName + " " + shiftText]
  );

  return {
    ok: true,
    sent: 1,
    skipped: 0,
    week,
    day,
    date: dateText,
    summary: summaryName,
    shiftText,
    workTime
  };
}

async function runReminders(options) {
  const opts = options || {};
  const force = !!opts.force;
  const onlyName = String(opts.member || "").trim();
  const limit = Math.max(0, Number(opts.limit) || 0);
  const upcomingOnly = !!opts.upcomingOnly;
  const cfg = publicConfig();
  if (!cfg.enabled) return { ok: true, skipped: "no_template" };
  if (!appid() || !appsecret()) return { ok: true, skipped: "no_app_credentials" };

  const pool = getPool();
  const now = new Date();
  const sh = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = sh.getUTCFullYear();
  const m = sh.getUTCMonth() + 1;
  const d = sh.getUTCDate();
  const nowMin = sh.getUTCHours() * 60 + sh.getUTCMinutes();
  const dateText = y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");

  const termStart = env("TERM_START", "2026-08-31");
  const start = new Date(termStart + "T00:00:00+08:00");
  const today = new Date(dateText + "T00:00:00+08:00");
  const diffDays = Math.floor((today.getTime() - start.getTime()) / 86400000);
  if (diffDays < 0) return { ok: true, skipped: "before_term" };
  const week = Math.floor(diffDays / 7) + 1;
  const day = (diffDays % 7) + 1;
  if (week < 1 || week > 30) return { ok: true, skipped: "week_out_of_range" };

  const [rows] = await pool.query("SELECT data FROM roster_weeks WHERE week=? LIMIT 1", [week]);
  if (!rows.length) return { ok: true, skipped: "no_roster", week };
  let roster = {};
  try { roster = JSON.parse(rows[0].data); } catch (e) {}

  const shifts = [];
  for (let p = 0; p < 6; p++) {
    const key = day + "-" + p;
    names(roster.duty && roster.duty[key]).forEach((name, slot) => {
      shifts.push({ p, slot, name });
    });
  }
  names(roster.night && roster.night["n" + (day - 1)]).forEach((name, slot) => {
    shifts.push({ p: 6, slot, name });
  });
  shifts.sort((a, b) => hhmm(PERIODS[a.p].start) - hhmm(PERIODS[b.p].start));

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  const results = [];

  for (const s of shifts) {
    if (onlyName && s.name !== onlyName) continue;
    const period = PERIODS[s.p];
    const target = hhmm(period.start) - cfg.leadMinutes;
    // 手动测试/订阅后立即提醒时不看时间窗口；定时任务仍按提前量
    if (!force && (nowMin < target || nowMin > target + 9)) continue;
    if (upcomingOnly && nowMin > hhmm(period.end)) continue;

    const [users] = await pool.query("SELECT openid FROM wx_users WHERE member_name=? LIMIT 1", [s.name]);
    if (!users.length) { skipped++; results.push({ name: s.name, status: "no_openid" }); continue; }
    const openid = users[0].openid;

    const shiftKey = dateText + "-" + s.p + "-" + s.slot;
    const [done] = await pool.query(
      "SELECT id FROM reminder_logs WHERE openid=? AND shift_key=? LIMIT 1",
      [openid, shiftKey]
    );
    if (done.length) {
      skipped++;
      results.push({ name: s.name, status: "already_sent" });
      continue;
    }

    const [subs] = await pool.query(
      "SELECT remaining FROM subscriptions WHERE openid=? AND template_id=? LIMIT 1",
      [openid, cfg.templateId]
    );
    if (!subs.length || subs[0].remaining <= 0) {
      skipped++;
      results.push({ name: s.name, status: "no_subscription" });
      continue;
    }

    const workTime = period.start + "~" + period.end;
    // phrase 类型通常只接受模板预设枚举；白天用“白班”，晚上/夜巡用“夜班”
    const shiftText = s.p >= 4
      ? env("REMINDER_PHRASE_NIGHT", "夜班")
      : env("REMINDER_PHRASE_DAY", "白班");
    try {
      await sendOne(openid, s.name, cfg.templateId, dateText, workTime, shiftText);
      await pool.query("UPDATE subscriptions SET remaining=GREATEST(remaining-1,0) WHERE openid=? AND template_id=?", [openid, cfg.templateId]);
      await pool.query(
        "INSERT IGNORE INTO reminder_logs (openid, member_name, shift_key, status, message) VALUES (?, ?, ?, 'sent', ?)",
        [openid, s.name, shiftKey, shiftText]
      );
      sent++;
      results.push({ name: s.name, status: "sent" });
      if (limit && sent >= limit) break;
    } catch (e) {
      failed++;
      results.push({ name: s.name, status: "failed", message: String(e.message || e) });
    }
  }

  return {
    ok: true,
    week,
    day,
    date: dateText,
    force,
    member: onlyName || null,
    sent,
    skipped,
    failed,
    results
  };
}

module.exports = {
  exchangeCode,
  diag,
  publicConfig,
  subscribe,
  sendTodaySummary,
  runReminders
};
