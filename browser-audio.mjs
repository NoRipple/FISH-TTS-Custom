// Minimal MessagePack encoder. POST /v1/tts only accepts application/json and
// application/msgpack, and the reference audio is binary, so the one-shot clone
// body has to be MessagePack. The official JS SDK does exactly this: it packs
// {text, audio: Uint8Array} with @msgpack/msgpack and sends application/msgpack.
function msgpackString(value) {
    const bytes=new TextEncoder().encode(value), size=bytes.length;
    const head=size<32 ? Uint8Array.of(0xa0 | size)
        : size<256 ? Uint8Array.of(0xd9,size)
        : size<65536 ? Uint8Array.of(0xda,size>>>8,size&0xff)
        : Uint8Array.of(0xdb,size>>>24,(size>>>16)&0xff,(size>>>8)&0xff,size&0xff);
    const out=new Uint8Array(head.length+size);out.set(head);out.set(bytes,head.length);return out;
}
function msgpackValue(value) {
    if(typeof value==='string')return msgpackString(value);
    if(value instanceof Uint8Array)return msgpackBinary(value);
    if(typeof value==='boolean')return Uint8Array.of(value?0xc3:0xc2);
    if(Array.isArray(value))return msgpackArray(value);
    return msgpackMap(value);
}
function msgpackBinary(bytes) {
    const size=bytes.length;
    const head=size<256 ? Uint8Array.of(0xc4,size)
        : size<65536 ? Uint8Array.of(0xc5,size>>>8,size&0xff)
        : Uint8Array.of(0xc6,size>>>24,(size>>>16)&0xff,(size>>>8)&0xff,size&0xff);
    const out=new Uint8Array(head.length+size);out.set(head);out.set(bytes,head.length);return out;
}
function msgpackArray(items) {
    const parts=items.map(msgpackValue);
    const head=parts.length<16 ? Uint8Array.of(0x90 | parts.length)
        : parts.length<65536 ? Uint8Array.of(0xdc,parts.length>>>8,parts.length&0xff)
        : Uint8Array.of(0xdd,parts.length>>>24,(parts.length>>>16)&0xff,(parts.length>>>8)&0xff,parts.length&0xff);
    return concatBytes([head,...parts]);
}
function msgpackMap(object) {
    const pairs=[];
    for(const [key,value] of Object.entries(object)){
        if(value===undefined || value===null)continue;
        pairs.push(msgpackString(key),msgpackValue(value));
    }
    const count=pairs.length/2;
    const head=count<16 ? Uint8Array.of(0x80 | count)
        : Uint8Array.of(0xde,count>>>8,count&0xff);
    return concatBytes([head,...pairs]);
}
function concatBytes(parts) {
    const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));
    let offset=0;for(const part of parts){out.set(part,offset);offset+=part.length;}
    return out;
}
// One-shot clone payload: the raw reference bytes plus the exact transcript ride
// along on every convert call and Fish stores nothing server-side.
// csrfHeaders: SillyTavern's getRequestHeaders() (X-CSRF-Token). /proxy/ stopped
// being exempt from CSRF checks in SillyTavern 1.20.0, so every POST that goes
// through it now needs the token, plain voices included — not only the clone
// route to our own server plugin.
export function ttsRequest(input, apiKey, refAudio = null, csrfHeaders = null) {
    const base=new URL(input.baseUrl || 'https://api.fish.audio');
    if(base.protocol!=='https:' || base.username || base.password || base.search || base.hash) throw Error('Base URL 必须为不含账号、查询参数的 HTTPS 地址');
    base.pathname=base.pathname.replace(/\/+$/,'').replace(/\/v1$/,'')+'/';
    if(!apiKey?.trim() || /[\r\n]/.test(apiKey)) throw Error('请填写有效 API Key');
    if(!input.voice?.trim()) throw Error('请填写音色 ID');
    if(!input.text?.trim() || Array.from(input.text).length>2000) throw Error('语音文本须为 1–2000 字符');
    const model=input.model?.trim() || 's2.1-pro-free';
    if(/[\r\n]/.test(model)) throw Error('模型名称无效');
    if(base.hostname==='api.fish.audio' && !['s2.1-pro-free','s2.1-pro','s2-pro','s1','drama-3-preview'].includes(model)) throw Error('未知官方模型，请确认模型名称');
    const directUrl=new URL('v1/tts',base).href;
    const url='/proxy/'+directUrl;
    if(refAudio){
        if(!refAudio.transcript?.trim()) throw Error('一次性克隆缺少逐字稿');
        if(!refAudio.bytes?.length) throw Error('一次性克隆缺少参考音频字节');
        // Inline references are MessagePack-only, and MessagePack cannot survive
        // either the browser (no CORS from api.fish.audio) or SillyTavern's /proxy/
        // (it JSON.stringify's the parsed body). The bundled server plugin runs on
        // the SillyTavern Node process, where the official SDK handles the encoding.
        const body=JSON.stringify({
            apiKey:apiKey.trim(),
            baseUrl:base.href.replace(/\/+$/,''),
            model,
            text:input.text,
            format:'mp3',
            transcript:String(refAudio.transcript).trim(),
            mime:refAudio.type || 'audio/wav',
            filename:refAudio.filename || 'reference.wav',
            audio:refAudio.base64,
        });
        return {url:'/api/plugins/fish-voice-server/clone',baseUrl:base.href,model,clone:true,
            options:{method:'POST',headers:{...(refAudio.headers||{}),'Content-Type':'application/json'},body}};
    }
    const headers={...(csrfHeaders||{}),Authorization:'Bearer '+apiKey.trim(),model,'Content-Type':'application/json'};
    return {url,baseUrl:base.href,model,
        options:{method:'POST',headers,body:JSON.stringify({text:input.text,reference_id:input.voice.trim(),format:'mp3',latency:'normal'})}};
}
export async function audioKey(input) {
    const data=JSON.stringify([input.baseUrl,input.model,input.voice,input.language,input.speaker,input.text,input.link || null]);
    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data));
    return [...new Uint8Array(hash)].map(x=>x.toString(16).padStart(2,'0')).join('');
}
export class BrowserAudioStore {
    constructor(scope) { this.name='fish-dialogue-audio-'+scope; }
    open() {
        return this.ready ||= new Promise((resolve,reject)=>{
            const r=indexedDB.open(this.name,1);
            r.onupgradeneeded=()=>{for(const name of ['meta','audio','settings'])r.result.createObjectStore(name);};
            r.onsuccess=()=>{r.result.onversionchange=()=>r.result.close();resolve(r.result);};
            r.onerror=()=>{this.ready=null;reject(Error('浏览器音频库无法打开：'+r.error?.name));};
        });
    }
    async transaction(mode, fn, signal) {
        signal?.throwIfAborted();const db=await this.open();signal?.throwIfAborted();
        return new Promise((resolve,reject)=>{
            const tx=db.transaction(['meta','audio','settings'],mode);let value;
            const abort=()=>{try{tx.abort();}catch{}};signal?.addEventListener('abort',abort,{once:true});
            const done=()=>signal?.removeEventListener('abort',abort);
            tx.oncomplete=()=>{done();resolve(value);};
            tx.onerror=()=>{};
            tx.onabort=()=>{done();reject(signal?.aborted?new DOMException('Aborted','AbortError'):Error('音频库操作失败：'+(tx.error?.name || '事务取消')));};
            try {fn(tx,x=>value=x);}catch(e){abort();done();reject(e);}
        });
    }
    read(id) {return this.transaction('readonly',(tx,set)=>{tx.objectStore('audio').get(id).onsuccess=e=>set(e.target.result);});}
    list() {return this.transaction('readonly',(tx,set)=>{
        const all=tx.objectStore('meta').getAll(), limit=tx.objectStore('settings').get('limit');
        limit.onsuccess=()=>set({entries:all.result.sort((a,b)=>b.createdAt-a.createdAt),maxFiles:limit.result || 200,path:'当前浏览器音频库'});
    });}
    async write(input, blob, id, signal) {return this.mutate({input,blob,id},signal);}
    async setLimit(limit) {
        if(!Number.isInteger(limit)||limit<1||limit>10000)throw Error('保留数量须为 1–10000 的整数');
        return this.mutate({limit});
    }
    mutate({input,blob,id,limit},signal) {return this.transaction('readwrite',(tx,set)=>{
        const meta=tx.objectStore('meta'), audio=tx.objectStore('audio'), settings=tx.objectStore('settings');
        if(limit!==undefined)settings.put(limit,'limit');
        if(blob){audio.put(blob,id);meta.put({id,speaker:input.speaker || '',language:input.language,link:input.link || null,createdAt:Date.now(),bytes:blob.size},id);}
        const all=meta.getAll(), cap=settings.get('limit');
        cap.onsuccess=()=>{
            const entries=all.result.sort((a,b)=>a.createdAt-b.createdAt || a.id.localeCompare(b.id));
            const remove=entries.slice(0,Math.max(0,entries.length-(cap.result || 200)));
            for(const row of remove){meta.delete(row.id);audio.delete(row.id);}
            set({removed:remove.length});
        };
    },signal);}
}
export function detectAudioType(bytes) {
    const text=(start,end)=>String.fromCharCode(...bytes.slice(start,end));
    if(bytes.length>=10 && text(0,3)==='ID3' && bytes[3]>=2 && bytes[3]<=4 && bytes.slice(6,10).every(x=>x<128))return 'audio/mpeg';
    if(bytes.length>=4 && bytes[0]===255 && (bytes[1]&224)===224 && (bytes[1]&24)!==8 && (bytes[1]&6)!==0 && (bytes[2]&240)!==0 && (bytes[2]&240)!==240 && (bytes[2]&12)!==12)return 'audio/mpeg';
    if(bytes.length>=12 && text(0,4)==='RIFF' && text(8,12)==='WAVE')return 'audio/wav';
    if(bytes.length>=27 && text(0,4)==='OggS' && bytes[4]===0)return 'audio/ogg';
    if(bytes.length>=8 && text(0,4)==='fLaC')return 'audio/flac';
    return null;
}

