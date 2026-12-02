const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);
const host = '127.0.0.1';
const port = Number(process.env.NELLIE_MUSIC_PORT || 8765);
const address = host + ':' + port;
const cli = path.join(__dirname, 'node_modules/@music163/ncm-cli/dist/index.js');

const html = path.join(__dirname, '小手机.html');
const mpvHome = path.join(__dirname, 'mpv');
const mpvConfig = path.join(__dirname, 'mpv-config');
const cliEnv = {...process.env, Path:mpvHome+path.delimiter+(process.env.Path||process.env.PATH||''), MPV_HOME:mpvConfig};
let localCommands=Promise.resolve();

const allowedTracks=new Map();
const mediaSessions=new Map();
function registerMedia(result){
  if(!result?.url)return result;
  const now=Date.now();
  for(const [key,session] of mediaSessions)if(session.expires<=now)mediaSessions.delete(key);
  const key=randomUUID();
  mediaSessions.set(key,{url:result.url,expires:now+5*60*1000});
  return {url:'/api/music/media/'+key,trial:result.trial};
}
async function serveMedia(req,res,key){
  const session=mediaSessions.get(key);
  if(!session||session.expires<=Date.now()){res.writeHead(404).end();return;}
  const headers={};
  if(/^bytes=(?:\d+-\d*|-\d+)$/.test(req.headers.range||''))headers.Range=req.headers.range;
  const abort=new AbortController();
  res.once('close',()=>abort.abort());
  try{
    const upstream=await fetch(session.url,{headers,redirect:'error',signal:AbortSignal.any([abort.signal,AbortSignal.timeout(20000)])});
    const type=upstream.headers.get('content-type')||'';
    if(!upstream.ok||!upstream.body||!/^audio\//i.test(type)){
      await upstream.body?.cancel();res.writeHead(502).end();return;
    }
    res.setHeader('Content-Type',type);
    for(const name of ['content-length','content-range','accept-ranges']){
      const value=upstream.headers.get(name);
      if(value)res.setHeader(name,value);
    }
    res.writeHead(upstream.status);
    const stream=Readable.fromWeb(upstream.body);
    stream.on('error',()=>res.destroy());
    stream.pipe(res);
  }catch{
    if(!res.headersSent&&!res.destroyed)res.writeHead(502).end();
  }
}

const cliLog=path.join(os.homedir(),'.config','ncm-cli','app.log');

async function readAuthorizedAudio(before,original){
  const file=await fs.promises.open(cliLog,'r').catch(()=>null);
  if(!file)return null;
  try{
    const {size}=await file.stat();
    const offset=size>=before?before:0;
    if(size===offset)return null;
    const start=Math.max(offset,size-256*1024);
    const buffer=Buffer.alloc(size-start);
    const {bytesRead}=await file.read(buffer,0,buffer.length,start);
    for(const line of buffer.subarray(0,bytesRead).toString('utf8').split(/\r?\n/).reverse()){
      const match=line.match(/song\/detail\/get\/v2.*?→\s*(\{.*\})$/);
      if(!match)continue;
      let data;
      try{data=JSON.parse(match[1]).data;}catch{continue;}
      if(String(data?.originalId)!==original)continue;
      if(!data.playUrl)return {reason:'unavailable'};
      let url;
      try{url=new URL(data.playUrl);}catch{return {reason:'unavailable'};}
      if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.port||!/(^|\.)(music\.126\.net|music\.163\.com)$/i.test(url.hostname))return {reason:'unavailable'};
      url.protocol='https:';
      return {url:url.href,trial:Boolean(data.freeTrailFlag)};
    }
    return null;
  }finally{await file.close();}
}
async function authorizedAudio(args,original){
  const before=await fs.promises.stat(cliLog).then(info=>info.size).catch(()=>0);
  const invoke=()=>run(process.execPath,[cli,...args,'--output','json'],{
    env:cliEnv,windowsHide:true,timeout:12000,maxBuffer:1024*1024
  }).then(({stdout})=>{
    if(!stdout.trim())return null;
    try{return JSON.parse(stdout);}catch{return null;}
  }).catch(()=>null);
  // The first command can start the daemon without dispatching playback.
  // Retry while it is still alive if no response for this song arrives.
  let pending=invoke(), retryAt=Date.now()+3000, attempts=1, result;
  const deadline=Date.now()+22000;
  while(Date.now()<deadline){
    result=await readAuthorizedAudio(before,original);
    if(result)break;
    if(attempts<3&&Date.now()>=retryAt){
      const previous=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve(undefined),50))]);
      if(previous!==undefined){
        if(previous?.success===false&&/登录|授权/.test(previous.message||'')){result={reason:'login'};break;}
        attempts++;pending=invoke();retryAt=Date.now()+4000;
      }
    }
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  if(result?.url){
    await run(process.execPath,[cli,'stop','--output','json'],{env:cliEnv,windowsHide:true,timeout:4000,maxBuffer:1024*1024}).catch(()=>{});
  }
  return result||{reason:'timeout'};
}
async function localControl(params){
  const action=params.get('action');
  const id=params.get('id');
  const original=params.get('original');
  let args;
  if(action==='play'){
    if(!id||!original||allowedTracks.get(id)!==original)throw Error('Unknown track');
    args=['play','--song','--encrypted-id',id,'--original-id',original];
  }else if(['pause','resume','stop','state'].includes(action))args=[action];
  else if(action==='seek'){
    const position=Number(params.get('seconds'));
    if(!Number.isFinite(position)||position<0||position>86400)throw Error('Invalid position');
    args=['seek',String(position)];
  }else throw Error('Unknown action');
  const execute=async()=>{
    if(action==='play')return registerMedia(await authorizedAudio(args,original));
    const {stdout}=await run(process.execPath,[cli,...args,'--output','json'],{env:cliEnv,windowsHide:true,timeout:25000,maxBuffer:1024*1024});
    const response=stdout.trim()?JSON.parse(stdout):null;
    if(response?.success===false)throw Error('CLI rejected command');
    if(action!=='state')return {accepted:true};
    const status=response?.state||{};
    return {
      status:['playing','paused'].includes(status.status)?status.status:'stopped',
      position:Number(status.position)||0,
      duration:Number(status.duration||status.currentTrack?.duration)||0
    };
  };
  const result=localCommands.then(execute,execute);
  localCommands=result.catch(()=>{});
  return result;
}

