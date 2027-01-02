import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {stripTypeScriptTypes} from "node:module";

const read = path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");
const src = stripTypeScriptTypes(read("worker/core-customer.ts"));
const {coreCustomerPortal} = await import("data:text/javascript;base64,"+Buffer.from(src).toString("base64"));
const core = "https://core.test", here = "https://social.test", api = "https://api.test";
const A = {subject:randomUUID(),workspaceId:randomUUID(),accountId:"fixture.a",destination:"home"};
const B = {...A,subject:randomUUID(),accountId:"fixture.b"};
const C = {...A,subject:randomUUID(),workspaceId:randomUUID(),accountId:"fixture.c"};
const rnd=()=>randomBytes(32).toString("base64url");
const cookie=(res,name)=>res.headers.getSetCookie().find(s=>s.startsWith("__Host-echo-core-"+name+"="))?.split(";")[0];
const post=(source,fields)=>({method:"POST",headers:{origin:source},body:new URLSearchParams(fields)});
const area = "/atlasium/workspace";
const finish = "/auth/atlasium/finish";

function fixture(t){
  const db = new DatabaseSync(":memory:");
  db.exec(read("drizzle/0000_fast_thaddeus_ross.sql"));
  db.exec(read("docs/pilot/core-echo.sql"));
  const sql=(query,...args)=>db.prepare(query).run(...args);
  const count=table=>db.prepare("SELECT count(*) as n FROM "+table).get().n;
  const env = {ATLASIUM_ECHOFLOW_PRIVATE_CONNECT:"true", ATLASIUM_CORE_FRONTEND_URL:core,
    ATLASIUM_CORE_API_URL:api, ATLASIUM_ECHOFLOW_PUBLIC_URL:here,ATLASIUM_ECHOFLOW_EXCHANGE_SECRET:rnd()+rnd(),
    CORE_ECHO_DB:{prepare(q){return{bind(...args){return {
      async first(){return db.prepare(q).get(...args)||null;},
      async run(){return {meta:{changes:sql(q,...args).changes}};}
    };}};}}};
  for(const [who,team] of [[A,1],[B,1],[C,2]]){
    const w="workspace_customer_"+team,b="brand"+team,u=who.accountId;
    sql("INSERT OR IGNORE INTO workspaces VALUES (?,?,?)",w,"Team "+team,"test");
    sql("INSERT OR IGNORE INTO brands(id,workspace_id,slug,name,timezone,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",b,w,b,"Brand <"+team+">","America/Toronto","test","test");
    sql("INSERT INTO users VALUES (?,NULL,?,?)",u,"Fictional","test");
    sql("INSERT INTO workspace_members VALUES (?,?,'member','test')",w,u);
    sql("INSERT INTO core_echo_grants VALUES (?,?,?,?,?,?,?,?,NULL)",u,who.subject,who.workspaceId,u,w,u,b,Date.now()+300000);
  }
  const codes = new Map();
  const sent = [];
  const initial = globalThis.fetch;
  globalThis.fetch = async (dest,opts)=>{
    sent.push(String(dest));
    assert.equal(String(dest),api+"/v1/core/connect/echoflow/exchange");
    assert.equal(opts.headers.Authorization,"Bearer "+env.ATLASIUM_ECHOFLOW_EXCHANGE_SECRET);
    assert.equal(opts.redirect,"error");
    const {code,state,verifier}=JSON.parse(opts.body);
    const match=codes.get(code);
    if(!match || match.state!==state || match.challenge!==createHash("sha256").update(verifier).digest("base64url"))return new Response(null,{status:403});
    codes.delete(code);
    return Response.json(match.who);
  };
  t.after(()=>{globalThis.fetch=initial;db.close()});
  const run=(path,handle="",options={},overrides={})=>coreCustomerPortal(new Request(here+path,{...options,headers:{...options.headers,cookie:handle}}),{...env,...overrides});
  const begin=async(who=A)=>{
    const init=await run("/auth/atlasium/start");
    assert.equal(init.status,302);
    const target=new URL(init.headers.get("location"));
    assert.equal(target.origin+target.pathname,core+"/core/connect");
    const {product,state,challenge,destination}=Object.fromEntries(target.searchParams);
    assert.equal(product,"echoflow");
    assert.equal(destination,"home");
    for(const str of [challenge,state]) assert.match(str,/^[A-Za-z0-9_-]{43}$/);
    assert.match(init.headers.getSetCookie()[0],/HttpOnly; Secure; SameSite=None/);
    const code=rnd();
    codes.set(code,{who,state,challenge});
    return {start:cookie(init,"start"),code,state};
  };
  const login=async(who=A)=>{
    const {start,code,state}=await begin(who);
    return run(finish,start,post(core,{code,state}));
  };
  const open=async(who=A)=>{
    const res=await login(who);
    assert.equal(res.status,303);
    assert.equal(res.headers.get("location"),area);
    assert.match(res.headers.getSetCookie()[1],/HttpOnly; Secure; SameSite=Lax; Max-Age=300/);
    const handle=cookie(res,"drafts");
    const resp=await run(area,handle);
    assert.equal(resp.status,200);
    const html=await resp.text();
    const form=html.match(/name="form" type="hidden" value="([^"]+)"/)[1];
    return {html,handle,form,save:(caption,revision="0")=>run(area,handle,post(here,{form,caption,revision}))};
  };
  return {env,db,sql,count,sent,run,begin,login,open};
}

