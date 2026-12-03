const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const netease = require('./netease.cjs');

const run = promisify(execFile);
const host = '127.0.0.1';
const port = Number(process.env.NELLIE_MUSIC_PORT || 8765);
const address = host + ':' + port;
const cli = path.join(__dirname, 'node_modules/@music163/ncm-cli/dist/index.js');

const html = path.join(__dirname, '小手机.html');
const challengeHTML = path.join(__dirname,'netease-challenge.html');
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
  let target;
  try{target=new URL(req.url,expectedOrigin);}
  catch{res.writeHead(400).end();return;}
  const route=target.pathname;
  const challengeHost='localhost:'+port;
  if(req.headers.host===challengeHost&&req.method==='GET'&&req.url==='/api/music/qr/challenge'){
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',
      "sandbox allow-scripts allow-same-origin; frame-ancestors "+expectedOrigin+"; form-action 'none'; base-uri 'none'");
    fs.createReadStream(challengeHTML).on('error',()=>res.end()).pipe(res);
    return;
  }
  const verifyRequest=route==='/api/music/qr/verify';
  const qrRequest=route==='/api/music/qr/new'||route==='/api/music/qr/check'||verifyRequest;
  const likeRequest=route==='/api/music/like';
  const logoutRequest=route==='/api/music/account/logout';
  const statusRequest=route==='/api/music/account/status';
  const requiresPost=control||qrRequest||likeRequest||logoutRequest;
  const validMethod=requiresPost
    ? req.method==='POST'&&req.headers.origin===expectedOrigin&&req.headers['x-nellie-control']==='1'
    : req.method==='GET';
  if(req.headers.host!==address||req.headers['sec-fetch-site']==='cross-site'||!validMethod){
    res.writeHead(403).end();
    return;
  }

  if(control){
    res.setHeader('Content-Type','application/json; charset=utf-8');
    try{res.end(JSON.stringify(await localControl(target.searchParams)));}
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
  const id=target.searchParams.get('id')||'';
  const lyricRequest=route==='/api/music/lyrics';
  const commentRequest=route==='/api/music/comments';
  const dailyRequest=route==='/api/music/daily';
  const likesRequest=route==='/api/music/likes';
  if(qrRequest||route==='/api/music/search'||route==='/api/music/netease-audio'||lyricRequest||commentRequest||dailyRequest||likesRequest||likeRequest||statusRequest||logoutRequest){
    res.setHeader('Content-Type','application/json; charset=utf-8');
    const keyword=(target.searchParams.get('q')||'').trim();
    if((route==='/api/music/search'&&(!keyword||keyword.length>120))||
       ((route==='/api/music/netease-audio'||lyricRequest||commentRequest||likeRequest)&&!/^\d{1,20}$/.test(id))||
       (likeRequest&&!['true','false'].includes(target.searchParams.get('liked')))){
      res.writeHead(400).end(JSON.stringify({error:'请输入有效的歌曲或搜索词。'}));
      return;
    }
    try{
      let result;
      if(statusRequest)result=await netease.loginStatus();
      else if(logoutRequest)result=await netease.logout();
      else if(route==='/api/music/qr/new')result=await netease.startLogin();
      else if(route==='/api/music/qr/check')result=await netease.checkLogin(id);
      else if(verifyRequest){
        let body='';
        req.setEncoding('utf8');
        for await(const chunk of req){
          body+=chunk;
          if(body.length>16384){
            res.writeHead(413).end(JSON.stringify({error:'安全验证数据太长。'}));
            return;
          }
        }
        let proof,deviceToken;
        try{({proof,deviceToken}=JSON.parse(body));}catch{}
        const valid=value=>typeof value==='string'&&value.length<=8192&&/^[!-~]+$/.test(value);
        if(!valid(proof)||(deviceToken&&!valid(deviceToken))){
          res.writeHead(400).end(JSON.stringify({error:'安全验证结果无效，请重试。'}));
          return;
        }
        result=await netease.checkLogin(id,proof,deviceToken);
      }
      else if(route==='/api/music/search')result={tracks:await netease.search(keyword,coverUrl)};
      else if(lyricRequest)result=await netease.lyrics(id);
      else if(commentRequest)result=await netease.comments(id);
      else if(dailyRequest)result=await netease.daily(coverUrl);
      else if(likesRequest)result=await netease.likes();
      else if(likeRequest)result=await netease.setLike(id,target.searchParams.get('liked')==='true');
      else result=registerMedia(await netease.audio(id));
      res.end(JSON.stringify(result));
    }catch(error){
      const detail=verifyRequest?error.name:(error.cause?.code||error.message);
      console.warn('Nellie music:',route,detail);
      const message=error instanceof netease.LoginError?error.message:
        statusRequest?'暂时无法读取本地登录状态。':
        logoutRequest?'无法清除本地登录凭证，请重试。':
        route==='/api/music/qr/new'?'暂时连不上网易云二维码接口，请重新获取。':
        route==='/api/music/qr/check'?'暂时连不上网易云扫码确认接口。':
        route==='/api/music/search'?'暂时无法搜索网易云歌曲，请稍后重试。':
        lyricRequest?'暂时无法读取网易云歌词。':
        commentRequest?'暂时无法读取网易云热评。':
        dailyRequest?'暂时无法读取网易云每日推荐。':
        likesRequest?'暂时无法读取网易云红心状态。':
        likeRequest?'网易云未确认更新红心，请稍后重试。':
        '暂时无法获取网易云音源，请稍后重试。';
      res.writeHead(502).end(JSON.stringify({error:message,retryable:!(error instanceof netease.LoginError)}));
    }
    return;
  }
  const offset=Number(target.searchParams.get('offset')||0);
  const validId=/^[0-9a-f]{32}$/i.test(id);
  const audioRequest=route==='/api/music/audio'&&/^\d{1,20}$/.test(id);
  const validOffset=Number.isSafeInteger(offset)&&offset>=0&&offset<=100000;
  const nativeTracks=route==='/api/music/tracks'&&/^\d{1,20}$/.test(id)&&validOffset;
  if(route!=='/api/music/playlists'&&!audioRequest&&!nativeTracks&&!(validId&&(route==='/api/music/song'||(route==='/api/music/tracks'&&validOffset)))){
    res.writeHead(404).end();
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  try {
    let data;
    if(route==='/api/music/playlists')data=await netease.playlists(coverUrl)??await playlists();
    else if(nativeTracks)data=await netease.playlistTracks(id,offset,coverUrl);
    else if(audioRequest)data=await publicSongAudio(id);
    else if(route==='/api/music/song')data=await songDetails(id);
    else data=await trackPage(id,offset);
    res.end(JSON.stringify(data));
  } catch (error) {
    const message=error instanceof netease.LoginError?error.message:'无法读取网易云歌单，请确认小手机已登录网易云后重试。';
    res.writeHead(502).end(JSON.stringify({ error: message }));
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





