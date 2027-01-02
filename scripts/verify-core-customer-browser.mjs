// Run manually with Node 24, Playwright, Chromium and OpenSSL. Only loopback hosts are used.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const { chromium } = createRequire(import.meta.url)("playwright");
import {readFileSync} from "node:fs";
import {stripTypeScriptTypes} from "node:module";
import {DatabaseSync} from "node:sqlite";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import assert from 'node:assert/strict';

const read = path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");
const src = stripTypeScriptTypes(read("worker/core-customer.ts"));
const {coreCustomerPortal} = await import("data:text/javascript;base64,"+Buffer.from(src).toString("base64"));
import {createServer} from "node:https";
import {once} from "node:events";
const temp=mkdtempSync(join(tmpdir(),"echo-browser-"));
const ssl={};
try {
 const key=join(temp,"local.key"),crt=join(temp,"local.crt");
 execFileSync("openssl",["req","-newkey","rsa:2048","-nodes","-x509","-subj","/CN=localhost","-addext",
   "subjectAltName=DNS:localhost,IP:127.0.0.1","-days","1","-keyout",key,"-out",crt],{stdio:"ignore"});
 Object.assign(ssl,{key:readFileSync(key),cert:readFileSync(crt)});
} finally {rmSync(temp,{recursive:true,force:true})}
const browser=await chromium.launch({headless:true,executablePath:process.env.CORE_PILOT_CHROMIUM||undefined});
const a=createServer(ssl),h=createServer(ssl);
for(const srv of [a,h]){
  srv.listen(0,"127.0.0.1");
  await once(srv,"listening");
}
const core="https://localhost:"+a.address().port, here="https://127.0.0.1:"+h.address().port,api="https://crm.test";
const start=here+'/auth/atlasium/start';
let code;
const db = new DatabaseSync(":memory:");
db.exec(read("drizzle/0000_fast_thaddeus_ross.sql"));
db.exec(read("docs/pilot/core-echo.sql"));
const sql=(query,...args)=>db.prepare(query).run(...args);
const chair={subject:randomUUID(),workspaceId:randomUUID(),accountId:"fixture.a",destination:"home"};
const env = {ATLASIUM_ECHOFLOW_PRIVATE_CONNECT:"true", ATLASIUM_CORE_FRONTEND_URL:core,
  ATLASIUM_CORE_API_URL:api, ATLASIUM_ECHOFLOW_PUBLIC_URL:here,ATLASIUM_ECHOFLOW_EXCHANGE_SECRET:randomBytes(48).toString('base64url'),
  CORE_ECHO_DB:{prepare(q){return{bind(...args){return {
    async first(){return db.prepare(q).get(...args)||null;},
    async run(){return {meta:{changes:sql(q,...args).changes}};}
  };}};}}};
const w="workspace_customer_1",b="brand1",u=chair.accountId;
sql("INSERT INTO workspaces VALUES (?,?,?)",w,"Team","test");
sql("INSERT INTO brands(id,workspace_id,slug,name,timezone,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",b,w,b,"Our private example","America/Toronto","test","test");
sql("INSERT INTO users VALUES (?,NULL,?,?)",u,"Fictional","test");
sql("INSERT INTO workspace_members VALUES (?,?,'member','test')",w,u);
sql("INSERT INTO core_echo_grants VALUES (?,?,?,?,?,?,?,?,NULL)",u,chair.subject,chair.workspaceId,u,w,u,b,Date.now()+600000);
let verifierData;
globalThis.fetch=async (target,opts)=>{
 assert.equal(target,api+"/v1/core/connect/echoflow/exchange");
 const result=JSON.parse(opts.body);
 assert.equal(result.code,code);
 assert.equal(result.state,verifierData.state);
 assert.equal(createHash("sha256").update(result.verifier).digest("base64url"),verifierData.challenge);
 verifierData=null;
 return Response.json(chair);
};
let visits=[];
a.on('request',(req,res)=>{
 const url=new URL(req.url,core);
 if(url.pathname!=='/core/connect'){res.writeHead(404);return res.end();}
 verifierData=Object.fromEntries(url.searchParams);
 code=randomBytes(32).toString('base64url');
 res.writeHead(200,{'content-type':'text/html','referrer-policy':'strict-origin'});
 res.end('<form method="post" action="'+here+'/auth/atlasium/finish"><input name="code" value="'+code+'"><input name="state" value="'+verifierData.state+'"></form><script>document.forms[0].submit()</script>');
});
h.on('request',async (req,res)=>{
 const url=new URL(req.url,here);
 if(url.pathname==='/favicon.ico'){res.writeHead(404);return res.end()}
 const chunks=[];
 for await (const c of req)chunks.push(c);
 const reply=await coreCustomerPortal(new Request(url.href,{method:req.method,headers:req.headers,body:chunks.length?Buffer.concat(chunks):undefined}),env);
 visits.push([req.method,url.pathname,req.headers.origin,reply.status]);
 const headers=Object.fromEntries(reply.headers);
 if(reply.headers.has('set-cookie'))headers['set-cookie']=reply.headers.getSetCookie();
 res.writeHead(reply.status,headers);res.end(await reply.text());
});
try{
for(const width of [360,1280]){
visits=[];
const page=await browser.newPage({viewport:{width,height:800},ignoreHTTPSErrors:true});
page.setDefaultTimeout(8000);
await page.route("**/*",route=>[here,core].includes(new URL(route.request().url()).origin)?route.continue():route.abort());
try{
 await page.goto(start);
 await page.locator('#caption').fill('Headline '+width);
 await page.getByRole('button',{name:'Save private draft'}).click();
 await page.getByText('Saved version '+(width===360?1:2),{exact:false}).waitFor();
 assert.equal(await page.locator('#caption').inputValue(),'Headline '+width);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);
 await page.getByRole('button',{name:'Close drafts'}).click();
 await page.getByText('EchoFlow drafts are closed.',{exact:false}).waitFor();
 assert.deepEqual(visits,[
    ['GET','/auth/atlasium/start',undefined,302],
    ['POST','/auth/atlasium/finish',core,303],
    ['GET','/atlasium/workspace',undefined,200],
    ['POST','/atlasium/workspace',here,303],
    ['GET','/atlasium/workspace',undefined,200],
    ['POST','/auth/atlasium/logout',here,200],
 ]);
 console.log('PASS, simulated cross-site POST and private draft round trip at',width,'pixels');
} catch(e) {
 console.error('Unexpected pilot result',visits);throw e;
}finally{await page.close()}
}
}finally{await browser.close();a.close();h.close();db.close()}
