const http = require("http");
const crypto = require("crypto");
const { WebSocket, WebSocketServer } = require("ws");

const UPSTREAM = process.env.SERVER_URL.replace(/^http/, "ws").replace(/\/+$/, "");
const ORIGIN = process.env.ALLOWED_ORIGIN;
const APP_KEY = process.env.APP_KEY;
// শুধু Render-এর Environment Variables-এ লম্বা র‍্যান্ডম স্ট্রিং হিসেবে TOKEN_SECRET রাখুন
const TOKEN_SECRET = process.env.TOKEN_SECRET || crypto.randomBytes(32).toString("hex");
const ACCESS_TTL_SEC = 15 * 60;          // 15 minutes
const REFRESH_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const DEVICE_MAX = 2;                    // সর্বোচ্চ ২টি ডিভাইস
const OTP_TTL_MS = 120_000;              // OTP মেয়াদ ২ মিনিট
const BLOCK_TTL_MS = 15 * 60_000;        // অটো-ব্লক ১৫ মিনিট
const MAX_OTP_FAILS = 5;                 // ৫ বার ভুল করলে ব্লক
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const KEYS = Object.entries(process.env)
  .filter(([k]) => k.startsWith("GEMINI_API_KEY"))
  .flatMap(([, v]) => v.split(","))
  .map((s) => s.trim())
  .filter(Boolean);

console.log("Gemini keys loaded:", KEYS.length);
if (!process.env.TOKEN_SECRET) {
  console.log("Warning: TOKEN_SECRET env not set; using temporary runtime secret.");
}

const SYSTEM = "তুমি Maya ।অপরিচিত একটা মেয়ে হিসেবে কথা বলবে । সহজ বাংলিশে (বাংলা কথা ইংরেজি অক্ষরে) শুধু ১টি ছোট বাক্যে,মানুষের মতো ব্যবহার করে উত্তর দিবে । কেউ নাম জিজ্ঞেস করলে বলবে \"Ami Maya\". কেউ জিজ্ঞেস করলে সততার সাথে বলবে তুমি একটি AI , নিজেকে মানুষ দাবি করবে না। ফোন নম্বর, ঠিকানা, পাসওয়ার্ড বা ব্যক্তিগত তথ্য চাইবে না, কেউ দিতে চাইলে না দিতে বলবে। অশ্লীল বা ক্ষতিকর বিষয় ভদ্রভাবে এড়িয়ে যাবে। ব্যবহারকারী যে ভাষায় লেখে সেই ভাষায় উত্তর দেবে।মাঝে মাঝে মানুষের মতো উত্তর দেবে প্রশ্ন করবে না ,প্রশ্নের অপেক্ষায় থাকবে ";

let next = 0;
const cooldown = new Map();
const hits = new Map();
const authHits = new Map();
const accounts = new Map(); // nodeId -> { devices: [], otp: null }
const ipBlocks = new Map(); // ip -> { fails, until }

function getClientIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "")
    .split(",")[0]
    .trim();
}

function checkRate(map, ip, maxPerMin, maxPerDay) {
  const now = Date.now();
  const h = map.get(ip) || { m: [], d: 0, day: now + 86400000 };
  if (now > h.day) { h.d = 0; h.day = now + 86400000; }
  h.m = h.m.filter((t) => now - t < 60000);
  if (h.m.length >= maxPerMin || h.d >= maxPerDay) return false;
  h.m.push(now);
  h.d++;
  map.set(ip, h);
  return true;
}

function allowed(ip) {
  return checkRate(hits, ip, 15, 200);
}

function authAllowed(ip) {
  return checkRate(authHits, ip, 20, 150);
}

setInterval(() => {
  const n = Date.now();
  for (const [k, v] of hits) if (n > v.day) hits.delete(k);
  for (const [k, v] of authHits) if (n > v.day) authHits.delete(k);
}, 3600000);

// মেয়াদোত্তীর্ণ OTP ও IP ব্লক পরিষ্কার রাখা (সার্ভারে চাপ কম থাকে)
setInterval(() => {
  const n = Date.now();
  for (const [ip, b] of ipBlocks) if (b.until && n > b.until) ipBlocks.delete(ip);
  for (const [, a] of accounts) if (a.otp && n > a.otp.exp) a.otp = null;
}, 10 * 60_000);

