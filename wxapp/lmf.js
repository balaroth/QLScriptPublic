/*
------------------------------------------
@Description: 绿蜜蜂 - 微信小程序静默登录 + 每日签到
cron: 22 8 * * *
------------------------------------------
变量名：lmf
变量值：wx_server 里的 openid/账号标识，多账号用 & 或换行分隔（可加 #备注）

依赖变量：
wx_server_url  默认 http://192.168.31.196:8787
wx_auth        必填，wx_server 鉴权值
------------------------------------------
契约（appid wx6fcde446296d9588，host lmf.lvmifo.com）：
（迁移自 YYB-GO 系脚本，原脚本已 code 登录）

两级 token：
  access-token（应用级，全账号共用）：
    signature = md5(`app_id=<ID>&app_secret=<SECRET>&device_id=<dev>&rand_str=<RAND>&timestamp=<ts秒>`)
    device_id = `<ts秒><4位随机>`
    POST /api/5a60c77b79875?appType=WX_APP  form{app_id,device_id,rand_str,timestamp,signature}
        -> code==1，data.access_token
  user-token（账号级，用 wx.login code 换）：
    POST /api/5e05692405c63  头 access-token  form{code}
        -> code==1，data.utoken；无 utoken = 未注册/失败
签到  GET /api/5dca57afa379e?m=toSign  头 access-token + user-token
        -> code==1 成功（data.get_integral/get_red_packet）；已签在 msg
校验  GET /api/5dca57afa379e?m=getUserInfo -> code==1（用于校验缓存 user-token）
APP_ID/APP_SECRET/RAND_STR 是这家小程序固定应用签名常量（原脚本硬编码，非个人凭证；
微信 code2session 由 lmf.lvmifo.com 服务端完成，无需微信 AppSecret）。
注：原脚本另有自动提现(cashApply)，涉及资金转出，本迁移只做签到，不含提现。
------------------------------------------
*/

const { Env } = require("../tools/env.js");
const $ = new Env("绿蜜蜂签到");
const axios = require("axios");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const WeChatServer = require("./wcs.js");

const ckName = "lmf";
const MINI_APP_ID = "wx6fcde446296d9588";
const PAGE_VERSION = "395";
const API_BASE = "https://lmf.lvmifo.com/api";
const API_VERSION = "v1.0.0";
const APP_ID = "75762944";
const APP_SECRET = "ZNsLuCwAnnrDuQuyvTQcGpthsmASHSeG";
const RAND_STR = "lv_mi_feng_uni_app";
const ACCESS_TTL_MS = 2 * 3600 * 1000; // access-token 缓存 2 小时
const TOKEN_CACHE_FILE = process.env.LMF_TOKEN_CACHE_FILE || path.join(__dirname, "lmf_token_cache.json");
const ACCESS_KEY = "__access__";
const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF";
const REFERER = `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`;

const EP_ACCESS = "/5a60c77b79875?appType=WX_APP";
const EP_UTOKEN = "/5e05692405c63";
const EP_USERINFO = "/5dca57afa379e?m=getUserInfo";
const EP_SIGN = "/5dca57afa379e?m=toSign";

const wechat = new WeChatServer({
    url: process.env.wx_server_url || "http://192.168.31.196:8787",
    appid: MINI_APP_ID,
    auth: process.env.wx_auth || "",
});

