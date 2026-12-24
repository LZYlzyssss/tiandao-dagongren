/* ================= 天道打工人 · Service Worker =================
   策略：
   - 图片(img/)：缓存优先 + 永久落盘（同名不改动），二次访问本地秒开，绕过 Pages 的 10 分钟缓存限制
   - 同源 JS/CSS：Stale-While-Revalidate（先秒开旧档，后台拉新版，下次生效）
   - Pixi/Google 字体 CDN：可缓存即缓存（opaque 跨域响应也落盘）
   - 页面(HTML)：网络优先，断网回退本地壳
   - 仅缓存 GET 且成功(含 opaque)的响应，404 绝不落盘
   - 同一 URL 的在途请求全局复用：预载与界面挂载绝不重复下载大图
   发版两步（缺一不可）：
   1) 抬下方 VERSION（自动清旧代码桶）
   2) 同步抬 index.html 里 css/js/manifest 的 ?v= 与下方 ASSET_VER（换 URL 让赖着不更新的旧 SW 也强制走网络拿新档）
   图片桶 IMG 固定名跨版本存活：发版只清代码桶，已缓存图片不再被清——
   教训：v33 抬号删旧桶把用户已缓存图片全清了，慢网络等于每次发版全量重拉（v34 修正） */
const VERSION='xw-v48';
const ASSET_VER='20261222c';
const RT='xw-runtime-'+VERSION;
const IMG='xw-img';
/* 判定"图片类"URL：本站 img/ 与 CDN 字体/引擎——进 IMG 桶；代码进 RT 桶 */
const isImgUrl=u=>/\/img\/|cdn\.jsdelivr\.net|fonts\.gstatic\.com/.test(u);
const CORE=[
  './','./index.html','./style.css?v='+ASSET_VER,'./manifest.json?v='+ASSET_VER,
  './js/data.js?v='+ASSET_VER,'./js/lore.js?v='+ASSET_VER,'./js/asset.js?v='+ASSET_VER,
  './js/fx.js?v='+ASSET_VER,'./js/state.js?v='+ASSET_VER,'./js/sfx.js?v='+ASSET_VER,
  './js/battle.js?v='+ASSET_VER,'./js/minigames.js?v='+ASSET_VER,'./js/ui.js?v='+ASSET_VER,
  './js/guide.js?v='+ASSET_VER,'./js/main.js?v='+ASSET_VER,
  './img/p_r0.jpg','./img/cover2.webp',
  './img/icon-192.png','./img/icon-512.png','./img/icon-maskable-512.png','./img/apple-touch-icon.png',
];

self.addEventListener('install', e=>{
  e.waitUntil((async()=>{
    const rt=await caches.open(RT), img=await caches.open(IMG);
    /* 逐个缓存，任一失败不阻塞安装；图片类进 IMG 桶（跨版本存活），代码进 RT 桶 */
    await Promise.all(CORE.map(u=>(isImgUrl(u)?img:rt).add(u).catch(()=>{})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e=>{
  e.waitUntil((async()=>{
    const img=await caches.open(IMG);
    const keys=await caches.keys();
    await Promise.all(keys.filter(k=>k!==RT&&k!==IMG).map(async k=>{
      /* 旧桶（含历史 xw-runtime-*）里的图片条目先救进 IMG 再删桶：
         老客户端升级不丢已缓存图片，慢网络不必全量重拉 */
      try{
        const old=await caches.open(k);
        const reqs=await old.keys();
        await Promise.all(reqs.filter(r=>isImgUrl(r.url)).map(async r=>{
          const res=await old.match(r);
          if(res && !(await img.match(r))) await img.put(r,res);
        }));
      }catch(_){}
      return caches.delete(k);
    }));
    await self.clients.claim();
  })());
});

const cacheable=res=>!!res && (res.ok || res.type==='opaque');

/* 在途请求表：页面预载与 <img> 挂载常同时索要同一张大图，
   必须共用同一条网络响应，否则弱网下每张图被重复下载、带宽对半砍。
   注意 Response.body 是单消费者流：后来的复用者必须各拿 clone()，
   否则两个 <img>/fetch 抢同一 body，后者 net::ERR_FAILED 卡在骨架 */
const inflight=new Map();
function sharedFetch(req){
  const key=req.url;
  if(inflight.has(key)) return inflight.get(key).then(res=>res.clone());
  const p=fetch(req).then(res=>{
    if(cacheable(res)){
      const copy=res.clone();
      caches.open(isImgUrl(req.url)?IMG:RT).then(c=>c.put(req,copy)).catch(()=>{});  /* 配额满/写失败不影响看图 */
    }
    return res;
  }).finally(()=>{ inflight.delete(key); });
  inflight.set(key,p);
  return p;
}

/* 图片/固定版本 CDN：缓存优先（IMG 桶跨版本永久落盘），未命中的网络请求也落 IMG */
async function cacheFirst(req){
  const cache=await caches.open(IMG);
  const hit=await cache.match(req);
  if(hit) return hit;
  return sharedFetch(req);
}

/* 代码/样式：先给旧档秒开，后台静默更新 */
async function staleWhileRevalidate(req){
  const cache=await caches.open(RT);
  const hit=await cache.match(req);
  const net=sharedFetch(req).catch(()=>null);
  return hit || (await net) || new Response('',{status:504});
}

/* 页面：网络优先，断网回退壳 */
async function networkFirst(req){
  const cache=await caches.open(RT);
  try{
    const res=await fetch(req);
    if(cacheable(res)){
      const copy=res.clone();
      caches.open(RT).then(c=>c.put(req,copy)).catch(()=>{});
    }
    return res;
  }catch(_){
    const hit=await cache.match(req) || await cache.match('./');
    return hit || new Response('离线且无缓存',{status:503});
  }
}

self.addEventListener('fetch', e=>{
  const req=e.request;
  if(req.method!=='GET') return;
  const url=new URL(req.url);
  let p=null;
  if(url.origin===location.origin){
    if(/\/img\//.test(url.pathname)) p=cacheFirst(req);
    else if(/\.(js|css|json)(\?|$)/.test(url.pathname)) p=staleWhileRevalidate(req);
    else if(req.mode==='navigate'||req.destination==='document') p=networkFirst(req);
  }else if(/cdn\.jsdelivr\.net|fonts\.gstatic\.com/.test(url.hostname)){
    p=cacheFirst(req);
  }else if(/fonts\.googleapis\.com/.test(url.hostname)){
    p=staleWhileRevalidate(req);
  }
  if(p) e.respondWith(p.catch(()=>fetch(req)));
});