let inflight;
let cache;
let expires = 0;


async function query(args) {
  const { stdout } = await run(process.execPath, [cli, ...args, '--output', 'json'], {
    windowsHide:true, timeout:25000, maxBuffer:4*1024*1024
  });
  const result=JSON.parse(stdout);
  if(Number(result.code)!==200)throw Error('Unexpected NetEase response');
  return result.data;
}
function coverUrl(input){
  try{
    const url=new URL(input);
    if(!['http:','https:'].includes(url.protocol)||!/(^|\.)music\.126\.net$/i.test(url.hostname))return '';
    url.protocol='https:';
    return url.href;
  }catch{return '';}
}
async function trackPage(id,offset){
  const rows=await query(['playlist','tracks','--playlistId',id,'--limit','30','--offset',String(offset)]);
  if(!Array.isArray(rows))throw Error('Unexpected tracks response');
  for(const row of rows){if(/^[0-9a-f]{32}$/i.test(row.id)&&/^\d+$/.test(String(row.originalId)))allowedTracks.set(row.id,String(row.originalId));}
  return {
    more:rows.length===30,
    tracks:rows.filter(row=>typeof row.name==='string'&&/^[0-9a-f]{32}$/i.test(row.id)).map(row=>({
      id:row.id, title:row.name, artist:(row.artists||[]).map(a=>a.name).join('、'),
      originalId:/^\d+$/.test(String(row.originalId))?String(row.originalId):'',
      cover:coverUrl(row.coverImgUrl), vip:row.vipFlag===true||Number(row.songFee)===1
    }))
  };
}

