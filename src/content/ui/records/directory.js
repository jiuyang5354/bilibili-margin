const BILI_ORIGIN='https://www.bilibili.com'
const BV_RE=/^BV[0-9A-Za-z]{10}$/i
const VIDEO_RE=/^\/(?:[a-z]{2}(?:-[A-Za-z]{2,4})?\/)?video\/(BV[0-9A-Za-z]{10})\/?$/i
const LIST_RE=/^\/(?:[a-z]{2}(?:-[A-Za-z]{2,4})?\/)?list\/(ml(\d+)|watchlater|\d+)\/?$/i

export function normalizeBvid(raw){
  if(typeof raw!=='string'||!BV_RE.test(raw))return ''
  return 'BV'+raw.slice(2)
}
export function parseListMediaId(href){
  try{
    const url=new URL(href,BILI_ORIGIN)
    if(url.origin!==BILI_ORIGIN||url.protocol!=='https:'||url.username||url.password)return ''
    return LIST_RE.exec(url.pathname)?.[2]||''
  }catch{return ''}
}
export function parseTrackUrl(href){
  try{
    const url=new URL(href,BILI_ORIGIN)
    if(url.origin!==BILI_ORIGIN||url.protocol!=='https:'||url.username||url.password)return null
    const rawP=url.searchParams.get('p')
    const p=rawP&&/^[1-9]\d*$/.test(rawP)&&Number.isSafeInteger(Number(rawP))?Number(rawP):1
    const videoMatch=VIDEO_RE.exec(url.pathname)
    if(videoMatch)return {bvid:normalizeBvid(videoMatch[1]),p,oid:'',mediaId:'',isList:false}
    const listMatch=LIST_RE.exec(url.pathname)
    if(!listMatch)return null
    const bvid=normalizeBvid(url.searchParams.get('bvid')||'')
    const rawOid=url.searchParams.get('oid')||''
    const oid=/^[1-9]\d*$/.test(rawOid)?rawOid:''
    return {bvid,p,oid,mediaId:listMatch[2]||'',isList:true}
  }catch{return null}
}
export function folderItemOf(m){
  if(!m||m.type!==2||m.attr!=null&&m.attr!==0)return null
  const bvid=normalizeBvid(m.bvid)
  if(!bvid)return null
  const rawAid=String(m.id??'')
  const rawCid=String(m.ugc?.first_cid??'')
  const pageCount=Number(m.page)
  return {
    bvid,
    aid:/^[1-9]\d*$/.test(rawAid)?rawAid:'',
    title:typeof m.title==='string'&&m.title.trim()?m.title.trim():bvid,
    author:typeof m.upper?.name==='string'?m.upper.name.trim():'',
    pic:typeof m.cover==='string'?m.cover:'',
    duration:Number(m.duration)||0,
    pageCount:Number.isSafeInteger(pageCount)&&pageCount>1?pageCount:1,
    views:Number(m.cnt_info?.play)||0,
    firstCid:/^[1-9]\d*$/.test(rawCid)?rawCid:'',
  }
}
export function partsOf(data,bvid){
  const raw=Array.isArray(data.pages)&&data.pages.length?data.pages:[{cid:data.cid,page:1,part:data.title,duration:data.duration}]
  const pages=new Map()
  for(const p of raw){
    const i=Number(p?.page),cid=String(p?.cid??'')
    if(!Number.isSafeInteger(i)||i<1||!/^[1-9]\d*$/.test(cid)||pages.has(i))continue
    pages.set(i,{p:i,bvid,cid,t:0,title:p.part?.trim()||'P'+i,duration:Number(p.duration)||0,pic:p.first_frame})
  }
  return [...pages.values()].sort((a,b)=>a.p-b.p)
}
export function chaptersOf(player,part){
  if(player?.cid!=null&&String(player.cid)!==part.cid)throw Error('章节分 P 不一致')
  const rows=new Map()
  for(const c of Array.isArray(player?.view_points)?player.view_points:[]){
    if(!c||typeof c.content!=='string'||!Number.isFinite(c.from)||c.from<0)continue
    const at=c.from,title=c.content.trim(),until=c.to
    if(!title||part.duration&&at>=part.duration||rows.has(at))continue
    rows.set(at,{title,at,until:Number.isFinite(until)&&until>at?until:Infinity,pic:c.imgUrl||c.img_url})
  }
  const out=[...rows.values()].sort((a,b)=>a.at-b.at)
  for(const [i,row] of out.entries())row.until=Math.min(row.until,out[i+1]?.at??Infinity)
  return out
}