// 每次签到先读官方状态；GET 奖励接口也属于写。结果未知只读收敛，不靠文案判成功。
const properLock = require('proper-lockfile');
const READ_ONLY = process.env.LMF_READ_ONLY === '1';
const WRITE_STATE_FILE = process.env.LMF_WRITE_STATE_FILE || path.join(__dirname, 'lmf_write_state.json');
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
        if (before.signed) { task.log('今日已签到（官方状态确认，零写）'); return; }
        if (st && st.status === 'success') throw Error('authority_conflicts_with_saved_success');
        if (st && st.attempts >= 2) throw Error('write_result_unknown_two_attempts_authority_unsigned');
        if (st && st.attempts === 1) {
            if (!['attempting','unknown'].includes(st.status) && !(st.status==='failed' && st.recoverable===true)) throw Error('previous_write_rejected_authority_unsigned');
            const last = Date.parse(st.startedAt);
            if (!Number.isFinite(last) || Date.now()-last < 1800000) throw Error('write_result_unknown_cooling');
            await new Promise(r=>setTimeout(r, 1000));
            before = await task.authority();
            if (before.signed) { task.log('今日已签到（双读官方确认，零写）'); return; }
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

function readCache() {
    try { if (!fs.existsSync(TOKEN_CACHE_FILE)) return {}; return JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, "utf8")) || {}; } catch (e) { return {}; }
}
function writeCache(c) {
    try { fs.writeFileSync(TOKEN_CACHE_FILE, JSON.stringify(c, null, 2), "utf8"); } catch (e) { $.log(`写入缓存失败: ${e.message || e}`); }
}
function parseAccount(raw = "") {
    const [id, remark] = String(raw).split("#").map((s) => (s || "").trim());
    return { openid: id, remark: remark || "" };
}
function short(v, n = 200) {
    const t = typeof v === "string" ? v : JSON.stringify(v);
    return !t ? "" : t.length > n ? `${t.slice(0, n)}...` : t;
}
function md5(s) {
    return crypto.createHash("md5").update(s, "utf8").digest("hex");
}
function buildHeaders(accessToken = "", userToken = "") {
    return {
        Accept: "*/*",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: REFERER,
        "User-Agent": UA,
        "access-token": accessToken,
        "user-token": userToken,
        version: API_VERSION,
        xweb_xhr: "1",
        lat: "",
        lng: "",
        "this-shop-id": "0",
    };
}
function formEncode(obj) {
    const p = new URLSearchParams();
    for (const k of Object.keys(obj)) p.append(k, String(obj[k]));
    return p.toString();
}

// ---- 应用级 access-token（全账号共用，带缓存/自动刷新） ----
let SHARED_ACCESS = "";
async function fetchAccessToken() {
    const timestamp = Math.floor(Date.now() / 1000);
    const deviceId = `${timestamp}${Math.floor(Math.random() * 9000) + 1000}`;
    const material =
        `app_id=${APP_ID}&app_secret=${APP_SECRET}&device_id=${deviceId}` +
        `&rand_str=${RAND_STR}&timestamp=${timestamp}`;
    const signature = md5(material);
    const body = { app_id: APP_ID, device_id: deviceId, rand_str: RAND_STR, timestamp, signature };
    const res = await axios.request({
        method: "POST", url: `${API_BASE}${EP_ACCESS}`, data: formEncode(body),
        headers: buildHeaders(), timeout: 20000, maxRedirects: 0, validateStatus: () => true,
    });
    const d = res.data || {};
    if (res.status === 200 && d.code === 1 && d.data && d.data.access_token) {
        return String(d.data.access_token);
    }
    throw new Error(`获取 access-token 失败: ${d.msg || short(d)}`);
}
async function getAccessToken(forceRefresh = false) {
    if (!forceRefresh && SHARED_ACCESS) return SHARED_ACCESS;
    const cache = readCache();
    const acc = cache[ACCESS_KEY] || {};
    if (!forceRefresh && acc.token && Number(acc.expireTime) > Date.now()) {
        SHARED_ACCESS = String(acc.token);
        return SHARED_ACCESS;
    }
    if (READ_ONLY) throw Error("readonly_requires_valid_cached_access_token");
    const token = await fetchAccessToken();
    cache[ACCESS_KEY] = { token, expireTime: Date.now() + ACCESS_TTL_MS };
    if (!READ_ONLY) writeCache(cache);
    SHARED_ACCESS = token;
    return token;
}