async function publicSongAudio(id){
  const url='https://music.163.com/song/media/outer/url?id='+id+'.mp3';
  try{
    const response=await fetch(url,{headers:{Range:'bytes=0-31'},signal:AbortSignal.timeout(9000)});
    const type=response.headers.get('content-type')||'';
    const resolved=new URL(response.url);
    const allowed=['http:','https:'].includes(resolved.protocol)&&/(^|\.)(music\.126\.net|music\.163\.com)$/i.test(resolved.hostname);
    await response.body?.cancel();
    if(response.status>=500||response.status===429)return {url:'',reason:'upstream'};
    if(!response.ok||!allowed||!type.startsWith('audio/'))return {url:'',reason:'unavailable'};
    if(resolved.protocol==='http:'){
      resolved.protocol='https:';
      const secure=await fetch(resolved,{headers:{Range:'bytes=0-31'},redirect:'error',signal:AbortSignal.timeout(9000)});
      const audio=secure.ok&&(secure.headers.get('content-type')||'').startsWith('audio/');
      await secure.body?.cancel();
      if(!audio)return {url:'',reason:secure.status>=500||secure.status===429?'upstream':'unavailable'};
    }
    return {url:resolved.href};
  }catch{return {url:'',reason:'upstream'};}
}
async function songDetails(id){
  const [lyric,comments]=await Promise.allSettled([
    query(['song','lyric','--songId',id]),
    query(['comment','list-hot','--type','song','--resourceId',id,'--limit','20','--offset','0'])
  ]);
  return {
    lyrics:lyric.status==='fulfilled'?(lyric.value?.lyric||lyric.value?.txtLyric||''):'',
    comments:comments.status==='fulfilled'?(comments.value?.records||[]).filter(row=>typeof row.content==='string').map(row=>({
      text:row.content, likes:Number(row.likedCount)||0, author:row.creator?.nickname||row.creator?.nickName||''
    })):[],
    lyricsError:lyric.status==='rejected', commentsError:comments.status==='rejected'
  };
}
async function playlistGroup(kind) {
  const records = [];
  for (let offset = 0; ; offset += 100) {
    const data=await query(['playlist',kind,'--limit','100','--offset',String(offset)]);
    if(!Array.isArray(data?.records))throw Error('Unexpected playlists response');
    const rows=data.records;
    records.push(...rows);
    const count=Number(data.recordCount);
    if (rows.length < 100 || (Number.isFinite(count) && records.length >= count)) break;
  }
  return records.filter(row => typeof row.name === 'string').map(row => ({
    name: row.name,
    count: Number(row.trackCount) || 0,
    id:row.id, cover:coverUrl(row.coverImgUrl)
  }));
}

function playlists() {
  if (cache && Date.now() < expires) return Promise.resolve(cache);
  if (!inflight) {
    inflight = Promise.all([playlistGroup('created'), playlistGroup('collected')])
      .then(([created, collected]) => {
        cache = { created, collected };
        expires = Date.now() + 30000;
        return cache;
      }).finally(() => { inflight = undefined; });
  }
  return inflight;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const control=req.url?.startsWith('/api/music/local?');
  const expectedOrigin='http://'+address;
  const badControl=control&&(req.method!=='POST'||req.headers.origin!==expectedOrigin||req.headers['x-nellie-control']!=='1');
  if(req.headers.host!==address||req.headers['sec-fetch-site']==='cross-site'||badControl||(!control&&req.method!=='GET')){
    res.writeHead(403).end();
    return;
  }

  if(control){
    res.setHeader('Content-Type','application/json; charset=utf-8');
    try{res.end(JSON.stringify(await localControl(new URL(req.url,expectedOrigin).searchParams)));}
    catch{res.writeHead(502).end(JSON.stringify({error:'本机播放器暂时无法执行。'}));}
    return;
  }
  const media=req.url?.match(/^\/api\/music\/media\/([a-f0-9-]+)$/);
  if(media){await serveMedia(req,res,media[1]);return;}
  if (req.url === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    fs.createReadStream(html).on('error', () => res.end()).pipe(res);
    return;
  }
  const target=new URL(req.url,'http://'+address);
  const id=target.searchParams.get('id')||'';
  const offset=Number(target.searchParams.get('offset')||0);
  const validId=/^[0-9a-f]{32}$/i.test(id);
  const route=target.pathname;
  const audioRequest=route==='/api/music/audio'&&/^\d{1,20}$/.test(id);
  if(route!=='/api/music/playlists'&&!audioRequest&&!(validId&&(route==='/api/music/song'||(route==='/api/music/tracks'&&Number.isSafeInteger(offset)&&offset>=0&&offset<=100000)))){
    res.writeHead(404).end();
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  try {
    const data=audioRequest?await publicSongAudio(id):route==='/api/music/playlists'?await playlists():route==='/api/music/song'?await songDetails(id):await trackPage(id,offset);
    res.end(JSON.stringify(data));
  } catch {
    res.writeHead(502).end(JSON.stringify({ error: '无法读取网易云歌单。请确认 CLI 已配置并扫码授权，再检查网络连接。' }));
  }
});
server.on('error', error => {
  console.error('Nellie music:', error.code || error.name);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  const url = 'http://' + address + '/';
  console.log('Nellie: ' + url);
  if (process.argv.includes('--open')) execFile('explorer.exe', [url], () => {});
});