// A saturated account answers 429; with a pool of requests in flight that is
// transient rather than a reason to drop the whole queue, so those are retried.
export const MAX_RETRIES = 2;
export const MAX_RETRY_DELAY_MS = 10000;
const RETRYABLE_STATUS = new Set([429, 503]);

export function parseRetryAfter(value, now = Date.now()) {
    if (value === null || value === undefined || value === '') return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
    const date = Date.parse(String(value));
    if (Number.isFinite(date)) return Math.max(0, Math.min(date - now, MAX_RETRY_DELAY_MS));
    return null;
}

// The server plugin answers failures as { error } so the real Fish message
// reaches the user instead of a bare HTTP status.
async function cloneAwareError(response, request) {
    if (request?.clone) {
        let message = '';
        try {
            const body = await response.json();
            message = String(body?.error || body?.message || '');
        } catch { /* a non-JSON body falls back to the generic text below */ }
        const error = Error(message || `音色服务端返回 HTTP ${response.status}`);
        error.status = response.status;
        error.retryable = false;
        return error;
    }
    return httpError(response);
}

function httpError(response) {
    const status = response.status;
    if (status === 404) return Error('HTTP 404：请启用 enableCorsProxy: true 并重启酒馆；若已开启，请检查 Base URL 和 Fish 接口。');
    const error = Error(RETRYABLE_STATUS.has(status)
        ? `Fish 返回 HTTP ${status}：请求过于频繁或服务繁忙，已自动重试仍失败；请调低并发数后重试。`
        : `Fish / CorsProxy HTTP ${status}；未自动重试，请检查 Key、额度和网络。`);
    error.status = status;
    error.retryable = RETRYABLE_STATUS.has(status);
    error.retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'));
    return error;
}

