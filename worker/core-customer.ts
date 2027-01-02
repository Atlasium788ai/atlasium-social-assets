// Private pilot. Only the separate customer database is reachable here.
// Nothing in this module calls the shared EchoFlow publishing services.
export type CoreCustomerEnv = {
  ATLASIUM_ECHOFLOW_PRIVATE_CONNECT?: string;
  ATLASIUM_ECHOFLOW_PUBLIC_URL?: string;
  ATLASIUM_CORE_FRONTEND_URL?: string;
  ATLASIUM_CORE_API_URL?: string;
  ATLASIUM_ECHOFLOW_EXCHANGE_SECRET?: string;
  CORE_ECHO_DB?: D1Database;
};

type Launch = { subject: string; workspaceId: string; accountId: string; destination: "home" };
type Post = { name: string; caption: string; revision: number };
const pending = "__Host-echo-core-start";
const session = "__Host-echo-core-drafts";
const workspace = "/atlasium/workspace";
const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const opaque = /^[A-Za-z0-9_-]{43}$/;
const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};
const closed = (status = 403) => new Response("This private workspace is unavailable. Return to Core to check access.", {status, headers});
function validLaunch(item: Partial<Launch> | null): item is Launch {
  return item?.destination === "home" && typeof item.subject === "string" && id.test(item.subject) &&
    typeof item.workspaceId === "string" && id.test(item.workspaceId) &&
    typeof item.accountId === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(item.accountId);
}
function origin(raw?: string): string {
  const url = new URL(raw || "");
  if (url.protocol !== "https:" || (raw !== url.origin && raw !== url.origin + "/")) throw Error("Origin required");
  return url.origin;
}
function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
}
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
async function hash(value: string) {
  return encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}
function cookie(request: Request, key: string) {
  const values = (request.headers.get("cookie") || "").split(";").map(x=>x.trim()).filter(x=>x.startsWith(key+"="));
  return values.length === 1 ? values[0].slice(key.length+1) : "";
}
function setCookie(h: Headers,key: string,value: string,ttl: number) {
  // The transient verifier must survive the top-level form POST from the Core origin.
  h.append("Set-Cookie", key+"="+value+"; Path=/; HttpOnly; Secure; SameSite="+(key===pending?"None":"Lax")+"; Max-Age="+ttl);
}
function redirect(path: string, status = 303) {
  return new Response(null, {status, headers: {...headers, Location: path}});
}
async function fields(request: Request, expectedOrigin: string, names: string[], limit = 512) {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (request.method !== "POST" || request.headers.get("origin") !== expectedOrigin ||
      type !== "application/x-www-form-urlencoded" || Number(request.headers.get("content-length")) > limit) return null;
  const text = await request.text();
  if (text.length > limit) return null;
  const form = new URLSearchParams(text);
  if (Array.from(form).length !== names.length || !names.every(name=>form.getAll(name).length===1)) return null;
  return Object.fromEntries(form);
}
async function exchange(api: string, secret: string, code: string, verifier: string, state: string) {
  const reply = await fetch(api+"/v1/core/connect/echoflow/exchange", {
    method:"POST", headers:{"Content-Type":"application/json",Authorization:"Bearer "+secret},
    body:JSON.stringify({code,verifier,state}), cache:"no-store",redirect:"error",signal:AbortSignal.timeout(6000)
  });
  if (reply.status!==200 || !reply.headers.get("content-type")?.startsWith("application/json")) return null;
  const launch = await reply.json() as Partial<Launch> | null;
  return validLaunch(launch) ? launch : null;
}

const access = ` FROM core_echo_sessions s JOIN core_echo_current_seats g ON g.id=s.grant_id
  LEFT JOIN core_echo_personal_drafts d ON d.grant_id=g.id
  WHERE s.id_hash=? AND s.expires_ms>? AND g.expires_ms>? `;

