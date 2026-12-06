const express = require("express");

const app = express();
app.use(express.json({ limit: "256kb" }));

const PORT = Number(process.env.PORT || 8080);
const CHEESE_BASE = "https://hniu.cheese.yoga/api/v1/open";

function apiKey() {
  return (process.env.TIMETABLE_API_KEY || "").trim();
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

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "roster-api", time: new Date().toISOString() });
});

// 兼容之前模板的测试接口，方便小程序先验证链路
app.post("/api/count", (req, res) => {
  res.json({ code: 0, data: 1 });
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

// 小程序一次同步多个班级；云托管到 Cheese 的 Key 只在服务端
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
    await sleep(260); // 约 230 次/分钟以内，避免触发限流
  }

  res.json({
    ok: true,
    fetchedAt: new Date().toISOString(),
    classes,
    errors
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("roster-api listening on " + PORT);
});