test("worker isolates pilot paths behind an explicit flag and a dedicated DB",async t=>{
  const f=fixture(t);
  const index=read("worker/index.ts");
  assert.ok(index.includes('env.ATLASIUM_ECHOFLOW_PRIVATE_CONNECT === "true"'));
  assert.ok(index.includes('return coreCustomerPortal(request, env);'));
  for (const override of [{ATLASIUM_ECHOFLOW_PRIVATE_CONNECT:undefined},{CORE_ECHO_DB:null},{ATLASIUM_ECHOFLOW_EXCHANGE_SECRET:""},{ATLASIUM_CORE_API_URL:"http://api.test"},{ATLASIUM_ECHOFLOW_PUBLIC_URL:core}]) {
    assert.ok((await f.run("/auth/atlasium/start","",{},override)).status>=400);
  }
  assert.equal((await f.run("/auth/atlasium/start?redirect=external")).status,400);
  assert.equal((await f.run(area)).status,401);
  assert.equal(f.sent.length,0);
});

test("form post requires Core origin, matching browser state and one-time PKCE exchange",async t=>{
  const f=fixture(t);
  const {start,code,state}=await f.begin();
  for(const opts of [{},post(here,{code,state}),post(core,{code,state:rnd()}),post(core,{code,state,subject:A.subject}),post(core,[["code",code],["state",state],["code",code]])]){
    assert.equal((await f.run(finish,start,opts)).status,403);
  }
  assert.equal(f.sent.length,0);
  const opts=()=>post(core,{code,state});
  assert.equal((await f.run(finish,start,opts())).status,303);
  assert.equal((await f.run(finish,start,opts())).status,403);
  assert.equal(f.count("core_echo_sessions"),1);
});

test("the exact approved subject, workspace, account, non-owner seat and brand are required",async t=>{
  const f=fixture(t);
  for(const mapping of [{...A,accountId:B.accountId},{...A,subject:B.subject},{...A,workspaceId:C.workspaceId},{...A,destination:"admin"},{...A,subject:""}, {data:A}]){
    assert.equal((await f.login(mapping)).status,403);
  }
  for (const role of ["owner","admin","unassigned"]){
    f.sql("UPDATE workspace_members SET role=? WHERE user_id=?",role,A.accountId);
    assert.equal((await f.login(A)).status,403);
  }
  f.sql("UPDATE brands SET workspace_id='workspace_atlasium' WHERE id='brand1'");
  assert.equal((await f.login(B)).status,403);
  assert.equal(f.count("core_echo_sessions"),0);
  assert.equal(f.count("core_echo_grants"),3);
  assert.equal(f.count("users"),3);
});

