import fs from "node:fs"
const X=p=>({url:"http://"+p,apiKey:"k"}); const C="/tmp/cred.json"
fs.writeFileSync(C,JSON.stringify({jellyseerr:X("seerr"),sonarr:X("sonarr"),radarr:X("radarr"),prowlarr:X("p"),jellyfin:X("jellyfin")})); process.env.SANCTUARY_MEDIA_CREDENTIALS=C
const m=await import(process.argv[2])
let series=[],movies=[],jf=[],down=[],calls=[]
const show={id:70,title:"Paper Lantern",year:2015,tmdbId:1001,tvdbId:7,monitored:true,seasons:[],statistics:{episodeFileCount:0,episodeCount:4}}, film={id:71,title:"Glass Orchard",year:2012,tmdbId:1001,hasFile:false,monitored:true}
const jShow={Id:"j1",Name:"Paper Lantern",Type:"Series",ProviderIds:{Tmdb:"1001"}}, jFilm={Id:"j2",Name:"Glass Orchard",Type:"Movie",ProviderIds:{Tmdb:"1001"}}
globalThis.fetch=async(u)=>{u=String(u);calls.push(u);const j=(b,s=200)=>({ok:s<400,status:s,json:async()=>b,text:async()=>JSON.stringify(b),headers:new Map()})
 const h=new URL(u).host,p=new URL(u).pathname; if(down.includes(h))return j({},503)
 if(h==="seerr")return j(p.endsWith("/request")||p.endsWith("/search")?{results:[],pageInfo:{results:0}}:{})
 if(h==="sonarr"){if(p.endsWith("/series"))return j(series);if(/series\/70$/.test(p))return j(show);if(p.endsWith("/queue"))return j({records:[]});return j([])}
 if(h==="radarr"){if(p.endsWith("/movie"))return j(movies);if(/movie\/71$/.test(p))return j(film);if(p.endsWith("/queue"))return j({records:[]});return j([])}
 if(h==="jellyfin"){const t=new URL(u).searchParams.get("IncludeItemTypes");return j({Items:jf.filter(i=>!t||t.split(",").includes(i.Type))})}
 return j([])}
const go=async(label,a,fn=m.mediaRequestStatus)=>{calls=[];const o=await fn({tmdb_id:1001,...a}).catch(e=>({threw:e.message}));const b=o.before??o
 console.log(label,JSON.stringify(a),"\n   =>",o.result??"",o.threw??b.reason??"found",b.request?.title??"",(b.library_matches??[]).map(c=>c.title).join("+"),"|",b.note??"","|",JSON.stringify(b.notes??[]),b.episode_asked??"",`[${calls.length} calls]`)}
for(const [name,set] of [["show tracked",()=>{series=[show];movies=[];jf=[jFilm]}],["film tracked",()=>{series=[];movies=[film];jf=[jShow]}]]){
 set();down=[]
 for(const a of [{}, {title:"latest episode of Paper Lantern",kind:"series"},{title:"Kite"},{title:"Paper Lantern"},{title:"Glass Orchard"},{title:"latest episode of Paper Lantern"},{title:"Paper Lantern S01E02"},{kind:"movie"},{kind:"series"}]) await go(name,a)
 await go(name+" fix",{action:"report_only"},m.mediaDiagnoseAndFix)
 for(down of [["seerr"],["jellyfin"],["radarr"],["sonarr"]]) await go(name+" DOWN "+down,{})
}
process.exit(0)
