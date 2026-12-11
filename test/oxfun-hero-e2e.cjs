// 用 headless Edge 注入 window.ngdm mock，验证前端 OXFUN 逻辑
const path=require("path"),fs=require("fs"),http=require("http");
const {execFile}=require("child_process");
const {PhpBackend}=require("../electron/php.cjs");
const {OxfunHero}=require("../electron/oxfun-hero.cjs");
const os=require("os");
const ROOT=process.cwd();
const EDGE="C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const php=new PhpBackend({root:ROOT,phpDir:path.join(ROOT,"vendor","php"),siteDir:path.join(ROOT,"site")});
const hero=new OxfunHero({cacheFile:path.join(os.tmpdir(),"mock.json")});

(async()=>{
  // 预取 OXFUN banner 数据
  const all=await hero.listAll();
  console.log("OXFUN banner:", all.ok ? all.items.length+" 个" : "失败");

  const server=http.createServer(async(req,res)=>{
    const u=new URL(req.url,"http://127.0.0.1");
    const p=decodeURIComponent(u.pathname);
    if(p==="/mock.js"){
      res.writeHead(200,{"Content-Type":"text/javascript"});
      // 注入 mock ngdm
      return res.end(`
window.__mockCalls=[];
window.ngdm={
  info: async()=>({phpOk:true,mpvAvailable:false,gpu:"mock"}),
  api: async(action,params)=>{window.__mockCalls.push(action);
    const r=await fetch('/api/index.php?'+new URLSearchParams({action,...params}));
    return {ok:true,data:await r.json()};},
  oxfunHeroList: async()=>(${JSON.stringify(all.ok?{ok:true,items:all.items}:{ok:false})}),
  oxfunHero: async(name)=>({ok:false,reason:'mock'}),
  tmdbHero: async(name)=>({ok:false,reason:'mock'}),
};
window.ngdmFrameBus={onFrame:()=>{},post:()=>{}};
console.log('MOCK_READY');
`);
    }
    if(p.startsWith("/api/")){ const r=await php.request(u.searchParams.toString()); res.writeHead(r.status,{...r.headers,"Access-Control-Allow-Origin":"*"}); return res.end(r.body); }
    const roots=[path.join(ROOT,"dist"),path.join(ROOT,"site")];
    const rel=p==="/"?"index.html":p.replace(/^\/+/,"");
    for(const root of roots){ const fp=path.resolve(root,rel); if(fs.existsSync(fp)&&fs.statSync(fp).isFile()){ const ext=path.extname(fp).toLowerCase(); const mime={".html":"text/html; charset=utf-8",".js":"text/javascript; charset=utf-8",".css":"text/css; charset=utf-8"}[ext]||"application/octet-stream"; res.writeHead(200,{"Content-Type":mime}); return fs.createReadStream(fp).pipe(res); } }
    // 首页注入 mock
    const idx=path.join(ROOT,"dist","index.html");
    if(fs.existsSync(idx)){
      let html=fs.readFileSync(idx,"utf8");
      html=html.replace("<head>",'<head><script src="/mock.js"></script>');
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
      return res.end(html);
    }
    res.writeHead(404).end("404");
  });
  server.listen(0,"127.0.0.1",()=>{
    const port=server.address().port;
    const url=`http://127.0.0.1:${port}/`;
    console.log("服务:",url);
    const shot=path.join(ROOT,"poc","out","oxfun-hero-test.png");
    fs.mkdirSync(path.dirname(shot),{recursive:true});
    try{fs.unlinkSync(shot)}catch{}
    execFile(EDGE,["--headless=new","--no-sandbox","--disable-gpu","--window-size=1440,900","--virtual-time-budget=15000",`--screenshot=${shot}`,url],{timeout:60000},(e)=>{
      server.close();
      console.log("截图:", fs.existsSync(shot)?`${(fs.statSync(shot).size/1024).toFixed(0)} KB`:"失败");
      process.exit(0);
    });
  });
})();
