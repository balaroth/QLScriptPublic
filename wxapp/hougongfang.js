/*
------------------------------------------
@Description: 厚工坊 - 微信小程序静默登录 + 每日签到
cron: 40 8 * * *
------------------------------------------
变量名：hougongfang
变量值：wx_server 里的 openid/账号标识，多账号用 & 或换行分隔（可加 #备注）

依赖变量：
wx_server_url  默认 http://192.168.31.196:8787
wx_auth        必填，wx_server 鉴权值
------------------------------------------
契约（appid wx5dd1e38d5312e70b，host api.hgf1862.com）：
  登录  GET  /YUN/api/onLogin.aspx?opt=onLogin&code=<code>
          -> status==1，取 SessionID；之后带请求头 sessionid: <SessionID>
  签到  POST /YUN/Game/2021/QianDao/QianDaoAjax_By28.aspx?op=now&vers=<YYYYMMDD>
          （参数只在查询串上，body 为空）-> status==1
  这个后端的成功码是 status==1，提示在 msg
  签到那个接口是按 Cookie 校验会话的（user=SessionID=<id>），只给请求头不够
------------------------------------------
*/

const { Env } = require("../tools/env.js");
const $ = new Env("厚工坊");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const WeChatServer = require("./wcs.js");

const ckName = "hougongfang";
const MINI_APP_ID = "wx5dd1e38d5312e70b";
const BASE = "https://api.hgf1862.com";

const TOKEN_CACHE_FILE = path.join(__dirname, "hougongfang_token_cache.json");
const USER_AGENT =
    "Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Version/4.0 Chrome/134.0.6998.136 Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android";

const EP_LOGIN = "/YUN/api/onLogin.aspx";
const EP_SIGN = "/YUN/Game/2021/QianDao/QianDaoAjax_By28.aspx";
const EP_USER = "/YUN/api/shops/index.aspx";
const SIGN_PAGE = "/YUN/Game/2021/QianDao/Default.aspx";
const READ_ONLY = process.env.HOUGONGFANG_READ_ONLY === "1" || process.env.QL_READ_ONLY === "1";
const crypto = require("crypto");
const { spawn } = require("child_process");
const contract = require("../tools/ql-result.js");
const LOCK_FILE = path.join(__dirname, ".hougongfang_run.lock");
const LOCK_HELPER = "import fcntl,os,sys;f=open(sys.argv[1],'a');\ntry: fcntl.flock(f.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(75)\np=os.fork()\nif p==0: os.execv(sys.argv[2],sys.argv[2:])\n_,s=os.waitpid(p,0);sys.exit(os.waitstatus_to_exitcode(s))";

const wechat = new WeChatServer({
    url: process.env.wx_server_url || "http://192.168.31.196:8787",
    appid: MINI_APP_ID,
    auth: process.env.wx_auth || "",
});

function readCache() {
    try {
        if (!fs.existsSync(TOKEN_CACHE_FILE)) return {};
        return JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, "utf8")) || {};
    } catch (e) {
        return {};
    }
}

