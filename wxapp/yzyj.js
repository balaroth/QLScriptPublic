/*
------------------------------------------
@Description: 微盟onecrm(fansquan)会员 - 微信小程序静默登录 + 每日签到
cron: 45 8 * * *
------------------------------------------
变量名：yzyj
变量值：wx_server 里的 openid/账号标识，多账号用 & 或换行分隔（可加 #备注）

依赖变量：
wx_server_url  默认 http://192.168.31.196:8787
wx_auth        必填，wx_server 鉴权值
------------------------------------------
契约（appid wxa61f98248d20178b，host xapi.weimob.com，微盟 onecrm/signgift）：
（迁移自 YYB-GO 系抓包脚本，原脚本已 code 登录）

登录  POST /fe/mapi/user/loginX  JSON {appid, code, basicInfo:{bosId,cid,tcode:"weimob",vid}, env:"production",
        extendInfo:{source:1}, is_pre_fetch_open:true, parentVid:0, pid:"", storeId:"", queryAuthConfig:true}
        -> errcode==0，token 取 token/accessToken/access_token/jwt（或 data.*）；token 放头 X-WX-Token
签状态 POST /api3/onecrm/mactivity/sign/misc/sign/activity/c/signMainInfo  -> data.hasSign 与当日日历一致
签到  POST /api3/onecrm/mactivity/sign/misc/sign/activity/core/c/sign  -> 写后回查 hasSign 与当日日历
        （两请求都带一组 weimob 商户头：x-wmsdk-vid / cloud-project-name:fansquan / x-component-is:onecrm/signgift / cloud-bosid 等）

vid/bosId/merchantId/productInstanceId/wid 等是这家小程序绑定的固定商户配置（原脚本硬编码，非个人凭证）。
未注册：loginX errcode!=0 或拿不到 token。
------------------------------------------
*/

const { Env } = require("../tools/env.js");
const $ = new Env("微盟会员签到");
$.done = async function () {
    await this.sendMsg();
    this.log(`微盟会员签到,结束! ${(Date.now() - this.startTime) / 1000} 秒`);
};
const axios = require("axios");
const resultContract = require("../tools/ql-result.js");
const fs = require("fs");
const path = require("path");
const WeChatServer = require("./wcs.js");

const ckName = "yzyj";
const MINI_APP_ID = "wxa61f98248d20178b";
const BASE = "https://xapi.weimob.com";
const TOKEN_CACHE_FILE = path.join(__dirname, "yzyj_token_cache.json");
const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 " +
    "Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF";

const EP_LOGIN = "/fe/mapi/user/loginX";
const EP_SIGN_STATUS = "/api3/onecrm/mactivity/sign/misc/sign/activity/c/signMainInfo";
const EP_SIGN = "/api3/onecrm/mactivity/sign/misc/sign/activity/core/c/sign";

// —— 这家小程序绑定的固定商户配置（原脚本硬编码常量，非个人凭证）——
const VID = 6016741943359;
const BOS_ID = 4022115200359;
const MERCHANT_ID = 2000230069359;
const CID = 821033359;
const PRODUCT_INSTANCE_ID = 15532102359;
const WID = 11983225884;
const MERCHANT_HEADERS = {
    "x-wmsdk-vid": String(VID),
    "x-biz-id": "146",
    "cloud-project-name": "fansquan",
    "x-component-is": "onecrm/signgift",
    "cloud-bosid": String(BOS_ID),
    "weimob-bosId": String(BOS_ID),
};
const SIGN_BASIC_INFO = {
    vid: VID, vidType: 2, bosId: BOS_ID, productId: 146,
    productInstanceId: PRODUCT_INSTANCE_ID, productVersionId: "10003",
    merchantId: MERCHANT_ID, tcode: "weimob", cid: CID,
};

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

function extractToken(data) {
    if (!data || typeof data !== "object") return "";
    const d = data.data || {};
    for (const key of ["token", "accessToken", "access_token", "jwt"]) {
        const val = data[key] || d[key];
        if (val && String(val) !== "null") return String(val);
    }
    return "";
}

const isOk = (res) => res?.errcode === 0 || res?.errcode === "0";
const msgOf = (res) => res?.errmsg || res?.msg || short(res);
const isAlreadyDone = (t) => /已签|已经签|签到过|重复|已完成|already/i.test(String(t || ""));
const isAuthError = (res) => /登录|token|未授权|失效|过期|未登录/i.test(msgOf(res));

