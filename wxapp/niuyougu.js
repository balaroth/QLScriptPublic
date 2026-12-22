/*
------------------------------------------
@Description: 牛油谷 - 微信小程序静默登录 + 每日签到
cron: 24 8 * * *
------------------------------------------
变量名：niuyougu
变量值：wx_server 里的 openid/账号标识，多账号用 & 或换行分隔（可加 #备注）

依赖变量：
wx_server_url  默认 http://192.168.31.196:8787
wx_auth        必填，wx_server 鉴权值
------------------------------------------
契约（appid wxfa2a1ee65e3c9122，host app.niuyougu.com.cn）：
  登录  POST /api/user/wxlogin   form: token=&code=<code>&channelId=0
        -> code==0, data.token / data.nickname
  签到  POST /api/user/sign      form: token=<token>&eid=1&_t=<毫秒>
        -> code==0 成功；code==-2 今日已签到（这是成功语义，不是失败）
  资料  POST /api/user/getUserInfo  form: token=<token>
注意 token 是放在 body 里的，不是请求头。
------------------------------------------
*/

const { Env } = require("../tools/env.js");
const $ = new Env("牛油谷");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const WeChatServer = require("./wcs.js");
const crypto = require("crypto");
const properLock = require("proper-lockfile");
const READ_ONLY = process.env.NIUYOUGU_READ_ONLY === "1";
const WRITE_STATE_FILE = process.env.NIUYOUGU_WRITE_STATE_FILE || path.join(__dirname,"niuyougu_write_state.json");
const official = axios.create({adapter:"fetch",maxRedirects:0,fetchOptions:{redirect:"error"}});
let failures = 0;

const ckName = "niuyougu";
const MINI_APP_ID = "wxfa2a1ee65e3c9122";
const BASE = "https://app.niuyougu.com.cn";
const TOKEN_CACHE_FILE = path.join(__dirname, "niuyougu_token_cache.json");
const USER_AGENT =
    "Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Version/4.0 Chrome/134.0.6998.136 Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android";

const EP_LOGIN = "/api/user/wxlogin";
const EP_SIGN = "/api/user/sign";
const EP_USER = "/api/user/getUserInfo";
const CODE_ALREADY_SIGNED = -2;

const wechat = new WeChatServer({
    url: process.env.wx_server_url || "http://192.168.31.196:8787",
    appid: MINI_APP_ID,
    auth: process.env.wx_auth || "",
});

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
        task.log('签到成功，官方isSign后验确认');
    } finally { await release(); }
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
    if (READ_ONLY) return;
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

const isOk = (res) => res?.code === 0;
const msgOf = (res) => res?.msg || res?.message || short(res);
const isAlreadyDone = (t) => /已签|已经签|签到过|重复|already/i.test(String(t || ""));
const isAuthError = (t) => /登录|token|未授权|失效|过期|重新/i.test(String(t || ""));

class Task {
    constructor(raw) {
        this.index = $.userIdx++;
        this.account = parseAccount(raw);
        this.token = "";
        this.nickname = "";
    }

    log(text) {
        $.log(`账号[${this.index}]${this.account.remark ? `[${this.account.remark}]` : ""} ${text}`);
    }

    async request(apiPath, body = {}) {
        const res = await official.request({
            method: "POST",
            url: `${BASE}${apiPath}`,
            data: form(apiPath === EP_LOGIN ? body : {eid:1,_t:Date.now(),...body}),
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "User-Agent": USER_AGENT,
                Referer: `https://servicewechat.com/${MINI_APP_ID}/13/page-frame.html`,
            },
            timeout: 20000,
            validateStatus: () => true,
        });
        if (res.status !== 200) throw new Error(`${apiPath} HTTP ${res.status}: ${short(res.data)}`);
        if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) throw new Error(`${apiPath} invalid_json_response`);
        return res.data;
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
        const res = await this.request(EP_LOGIN, { token: "", code, channelId: 0 });
        if (!isOk(res)) throw new Error(`登录失败 code=${res?.code}: ${msgOf(res)}`);
        const d = res.data || {};
        this.token = d.token || "";
        this.nickname = d.nickname || "";
        if (typeof this.token !== "string" || !this.token) throw new Error("登录缺少有效token");
        const cache = readCache();
        cache[this.account.openid] = { token: this.token, nickname: this.nickname, updatedAt: new Date().toISOString() };
        writeCache(cache);
        this.log(`登录成功${this.nickname ? `: ${this.nickname}` : ""}`);
    }

    async ensureLogin() {
        const cached = readCache()[this.account.openid] || {};
        if (!this.token && cached.token) {
            this.token = cached.token;
            this.nickname = cached.nickname || "";
            if (await this.queryUser(false)) {
                this.log("使用缓存token");
                return;
            }
            this.log("缓存token失效，重新登录");
            this.token = "";
        }
        if (!this.token) { if (READ_ONLY) throw Error("readonly_requires_valid_login"); await this.login(); }
    }

    async queryUser(needLog = true) {
        const res = await this.request(EP_USER, { token: this.token });
        if (!isOk(res)) {
            if (needLog) this.log(`读取资料失败: ${msgOf(res)}`);
            return false;
        }
        const d = res.data;
        if (!d || typeof d !== "object" || Array.isArray(d) || !d.id || Number(d.eid) !== 1) return false;
        this.nickname = d.nickname || this.nickname;
        if (needLog) {
            const bits = [];
            if (d.nickname) bits.push(d.nickname);
            for (const k of ["integral", "points", "score", "balance", "coin"]) {
                if (d[k] !== undefined) bits.push(`${k}=${d[k]}`);
            }
            this.log(`会员: ${bits.join(" ") || short(d, 120)}`);
        }
        return true;
    }

    async authority() {
        const res=await this.request("/api/user/isSign",{token:this.token});
        const d=res.data;
        if(res.code!==0||!d||![0,1].includes(d.isSign))throw Error("sign_authority_invalid");
        return {signed:d.isSign===1};
    }
    async sendSignOnce() { return this.request(EP_SIGN,{token:this.token}); }
    async sign() { return confirmedSign(this); }

    async run() {
        if (!this.account.openid) {
            failures++; this.log("失败：变量值里没有账号标识");
            return;
        }
        try {
            await this.ensureLogin();
            if (!(await this.queryUser())) throw Error("会员资料未确认");
            await this.sign();
        } catch (e) {
            failures++; this.log(`执行失败: ${e.message || e}`);
        }
    }
}

!(async () => {
    $.checkEnv(ckName);
    if (!$.userCount) {
        failures++; $.log(`未找到变量 ${ckName}`);
        return;
    }
    for (let i = 0; i < $.userList.length; i++) {
        await new Task($.userList[i]).run();
        if (i < $.userList.length - 1) await $.wait(1500, 3000);
    }
})()
    .catch((e) => { failures++; $.log(e.message || e); })
    .finally(async () => {
        $.log(`[QLRUN_RESULT] ${failures ? "FAILURE retryable=0" : "SUCCESS"} reason=official_sign_authority failed=${failures}`);
        await $.sendMsg(); process.exitCode=failures?1:0;
    });
