const fs = require('node:fs/promises');
const path = require('node:path');
const { constants, createCipheriv, publicEncrypt, randomBytes, randomUUID } = require('node:crypto');
const qrcode = require('qrcode-generator');

const origin = 'https://music.163.com';
const credential = path.join(__dirname, '.netease_cred');
let activeLogin;
let logoutOperation;
const webKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB
-----END PUBLIC KEY-----`;

class LoginError extends Error {}

async function cookie() {
  const contents = await fs.readFile(credential, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  return contents.match(/^MUSIC_U=([\x21-\x3a\x3c-\x7e]+)\r?$/m)?.[1] || '';
}

async function request(endpoint, { form, session } = {}) {
  const headers = { Referer: origin + '/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };
  if (session) headers.Cookie = 'MUSIC_U=' + session + '; os=pc';
  const response = await fetch(origin + '/api/' + endpoint, {
    headers,
    method: form ? 'POST' : 'GET',
    body: form ? new URLSearchParams(form) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw Error('NetEase HTTP ' + response.status);
  return { data: await response.json(), cookies: response.headers.getSetCookie() };
}

function webForm(payload) {
  const secret = randomBytes(8).toString('hex');
  const encrypt = (value, key) => {
    const cipher = createCipheriv('aes-128-cbc', key, '0102030405060708');
    return Buffer.concat([cipher.update(value), cipher.final()]).toString('base64');
  };
  const block = Buffer.alloc(128);
  Buffer.from(secret).reverse().copy(block, 112);
  return new URLSearchParams({
    params: encrypt(encrypt(JSON.stringify({...payload, csrf_token:''}), '0CoJUm6Qyw8W8jud'), secret),
    encSecKey: publicEncrypt({ key:webKey, padding:constants.RSA_NO_PADDING }, block).toString('hex')
  });
}

async function qrRequest(login, endpoint, payload, checking = false) {
  const headers = {
    Referer: origin + '/', Origin: origin, 'x-os':'web',
    'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0',
    Cookie: Array.from(login.cookies, ([name,value])=>name+'='+value).join('; ')
  };
  if (checking) {
    headers['X-loginMethod']='QrCode';
    headers['x-login-chain-id']=login.chainId;
  }
  const response=await fetch(origin+'/weapi/login/qrcode/'+endpoint,{
    method:'POST', headers, body:webForm(payload), redirect:'error', signal:AbortSignal.timeout(12000)
  });
  const data=await response.json();
  if (!response.ok && !Number.isInteger(Number(data.code))) throw Error('NetEase QR HTTP '+response.status);
  for(const header of response.headers.getSetCookie()){
    const match=header.match(/^([\w-]+)=([^;\r\n]*)/);
    if(match)login.cookies.set(match[1],match[2]);
  }
  return data;
}

async function startLogin() {
  if(logoutOperation)await logoutOperation;
  const now=Date.now();
  const browserId=randomBytes(16).toString('hex');
  const login = {
    id:randomUUID(), expires:now+5*60*1000,
    chainId:'v1_unknown-'+randomBytes(3).readUIntBE(0,3)+'_web_login_'+now,
    cookies:new Map([['_ntes_nuid',browserId],['_ntes_nnid',browserId+'%2C'+now]])
  };
  activeLogin = login;
  const data=await qrRequest(login,'unikey',{type:1});
  const key=data.data?.unikey||data.unikey;
  if (!/^[a-zA-Z0-9-]{10,128}$/.test(key || '')) {
    throw new LoginError('网易云没有发放二维码，请重新获取。');
  }
  login.key = key;
  const code = qrcode(0, 'M');
  const query=new URLSearchParams({codekey:key,chainId:login.chainId,hdw_device:'web',hdw_appid:'web',hitExp:'1'});
  code.addData(origin+'/st/platform/scanlogin?'+query);
  code.make();
  return { id: login.id, image: code.createDataURL(5, 20) };
}

async function loginStatus(){
  if(logoutOperation)await logoutOperation;
  return {loggedIn:Boolean(await cookie())};
}

async function logout(){
  if(!logoutOperation){
    const pendingSave=activeLogin?.saving;
    activeLogin=undefined;
    logoutOperation=(async()=>{
      if(pendingSave)await pendingSave.catch(()=>{});
      await fs.rm(credential,{force:true});
    })().finally(()=>{logoutOperation=undefined;});
  }
  await logoutOperation;
  return {loggedIn:false};
}

async function saveSession(session) {
  const temporary = credential + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, 'MUSIC_U=' + session + '\n', { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, credential);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function checkLogin(id, proof, deviceToken) {
  const login = activeLogin;
  if (!login?.key || login.id !== id || login.expires <= Date.now()) return { code: 800 };
  if (login.complete) return { code: 803 };
  if (proof && (!login.verificationRequired||login.lastProof===proof)) return {code:8821};
  if (login.verificationRequired && !proof) return {code:8821};
  if (login.checking) return {code:login.code||801};
  login.checking=true;
  if(proof)login.lastProof=proof;
  try{
    return await finishLoginCheck(login,proof,deviceToken);
  }finally{login.checking=false;}
}

async function finishLoginCheck(login,proof,deviceToken){
  const payload={key:login.key,type:1,ydDeviceToken:deviceToken||login.deviceToken||''};
  if(deviceToken)login.deviceToken=deviceToken;
  if(proof)payload.secureCaptcha=proof;
  const data=await qrRequest(login,'client/login',payload,true);
  if (activeLogin !== login) return { code: 800 };
  const code = Number(data.code);
  login.code=code;
  login.verificationRequired=code===8821;
  if (code === 8821 || code === 8830) return {code};
  if (![800, 801, 802, 803].includes(code)) {
    const status = Number.isInteger(code) ? '（状态码 '+code+'）' : '';
    throw new LoginError('网易云未能确认扫码登录'+status+'，请重新获取二维码。');
  }
  if (code === 803) {
    const bodySession=typeof data.cookie==='string'?data.cookie.match(/(?:^|;\s*)MUSIC_U=([^;\s]+)/)?.[1]:undefined;
    const rawSession=bodySession||login.cookies.get('MUSIC_U')||'';
    const session=/^[\x21-\x3a\x3c-\x7e]+$/.test(rawSession)?rawSession:'';
    if (!session && !login.complete) {
      throw new LoginError('手机已确认，但网易云没有返回登录凭证。请重新扫码。');
    }
    if (session && !login.complete) {
      login.saving ||= saveSession(session).catch(error => {
        login.saving = undefined;
        throw new LoginError('手机已确认，但本地服务无法保存登录凭证。请检查项目目录的写入权限。', { cause:error });
      });
      await login.saving;
    }
    login.complete = true;
  }
  return { code };
}

async function search(keyword, coverUrl) {
  const { data } = await request('search/get', {
    session: await cookie(),
    form: { s: keyword, type: 1, limit: 20, offset: 0 }
  });
  if (Number(data.code) !== 200) throw Error('Search rejected');
  return (data.result?.songs || []).filter(song => /^\d{1,20}$/.test(String(song.id))).map(song => ({
    originalId: String(song.id),
    title: song.name,
    artist: (song.artists || []).map(artist => artist.name).join('、'),
    cover: coverUrl(song.album?.picUrl),
    vip: Number(song.fee) === 1
  }));
}

async function audio(id) {
  const session = await cookie();
  if (!session) return { reason: 'login' };
  const params = new URLSearchParams({ ids: JSON.stringify([id]), br: '128000' });
  const { data } = await request('song/enhance/player/url?' + params, { session });
  if ([301, 401].includes(Number(data.code))) return { reason: 'login' };
  if (Number(data.code) !== 200) throw Error('Audio request rejected');
  const track = data.data?.[0];
  if (!track?.url) return { reason: 'unavailable' };
  const url = new URL(track.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
      !/(^|\.)(music\.126\.net|music\.163\.com)$/i.test(url.hostname)) return { reason: 'unavailable' };
  url.protocol = 'https:';
  return { url: url.href, trial: Boolean(track.freeTrialInfo) };
}

async function lyrics(id) {
  const query = new URLSearchParams({ id, lv: 1 });
  const { data } = await request('song/lyric?' + query, { session: await cookie() });
  if (Number(data.code) !== 200) throw Error('Lyric request rejected');
  return { lyrics: typeof data.lrc?.lyric === 'string' ? data.lrc.lyric : '' };
}

async function comments(id) {
  const { data } = await request('v1/resource/comments/R_SO_4_' + id + '?limit=20&offset=0', {
    session: await cookie()
  });
  if (Number(data.code) !== 200) throw Error('Comment request rejected');
  return { comments: (data.hotComments || []).slice(0, 20).map(row => ({
    author: row.user?.nickname || '',
    text: row.content,
    likes: Number(row.likedCount) || 0
  })) };
}

async function accountRequest(endpoint, form) {
  const session = await cookie();
  if (!session) throw new LoginError('请先登录网易云。');
  const { data } = await request(endpoint, { session, form });
  if ([301, 401].includes(Number(data.code))) throw new LoginError('网易云登录凭证已失效，请重新登录。');
  return data;
}

function songTrack(song, coverUrl) {
  return {
    originalId: String(song.id),
    title: song.name,
    artist: (song.ar || []).map(artist => artist.name).join('、'),
    cover: coverUrl(song.al?.picUrl),
    vip: Number(song.fee) === 1
  };
}

async function daily(coverUrl) {
  const data = await accountRequest('v3/discovery/recommend/songs');
  if (Number(data.code) !== 200 || !Array.isArray(data.data?.dailySongs)) throw Error('Daily recommendations rejected');
  return { tracks: data.data.dailySongs.map(song => songTrack(song, coverUrl)), more: false };
}

async function likes() {
  const data = await accountRequest('song/like/get');
  if (Number(data.code) !== 200 || !Array.isArray(data.ids)) throw Error('Liked songs request rejected');
  return { ids: data.ids.map(String) };
}

async function setLike(id, liked) {
  const data = await accountRequest('song/like', {
    trackId: id, like: String(liked), time: 3, alg: 'itembased'
  });
  if (Number(data.code) !== 200) throw Error('Like update rejected');
  return { liked };
}

async function playlists(coverUrl) {
  const session = await cookie();
  if (!session) return null;
  const { data: account } = await request('nuser/account/get', { session });
  const uid = account.profile?.userId;
  if (!uid) throw new LoginError('网易云登录凭证已失效，请更新本地 MUSIC_U。');
  const groups = { created: [], collected: [] };
  const limit = 50;
  for (let offset = 0; ; offset += limit) {
    const query = new URLSearchParams({ uid, limit, offset });
    const { data } = await request('user/playlist?' + query, { session });
    if (Number(data.code) !== 200 || !Array.isArray(data.playlist)) throw Error('Playlist request rejected');
    for (const row of data.playlist) {
      const group = String(row.userId ?? row.creator?.userId) === String(uid) ? groups.created : groups.collected;
      group.push({ id: String(row.id), name: row.name, count: Number(row.trackCount) || 0, cover: coverUrl(row.coverImgUrl) });
    }
    if (!data.more || !data.playlist.length) return groups;
  }
}

async function playlistTracks(id, offset, coverUrl) {
  const session = await cookie();
  if (!session) throw new LoginError('请先登录网易云。');
  const query = new URLSearchParams({ id, n: 0, s: 0 });
  const { data } = await request('v6/playlist/detail?' + query, { session });
  if (Number(data.code) !== 200 || !Array.isArray(data.playlist?.trackIds)) throw Error('Playlist detail rejected');
  const ids = data.playlist.trackIds.slice(offset, offset + 30).map(track => track.id);
  const more = offset + 30 < data.playlist.trackIds.length;
  if (!ids.length) return { tracks: [], more };
  const { data: songs } = await request('v3/song/detail', {
    session,
    form: { c: JSON.stringify(ids.map(id => ({ id }))), ids: JSON.stringify(ids) }
  });
  if (Number(songs.code) !== 200 || !Array.isArray(songs.songs)) throw Error('Song detail rejected');
  const byId = new Map(songs.songs.map(song => [String(song.id), song]));
  const tracks = ids.map(id => byId.get(String(id))).filter(Boolean).map(song => songTrack(song, coverUrl));
  return { tracks, more };
}

module.exports = { startLogin, checkLogin, loginStatus, logout, search, audio, lyrics, comments, daily, likes, setLike, playlists, playlistTracks, LoginError };