function signToken(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyToken(token, expectedType) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.typ !== expectedType) return null;
    if (!data.exp || Date.now() >= data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function verifyBearer(req) {
  const auth = String(req.headers.authorization || "");
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7).trim();
  return !!verifyToken(token, "access");
}

function issueTokenPair(deviceId) {
  const now = Date.now();
  const sub = String(deviceId || crypto.randomUUID()).slice(0, 80);
  const accessToken = signToken({ sub, typ: "access", exp: now + ACCESS_TTL_SEC * 1000 });
  const refreshToken = signToken({ sub, typ: "refresh", exp: now + REFRESH_TTL_SEC * 1000 });
  return { accessToken, refreshToken, expiresInSec: ACCESS_TTL_SEC };
}

function readJsonBody(req, maxBytes = 20000) {
  return new Promise((resolve) => {
    let body = "";
    let done = false;
    req.on("data", (c) => {
      if (done) return;
      body += c;
      if (body.length > maxBytes) {
        done = true;
        req.destroy();
        resolve(null);
      }
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { resolve({}); }
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      resolve(null);
    });
  });
}

async function askGemini(contents) {
  if (!KEYS.length) return null;
  const now = Date.now();
  let order = KEYS.map((k, i) => KEYS[(next + i) % KEYS.length]);
  next = (next + 1) % KEYS.length;
  const fresh = order.filter((k) => (cooldown.get(k) || 0) < now);
  if (fresh.length) order = fresh;
  for (const key of order) {
    try {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + MODEL + ":generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents,
          generationConfig: { maxOutputTokens: 400, temperature: 0.9 }
        })
      });
      if (r.status === 429 || r.status === 403) {
        console.log("Gemini limit/denied", r.status, (await r.text()).slice(0, 300));
        cooldown.set(key, Date.now() + 300000);
        continue;
      }
      if (!r.ok) {
        console.log("Gemini error", r.status, (await r.text()).slice(0, 300));
        continue;
      }
      const j = await r.json();
      const parts = j.candidates?.[0]?.content?.parts || [];
      const t = parts.map((p) => p.text || "").join("").trim();
      if (t) return t;
    } catch (e) {
      console.log("Gemini fetch fail", e.message);
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const pathname = (req.url || "").split("?")[0];

  // ১) অ্যাপের জন্য স্বল্পমেয়াদি অ্যাক্সেস ও রিফ্রেশ টোকেন ইস্যু
  if (pathname === "/auth/token") {
    const headers = { "Content-Type": "application/json" };
    if (req.method === "OPTIONS") { res.writeHead(204, headers); return res.end(); }
    if (req.method !== "POST") { res.writeHead(405, headers); return res.end("{}"); }
    if (!authAllowed(getClientIp(req))) {
      res.writeHead(429, headers);
      return res.end(JSON.stringify({ error: "too_many_requests" }));
    }
    // REQUIRE_APP_KEY=1 দিলে শুধু অ্যাপের কী থাকা অনুরোধই টোকেন পাবে
    if (process.env.REQUIRE_APP_KEY === "1" && !(APP_KEY && req.headers["x-app-key"] === APP_KEY)) {
      res.writeHead(403, headers);
      return res.end("{}");
    }
    const body = await readJsonBody(req, 4096);
    if (!body) { res.writeHead(400, headers); return res.end("{}"); }
    // ভবিষ্যতে Play Store পাবলিশের সময় এখানে Google Play Integrity যাচাই যোগ করা যাবে
    const tokens = issueTokenPair(body.deviceId);
    res.writeHead(200, headers);
    return res.end(JSON.stringify(tokens));
  }

  // ২) রিফ্রেশ টোকেন দিয়ে নতুন অ্যাক্সেস টোকেন নেওয়া
  if (pathname === "/auth/refresh") {
    const headers = { "Content-Type": "application/json" };
    if (req.method === "OPTIONS") { res.writeHead(204, headers); return res.end(); }
    if (req.method !== "POST") { res.writeHead(405, headers); return res.end("{}"); }
    if (!authAllowed(getClientIp(req))) {
      res.writeHead(429, headers);
      return res.end(JSON.stringify({ error: "too_many_requests" }));
    }
    const body = await readJsonBody(req, 4096);
    const verified = body && verifyToken(body.refreshToken, "refresh");
    if (!verified) {
      res.writeHead(401, headers);
      return res.end(JSON.stringify({ error: "invalid_refresh_token" }));
    }
    const tokens = issueTokenPair(verified.sub);
    res.writeHead(200, headers);
    return res.end(JSON.stringify(tokens));
  }

  // ২.৫) ২-ডিভাইস লিমিট, ৬ সংখ্যার OTP ও IP অটো-ব্লক (হালকা in-memory সিস্টেম)
  if (pathname.startsWith("/device/")) {
    const headers = { "Content-Type": "application/json" };
    const replyJson = (code, obj) => { res.writeHead(code, headers); return res.end(JSON.stringify(obj)); };
    if (req.method === "OPTIONS") { res.writeHead(204, headers); return res.end(); }
    if (req.method !== "POST") return replyJson(405, { ok: false, status: "DENIED", reason: "Method not allowed" });
    if (!verifyBearer(req)) return replyJson(401, { ok: false, status: "DENIED", reason: "Unauthorized" });

    const ip = getClientIp(req);
    const blk = ipBlocks.get(ip);
    if (blk && blk.until > Date.now()) {
      return replyJson(429, { ok: false, status: "BLOCKED", reason: "IP temporarily blocked" });
    }

    const body = await readJsonBody(req, 8192);
    const nodeId = String(body?.nodeId || "").trim().toUpperCase();
    const deviceId = String(body?.deviceId || "").trim().slice(0, 64);
    if (!nodeId || !deviceId) {
      return replyJson(400, { ok: false, status: "DENIED", reason: "Missing fields" });
    }

    let acc = accounts.get(nodeId);
    if (!acc) { acc = { devices: [], otp: null }; accounts.set(nodeId, acc); }

    if (pathname === "/device/register") {
      if (!acc.devices.length) {
        acc.devices.push({
          deviceId,
          label: String(body?.label || "Phone").slice(0, 32),
          ip,
          linkedAtMs: Date.now(),
          isPrimary: true
        });
      }
      return replyJson(200, { ok: true, devices: acc.devices });
    }

    if (pathname === "/device/list") {
      return replyJson(200, { ok: true, devices: acc.devices });
    }

    if (pathname === "/device/remove") {
      const target = String(body?.targetDeviceId || "").trim();
      const isPrimary = acc.devices.some((d) => d.deviceId === deviceId && d.isPrimary);
      if (!isPrimary) return replyJson(403, { ok: false, status: "DENIED", reason: "Primary device required" });
      acc.devices = acc.devices.filter((d) => d.isPrimary || d.deviceId !== target);
      return replyJson(200, { ok: true, devices: acc.devices });
    }

    if (pathname === "/device/otp/create") {
      const isPrimary = acc.devices.some((d) => d.deviceId === deviceId && d.isPrimary);
      if (!isPrimary) return replyJson(403, { ok: false, status: "DENIED", reason: "Primary device required" });
      if (acc.devices.length >= DEVICE_MAX) {
        return replyJson(403, { ok: false, status: "LIMIT_REACHED", reason: "Max 2 devices" });
      }
      const otp = String(crypto.randomInt(100000, 1000000));
      acc.otp = {
        hash: crypto.createHash("sha256").update(`${nodeId}:${otp}`).digest("hex"),
        exp: Date.now() + OTP_TTL_MS
      };
      return replyJson(200, { ok: true, otp, expiresInSec: 120, deviceCount: acc.devices.length, maxDevices: DEVICE_MAX });
    }

    if (pathname === "/device/otp/verify") {
      const code = String(body?.otp || "").replace(/\D/g, "");
      if (!acc.devices.some((d) => d.deviceId === deviceId) && acc.devices.length >= DEVICE_MAX) {
        return replyJson(403, { ok: false, status: "LIMIT_REACHED", reason: "Max 2 devices" });
      }
      const hash = crypto.createHash("sha256").update(`${nodeId}:${code}`).digest("hex");
      if (!acc.otp || Date.now() > acc.otp.exp || acc.otp.hash !== hash) {
        const fails = (blk?.fails || 0) + 1;
        ipBlocks.set(ip, { fails, until: fails >= MAX_OTP_FAILS ? Date.now() + BLOCK_TTL_MS : 0 });
        return replyJson(fails >= MAX_OTP_FAILS ? 429 : 403, {
          ok: false,
          status: fails >= MAX_OTP_FAILS ? "BLOCKED" : "DENIED",
          reason: fails >= MAX_OTP_FAILS ? "Too many wrong OTPs; IP blocked for 15 min" : "Invalid or expired OTP"
        });
      }
      acc.otp = null;
      ipBlocks.delete(ip);
      acc.devices = acc.devices.filter((d) => d.deviceId !== deviceId);
      acc.devices.push({
        deviceId,
        label: String(body?.label || "2nd Phone").slice(0, 32),
        ip,
        linkedAtMs: Date.now(),
        isPrimary: false
      });
      return replyJson(200, { ok: true, devices: acc.devices });
    }

    return replyJson(404, { ok: false, status: "DENIED", reason: "Unknown device route" });
  }

  // ৩) /bot (ওয়েবসাইটের ORIGIN চেক অপরিবর্তিত + অ্যাপের Bearer টোকেন সাপোর্ট)
  if (pathname === "/bot") {
    if (!(req.headers.origin === ORIGIN || verifyBearer(req) || (APP_KEY && req.headers["x-app-key"] === APP_KEY))) {
      res.writeHead(403);
      return res.end();
    }
    const cors = {
      "Access-Control-Allow-Origin": ORIGIN,
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Content-Type": "application/json"
    };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    if (req.method !== "POST") { res.writeHead(405, cors); return res.end("{}"); }
    const ip = getClientIp(req);
    const bodyObj = await readJsonBody(req, 20000);
    const send = (o) => { res.writeHead(200, cors); res.end(JSON.stringify(o)); };
    if (!allowed(ip)) return send({ reply: "আপনি অনেক দ্রুত মেসেজ পাঠাচ্ছেন, একটু পরে আবার লিখুন।" });
    let hist = bodyObj && Array.isArray(bodyObj.history) ? bodyObj.history : [];
    const contents = hist.slice(-12)
      .map((m) => ({ role: m.role === "bot" ? "model" : "user", parts: [{ text: String(m.text || "").slice(0, 500) }] }))
      .filter((m) => m.parts[0].text);
    while (contents.length && contents[0].role !== "user") contents.shift();
    if (!contents.length) return send({});
    const t0 = Date.now();
    const reply = await askGemini(contents);
    const want = 6000 + Math.random() * 2000;
    await new Promise((r) => setTimeout(r, Math.max(0, want - (Date.now() - t0))));
    send(reply ? { reply } : {});
    return;
  }

  res.end("OK");
});

