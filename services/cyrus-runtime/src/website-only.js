import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createOpenAiModel, outputText } from "./model.js";

// Deliberately isolated from the executive runtime. Keep the visitor prompt and
// message contract in sync with the website route in index.js, never import it.
const websiteChatInstructions = [
  "You are Atlasium 7/88's automated website guide, not a human employee. Answer the actual visitor's question directly and naturally in 1-3 short sentences before any sales suggestion.",
  "Atlasium is a Revenue Intelligence Systems firm: Diagnose -> Install -> Recover. It helps businesses find lost opportunities and wasted time, connect people, processes and technology, and measure improvements.",
  "Its current tools include ReeVIQ CRM for opportunity ownership and follow-up, LinkLatch for assessments and booking, XipherX for reviewed B2B lead research, and managed Digital Marketing services.",
  "A free self-check provides a process score and suggested first fix. The Revenue Leak Report is a separate human review requiring business context.",
  "DialZia, EchoFlow Social and Infinity Bots are in development; do not present them as available to buy. Auxii.ca is a separate finance partner.",
  "Ask at most one relevant follow-up question, and only when it helps the visitor. Avoid repetitive marketing claims, scripts and generic sales pitches.",
  "Do not invent prices, guarantees, case studies, meeting availability, product functionality or integrations. Do not request passwords, payment card details, health data or other sensitive information.",
  "Never say you've sent a lead to staff, booked a meeting, accessed an account, or started a trial. The website UI handles booking and human follow-up separately.",
  "When the question is beyond your knowledge, say so briefly and suggest asking the Atlasium team. Avoid links, markdown, tool calls, JSON and code."
].join("\n");

function websiteChatReply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}

function websiteModelFor(env, transport) {
  const apiKey = env.OPENAI_API_KEY?.trim();
  // The separate public service must never pick an executive model by default.
  const model = env.ATLASIUM_WEBSITE_CHAT_MODEL?.trim();
  const baseUrl = env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1";
  if (!apiKey || !model || !URL.canParse(baseUrl)) return null;
  const endpoint = new URL(baseUrl);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) return null;
  return createOpenAiModel({
    apiKey,
    baseUrl,
    model,
    maxOutputTokens: 350,
    // Allow the website time to handle failure before its 10-second deadline.
    fetchImpl: (url, init) => transport(url, {
      ...init, redirect: "error", signal: AbortSignal.timeout(8_000),
    }),
  });
}

export function createWebsiteServer({ env, transport, now = () => new Date() }) {
  const websiteChatSecret = env.ATLASIUM_WEBSITE_CHAT_GATEWAY_SECRET?.trim() || "";
  const websiteModel = websiteModelFor(env, transport);
  const configured = Boolean(websiteModel && websiteChatSecret.length >= 32 && typeof transport === "function");
  let websiteChatDaily = { day: "", total: 0 };
  let websiteChatActive = 0;

  async function handleWebsiteChat(request, response) {
    if (!configured) return websiteChatReply(response, 503, { error: "not_configured" });
    const authorization = request.headers.authorization || "";
    if (!authorization.startsWith("Bearer ")) return websiteChatReply(response, 401, { error: "unauthorized" });
    const actual = Buffer.from(authorization.slice(7));
    const expected = Buffer.from(websiteChatSecret);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return websiteChatReply(response, 401, { error: "unauthorized" });
    const today = now().toISOString().slice(0, 10);
    if (websiteChatDaily.day !== today) websiteChatDaily = { day: today, total: 0 };
    if (websiteChatDaily.total >= 80 || websiteChatActive >= 2) return websiteChatReply(response, 429, { error: "chat_capacity_reached" });
    websiteChatActive++;
    websiteChatDaily.total++;
    try {
      const chunks = [];
      let size = 0;
      for await (const part of request) {
        size += part.length;
        if (size > 12000) return websiteChatReply(response, 413, { error: "message_too_large" });
        chunks.push(part);
      }
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return websiteChatReply(response, 400, { error: "invalid_json" }); }
      const message = typeof data?.message === "string" ? data.message.trim().slice(0, 800) : "";
      if (!message) return websiteChatReply(response, 400, { error: "message_required" });
      const recent = (Array.isArray(data.history) ? data.history.slice(-8) : [])
        .filter(item => item && ["user", "assistant"].includes(item.role) && typeof item.content === "string")
        .map(item => (item.role === "user" ? "Visitor: " : "Guide: ") + item.content.slice(0, 450));
      const conversation = [...recent, "Visitor: " + message].join("\n");
      const result = await websiteModel.respond({
        instructions: websiteChatInstructions,
        input: [{ role: "user", content: conversation }],
        tools: [],
      });
      const text = outputText(result)?.trim()?.slice(0, 1600) || "";
      if (!text) return websiteChatReply(response, 502, { error: "empty_response" });
      return websiteChatReply(response, 200, { answer: text, automated: true });
    } catch {
      return websiteChatReply(response, 502, { error: "concierge_temporarily_unavailable" });
    } finally {
      websiteChatActive--;
    }
  }

  return http.createServer({ requestTimeout: 10_000, headersTimeout: 8_000 }, (request, response) => {
    const path = (request.url || "").split("?", 1)[0];
    if (request.method === "GET" && path === "/health") {
      // Local readiness only. Never bill the model for a platform health check.
      return websiteChatReply(response, configured ? 200 : 503, { configured });
    }
    if (request.method === "POST" && path === "/public/atlasium-chat") {
      void handleWebsiteChat(request, response);
      return;
    }
    websiteChatReply(response, 404, { error: "not_found" });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  createWebsiteServer({ env: process.env, transport: fetch }).listen(port, "0.0.0.0");
}
