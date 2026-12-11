const path=require("path"),os=require("os"),fs=require("fs");
const {OxfunHero,normalizeName}=require("../electron/oxfun-hero.cjs");
(async()=>{
  const cacheFile=path.join(os.tmpdir(),"ngdm-oxfun-test-cache.json");
  try{fs.unlinkSync(cacheFile)}catch{}
  const h=new OxfunHero({cacheFile});

  console.log("=== 1. 拉取 banner 素材 ===");
  const all=await h.listAll();
  if(!all.ok){console.log("失败:",all.reason);process.exit(1)}
  console.log(`  拿到 ${all.items.length} 个 banner:`);
  for(const it of all.items){
    console.log(`    [${it.oxId}] "${it.animeName||it.title}" norm="${it.norm}"`);
    console.log(`      bg=${it.pic_bg?"✓":"✗"} fg=${it.pic_fg?"✓":"✗"} logo=${it.pic_logo?"✓":"✗"}`);
  }

  console.log("\n=== 2. 按名称匹配 ===");
  const tests=all.items.map(x=>x.animeName||x.title).filter(Boolean).concat([
    "飙马野郎 JOJO的奇妙冒险",
    "飙马野郎",
    "JOJO的奇妙冒险",
    "兽王武神丹帝拜恩",
    "不存在的番剧XYZ",
  ]);
  for(const name of tests){
    const r=await h.resolveHero(name);
    const mark=r.ok?"✓":"✗";
    console.log(`  ${mark} "${name}"`);
    if(r.ok){
      console.log(`      bg:   ${r.pic_bg.slice(-45)}`);
      console.log(`      fg:   ${r.pic_fg.slice(-45)}`);
      console.log(`      logo: ${r.pic_logo.slice(-45)}`);
      if(r.cached) console.log(`      (来自缓存)`);
    } else console.log(`      ${r.reason}`);
  }

  console.log("\n=== 3. 缓存验证 ===");
  const c=JSON.parse(fs.readFileSync(cacheFile,"utf8"));
  console.log(`  缓存条目: ${Object.keys(c).length}`);
  const again=await h.resolveHero(tests[0]);
  console.log(`  第二次调用 cached=${again.cached===true?"✓":"✗"}`);

  console.log("\n=== 4. normalizeName ===");
  for(const n of ["转生就是剑 第二季","【我推的孩子】第二季","Re:Zero Season 2","JOJO的奇妙冒险（2026）"]){
    console.log(`  "${n}" → "${normalizeName(n)}"`);
  }
})();