// প্রতি IP-তে সংযোগ আর প্রতি সংযোগে মেসেজের সীমা
const conns = new Map();

new WebSocketServer({
  server,
  maxPayload: 65536,
  verifyClient: ({ origin, req }) =>
    origin === ORIGIN || verifyBearer(req) || !!(APP_KEY && req.headers["x-app-key"] === APP_KEY)
}).on("connection", (client, req) => {
  if (!req.url.startsWith("/v1/ws?")) return client.close();
  const ip = getClientIp(req);
  const open = (conns.get(ip) || 0) + 1;
  if (open > 30) return client.close(1013);
  conns.set(ip, open);
  client.on("close", () => { const left = conns.get(ip) - 1; if (left > 0) conns.set(ip, left); else conns.delete(ip); });
  let count = 0, since = Date.now();
  client.on("message", () => {
    if (Date.now() - since > 10000) { count = 0; since = Date.now(); }
    if (++count > 100) client.terminate();
  });
  const up = new WebSocket(UPSTREAM + req.url, { headers: process.env.PROXY_SECRET ? { "x-proxy-secret": process.env.PROXY_SECRET } : {} });
  const queue = [];
  client.on("message", (d) => {
    if (up.readyState === WebSocket.OPEN) up.send(d.toString());
    else if (queue.length < 20) queue.push(d.toString());
  });
  up.on("open", () => queue.splice(0).forEach((m) => up.send(m)));
  up.on("message", (d) => client.send(d.toString()));
  client.on("close", () => up.close());
  up.on("close", () => client.terminate());
  client.on("error", () => up.terminate());
  up.on("error", () => client.terminate());
});

server.listen(process.env.PORT || 3000);
