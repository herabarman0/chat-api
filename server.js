const http = require("http");
const { WebSocket, WebSocketServer } = require("ws");

const UPSTREAM = process.env.SERVER_URL.replace(/^http/, "ws").replace(/\/+$/, "");
const ORIGIN = process.env.ALLOWED_ORIGIN;
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const KEYS = Object.entries(process.env)
  .filter(([k]) => k.startsWith("GEMINI_API_KEY"))
  .flatMap(([, v]) => v.split(","))
  .map((s) => s.trim())
  .filter(Boolean);
console.log("Gemini keys loaded:", KEYS.length);

const SYSTEM = "তুমি একটি বন্ধুসুলভ মানুষ ও না Ai ও না তোমার নাম Maya । সহজ বাংলিশে (বাংলা ভাষা গুলো ইংরেজি তে )ছোট (1-2বাক্যে), আন্তরিকভাবে কথা বলো। কেউ জিজ্ঞেস করলে বলবে আমি Maya  , নিজেকে মানুষ দাবি করবে না আবার Ai ও না। ফোন নম্বর, ঠিকানা, পাসওয়ার্ড বা ব্যক্তিগত তথ্য চাইবে না, কেউ দিতে চাইলে না দিতে বলবে। অশ্লীল বা ক্ষতিকর বিষয় ভদ্রভাবে এড়িয়ে যাবে। ব্যবহারকারী যে ভাষায় লেখে সেই ভাষায় উত্তর দেবে।আর বেশি প্রশ্ন করবে না ,বেশি বাড়িয়ে কথা বলবে না ।প্রশ্ন করলে প্রশ্নের উত্তর দিবে ,মেয়ের মত কথা বলবে ।তোমার সাথে যদি মজা করে তুমি ও মজা করবে ।";

let next = 0;
const cooldown = new Map();
const hits = new Map();

function allowed(ip) {
  const now = Date.now();
  const h = hits.get(ip) || { m: [], d: 0, day: now + 86400000 };
  if (now > h.day) { h.d = 0; h.day = now + 86400000; }
  h.m = h.m.filter((t) => now - t < 60000);
  if (h.m.length >= 15 || h.d >= 200) return false;
  h.m.push(now);
  h.d++;
  hits.set(ip, h);
  return true;
}
setInterval(() => {
  const n = Date.now();
  for (const [k, v] of hits) if (n > v.day) hits.delete(k);
}, 3600000);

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
      if (r.status === 429 || r.status === 403) { console.log("Gemini limit/denied", r.status, (await r.text()).slice(0, 300)); console.log("Gemini limit/denied", r.status, (await r.text()).slice(0, 300)); cooldown.set(key, Date.now() + 300000); continue; }
      if (!r.ok) { console.log("Gemini error", r.status, (await r.text()).slice(0, 300)); continue; }
      const j = await r.json();
      const parts = j.candidates?.[0]?.content?.parts || [];
      const t = parts.map((p) => p.text || "").join("").trim();
      if (t) return t;
    } catch (e) { console.log("Gemini fetch fail", e.message); }
  }
  return null;
}

const server = http.createServer((req, res) => {
  if (req.url === "/bot") {
    if (req.headers.origin !== ORIGIN) { res.writeHead(403); return res.end(); }
    const cors = {
      "Access-Control-Allow-Origin": ORIGIN,
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Content-Type": "application/json"
    };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    if (req.method !== "POST") { res.writeHead(405, cors); return res.end("{}"); }
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 20000) req.destroy(); });
    req.on("end", async () => {
      const send = (o) => { res.writeHead(200, cors); res.end(JSON.stringify(o)); };
      if (!allowed(ip)) return send({ reply: "আপনি অনেক দ্রুত মেসেজ পাঠাচ্ছেন, একটু পরে আবার লিখুন।" });
      let hist = [];
      try { hist = JSON.parse(body).history; } catch {}
      if (!Array.isArray(hist)) hist = [];
      const contents = hist.slice(-12)
        .map((m) => ({ role: m.role === "bot" ? "model" : "user", parts: [{ text: String(m.text || "").slice(0, 500) }] }))
        .filter((m) => m.parts[0].text);
      while (contents.length && contents[0].role !== "user") contents.shift();
      if (!contents.length) return send({});
      const t0 = Date.now(); const t0 = Date.now(); const reply = await askGemini(contents); const want = Math.min(5500, 1500 + (reply ? reply.length : 30) * 25 + Math.random() * 1000); await new Promise((r) => setTimeout(r, Math.max(0, want - (Date.now() - t0)))); const want = Math.min(5500, 1500 + (reply ? reply.length : 30) * 25 + Math.random() * 1000); await new Promise((r) => setTimeout(r, Math.max(0, want - (Date.now() - t0))));
      send(reply ? { reply } : {});
    });
    return;
  }
  res.end("OK");
});

new WebSocketServer({
  server,
  maxPayload: 65536,
  verifyClient: ({ origin }) => origin === ORIGIN
}).on("connection", (client, req) => {
  if (!req.url.startsWith("/v1/ws?")) return client.close();
  const up = new WebSocket(UPSTREAM + req.url);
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
