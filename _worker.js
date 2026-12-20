// Pages advanced mode: deny by default; authorize every index fetch server-side.
const digest=async token=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token))),x=>x.toString(16).padStart(2,'0')).join('');
const PUBLIC=new Set(['/v13-test','/app.js','/v13-test-app.js','/styles.css','/sales_trial_styles.css','/sales_trial_patch.js','/favicon.ico']);
const DATA=/^\/data\/(?:(?:stores_index|gt_index|cvs_index|cvs_sales_index|product_catalog|product_analysis_manifest|qiaosen_index|sales_index|visit_update_schema)\.json|analytics\/\d{4}-(?:0[1-9]|1[0-2])\.json)$/;
const headers={'Cache-Control':'private, no-store, max-age=0','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
function reply(status,error){return new Response(JSON.stringify({ok:false,error}),{status,headers:{...headers,'Content-Type':'application/json; charset=utf-8'}});}
export default {async fetch(request,env){
 const url=new URL(request.url),path=url.pathname;
 if(!['GET','HEAD'].includes(request.method))return reply(405,'Method not allowed');
 if(['/','/index.html','/v13-test.html','/v13-test/','/v12-legacy','/v12-legacy.html','/v12-legacy/'].includes(path))return new Response(null,{status:302,headers:{...headers,Location:'/v13-test'}});
 const data=DATA.test(path);
 if(!data&&!PUBLIC.has(path))return reply(404,'Not found');
 if(data){
  const token=request.headers.get('Authorization')||'';
  if(!/^Bearer v13_[a-f0-9]{64}$/.test(token))return reply(401,'請先登入 SVMS');
  try{
   if(!env.DB)return reply(503,'Pages DB 尚未綁定');
   const hash=await digest(token.slice(7));
   const user=await env.DB.prepare("SELECT u.id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND julianday(s.expires_at)>julianday('now') AND u.is_active=1").bind(hash).first();
   if(!user?.id)return reply(401,'登入已失效');
  }catch{return reply(503,'登入驗證暫時無法使用');}
 }
 // Rebuild request from exact allowlisted path, with no credentials sent to assets.
 const assetUrl=new URL(path,url.origin);
 const r=await env.ASSETS.fetch(new Request(assetUrl,{method:request.method}));
 if(data&&(!r.ok||!String(r.headers.get('Content-Type')||'').includes('json')))return reply(r.ok?404:r.status,'索引尚未發布');
 const h=new Headers(r.headers);for(const [k,v] of Object.entries(headers))h.set(k,v);
 h.delete('ETag');h.delete('Last-Modified');
 return new Response(r.body,{status:r.status,headers:h});
}};