function delay(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
        const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
        const abort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
        signal?.addEventListener('abort', abort, { once: true });
    });
}

// One attempt: fetch, stream the body down, verify it really is audio.
async function fetchAudio(request, signal, update, fetcher) {
    const controller=new AbortController();let timedOut=false;
    const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
    const timer=setTimeout(()=>{timedOut=true;controller.abort();},120000);
    let reader;
    try {
        signal?.throwIfAborted();update({status:'requesting'});
        const response=await fetcher(request.url,{...request.options,signal:controller.signal,redirect:'error'});
        if(!response.ok)throw await cloneAwareError(response, request);
        const type=response.headers.get('content-type') || '';
        // Some SillyTavern versions forward the body but omit upstream Content-Type.
        // Validate headerless/generic bodies by their file signature after reading.
        reader=response.body.getReader();const chunks=[];let size=0;
        const total=Number(response.headers.get('content-length')) || null;
        for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
            if(size>25*1024*1024)throw Error('音频超过 25 MB 限制');
            chunks.push(value);update({status:'receiving',receivedBytes:size,totalBytes:total});}
        if(!size)throw Error('API 返回空音频');
        signal?.throwIfAborted();
        const received=new Blob(chunks);
        const signature=detectAudioType(new Uint8Array(await received.slice(0,32).arrayBuffer()));
        const mime=signature || (/^audio\//i.test(type)?type:null);
        if(!mime)throw Error('返回内容无法识别为音频（可能是登录页或接口错误文本）；请检查登录状态、Base URL 和模型。无需修改 cors.origin。');
        return new Blob([received],{type:mime});
    } catch(e) {
        if(signal?.aborted)throw new DOMException('Aborted','AbortError');
        if(timedOut)throw Error('Fish 请求超时（120 秒）');
        if(e instanceof TypeError)throw Error('请求失败：请检查酒馆网络、VPN 和内置 CorsProxy');
        throw e;
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort);try{await reader?.cancel();}catch{}}
}

export async function synthesizeBrowser(input,key,store,signal,update=()=>{},fetcher=fetch,loadRef=null,getHeaders=null) {
    const ref=loadRef ? await loadRef(input.voice) : null;
    const request=ttsRequest(input,key,ref,getHeaders ? getHeaders() : null);
    const normalized={...input,baseUrl:request.baseUrl,model:request.model,voice:input.voice.trim()};
    // The key includes the reference bytes identifier, otherwise a clone and a
    // plain voice with the same id would collide in the audio cache.
    const id=await audioKey({...normalized,ref:ref?.key || ''});signal?.throwIfAborted();
    const cached=await store.read(id);signal?.throwIfAborted();
    input.assetId=id;
    if(cached){input.cacheSource='disk';return cached;}
    for(let attempt=0;;attempt++){
        try {
            const blob=await fetchAudio(request,signal,update,fetcher);
            update({status:'saving'});
            await store.write(normalized,blob,id,signal);signal?.throwIfAborted();
            input.cacheSource='generated';return blob;
        } catch(e) {
            if(!e?.retryable || attempt >= MAX_RETRIES) throw e;
            // Exponential backoff, but an explicit Retry-After wins over it.
            await delay(e.retryAfterMs ?? Math.min(1000 * 2 ** attempt, MAX_RETRY_DELAY_MS), signal);
        }
    }
}