function writeCache(cache) {
    if (READ_ONLY) throw new Error("readonly_auth_cache_write");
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

/** 该后端的成功判定 */
const isOk = (res) => res?.status === 1;
const msgOf = (res) => res?.msg || res?.message || res?.msg || short(res);
/** 每天跑一次，「已签到」必须当成成功而不是失败 */
const isAlreadyDone = (t) => /已签|已经签|签到过|重复|已完成|already/i.test(String(t || ""));
const isAuthError = (t) => /登录|token|未授权|未登录|失效|过期|重新|401/i.test(String(t || ""));
/** 账号态：这个微信号还没在该平台注册/绑定 —— 不是脚本缺陷，别打 ❌ */
const isNotRegistered = (t) => /未注册|未绑定|请先注册|请先绑定|not regist/i.test(String(t || ""));

class Task {
    constructor(raw) {
        this.index = $.userIdx++;
        this.account = parseAccount(raw);
        this.token = "";
        this.signedToday = false;
        this.ctx = contract.createContext();
        // 设备号按 openid 稳定派生：同一账号每次跑都一样，避免被当成新设备
        this.deviceId = "d_" + require("crypto").createHash("md5")
            .update(String(this.account.openid || raw)).digest("hex").slice(0, 16);
    }

    log(text) {
        $.log(`账号[${this.index}]${this.account.remark ? `[${this.account.remark}]` : ""} ${text}`);
    }

    async request(apiPath, body = null, withAuth = true, method = "POST", query = null, epHeaders = null) {
        const isForm = epHeaders?.["Content-Type"] === "application/x-www-form-urlencoded";
        const headers = {
            "Content-Type": isForm ? "application/x-www-form-urlencoded" : "application/json",
            "User-Agent": USER_AGENT,
            Referer: `https://servicewechat.com/${MINI_APP_ID}/0/page-frame.html`,
            Accept: "application/json, text/plain, */*",
            xweb_xhr: "1",
            ...(epHeaders || {}),
        };
        if (withAuth && this.token) headers["sessionid"] = this.token;        if (withAuth && this.token) headers["Cookie"] = `user=SessionID=${this.token}`;

        const payload = body || {};

        const isGet = String(method).toUpperCase() === "GET";
        // query 独立于 body：有些接口是 POST 但参数只在查询串上
        const qs = query ? form(query) : (isGet && Object.keys(payload).length ? form(payload) : "");
        const res = await axios.request({
            method: isGet ? "GET" : "POST",
            url: `${BASE}${apiPath}${qs ? `?${qs}` : ""}`,
            data: isGet ? undefined : (isForm ? form(payload) : payload),
            headers,
            timeout: 20000,
            maxRedirects: 0,
            validateStatus: () => true,
        });
        if (res.status < 200 || res.status >= 300) {
            // 业务结论常常躺在 4xx/5xx 的 JSON 体里（"今日已签到" 见过 400 也见过 500），
            // 有 JSON 体就交给下游按业务码判，别在这一层抛掉
            if (res.data && typeof res.data === "object") return res.data;
            throw new Error(`${apiPath} HTTP ${res.status}: ${short(res.data)}`);
        }
        return res.data;
    }

    /**
     * wcs.getCode 在 status:false 时也会 resolve，必须自己判失败，
     * 否则 wx_server 的取码限流会被误报成目标站登录失败。
     */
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
        const res = await this.request(EP_LOGIN, {}, false, "GET", { opt: "onLogin", code }, null);
        if (!isOk(res)) throw new Error(`登录失败: ${msgOf(res)}`);
        this.token = (res.SessionID || res.sessionID || (res.data || {}).SessionID) || "";

        if (!this.token) throw new Error(`登录未返回 token: ${short(res)}`);
        const cache = readCache();
        cache[this.account.openid] = { token: this.token, updatedAt: new Date().toISOString() };
        writeCache(cache);
        this.log("登录成功");
    }

    async ensureLogin() {
        const cached = readCache()[this.account.openid] || {};
        if (!this.token && cached.token) {
            this.token = cached.token;
            if (await this.queryUser(false)) {
                this.log("使用缓存token");
                return;
            }
            this.log("缓存token失效，重新登录");
            this.token = "";
        }
        if (!this.token) {
            if (READ_ONLY) throw new Error("readonly_session_invalid");
            await this.login();
            if (!await this.queryUser(false)) throw new Error("fresh_session_rejected");
        }
    }

    async queryUser(needLog = true) {
        contract.beginRequest(this.ctx, "member_query");
        const res = await this.request(EP_USER, { SessionID: this.token, isFirstLoad: 0, JXSPages: false }, true, "POST", { opt: "getData", vers: "20230330001" }, { "Content-Type": "application/x-www-form-urlencoded", "Wx-Min-Version": "1.0.302" });
        if (res?.status === -10000) return false;
        if (!isOk(res) || !res.user || typeof res.user.user_guid !== "string" || !res.user.user_guid) throw new Error("member_response_invalid");
        if (needLog) this.log("官方会话验证通过");
        return true;
    }

    async authority() {
        contract.beginRequest(this.ctx, "sign_status");
        const html = await this.request(SIGN_PAGE, null, true, "GET", { SessionID: this.token, WxMinVersion: "1.0.302" });
        return parseSignPage(html, this.token);
    }

    statePath() {
        const id = crypto.createHash("sha256").update(this.account.openid).digest("hex");
        return path.join(__dirname, ".hougongfang_sign_" + id + ".json");
    }

    async sign() {
        const before = await this.authority();
        if (before.signed) { this.log("今日已签到（官方当天日历确认）"); return true; }
        if (READ_ONLY) { this.log("只读：今日未签，零业务写"); return true; }
        const file = this.statePath();
        const history = readState(file);
        const previous = history[before.date];
        let attempts = 0;
        if (previous) {
            if (!Number.isSafeInteger(previous.attempts) || previous.attempts < 1 || !Number.isFinite(previous.at) || !["unknown","attempting"].includes(previous.status)) throw new Error("previous_state_invalid");
            if (Date.now() - previous.at < 1800000) throw new Error("previous_write_cooling");
            await this.login();
            if (!await this.queryUser(false)) throw new Error("recovery_session_invalid");
            const first = await this.authority();
            if (first.signed) { this.log("今日已签（恢复前权威确认）"); return true; }
            await new Promise(resolve => setTimeout(resolve,1000));
            const second = await this.authority();
            if (second.signed) { this.log("今日已签（恢复前双读确认）"); return true; }
            if (first.date !== before.date || second.date !== before.date) throw new Error("recovery_period_changed");
            attempts = previous.attempts;
        }
        history[before.date] = { status: "attempting", attempts: attempts+1, date: before.date, at: Date.now() };
        persistState(file, history);
        contract.beginRequest(this.ctx, "sign", true);
        let response;
        try {
            response = await this.request(EP_SIGN, {}, true, "POST", { op: "now", vers: before.date.replace(/-/g, "") }, { "Content-Type": "application/x-www-form-urlencoded" });
        } catch (error) { response = { error: error.code || "transport_error" }; }
        let after;
        try { after = await this.authority(); } catch (error) { after = null; }
        const signed = !!after && after.date === before.date && after.signed;
        history[before.date] = { status: signed ? "success" : "unknown", attempts: attempts+1, date: before.date, at: Date.now(), authorityConfirmed: signed };
        persistState(file, history);
        if (!signed) throw new Error("sign_not_authority_confirmed");
        this.ctx.write_status = "confirmed";
        this.log("签到成功（官方当天日历确认）");
        return true;
    }

    async run() {
        if (!this.account.openid) throw new Error("account_missing");
        await this.ensureLogin();
        if (!await this.queryUser()) throw new Error("member_session_invalid");
        return await this.sign();
    }

}