class Task {
    constructor(raw) {
        this.index = $.userIdx++;
        this.resultContext = resultContract.createContext();
        this.account = parseAccount(raw);
        this.token = "";
    }
    log(text) {
        $.log(`账号[${this.index}]${this.account.remark ? `[${this.account.remark}]` : ""} ${text}`);
    }
    headers(extra = {}) {
        const h = {
            Host: "xapi.weimob.com",
            "User-Agent": UA,
            "Content-Type": "application/json",
            Accept: "*/*",
            Referer: `https://servicewechat.com/${MINI_APP_ID}/109/page-frame.html`,
            "Accept-Language": "zh-CN,zh;q=0.9",
            ...extra,
        };
        if (this.token) h["X-WX-Token"] = this.token;
        return h;
    }
    async request(apiPath, body, extra = {}) {
        // Only this authoritative read may retry transport timeouts. Sign writes
        // and login codes remain single-use; business rejection is never retried.
        const read = apiPath === EP_SIGN_STATUS;
        resultContract.beginRequest(this.resultContext, read ? 'sign_status' : apiPath === EP_SIGN ? 'sign' : 'login', apiPath === EP_SIGN);
        for (let attempt = 0; ; attempt++) {
            let res;
            this.resultContext.network_attempts = attempt + 1;
            try {
                res = await axios.request({
                    method: "POST", url: `${BASE}${apiPath}`, data: body || {},
                    headers: this.headers(extra), timeout: 20000, validateStatus: () => true,
                });
            } catch (e) {
                if (!read || attempt >= 2 || !/^(ECONNABORTED|ETIMEDOUT|ECONNRESET|EAI_AGAIN)$/.test(e.code || "")) {
                    resultContract.classify(this.resultContext,e,resultContract.transportKind(e),read?'request':'script',read?'retry_read':'refresh_auth'); throw e;
                }
                await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
                continue;
            }
            if (res.status !== 200) throw resultContract.classify(this.resultContext,new Error(`${apiPath} HTTP ${res.status}`),res.status===401?'authentication':res.status===403?'security':'business');
            if (!isOk(res.data)) resultContract.classify(this.resultContext,new Error('business rejection'),isAuthError(res.data)?'authentication':'business','script',isAuthError(res.data)?'refresh_auth':'diagnose');
            return res.data;
        }
    }
    async getCode() {
        resultContract.beginRequest(this.resultContext,'login');
        let data;
        try { ({ data } = await wechat.getCode(this.account.openid)); }
        catch (e) { throw resultContract.classify(this.resultContext,e,resultContract.transportKind(e),'script','refresh_auth'); }
        if (data && data.status === false) throw new Error(`wx_server 取code失败: ${data.message || short(data)}`);
        const code = data?.data?.code || data?.code;
        if (!code || typeof code !== "string") throw new Error(`wx_server 未返回 code: ${short(data)}`);
        return code;
    }
    async login() {
        const code = await this.getCode();
        const body = {
            appid: MINI_APP_ID,
            basicInfo: { bosId: String(BOS_ID), cid: String(CID), tcode: "weimob", vid: String(VID) },
            env: "production", extendInfo: { source: 1 },
            is_pre_fetch_open: true, parentVid: 0, pid: "", storeId: "",
            code, queryAuthConfig: true,
        };
        const res = await this.request(EP_LOGIN, body);
        this.token = extractToken(res);
        if (!isOk(res) || !this.token) {
            this.unregistered = true;
            throw new Error(`NO_TOKEN:${msgOf(res)}`);
        }
        const cache = readCache();
        cache[this.account.openid] = { token: this.token, updatedAt: new Date().toISOString() };
        writeCache(cache);
        this.log("登录成功");
    }
    async checkSigned() {
        // Status and sign use the same merchant/template request context.
        // The abbreviated legacy body returned errcode=999999/data=null.
        const res = await this.request(EP_SIGN_STATUS, this.signBody(), MERCHANT_HEADERS);
        if (!isOk(res)) throw new Error(`签到状态查询失败: ${msgOf(res)}`);
        const d = res.data;
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
        }).formatToParts(new Date());
        const today = Object.fromEntries(parts.map(p => [p.type, p.value]));
        if (!d || typeof d.hasSign !== "boolean" ||
            d.year !== Number(today.year) || d.month !== Number(today.month) || d.date !== Number(today.day)) {
            throw new Error("签到权威状态缺失或不属于今日");
        }
        const days = Array.isArray(d.dayList) ? d.dayList.flat().filter(x =>
            x && x.currentMonth === true && x.date === d.date) : [];
        if (days.length !== 1) throw new Error("签到日历状态不唯一或与今日状态冲突");
        const day = days[0];
        // Before the first sign of a day, this API returns hasSign=false and
        // an explicit null calendar entry (currentActivity=null), not false.
        // Do not coerce missing fields, strings or a contradictory signed day.
        const emptyUnsignedDay = d.hasSign === false &&
            Object.prototype.hasOwnProperty.call(day, "isSigned") && day.isSigned === null &&
            Object.prototype.hasOwnProperty.call(day, "currentActivity") && day.currentActivity === null;
        if (!emptyUnsignedDay && (typeof day.isSigned !== "boolean" || day.isSigned !== d.hasSign)) {
            throw new Error("签到日历状态不唯一或与今日状态冲突");
        }
        if (d.hasSign === true) this.resultContext.write_status = "confirmed";
        this.authoritySigned = d.hasSign;
        return d.hasSign;
    }
    signBody() {
        return {
            appid: MINI_APP_ID,
            basicInfo: SIGN_BASIC_INFO,
            extendInfo: {
                wxTemplateId: 8105, analysis: [], bosTemplateId: 1000002154,
                childTemplateIds: [
                    { customId: 90004, version: "crm@0.1.81" },
                    { customId: 90002, version: "ec@80.0" },
                    { customId: 90006, version: "hudong@0.0.251" },
                    { customId: 90008, version: "cms@0.0.524" },
                    { customId: 90070, version: "1.0.12" },
                ],
                quickdeliver: { enable: true }, youshu: { enable: false },
                source: 1, channelsource: 5, refer: "onecrm-signgift", mpScene: 1005,
            },
            queryParameter: null,
            i18n: { language: "zh", timezone: "8" },
            pid: "", storeId: "",
            customInfo: { source: 0, wid: WID },
        };
    }
    async doSign() {
        return this.request(EP_SIGN, this.signBody(), MERCHANT_HEADERS);
    }
    async sign(retry = true) {
        let signed;
        try { signed = await this.checkSigned(); }
        catch (e) {
            if (retry && isAuthError({ errmsg: e.message })) {
                this.log("状态查询要求刷新登录，使用全新 code 恢复");
                this.token = "";
                await this.login();
                return this.sign(false);
            }
            throw e;
        }
        if (signed) return this.log("✅ 今日已签到（权威状态及当日日历一致）");
        if (process.env.YZYJ_READ_ONLY === "1") return this.log("只读核查：今日未签，未发签到请求");
        let responseError;
        try { await this.doSign(); } catch (e) { responseError = e; }
        // A consumed sign request is never retried on an ambiguous response.
        if (await this.checkSigned()) return this.log("✅ 签到成功（权威状态及当日日历一致）");
        throw new Error(responseError ? `签到响应异常且今日未签: ${responseError.message}` : "签到请求后权威状态仍未签");
    }
    async ensureLogin() {
        const cached = readCache()[this.account.openid] || {};
        if (!this.token && cached.token) { this.token = cached.token; this.log("使用缓存token"); return; }
        if (!this.token) await this.login();
    }
    async run() {
        if (!this.account.openid) throw new Error("变量值里没有账号标识");
        await this.ensureLogin();
        await this.sign();
    }
}

!(async () => {
    $.checkEnv(ckName);
    if (!$.userCount) throw new Error(`未找到变量 ${ckName}`);
    let success = 0, failed = 0;
    const contexts=[];
    for (let i = 0; i < $.userList.length; i++) {
        const task = new Task($.userList[i]);
        try { await task.run(); success++; }
        catch (e) { resultContract.fail(task.resultContext,e); failed++; task.log(`执行失败: ${e.message || e}`); }
        contexts.push(task.resultContext);
        if (i < $.userList.length - 1) await $.wait(1500, 3000);
    }
    if (failed) {
        $.log(resultContract.format('FAILURE',contexts,{core:`${success}/${$.userCount}`,failed}));
        process.exitCode = 1;
    } else {
        $.log(resultContract.format('SUCCESS',contexts,{core:`${success}/${$.userCount}`,reason:'yzyj_authority_verified',mode:process.env.YZYJ_READ_ONLY==='1'?'readonly':'normal'}));
    }
})().catch(e => {
    const ctx=resultContract.createContext(); resultContract.classify(ctx,e,'configuration'); $.log(resultContract.format('FAILURE',[ctx],{reason:'script-exception'}));
    process.exitCode = 1;
}).finally(() => $.done());