let otherFailures = 0;
class Task {
    constructor(raw) {
        this.index = $.userIdx++;
        this.account = parseAccount(raw);
        this.token = ""; // user-token (utoken)
    }
    log(text) {
        $.log(`账号[${this.index}]${this.account.remark ? `[${this.account.remark}]` : ""} ${text}`);
    }
    async getCode() {
        const { data } = await wechat.getCode(this.account.openid);
        if (data && data.status === false) throw new Error(`wx_server 取code失败: ${data.message || short(data)}`);
        const code = data?.data?.code || data?.code;
        if (!code || typeof code !== "string") throw new Error(`wx_server 未返回 code: ${short(data)}`);
        return code;
    }
    async fetchUserToken(accessToken, code) {
        const res = await axios.request({
            method: "POST", url: `${API_BASE}${EP_UTOKEN}`, data: formEncode({ code }),
            headers: buildHeaders(accessToken), timeout: 20000, maxRedirects: 0, validateStatus: () => true,
        });
        if (res.status !== 200 || !res.data || typeof res.data !== "object") throw Error(`login_http_${res.status}`);
        return res.data;
    }
    async login() {
        let accessToken = await getAccessToken();
        const code = await this.getCode();
        let res = await this.fetchUserToken(accessToken, code);
        // access-token 失效时刷新一次重试（换 token 需要新的 code）
        if (Number(res.code) !== 1) {
            const msg = String(res.msg || res.message || "");
            if (/access|token|签名|signature|设备|device|过期|失效|重新/i.test(msg)) {
                this.log("access-token 可能失效，刷新后重试");
                accessToken = await getAccessToken(true);
                const code2 = await this.getCode();
                res = await this.fetchUserToken(accessToken, code2);
            }
        }
        if (res.code === 1 && res.data && res.data.utoken) {
            this.token = String(res.data.utoken);
            const cache = readCache();
            cache[this.account.openid] = { token: this.token, updatedAt: new Date().toISOString() };
            if (!READ_ONLY) writeCache(cache);
            this.log("登录成功");
            return;
        }
        // 登录未成功不等于未注册；保留具体业务失败，不伪报账号状态
        throw new Error(`登录失败: 未返回有效 utoken，业务码=${res.code}`);
    }
    async validateUserToken() {
        try {
            const accessToken = await getAccessToken();
            const res = await axios.request({
                method: "GET", url: `${API_BASE}${EP_USERINFO}`,
                headers: buildHeaders(accessToken, this.token), timeout: 20000, maxRedirects: 0, validateStatus: () => true,
            });
            return res.status === 200 && res.data?.code === 1 && !!res.data.data && typeof res.data.data === "object";
        } catch (e) { return false; }
    }
    async ensureLogin() {
        const cached = readCache()[this.account.openid] || {};
        if (!this.token && cached.token) {
            this.token = cached.token;
            if (await this.validateUserToken()) { this.log("使用缓存token"); return; }
            this.log("缓存token失效，重新登录");
            this.token = "";
        }
        if (!this.token) { if (READ_ONLY) throw Error("readonly_requires_valid_cached_login"); await this.login(); }
    }
    async authority(allowRefresh = false) {
        const accessToken = await getAccessToken();
        const r = await axios.request({ method: 'GET', url: `${API_BASE}/5dca57afa379e?m=getSignInEveryDayInfo`,
            headers: buildHeaders(accessToken, this.token), timeout: 20000, maxRedirects: 0, validateStatus: () => true });
        if (allowRefresh && !READ_ONLY && r.status === 200 && r.data?.code === -14) {
            this.token = ''; await this.login(); return this.authority(false);
        }
        const d = r.data?.data;
        if (r.status !== 200 || r.data?.code !== 1 || !d || !['yes','no'].includes(d.is_sign) || !Number.isInteger(d.sign_in_day) || !Array.isArray(d.sign_data) || d.sign_data.length===0) throw Error('sign_authority_invalid');
        return { signed: d.is_sign==='yes', count: d.sign_in_day };
    }
    async sendSignOnce() {
        const accessToken = await getAccessToken();
        return axios.request({ method: 'GET', url: `${API_BASE}${EP_SIGN}`,
            headers: buildHeaders(accessToken, this.token), timeout: 20000, maxRedirects: 0, validateStatus: () => true });
    }
    async sign() { return confirmedSign(this); }
    async run() {
        if (!this.account.openid) { otherFailures++; this.log("执行失败：变量值里没有账号标识"); return; }
        try {
            await this.ensureLogin();
            await this.sign();
        } catch (e) {
            otherFailures++;
            if (String(e.message).startsWith("NO_ACCOUNT")) {
                this.log("⚠️ 该微信号还没在绿蜜蜂注册/登录，先在小程序里登录一次再跑");
                return;
            }
            this.log(`执行失败: ${e.message || e}`);
        }
    }
}

!(async () => {
    $.checkEnv(ckName);
    if (!$.userCount) { otherFailures++; $.log(`未找到变量 ${ckName}`); return; }
    for (let i = 0; i < $.userList.length; i++) {
        await new Task($.userList[i]).run();
        if (i < $.userList.length - 1) await $.wait(1500, 3000);
    }
})().catch((e) => { otherFailures++; $.log(e.message || e); }).finally(async () => {
    $.log(`[QLRUN_RESULT] ${otherFailures ? 'FAILURE retryable=0' : 'SUCCESS'} reason=official_sign_authority failed=${otherFailures}`);
    if (!otherFailures) return $.done();
    process.exitCode=1; await $.sendMsg();
});