function parseSignPage(html, token) {
    if (typeof html !== "string" || !html.includes('<title>厚工坊微商城</title>')) throw new Error("sign_page_invalid");
    const fields = decodeURIComponent(String(token)).split(".");
    if (fields.length !== 3) throw new Error("session_identity_missing");
    const member = JSON.parse(Buffer.from(fields[2], "base64").toString("utf8"));
    if (!Number.isSafeInteger(member.UserID) || member.UserID <= 0 || !html.includes("No:" + member.UserID + "</div>")) throw new Error("sign_page_account_conflict");
    const date = (() => { const p = new Intl.DateTimeFormat("en", { timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit" }).formatToParts(new Date()); const v = Object.fromEntries(p.map(x=>[x.type,x.value])); return `${v.year}-${v.month}-${v.day}`; })();
    const rows = [...html.matchAll(/<div class='([^']*)' date='(\d{4}-\d{2}-\d{2})'>/g)];
    if (!rows.length || new Set(rows.map(x => x[2])).size !== rows.length || rows.some(x => !x[1].split(/\s+/).includes("rq-day") || !x[2].startsWith(date.slice(0,7)))) throw new Error("sign_calendar_invalid");
    const today = rows.filter(x => x[2] === date);
    if (today.length !== 1) throw new Error("sign_calendar_today_missing");
    const signed = today[0][1].split(/\s+/).includes("rq-gou");
    if (!signed && !html.includes("onclick='fn_qiandao();'>今日签到")) throw new Error("sign_calendar_unsigned_incomplete");
    return { date, signed };
}

function readState(file) {
    let data;
    try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { if (error.code === "ENOENT") return {}; throw error; }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("state_invalid");
    return data;
}

function persistState(file, data) {
    const payload = Buffer.from(JSON.stringify(data));
    const tmp = file + ".tmp-" + process.pid + "-" + crypto.randomBytes(8).toString("hex");
    let fd;
    try {
        fd = fs.openSync(tmp, "wx", 0o600);
        for (let offset = 0; offset < payload.length;) {
            const n = fs.writeSync(fd, payload, offset, payload.length-offset);
            if (n <= 0) throw new Error("state_zero_write");
            offset += n;
        }
        fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
        fs.renameSync(tmp, file);
        const dir = fs.openSync(path.dirname(file), "r");
        try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
        if (!fs.readFileSync(file).equals(payload)) throw new Error("state_readback_mismatch");
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
}

async function main() {
    $.checkEnv(ckName);
    const contexts = [];
    let failed = 0;
    if (!$.userCount) { console.log(contract.format("FAILURE", [{...contract.createContext(), error_kind:"configuration"}], {accounts:0,failed:1})); return 1; }
    for (const raw of $.userList) {
        const task = new Task(raw);
        try { await task.run(); } catch (error) { failed++; contract.fail(task.ctx,error); task.log("执行失败: " + (error.code || error.message)); }
        contexts.push(task.ctx);
    }
    console.log(contract.format(failed ? "FAILURE" : "SUCCESS", contexts, { accounts: $.userCount, failed, mode: READ_ONLY ? "read_only" : "normal" }));
    return failed ? 1 : 0;
}

(async () => {
    if (!READ_ONLY && process.env.HGF_LOCK_OWNER !== "1") {
        return await new Promise((resolve, reject) => {
            const child = spawn("python3", ["-c", LOCK_HELPER, LOCK_FILE, process.execPath, __filename], { stdio: "inherit", env: {...process.env,HGF_LOCK_OWNER:"1"} });
            child.on("error",reject);
            child.on("exit",code => { if (code === 75) { console.log(contract.format("FAILURE",[{...contract.createContext(),error_kind:"storage"}],{reason:"lock_busy"})); resolve(1); } else resolve(code === 0 ? 0 : 1); });
        });
    }
    return await main();
})().then(code => {process.exitCode=code;}).catch(error => {
    console.log(contract.format("FAILURE",[{...contract.createContext(),error_kind:"storage"}],{reason:"execution_error"}));
    process.exitCode=1;
});
