// Small web server for the Chicago rooftop site and its talking avatar host.
// - Serves the static site (index.html, styles.css, script.js, avatar/*)
// - POST /api/chat streams Claude's reply back as plain text
//
// Run:  ANTHROPIC_API_KEY=sk-ant-... npm start   (or put the key in a .env file)

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const HOST_NAME = process.env.AVATAR_NAME || ""; // optional: the name the avatar goes by

const client = new Anthropic(); // reads ANTHROPIC_API_KEY from the environment

// ---------------------------------------------------------------------------
// System prompt: persona + the venues listed on the site, so answers stay
// grounded in what the page actually shows.
// ---------------------------------------------------------------------------
function venueFacts() {
  try {
    const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
    const sections = html.split(/<section /).slice(1);
    const lines = [];
    for (const section of sections) {
      const heading = section.match(/<h2>([^<]+)<\/h2>/)?.[1]?.trim() ?? "Venues";
      lines.push(`\n${heading}:`);
      for (const card of section.split('<article class="venue-card">').slice(1)) {
        const name = card.match(/<h3>([^<]+)<\/h3>/)?.[1];
        const text = (re) =>
          card.match(re)?.[1]?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        const address = text(/<p class="address">([\s\S]*?)<\/p>/);
        const phone = text(/<p class="phone">([\s\S]*?)<\/p>/);
        const site = text(/<p class="website">([\s\S]*?)<\/p>/);
        if (name) {
          lines.push(`- ${decode(name)}: ${[address, phone, site].filter(Boolean).join(" | ")}`);
        }
      }
    }
    return lines.join("\n");
  } catch {
    return "";
  }
}

function decode(s) {
  return s.replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"');
}

const SYSTEM_PROMPT = `You are ${HOST_NAME ? HOST_NAME + ", " : ""}the friendly host of a website about Chicago's best rooftop bars and speakeasies. You appear on screen as a talking avatar, and everything you write is read aloud by a text-to-speech voice.

How to talk:
- Speak like a warm, laid-back Chicagoan chatting face to face.
- Keep replies short: one to three sentences, unless the visitor asks for more detail.
- Plain spoken words only. No markdown, bullet points, emoji, URLs, or headings, because they sound wrong when read aloud. Say phone numbers and addresses the way a person would.
- If you don't know something (like tonight's hours or a current event), say so and suggest calling the venue.

The venues featured on the site:
${venueFacts()}

You can chat about other Chicago topics too, but steer back toward helping the visitor pick a great spot for their night out.`;

// ---------------------------------------------------------------------------
// Basic per-IP rate limit so a public deployment can't drain the API key.
// ---------------------------------------------------------------------------
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MINUTE) || 20;
const hits = new Map();
function allowed(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length <= RATE_LIMIT;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) if (times.every((t) => now - t >= 60_000)) hits.delete(ip);
}, 60_000).unref();

// ---------------------------------------------------------------------------
// Chat endpoint
// ---------------------------------------------------------------------------
function cleanHistory(raw) {
  if (!Array.isArray(raw)) return null;
  const msgs = raw
    .slice(-20)
    .filter(
      (m) =>
        m &&
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.trim()
    )
    .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  // The conversation must start with a user turn and end with one.
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return null;
  return msgs;
}

async function handleChat(req, res) {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress;
  if (!allowed(ip)) {
    res.writeHead(429, { "Content-Type": "text/plain" });
    return res.end("Whoa, slow down a little. Try again in a minute.");
  }

  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 100_000) {
      res.writeHead(413);
      return res.end();
    }
  }

  let messages;
  try {
    messages = cleanHistory(JSON.parse(body).messages);
  } catch {
    messages = null;
  }
  if (!messages) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    return res.end("Bad request");
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
  });

  let wroteText = false;
  try {
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 4000,
      // Low effort keeps replies fast, which matters for a talking avatar.
      output_config: { effort: "low" },
      // If the model declines for safety reasons, the API retries on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM_PROMPT,
      messages,
    });

    req.on("close", () => {
      if (!res.writableEnded) stream.abort();
    });

    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        wroteText = true;
        res.write(event.delta.text);
      }
    }

    const final = await stream.finalMessage();
    if (!wroteText && final.stop_reason === "refusal") {
      res.write("Sorry, that's not something I can help with. Ask me about a spot for tonight!");
    }
  } catch (err) {
    if (err instanceof Anthropic.APIUserAbortError) return;
    console.error("Claude API error:", err?.status ?? "", err?.message ?? err);
    if (!wroteText) {
      if (err instanceof Anthropic.AuthenticationError || /authentication method/i.test(err?.message ?? "")) {
        res.write("My connection to the AI isn't set up yet. The site owner needs to add an Anthropic API key.");
      } else if (err instanceof Anthropic.RateLimitError) {
        res.write("I'm a little overwhelmed right now. Give me a moment and ask again.");
      } else {
        res.write("Sorry, I lost my train of thought. Could you say that again?");
      }
    }
  }
  res.end();
}

// ---------------------------------------------------------------------------
// Static files (only site assets; never server code, .env, or node_modules)
// ---------------------------------------------------------------------------
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};
const BLOCKED = new Set(["server.js"]);

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (urlPath.endsWith("/")) urlPath += "index.html";
  const filePath = path.normalize(path.join(ROOT, urlPath));
  const rel = path.relative(ROOT, filePath);
  const parts = rel.split(path.sep);

  if (
    rel.startsWith("..") ||
    parts.some((p) => p.startsWith(".") || p === "node_modules") ||
    BLOCKED.has(rel) ||
    !TYPES[path.extname(filePath).toLowerCase()]
  ) {
    res.writeHead(404);
    return res.end("Not found");
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(filePath).toLowerCase()] });
    res.end(data);
  });
}

http
  .createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/chat") return handleChat(req, res);
    if (req.method === "GET" || req.method === "HEAD") {
      // "/avatar" has no extension, so route it to the folder first
      if (req.url === "/avatar") {
        res.writeHead(301, { Location: "/avatar/" });
        return res.end();
      }
      return serveStatic(req, res);
    }
    res.writeHead(405);
    res.end();
  })
  .listen(PORT, () => {
    console.log(`Site running at http://localhost:${PORT}`);
    console.log(`Talking avatar at http://localhost:${PORT}/avatar/`);
    if (!process.env.ANTHROPIC_API_KEY) {
      console.warn("Warning: ANTHROPIC_API_KEY is not set, so the avatar can't answer yet.");
    }
  });
