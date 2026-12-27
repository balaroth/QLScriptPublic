/*
------------------------------------------
@Description: 飞蚂蚁旧衣回收 - 微信小程序静默登录 + 每日签到
cron: 37 8 * * *
------------------------------------------
变量名：fmy
变量值：wx_server 里的 openid/账号标识，多账号用 & 或换行分隔（可加 #备注）

依赖变量：
wx_server_url  默认 http://192.168.31.196:8787
wx_auth        必填，wx_server 鉴权值
------------------------------------------
契约（appid wx501990400906c9ff，host openapp.fmy90.com）：
（迁移自 YYB-GO 系抓包脚本；原脚本已是 code 登录，天然适配 smallcat 取码）

登录  POST /auth/wx/login   form: code=<wx code>&platformKey=<PK>&version=V2.00.01&vital=&partner_platform_key=
        -> code==200，token 在 data.token（新用户）或 data.userInfo.token（老用户），
        兼容 data.access_token。登录后仍必须读官方签到状态，不凭token或缺会员字段推断账号未注册
签到  POST /sign/new/do   JSON: {version:"V2.00.01", platformKey:<PK>, mini_scene:1089, partner_ext_infos:""}
        鉴权头 authorization: Bearer <token>；成功码 200，重复签回 {code:400,"今天已经签到过啦~"}

platformKey F2EE24892FBF66F0AFF8C0EB532A9394 是这家小程序的固定平台标识（原脚本硬编码）。
状态 GET /sign/new/info（公共平台参数在query）→ code200 / today_date / isSignToday(0或1)。
写响应不代官方状态，未知写先耐久记录并只读收敛；READ_ONLY不认证、不改缓存/state/锁。
不做：豆子兑换/其它任务。
------------------------------------------
*/

const { Env } = require("../tools/env.js");
const $ = new Env("飞蚂蚁旧衣回收");
const axios = require("axios");
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const WeChatServer = require("./wcs.js");

const ckName = "fmy";
const MINI_APP_ID = "wx501990400906c9ff";
const BASE = "https://openapp.fmy90.com";
const PLATFORM_KEY = "F2EE24892FBF66F0AFF8C0EB532A9394";
const APP_VERSION = "V2.00.01";
const TOKEN_CACHE_FILE = process.env.FMY_TOKEN_CACHE_FILE || path.join(__dirname, "fmy_token_cache.json");
const USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF";

const EP_LOGIN = "/auth/wx/login";
const EP_SIGN = "/sign/new/do";

const wechat = new WeChatServer({
    url: process.env.wx_server_url || "http://192.168.31.196:8787",
    appid: MINI_APP_ID,
    auth: process.env.wx_auth || "",
});