export async function coreCustomerPortal(request: Request, env: CoreCustomerEnv): Promise<Response> {
  try {
    if (env.ATLASIUM_ECHOFLOW_PRIVATE_CONNECT !== "true") return closed(404);
    const db = env.CORE_ECHO_DB, secret = env.ATLASIUM_ECHOFLOW_EXCHANGE_SECRET;
    if (!db || !secret || !/^[A-Za-z0-9_-]{48,256}$/.test(secret)) return closed(503);
    const url = new URL(request.url), here = origin(env.ATLASIUM_ECHOFLOW_PUBLIC_URL);
    const core = origin(env.ATLASIUM_CORE_FRONTEND_URL), api = origin(env.ATLASIUM_CORE_API_URL);
    if (here === core || here === api || url.origin !== here || url.hash) return closed();
    const now = Date.now();
    if (url.pathname === "/auth/atlasium/start" && request.method==="GET") {
      if (url.search && url.search !== "?destination=home") return closed(400);
      const verifier = random(), state = random();
      const target = new URL("/core/connect", core);
      target.search = new URLSearchParams({product:"echoflow",state,challenge:await hash(verifier),destination:"home"}).toString();
      const res = redirect(target.href,302);
      setCookie(res.headers,pending,state+"."+verifier,180);
      setCookie(res.headers,session,"",0);
      return res;
    }
    if (url.search) return closed(400);
    if (url.pathname === "/auth/atlasium/finish") {
      const input = await fields(request,core,["code","state"]);
      const [state,verifier,...extra] = cookie(request,pending).split(".");
      if (!input || !opaque.test(input.code) || !opaque.test(state) || !opaque.test(verifier) ||
          input.state !== state || extra.length) return closed();
      const mapping = await exchange(api, secret, input.code,verifier,state);
      if (!mapping) return closed();
      const handle = random();
      const result = await db.prepare(`INSERT INTO core_echo_sessions (id_hash,grant_id,expires_ms)
        SELECT ?,id,min(expires_ms,?) FROM core_echo_current_seats
        WHERE subject=? AND core_workspace=? AND account_id=? AND expires_ms>?`)
        .bind(await hash(handle),now+300000,mapping.subject,mapping.workspaceId,mapping.accountId,now).run();
      if (result.meta.changes !== 1) return closed();
      const res = redirect(workspace);
      setCookie(res.headers,pending,"",0);
      setCookie(res.headers,session,handle,300);
      return res;
    }
    const handle = cookie(request,session);
    if (!opaque.test(handle)) return closed(401);
    const key = await hash(handle), csrf = await hash("echo-drafts-form:"+handle);
    if (url.pathname === "/auth/atlasium/logout") {
      const input = await fields(request,here,["form"]);
      if (!input || input.form !== csrf) return closed();
      await db.prepare("DELETE FROM core_echo_sessions WHERE id_hash=?").bind(key).run();
      const res = new Response("EchoFlow drafts are closed. Return to Core to reopen.",{headers});
      setCookie(res.headers,session,"",0);
      setCookie(res.headers,pending,"",0);
      return res;
    }
    if (url.pathname !== workspace) return closed(404);
    if (request.method === "GET") {
      const draft = await db.prepare(`SELECT g.name,coalesce(d.caption,'') AS caption,coalesce(d.revision,0) AS revision`+access)
        .bind(key,now,now).first<Post>();
      if (!draft) return closed();
      return render(draft,csrf);
    }
    const input = await fields(request,here,["caption","revision","form"],28000);
    if (!input || input.form !== csrf || !/^(0|[1-9]\d{0,8})$/.test(input.revision)) return closed();
    const caption = input.caption.trim().replaceAll("\r\n","\n");
    if (!caption || caption.length > 2200 || caption.includes("\0")) return closed(400);
    // Recheck the active seat and draft version in the very statement that writes.
    const writeAt = Date.now();
    const saved = await db.prepare(`INSERT INTO core_echo_personal_drafts (grant_id,revision,caption)
      SELECT g.id,coalesce(d.revision,0)+1,?`+access+` AND coalesce(d.revision,0)=?
      ON CONFLICT(grant_id) DO UPDATE SET revision=excluded.revision,caption=excluded.caption`)
      .bind(caption,key,writeAt,writeAt,Number(input.revision)).run();
    if (saved.meta.changes !== 1) return new Response("Draft was not saved. Return to Core to check access or reopen the current version.",{status:409,headers});
    return redirect(workspace);
  } catch { return closed(503); }
}

function escape(text: string) {
  return text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;");
}

function render(post: Post, csrf: string) {
  return new Response(`<!doctype html><html lang="en-CA"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Private drafts | EchoFlow Social</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#08162b;color:#eef7ff;font:16px/1.5 system-ui,sans-serif}
header,main{width:min(94%,680px);margin:auto}header{display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #394e6d;padding:22px 0}
header strong{letter-spacing:.08em}small{color:#9accff;font-size:.8rem;text-transform:uppercase;letter-spacing:.09em}
main{padding:clamp(1rem,6vh,4rem) 0}h1{font-size:clamp(1.7rem,6vw,2.4rem);line-height:1.15;margin:.4em 0;overflow-wrap:anywhere}
p{color:#c3d4ec;margin:1rem 0 1.6rem}textarea{display:block;resize:vertical;width:100%;min-height:12rem;padding:1rem;border:1px solid #5f7796;border-radius:.7rem;background:#122644;color:inherit;margin:.65rem 0;font:inherit}
button{border:1px solid #75b8fc;border-radius:.55rem;padding:.6rem 1rem;cursor:pointer;min-height:44px;color:#04172e;background:#9ad3ff;font:600 1rem system-ui}
header button{color:#bedfff;background:transparent;font-size:.9rem}button:focus-visible,textarea:focus-visible{outline:3px solid #e8c282;outline-offset:3px}
footer{display:flex;flex-wrap:wrap;gap:.8rem;align-items:center;justify-content:space-between;font-size:.87rem;color:#bdd5f2}
</style></head><body><header><strong>ATLASIUM 7/88</strong>
<form method="post" action="/auth/atlasium/logout"><input name="form" type="hidden" value="${csrf}"><button>Close drafts</button></form></header>
<main><small>EchoFlow Social · Private draft</small><h1>${escape(post.name)}</h1>
<p>Only you can see this draft. Saving replaces your previous text. Nothing is scheduled or published.</p>
<form method="post" action="/atlasium/workspace">
<input name="form" type="hidden" value="${csrf}"><input name="revision" type="hidden" value="${post.revision}">
<label for="caption">Post text</label><textarea id="caption" name="caption" maxlength="2200" required>${escape(post.caption)}</textarea>
<footer><span>${post.revision ? "Saved version "+post.revision+" · " : ""}2,200 characters max</span><button>Save private draft</button></footer>
</form></main></body></html>`,{headers:{...headers,"Referrer-Policy":"strict-origin","Content-Type":"text/html; charset=utf-8"}});
}
