/*
 * Surge 节点拓扑探测
 *
 * 1. 网页：浏览器打开 http://topo.test ，列出全部节点和策略组，点击任一节点即可探测。
 * 2. 面板：自动跟随你刚在任一策略组里选中的节点（也可固定某个策略组），点按刷新。
 *    打开或链接到 http://topo.test/?policy=节点名 会直接探测该节点。
 *
 * 探测方法：
 * - 出口：经该节点请求 Cloudflare trace，得到出口 IP、机房和国家。
 * - 入口：在 Surge 最近请求里找到这次请求，读出实际连接的代理服务器 IP，
 *        以及经过的前置代理（underlying-proxy）。
 * - 归属：先查 Surge 内置 GeoIP/ASN 数据库，再按规则分流依次查 ipapi.is、ip.sb、ipwho.is，
 *        取第一个成功的结果。
 */

const HOST_RE = /^https?:\/\/topo\.test(?::\d+)?(\/[^?#]*)?(\?[^#]*)?/;
const TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";
const LOOKUP_TIMEOUT = 5;
const PROBE_TIMEOUT = 10;

/* ---------------- 基础工具 ---------------- */

function httpGet(opts) {
  return new Promise((resolve) => {
    const start = Date.now();
    $httpClient.get(opts, (err, resp, body) => {
      resolve({ err, status: resp && resp.status, body: body || "", ms: Date.now() - start });
    });
  });
}

function api(method, path, body) {
  return new Promise((resolve) => $httpAPI(method, path, body || {}, (r) => resolve(r || {})));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseJSON(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function parseTrace(text) {
  const out = {};
  String(text)
    .split("\n")
    .forEach((line) => {
      const i = line.indexOf("=");
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
    });
  return out;
}

function isPrivateIP(ip) {
  if (!ip) return false;
  if (ip.indexOf(":") >= 0) return /^(fc|fd|fe80|::1)/i.test(ip);
  const p = ip.split(".").map(Number);
  return (
    p[0] === 10 ||
    p[0] === 127 ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) ||
    (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
    (p[0] === 198 && (p[1] === 18 || p[1] === 19))
  );
}

function isIP(s) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || /^[0-9a-f:]+$/i.test(s);
}

/* ---------------- IP 归属查询 ---------------- */

const ownerCache = {};

function localOwner(ip) {
  const o = { source: "Surge 内置库" };
  try {
    o.country = $utils.geoip(ip) || "";
    const asn = $utils.ipasn(ip);
    o.asn = asn ? "AS" + asn : "";
    o.org = $utils.ipaso(ip) || "";
  } catch (e) {
    /* 旧版本没有 $utils */
  }
  return o;
}

const PROVIDERS = [
  {
    name: "ipapi.is",
    url: (ip) => "https://api.ipapi.is/?q=" + encodeURIComponent(ip),
    parse: (j) => {
      if (!j || !j.ip) return null;
      // 免费接口返回扁平结构：asn 为 "AS133774 Fuzhou"，company 为字符串
      if (typeof j.asn === "string" || typeof j.company === "string") {
        const m = String(j.asn || "").match(/^(AS\d+)\s*(.*)$/i) || [];
        return {
          asn: m[1] ? m[1].toUpperCase() : "",
          org: m[2] || "",
          isp: typeof j.company === "string" ? j.company : "",
          countryName: j.country || "",
          region: j.region || "",
          city: j.city || "",
        };
      }
      const asn = j.asn || {};
      const loc = j.location || {};
      const company = j.company || {};
      return {
        asn: asn.asn ? "AS" + asn.asn : "",
        org: asn.org || "",
        isp: company.name || asn.descr || "",
        type: asn.type || company.type || "",
        datacenter: j.is_datacenter === true,
        country: loc.country_code || "",
        countryName: loc.country || "",
        region: loc.state || "",
        city: loc.city || "",
      };
    },
  },
  {
    name: "ip.sb",
    url: (ip) => "https://api.ip.sb/geoip/" + encodeURIComponent(ip),
    parse: (j) => {
      if (!j || !j.ip) return null;
      return {
        asn: j.asn ? "AS" + j.asn : "",
        org: j.asn_organization || "",
        isp: j.isp || j.organization || "",
        country: j.country_code || "",
        countryName: j.country || "",
        region: j.region || "",
        city: j.city || "",
      };
    },
  },
  {
    name: "ipwho.is",
    url: (ip) => "https://ipwho.is/" + encodeURIComponent(ip),
    parse: (j) => {
      if (!j || j.success === false) return null;
      const c = j.connection || {};
      return {
        asn: c.asn ? "AS" + c.asn : "",
        org: c.org || "",
        isp: c.isp || "",
        country: j.country_code || "",
        countryName: j.country || "",
        region: j.region || "",
        city: j.city || "",
      };
    },
  },
];

async function lookupOwner(ip) {
  if (!ip) return null;
  if (isPrivateIP(ip)) return { ip, private: true, source: "内网地址", org: "内网 / 虚拟地址" };
  if (ownerCache[ip]) return ownerCache[ip];
  const base = Object.assign({ ip }, localOwner(ip));
  for (const p of PROVIDERS) {
    const r = await httpGet({
      url: p.url(ip),
      timeout: LOOKUP_TIMEOUT,
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
    });
    if (r.err || r.status !== 200) continue;
    const parsed = p.parse(parseJSON(r.body));
    if (parsed) {
      const merged = Object.assign({}, base, parsed, { ip, source: p.name });
      Object.keys(base).forEach((k) => {
        if (!merged[k] && base[k]) merged[k] = base[k];
      });
      ownerCache[ip] = merged;
      return merged;
    }
  }
  ownerCache[ip] = base;
  return base;
}

/* ---------------- 节点探测 ---------------- */

async function findRequest(tag) {
  for (let i = 0; i < 4; i++) {
    const r = await api("GET", "/v1/requests/recent");
    const hit = (r.requests || []).find((x) => (x.URL || "").indexOf(tag) >= 0);
    if (hit && hit.remoteAddress) return hit;
    await sleep(250);
  }
  return null;
}

async function probe(policy) {
  const result = { policy, time: new Date().toISOString() };
  const tag = "topo=" + Date.now() + Math.random().toString(36).slice(2, 8);

  const t = await httpGet({ url: TRACE_URL + "?" + tag, policy, timeout: PROBE_TIMEOUT });
  result.latency = t.ms;
  if (t.err || t.status !== 200) {
    result.error = "经该节点访问失败：" + (t.err || "HTTP " + t.status);
  } else {
    const tr = parseTrace(t.body);
    result.exitIP = tr.ip || "";
    result.colo = tr.colo || "";
    result.cfLoc = tr.loc || "";
  }

  const req = await findRequest(tag);
  if (req) {
    const raw = String(req.remoteAddress || "");
    const addr = raw.replace(/\s*\(.*\)\s*$/, "").trim();
    result.finalPolicy = req.policyName || policy;
    const notes = req.notes || [];
    result.chain = notes
      .map((n) => (n.match(/Use underlying proxy:\s*(.+)$/) || [])[1])
      .filter(Boolean);
    // 只有带「(Proxy)」标记的才是代理服务器；否则是直连到目标网站，没有入口可言
    if (/\(Proxy\)/i.test(raw) && isIP(addr)) result.entryIP = addr;
    else if (!result.chain.length) result.isDirect = true;
  }

  const [entry, exit] = await Promise.all([lookupOwner(result.entryIP), lookupOwner(result.exitIP)]);
  result.entry = entry;
  result.exit = exit;
  result.relay = classify(result);
  return result;
}

function classify(r) {
  if (r.isDirect) return "直连";
  if (!r.entryIP || !r.exitIP) return "";
  if (r.entryIP === r.exitIP) return "直连落地";
  const ec = r.entry && r.entry.country;
  const xc = r.exit && r.exit.country;
  if (ec === "CN" && xc && xc !== "CN") return "国内中转";
  if (ec && xc && ec !== xc) return "跨区中转";
  return "中转";
}

async function localEgress() {
  const t = await httpGet({ url: TRACE_URL, policy: "DIRECT", timeout: PROBE_TIMEOUT });
  if (t.err || t.status !== 200) return { error: String(t.err || t.status) };
  const tr = parseTrace(t.body);
  const owner = await lookupOwner(tr.ip);
  return Object.assign({ colo: tr.colo }, owner);
}

/* ---------------- 策略列表 ---------------- */

async function listPolicies() {
  const all = await api("GET", "/v1/policies");
  let details = { groups: {}, decisions: {} };
  try {
    details = $surge.selectGroupDetails() || details;
  } catch (e) {}
  const groupNames = all["policy-groups"] || [];
  const groups = [];
  let raw = null;
  for (const g of groupNames) {
    let members = (details.groups || {})[g];
    if (!members) {
      raw = raw || (await api("GET", "/v1/policy_groups"));
      members = (raw[g] || []).map((x) => x.name);
    }
    groups.push({ name: g, members: members || [], selected: (details.decisions || {})[g] || "" });
  }
  return { proxies: all.proxies || [], groups };
}

/* ---------------- 网页 ---------------- */

function respond(body, type, status) {
  $done({
    response: {
      status: status || 200,
      headers: {
        "Content-Type": type || "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
  });
}

function query(qs) {
  const out = {};
  String(qs || "")
    .replace(/^\?/, "")
    .split("&")
    .forEach((kv) => {
      if (!kv) return;
      const i = kv.indexOf("=");
      const k = decodeURIComponent(i < 0 ? kv : kv.slice(0, i));
      out[k] = i < 0 ? "" : decodeURIComponent(kv.slice(i + 1).replace(/\+/g, " "));
    });
  return out;
}

async function handleRequest() {
  const m = $request.url.match(HOST_RE);
  const path = (m && m[1]) || "/";
  const q = query(m && m[2]);
  try {
    if (path === "/api/policies") return respond(await listPolicies());
    if (path === "/api/probe") {
      if (!q.policy) return respond({ error: "缺少 policy 参数" }, null, 400);
      return respond(await probe(q.policy));
    }
    if (path === "/api/local") return respond(await localEgress());
    return respond(PAGE, "text/html; charset=utf-8");
  } catch (e) {
    return respond({ error: String((e && e.message) || e) }, null, 500);
  }
}

/* ---------------- 面板 ---------------- */

function ownerText(o) {
  if (!o) return "未知";
  if (o.private) return o.org;
  const who = [o.asn, o.isp || o.org].filter(Boolean).join(" ");
  return [o.country, who].filter(Boolean).join(" · ");
}

const KEY_DECISIONS = "topology.decisions";
const KEY_LAST = "topology.last";
const KEY_CACHE = "topology.cache";
const CACHE_TTL = 120 * 1000; // 同一节点 2 分钟内不重复探测，点按刷新按钮除外

function readJSON(key) {
  try {
    return JSON.parse($persistentStore.read(key) || "null");
  } catch (e) {
    return null;
  }
}

function writeJSON(key, value) {
  $persistentStore.write(JSON.stringify(value), key);
}

// 决定面板要测哪个节点
async function pickPolicy(fixedGroup) {
  let details = {};
  try {
    details = $surge.selectGroupDetails() || {};
  } catch (e) {}
  const all = details.decisions || {};
  const leaf = (name) => {
    for (let i = 0; i < 8 && all[name]; i++) name = all[name];
    return name;
  };

  if (fixedGroup) return { policy: leaf(fixedGroup), via: fixedGroup };

  // 只看当前配置里的策略组，按配置中的顺序排列
  const order = ((await api("GET", "/v1/policies"))["policy-groups"] || []).filter((g) => g in all);
  const decisions = {};
  order.forEach((g) => (decisions[g] = all[g]));

  // 自动跟随：和上次记录的各组选择对比，找出刚被切换的组
  const prev = readJSON(KEY_DECISIONS);
  writeJSON(KEY_DECISIONS, decisions);
  if (prev) {
    const changed = order.filter((g) => g in prev && prev[g] !== decisions[g]);
    if (changed.length) {
      // 优先选「直接选中了节点」的组，其次是选中了子策略组的组
      const g = changed.find((x) => !decisions[decisions[x]]) || changed[0];
      return { policy: leaf(g), via: g, changed: true };
    }
  }
  const last = readJSON(KEY_LAST);
  if (last && last.policy && last.followed) return last;

  // 还没检测到切换：显示配置里第一个最终落到代理节点的策略组
  const isBuiltin = (n) => /^(DIRECT|REJECT(-.*)?)$/i.test(n);
  const g = order.find((x) => !isBuiltin(leaf(x))) || order[0];
  return g ? { policy: leaf(g), via: g, fallback: true } : { policy: "" };
}

async function handlePanel() {
  // 参数整体是 group=<名称>；节点名里可能有 & 或 =，所以不按查询串拆分
  const rawArg = typeof $argument === "string" ? $argument : "";
  const group = rawArg.replace(/^\s*group=/, "").trim();
  const fixed = group && group !== "自动跟随" ? group : "";
  const pick = await pickPolicy(fixed);
  const policy = pick.policy;
  if (!policy) {
    return $done({ title: "节点拓扑", content: "没有找到可探测的节点", style: "alert" });
  }
  // 只记住真正跟随到的节点；默认显示的不记，免得盖掉之后的跟随结果
  if (!pick.fallback) writeJSON(KEY_LAST, { policy, via: pick.via, followed: !fixed });

  const forced = typeof $trigger !== "undefined" && $trigger === "button";
  const cache = readJSON(KEY_CACHE);
  let r;
  if (!forced && cache && cache.policy === policy && Date.now() - cache.at < CACHE_TTL) {
    r = cache.result;
  } else {
    r = await probe(policy);
    writeJSON(KEY_CACHE, { policy, at: Date.now(), result: r });
  }

  const title = policy; // 只放节点名，图标已表明是拓扑面板，避免标题折行
  if (r.error && !r.entryIP) {
    return $done({ title, content: r.error, icon: "exclamationmark.triangle", "icon-color": "#E5484D" });
  }
  // 紧凑排版：3 行，避免面板在策略组页里占太多空间
  const viaName = pick.via && pick.via !== policy ? pick.via.replace(/^\S+\s+/, "") : "";
  const head = [
    viaName,
    r.chain && r.chain.length ? "经 " + r.chain.join(" → ") : "",
    r.relay,
    r.latency + " ms",
    r.colo,
  ].filter(Boolean);
  const lines = [head.join(" · ")];
  if (r.isDirect) lines.push("直连，无代理入口");
  else lines.push("入 " + (r.entryIP || "未知") + " · " + ownerText(r.entry));
  lines.push("出 " + (r.exitIP || "未知") + " · " + ownerText(r.exit));
  if (pick.fallback) lines.push("切换任一策略组的节点后自动跟随");
  $done({
    title,
    content: lines.join("\n"),
    icon: "point.3.connected.trianglepath.dotted",
    "icon-color": "#3B82F6",
  });
}

/* ---------------- 入口 ---------------- */

// 放到微任务里执行，保证文件末尾的 PAGE 已经赋值
Promise.resolve().then(() => {
  if (typeof $request !== "undefined" && $request.url) return handleRequest();
  return handlePanel().catch((e) => $done({ title: "节点拓扑", content: String(e), style: "error" }));
});

/* ---------------- 页面 HTML ---------------- */

var PAGE = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>节点拓扑</title>
<style>
:root{--bg:#f5f6f8;--card:#fff;--text:#1f2328;--sub:#6b7280;--line:#e5e7eb;--accent:#2563eb;--good:#16a34a;--warn:#d97706;--bad:#dc2626}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--text:#e6e8eb;--sub:#9aa1ab;--line:#2a2f37;--accent:#60a5fa}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:var(--bg);color:var(--text);padding:env(safe-area-inset-top) 0 40px}
header{position:sticky;top:0;z-index:5;background:var(--bg);padding:14px 16px 10px;border-bottom:1px solid var(--line)}
h1{font-size:20px;margin:0 0 8px}
.bar{display:flex;gap:8px}
input,select{flex:1;min-width:0;font:inherit;font-size:16px;padding:9px 12px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text)}
select{flex:0 0 40%}
button{font:inherit;border:0;border-radius:10px;padding:9px 14px;background:var(--accent);color:#fff}
button.ghost{background:transparent;color:var(--accent);padding:4px 8px}
main{padding:12px 16px;max-width:820px;margin:0 auto}
.local{font-size:13px;color:var(--sub);margin-top:8px}
.node{background:var(--card);border:1px solid var(--line);border-radius:12px;margin:8px 0;overflow:hidden}
.head{display:flex;align-items:center;gap:10px;padding:12px 14px;cursor:pointer}
.head .n{flex:1;word-break:break-all}
.tag{font-size:12px;padding:2px 8px;border-radius:999px;background:var(--line);color:var(--sub);white-space:nowrap}
.tag.sel{background:var(--accent);color:#fff}
.body{display:none;padding:0 14px 14px}
.open .body{display:block}
.hop{display:flex;gap:10px;align-items:flex-start;padding:8px 0}
.dot{flex:0 0 12px;height:12px;border-radius:50%;margin-top:5px;background:var(--accent)}
.hop .t{font-size:12px;color:var(--sub)}
.hop .ip{font-family:ui-monospace,Menlo,monospace;font-size:14px;word-break:break-all}
.arrow{margin-left:5px;border-left:2px dashed var(--line);height:14px}
.meta{font-size:13px;color:var(--sub);margin-top:6px}
.err{color:var(--bad)}
.badge{display:inline-block;font-size:12px;padding:1px 6px;border-radius:6px;border:1px solid currentColor;margin-left:6px}
.dc{color:var(--warn)}.res{color:var(--good)}
.empty{color:var(--sub);text-align:center;padding:40px 0}
</style></head><body>
<header><h1>节点拓扑</h1>
<div class="bar"><select id="grp"></select><input id="q" placeholder="搜索节点"></div>
<div class="bar" style="margin-top:8px"><button id="all">探测当前列表</button><span style="flex:1"></span></div>
<div class="local" id="local">本机出口：查询中…</div>
</header>
<main id="list"><div class="empty">加载中…</div></main>
<script>
const $=s=>document.querySelector(s);
let data={proxies:[],groups:[]},cache={};
const esc=s=>String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function owner(o){if(!o)return"未知";if(o.private)return esc(o.org);
 const where=[o.countryName||o.country,o.region,o.city].filter(Boolean).filter((v,i,a)=>a.indexOf(v)===i).join(" ");
 let s=esc(where)+(o.asn?" · "+esc(o.asn):"")+((o.isp||o.org)?" · "+esc(o.isp||o.org):"");
 if(o.type){const dc=o.datacenter||/hosting|business/i.test(o.type);s+='<span class="badge '+(dc?"dc":"res")+'">'+(dc?"机房":(/isp/i.test(o.type)?"家宽/运营商":esc(o.type)))+"</span>"}
 return s+'<div class="t">数据来源：'+esc(o.source||"")+"</div>"}
function render(r){if(!r)return"";
 let h="";if(r.error)h+='<div class="err">'+esc(r.error)+"</div>";
 h+='<div class="hop"><div class="dot" style="background:var(--sub)"></div><div><div class="t">本机</div><div>'+($("#local").dataset.ip?esc($("#local").dataset.ip):"—")+"</div></div></div>";
 (r.chain||[]).forEach(c=>{h+='<div class="arrow"></div><div class="hop"><div class="dot" style="background:var(--warn)"></div><div><div class="t">前置代理</div><div>'+esc(c)+"</div></div></div>"});
 h+='<div class="arrow"></div><div class="hop"><div class="dot"></div><div><div class="t">入口（Surge 实际连接的服务器）</div><div class="ip">'+esc(r.entryIP||"未知")+"</div><div>"+owner(r.entry)+"</div></div></div>";
 h+='<div class="arrow"></div><div class="hop"><div class="dot" style="background:var(--good)"></div><div><div class="t">出口（访问网站时的 IP）</div><div class="ip">'+esc(r.exitIP||"未知")+"</div><div>"+owner(r.exit)+"</div></div></div>";
 h+='<div class="meta">'+[r.relay,r.latency!=null?"延迟 "+r.latency+" ms":"",r.colo?"Cloudflare 机房 "+esc(r.colo):"",r.finalPolicy&&r.finalPolicy!==r.policy?"实际策略 "+esc(r.finalPolicy):""].filter(Boolean).join(" · ")+'</div>';
 return h}
function members(){const g=$("#grp").value;let list=g==="__all__"?data.proxies:((data.groups.find(x=>x.name===g)||{}).members||[]);
 const q=$("#q").value.trim().toLowerCase();return list.filter(n=>!q||n.toLowerCase().includes(q))}
function draw(){const g=data.groups.find(x=>x.name===$("#grp").value);const list=members();
 if(!list.length){$("#list").innerHTML='<div class="empty">没有节点</div>';return}
 $("#list").innerHTML=list.map(n=>'<div class="node'+(cache[n]?" open":"")+'" data-n="'+esc(n)+'"><div class="head"><span class="n">'+esc(n)+"</span>"+(g&&g.selected===n?'<span class="tag sel">当前</span>':"")+'<span class="tag">'+(cache[n]?(cache[n].loading?"探测中…":(cache[n].error&&!cache[n].entryIP?"失败":(cache[n].latency+" ms"))):"点击探测")+'</span></div><div class="body">'+(cache[n]&&!cache[n].loading?render(cache[n])+'<button class="ghost" data-re="1">重新探测</button>':"")+"</div></div>").join("")}
async function probe(n){cache[n]={loading:true};draw();
 try{const r=await fetch("/api/probe?policy="+encodeURIComponent(n)).then(x=>x.json());cache[n]=r}catch(e){cache[n]={error:String(e)}}draw()}
$("#list").addEventListener("click",e=>{const el=e.target.closest(".node");if(!el)return;const n=el.dataset.n;
 if(e.target.dataset.re||!cache[n])probe(n);else el.classList.toggle("open")});
$("#grp").addEventListener("change",draw);$("#q").addEventListener("input",draw);
$("#all").addEventListener("click",async()=>{const list=members().filter(n=>!/^(DIRECT|REJECT|REJECT-TINYGIF|REJECT-DROP|REJECT-NO-DROP)$/.test(n));
 let i=0;const worker=async()=>{while(i<list.length){await probe(list[i++])}};await Promise.all([worker(),worker(),worker()])});
const want=new URLSearchParams(location.search).get("policy");
fetch("/api/policies").then(r=>r.json()).then(d=>{data=d;
 $("#grp").innerHTML='<option value="__all__">全部节点</option>'+d.groups.map(g=>'<option value="'+esc(g.name)+'">'+esc(g.name)+"</option>").join("");
 if(want){$("#q").value=want;draw();probe(want)}else draw()})
 .catch(e=>$("#list").innerHTML='<div class="empty err">读取节点失败：'+esc(e)+"</div>");
fetch("/api/local").then(r=>r.json()).then(o=>{$("#local").dataset.ip=o.ip||"";
 $("#local").innerHTML="本机出口："+(o.error?'<span class="err">'+esc(o.error)+"</span>":esc(o.ip)+" · "+owner(o).replace(/<div[^]*$/,""))});
</script></body></html>`;