// 每次签到先读官方状态；GET 奖励接口也属于写。结果未知只读收敛，不靠文案判成功。
const properLock = require('proper-lockfile');
const READ_ONLY = process.env.FMY_READ_ONLY === '1';
const WRITE_STATE_FILE = process.env.FMY_WRITE_STATE_FILE || path.join(__dirname, 'fmy_write_state.json');
function today() { return new Date(Date.now() + 28800000).toISOString().slice(0, 10); }
function stateRead() {
    if (!fs.existsSync(WRITE_STATE_FILE)) return {};
    const s = JSON.parse(fs.readFileSync(WRITE_STATE_FILE, 'utf8'));
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw Error('write_state_schema');
    return s;
}
function durableState(s) {
    const bytes = Buffer.from(JSON.stringify(s, null, 2));
    const tmp = `${WRITE_STATE_FILE}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    let fd = null, dir = null;
    try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        let offset = 0;
        while (offset < bytes.length) {
            const count = fs.writeSync(fd, bytes, offset, bytes.length-offset);
            if (!Number.isInteger(count) || count <= 0) throw Error('write_state_short_write');
            offset += count;
        }
        fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
        fs.renameSync(tmp, WRITE_STATE_FILE);
        dir = fs.openSync(path.dirname(WRITE_STATE_FILE), 'r');
        fs.fsyncSync(dir); fs.closeSync(dir); dir = null;
        if (!fs.readFileSync(WRITE_STATE_FILE).equals(bytes)) throw Error('write_state_readback');
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
        if (dir !== null) { try { fs.closeSync(dir); } catch (_) {} }
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
}
async function confirmedSign(task) {
    if (READ_ONLY) {
        const before = await task.authority();
        task.log(before.signed ? '今日已签到（官方状态确认，零写）' : '官方状态未签 [READ_ONLY]，零写');
        return;
    }
    let compromised = null;
    const release = await properLock.lock(WRITE_STATE_FILE, { realpath: false, retries: 0, stale: 120000, update: 2000,
        onCompromised: e => { compromised = e; } });
    try {
        const key = crypto.createHash('sha256').update(`${task.account.openid}::daily-sign`).digest('hex');
        const states = stateRead(), entry = states[key];
        let st = entry && entry.date === today() ? entry : null;
        if (st && (!['attempting','unknown','failed','success'].includes(st.status) || !Number.isInteger(st.attempts) || st.attempts < 0 || st.attempts > 2)) throw Error('write_state_entry_schema');
        let before = await task.authority(true);
        if (before.signed) { if(st && st.status!=='success'){ st.status='success'; st.confirmedAt=new Date().toISOString(); durableState(states); } task.log('今日已签到（官方状态确认，零写）'); return; }
        if (st && st.status === 'success') throw Error('authority_conflicts_with_saved_success');
        if (st && st.attempts >= 2) throw Error('write_result_unknown_two_attempts_authority_unsigned');
        if (st && st.attempts === 1) {
            if (!['attempting','unknown'].includes(st.status) && !(st.status==='failed' && st.recoverable===true)) throw Error('previous_write_rejected_authority_unsigned');
            const last = Date.parse(st.startedAt);
            if (!Number.isFinite(last) || Date.now()-last < 1800000) throw Error('write_result_unknown_cooling');
            await new Promise(r=>setTimeout(r, 1000));
            before = await task.authority();
            if (before.signed) { st.status='success'; st.confirmedAt=new Date().toISOString(); durableState(states); task.log('今日已签到（双读官方确认，零写）'); return; }
        }
        if (compromised) throw compromised;
        const startedAt = new Date().toISOString();
        st = { date: today(), attempts: (st?.attempts || 0)+1, status: 'attempting', startedAt };
        states[key] = st; durableState(states);
        if (compromised) throw compromised;
        let writeResponse, writeError;
        try { writeResponse = await task.sendSignOnce(); } catch (e) { writeError = e; }
        let after;
        try { after = await task.authority(); } catch (_) {}
        st.status = after?.signed === true ? 'success' : 'unknown';
        st.confirmedAt = after?.signed === true ? new Date().toISOString() : null;
        durableState(states);
        if (st.status !== 'success') throw Error(`sign_receipt_unknown_authority_not_signed${writeError ? '_transport' : ''}`);
        task.log('签到成功，官方状态后验已签');
    } finally { await release(); }
}

// JWT expiry is only a local cache invalidation hint, never proof of authentication.
// Expired tokens can still receive a public-looking HTTP 200 sign-info response.
function cachedTokenExpired(value, now = Date.now()) {
    if (typeof value !== 'string') return false;
    const parts = value.split('.');
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return false;
    try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp * 1000 <= now;
    } catch (_) { return false; }
}

function readCache() {
    try {
        if (!fs.existsSync(TOKEN_CACHE_FILE)) return {};
        return JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, "utf8")) || {};
    } catch (e) {
        return {};
    }
}

function writeCache(cache) {
    try {
        fs.writeFileSync(TOKEN_CACHE_FILE, JSON.stringify(cache, null, 2), "utf8");
    } catch (e) {
        $.log(`写入token缓存失败: ${e.message || e}`);
    }
}

function parseAccount(raw = "") {
    const [id, remark] = String(raw).split("#").map((s) => (s || "").trim());
    return { openid: id, remark: remark || "" };
}

function short(v, n = 200) {
    const t = typeof v === "string" ? v : JSON.stringify(v);
    return !t ? "" : t.length > n ? `${t.slice(0, n)}...` : t;
}

function form(obj) {
    return Object.entries(obj)
        .map(([k, v]) => `${k}=${encodeURIComponent(v === undefined || v === null ? "" : v)}`)
        .join("&");
}

const isOk = (res) => res?.code === 200;
const msgOf = (res) => res?.message || res?.msg || short(res);
let accountExecutionFailures = 0;
class Task {
    constructor(raw) {
        this.index = $.userIdx++;
        this.account = parseAccount(raw);
        this.token = "";
    }

    log(text) {
        $.log(`账号[${this.index}]${this.account.remark ? `[${this.account.remark}]` : ""} ${text}`);
    }

    commonParams() { return { version: APP_VERSION, platformKey: PLATFORM_KEY, mini_scene: 1089, partner_ext_infos: "" }; }
    async request(apiPath, { method = "POST", body = null, formBody = null } = {}) {
        const headers = { "User-Agent": USER_AGENT, "device-version": "Windows 10 x64", "device-model": "microsoft",
            Accept: "*/*", xweb_xhr: "1", Referer: `https://servicewechat.com/${MINI_APP_ID}/546/page-frame.html`,
            "Content-Type": formBody ? "application/x-www-form-urlencoded" : "application/json",
            ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) };
        const count = method === 'GET' ? 2 : 1;
        for (let i=0;i<count;i++) {
            try {
                const res = await axios.request({ method, url: `${BASE}${apiPath}`,
                    data: method==='GET' ? undefined : formBody ? form(formBody) : (body || {}),
                    params: method==='GET' ? this.commonParams() : undefined, headers,
                    timeout: 20000, maxRedirects:0, validateStatus:()=>true });
                if (method==='GET' && [408,429,500,502,503,504].includes(res.status) && i+1<count) {
                    await new Promise(r=>setTimeout(r,1000)); continue;
                }
                if ((res.status!==200 && !(method==='GET' && res.status===401 && res.data?.code===401)) || !res.data || typeof res.data!=='object' || Array.isArray(res.data))
                    throw Object.assign(Error(`request_http_${res.status}`),{httpStatus:res.status});
                return res.data;
            } catch(e) {
                if(method!=='GET' || i+1>=count || !['ECONNRESET','ECONNABORTED','ETIMEDOUT','EAI_AGAIN','EPIPE'].includes(e.code))throw e;
                await new Promise(r=>setTimeout(r,1000));
            }
        }
    }
    /** wcs.getCode 在 status:false 时也 resolve，必须自己判失败，否则取码限流会被误报成登录失败 */
    async getCode() {
        const { data } = await wechat.getCode(this.account.openid);
        if (data && data.status === false) {
            throw new Error(`wx_server 取code失败: ${data.message || short(data)}`);
        }
        const code = data?.data?.code || data?.code;
        if (!code || typeof code !== "string") throw new Error(`wx_server 未返回 code: ${short(data)}`);
        return code;
    }

    async login() {
        const code = await this.getCode();
        const res = await this.request(EP_LOGIN, {
            formBody: { code, platformKey: PLATFORM_KEY, version: APP_VERSION, vital: "", partner_platform_key: "" },
        });
        if (!isOk(res)) throw new Error(`登录失败: ${msgOf(res)}`);
        const d = res.data || {};
        this.token = String(d.token || (d.userInfo || {}).token || d.access_token || "");
        if (!this.token) throw new Error(`登录未返回 token: ${short(res)}`);
        const cache = readCache();
        cache[this.account.openid] = { token: this.token, updatedAt: new Date().toISOString() };
        writeCache(cache);
        this.log("登录成功，后续按官方状态验真");
    }

    async authority(allowRefresh=false) {
        let res=await this.request('/sign/new/info',{method:'GET'});
        if(allowRefresh && !READ_ONLY && [401,504].includes(res?.code)) {
            this.token=''; await this.login(); res=await this.request('/sign/new/info',{method:'GET'});
        }
        const d=res?.data;
        if(res?.code!==200 || !d || typeof d!=='object' || ![0,1].includes(d.isSignToday) || d.today_date!==today() ||
            !Number.isInteger(d.continuaDays) || d.continuaDays<0 || !Array.isArray(d.rewardRule) || d.rewardRule.length!==7)
            throw Error('sign_authority_invalid');
        return { signed:d.isSignToday===1, count:d.continuaDays, date:d.today_date };
    }
    async sendSignOnce() { return this.request(EP_SIGN,{body:this.commonParams()}); }
    async sign() { return confirmedSign(this); }

    async ensureLogin() {
        const cached = readCache()[this.account.openid] || {};
        if (!this.token && cached.token) {
            if (!cachedTokenExpired(cached.token)) {
                this.token = cached.token;
                this.log("使用缓存token");
                return;
            }
            this.log("缓存token已到期，需重新通过官方登录获取会话");
            if (READ_ONLY) throw Error("readonly_cached_login_expired");
        }
        if (!this.token) { if(READ_ONLY)throw Error("readonly_requires_valid_cached_login"); await this.login(); }
    }

    async run() {
        try {
            if(!this.account.openid)throw Error('missing_account');
            await this.ensureLogin(); await this.sign();
        } catch(e) { accountExecutionFailures++; this.log(`执行失败: ${e.code||e.message||'account_execution_failed'}`); }
    }
}

!(async () => {
    $.checkEnv(ckName);
    if (!$.userCount) {
        accountExecutionFailures++; $.log(`未找到变量 ${ckName}`);
        return;
    }
    for (let i = 0; i < $.userList.length; i++) {
        await new Task($.userList[i]).run();
        if (i < $.userList.length - 1) await $.wait(1500, 3000);
    }
})()
    .catch(e=>{accountExecutionFailures++; $.log(e.code||e.message||'script_exception');})
    .finally(async()=>{
        $.log(`[QLRUN_RESULT] ${accountExecutionFailures?'FAILURE retryable=0':'SUCCESS'} reason=official_sign_authority failed=${accountExecutionFailures}`);
        if(!accountExecutionFailures)return $.done();
        process.exitCode=1; await $.sendMsg();
    });