test("each member can save only their own caption, with no social action or billing",async t=>{
  const f=fixture(t);
  const [a,b,c]=await Promise.all([f.open(A),f.open(B),f.open(C)]);
  assert.ok(a.html.includes("Brand &lt;1&gt;") && c.html.includes("Brand &lt;2&gt;"));
  const privateText="A private post </textarea> & text";
  assert.equal((await a.save(privateText)).status,303);
  assert.equal((await a.save("stale change")).status,409);
  const saved=await (await f.run(area,a.handle)).text();
  assert.ok(saved.includes("A private post &lt;/textarea&gt; &amp; text"));
  for(const visitor of [b,c]){
    assert.ok(!(await (await f.run(area,visitor.handle)).text()).includes("A private post"));
    assert.equal((await f.run(area,visitor.handle,post(here,{caption:"Text",form:a.form,revision:"0"}))).status,403);
  }
  assert.equal((await f.run(area,a.handle,post(core,{caption:"Text",form:a.form,revision:"1"}))).status,403);
  assert.equal((await f.run(area,a.handle,post(here,{caption:"Text",form:a.form,revision:"1",brandId:"brand2"}))).status,403);
  assert.equal((await a.save("x".repeat(2201),"1")).status,400);
  assert.equal((await a.save("Updated caption","1")).status,303);
  assert.equal(f.count("core_echo_personal_drafts"),1);
  assert.equal(f.count("publish_jobs"),0);
  assert.equal(f.count("campaigns"),0);
  assert.equal(f.sent.length,3);
});

test("seat removal, expiry and revocation stop reads and writes immediately",async t=>{
  const f=fixture(t);
  const [a,b,c]=await Promise.all([f.open(A),f.open(B),f.open(C)]);
  f.sql("UPDATE core_echo_grants SET revoked_ms=? WHERE id=?",Date.now(),A.accountId);
  f.sql("DELETE FROM workspace_members WHERE user_id=?",B.accountId);
  f.sql("UPDATE core_echo_grants SET expires_ms=0 WHERE id=?",C.accountId);
  for (const visitor of [a,b,c]){
    assert.equal((await f.run(area,visitor.handle)).status,403);
    assert.equal((await visitor.save("blocked")).status,409);
  }
  assert.equal(f.count("core_echo_personal_drafts"),0);
});

test("closing drafts revokes the pilot session, including any open tabs",async t=>{
  const f=fixture(t),a=await f.open();
  assert.equal((await f.run("/auth/atlasium/logout",a.handle,post(here,{form:a.form}))).status,200);
  assert.equal((await f.run(area,a.handle)).status,403);
  assert.equal(f.count("core_echo_sessions"),0);
});

test("expired sessions cannot read a draft and a disabled worker declines fresh launches",async t=>{
  const f=fixture(t),a=await f.open();
  f.sql("UPDATE core_echo_sessions SET expires_ms=0");
  assert.equal((await f.run(area,a.handle)).status,403);
  assert.equal((await a.save("expired")).status,409);
  assert.equal((await f.run("/auth/atlasium/start","",{},{ATLASIUM_ECHOFLOW_PRIVATE_CONNECT:"false"})).status,404);
});

test("an unavailable Core exchange denies access without creating any session",async t=>{
  const f=fixture(t);
  globalThis.fetch=async()=>{throw new Error("Fictional outage")};
  const res=await f.login();
  assert.equal(res.status,503);
  assert.equal(res.headers.getSetCookie().length,0);
  assert.equal(f.count("core_echo_sessions"),0);
});
