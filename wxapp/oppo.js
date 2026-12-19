/*
------------------------------------------
@Author: sm
@Date: 2026.06.09
@Description: OPPO 小程序会员查询/积分签到
cron: 21 8 * * *
------------------------------------------
变量名：oppo
变量值：wx_server 里的 openid，多账号用 & 或换行

依赖变量：
wx_server_url  默认 http://192.168.31.196:8787
wx_auth        必填，wx_server 鉴权值
------------------------------------------
签到活动 id 会按月轮换（原来硬编码的 2061050217641549824 是 2026-06 那期，
过期后 signIn 固定回「活动已经结束」，看着像活动下线，其实只是 id 换了）。
现在改成运行时从签到 H5 页（小程序 web-view 打开的同一个积木页）里发现：
页面把楼层配置直出在 HTML 里，形状是
  {"type":"SignIn","attr":{…,"activityInfo":{"activityId":"…","activityName":"8月积分商城签到"}}}
取那个 activityId 即当期活动；发现失败才回落到 FALLBACK 常量并明确提示。
------------------------------------------
*/

const { Env } = require("../tools/env.js");
const axios = require("axios");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const $ = new Env("OPPO");

class AuthorityUnknownError extends Error {
    constructor(message) {
        super(message);
        this.name = "AuthorityUnknownError";
        this.kind = "authority_unknown";
    }
}

class AuthorityNotUniqueError extends Error {
    constructor(message) {
        super(message);
        this.name = "AuthorityNotUniqueError";
        this.kind = "authority_not_unique";
    }
}

class BusinessRejectedError extends Error {
    constructor(message) {
        super(message);
        this.name = "BusinessRejectedError";
        this.kind = "business_rejected";
    }
}

const constant = {
    RECOVERY_COOLDOWN_SEC: 1800,
    // 官方公开前端 doFetch：业务码 401/403 是登录态、429/432 是限流、503 是服务端瞬态，
    // 均非明确业务拒绝；其他未证明业务码也不得仅凭数字类型认定拒绝。
    NON_TERMINAL_BUSINESS_CODES: [401, 403, 429, 432, 503],
};class NetworkUnknownError extends Error {
    constructor(message) {
        super(message);
        this.name = "NetworkUnknownError";
        this.kind = "network_unknown";
    }
}
const CK_NAME = "oppo";
const APP = {
    name: "OPPO",
    appid: "wxe705c556754a1de2",
    version: 361,
};
const WX_SERVER_URL = (process.env.wx_server_url || "http://192.168.31.196:8787").replace(/\/$/, "");
const WX_AUTH = process.env.wx_auth || "";
const MINI_API = "https://omoapplet-api-cn.heytap.com";
const H5_API = "https://hd.opposhop.cn";
const SIGN_ACTIVITY_ID = "2127323960231337984"; // 回落：2026-12 官方页实证 activityId（12月积分商城签到），host_official_config_scope_evidence.page_sha256=0f99a1c188d58505420437498d052b86d8f348e571182d92ba8218ac4ed59da8 // 仅作回落：2026-06 那期，已过期
const CREDITS_ADD_ACTION_ID = "1788913e6d9e4683b8b9ab0088733560";
const BUSINESS = 1;
const SIGN_PAGE =
    "https://hd.opposhop.cn/bp/b371ce270f7509f0?nightModelEnable=true&utm_source=huiyuanwx&utm_medium=me_qiandao";
const USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF";
// 抓 H5 页面用手机端微信 UA，跟小程序 web-view 里的环境一致（官方固定 wechat_version=8.0.49）
const H5_USER_AGENT =
    "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.49";
// 抓 H5 页面用手机端微信 UA，跟小程序 web-view 里的环境一致
    "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.49";

function splitAccounts(value = "") {
    return String(value)
        .split(/\n|&/)
        .map((item) => item.trim())
        .filter(Boolean);
}

function short(value, max = 500) {
    if (value === undefined || value === null) return "";
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text.length > max ? `${text.slice(0, max)}...` : text;
}

function parseAccount(raw = "") {
    const text = String(raw || "").trim();
    if (!text) return {};
    if (text.startsWith("{")) {
        const data = JSON.parse(text);
        return {
            openid: data.openid || data.openId || "",
            remark: data.remark || data.name || "",
        };
    }
    const [openid, remark] = text.split("#").map((item) => item.trim());
    return { openid, remark };
}

function awardTypeName(type) {
    const map = {
        0: "无奖励",
        1: "积分",
        2: "优惠券",
        3: "抽奖机会",
    };
    return map[Number(type)] || `类型${type}`;
}

function todayText() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
}

async function request(options) {
    const res = await axios.request({
        timeout: 25000,
        maxRedirects: 0,
        validateStatus: () => true,
        ...options,
        maxRedirects: 0,
        transformResponse: [(v) => v],
        headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/json, text/plain, */*",
            ...(options.headers || {}),
        },
    });
    const rawText = typeof res.data === "string" ? res.data : "";
    let data = res.data;
    if (typeof data === "string") {
        try {
            data = JSON.parse(rawText);
        } catch (e) {
            data = rawText;
        }
    }
    return { status: res.status, headers: res.headers || {}, data, rawText };
}

async function getWxCode(openid) {
    if (!WX_AUTH) throw new Error("未配置 wx_auth，无法从 wx_server 获取 code");
    const { status, data } = await request({
        method: "POST",
        url: `${WX_SERVER_URL}/wx/code`,
        headers: {
            auth: WX_AUTH,
            "content-type": "application/json",
            Referer: `https://servicewechat.com/${APP.appid}/${APP.version}/page-frame.html`,
        },
        data: { appid: APP.appid, openid },
    });
    const code = data?.data?.code || data?.code;
    if (status !== 200 || !code) throw new Error(`获取 code 失败 HTTP ${status}: ${short(data)}`);
    return code;
}

class OppoTask {
    constructor(rawAccount, index) {
        this.index = index;
        this.account = parseAccount(rawAccount);
        this.sessionId = "";
        this.encryptedSession = "";
        this.openId = "";
        this.memberInfo = {};
        this.baseInfo = {};
        this.signActivityId = SIGN_ACTIVITY_ID;
        this.creditsAddActionId = CREDITS_ADD_ACTION_ID;
        this.discoveryFailure = null;
        this.failure = null;
        this.periodKey = todayText();
        this.identitySource = "";
        this.identityHash = "";
        this.stateRoot = process.env.OPPO_STATE_ROOT || path.join(path.dirname(path.resolve(__filename)), ".oppo-state");
        this.lockFile = "";
        this.stateFile = "";
        this.lockHandle = null;
        this.lockIdentity = null;
        this.reclaimMutexHandle = null;
        this.readOnly = String(process.env.OPPO_READ_ONLY || "") === "1";
        this.fingerprintBridge = null;
        this.state = { periodKey: this.periodKey, attempts: 0, attempting: null, lastResult: null, lastAttemptStartedAt: 0, updatedAt: null };
    }

    log(msg) {
        const line = `账号[${this.index}] ${msg}`;
        if (typeof $ !== "undefined" && $ && typeof $.log === "function") {
            $.log(line);
        } else {
            console.log(line);
        }
    }
    ensureStateRoot() {
        fs.mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 });
    }

    bindIdentity() {
        const stable = String(this.openId || "");
        if (!stable) throw new AuthorityUnknownError("登录后缺少稳定 openId，无法绑定身份（unknown）");
        if (!this.signActivityId) throw new AuthorityUnknownError("缺少活动 id，无法绑定身份（unknown）");
        this.identitySource = `${stable}|${this.signActivityId}|${this.periodKey}`;
        this.identityHash = crypto
            .createHash("sha256")
            .update(this.identitySource)
            .digest("hex")
            .slice(0, 16);
        this.lockFile = path.join(this.stateRoot, `oppo-${this.identityHash}.lock`);
        this.stateFile = path.join(this.stateRoot, `oppo-${this.identityHash}.json`);
        this.lockHandle = null;
        this.lockIdentity = null;
        this.reclaimMutexHandle = null;
        this.state = { periodKey: this.periodKey, attempts: 0, attempting: null, lastResult: null, lastAttemptStartedAt: 0, updatedAt: null };
    }

    bindFingerprintBridge(bridge) {
        this.fingerprintBridge = bridge && typeof bridge.getToken === "function" ? bridge : null;
        return this.fingerprintBridge;
    }

    async prepareFingerprint() {
        // 生产未签写链：即使入口未在 run() 绑定，也在 prepareWrite/POST 前的唯一写资格闸门再尝试一次
        // 官方 WebFingerprint 桥（OPPO_FP_SDK 由宿主指向官方模块）。未配置/加载失败仍保持 null，
        // 由下面抛 unknown 阻断；绝不以 sessionId/固定值伪造 constToken，也不绕过官方 catch 语义。
        if (!this.fingerprintBridge) {
            this.bindSdkBridgeFromEnv(process.env, require);
        }
        const bridge = this.fingerprintBridge && typeof this.fingerprintBridge.getToken === "function" ? this.fingerprintBridge : null;
        if (!bridge) {
            throw new AuthorityUnknownError("指纹 SDK 桥缺失：无法证实真实 SDK 执行（unknown），阻断写");
        }
        let raw = null;
        try {
            raw = await bridge.getToken({ timeoutMs: 5000 });
        } catch (e) {
            throw new AuthorityUnknownError(
                `指纹 SDK 调用抛错，未证实真实执行（unknown），阻断写: ${e && e.message ? e.message : e}`
            );
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new AuthorityUnknownError("指纹 SDK 返回结构不可信（unknown），阻断写");
        }
        if (raw.attempted !== true) {
            throw new AuthorityUnknownError("指纹 SDK 未证尝试执行（attempted非true/unknown），阻断写");
        }
        if (typeof raw.ok !== "boolean") {
            throw new AuthorityUnknownError("指纹 SDK 返回 ok 非原生布尔（unknown），阻断写");
        }
        if (raw.ok === false) {
            this.log(
                `指纹 SDK: 真实尝试失败（官方允许 catch 后继续，不伪造 token）: ${
                    raw.error instanceof Error ? raw.error.message : raw.error || "未提供原因"
                }`
            );
            return null;
        }
        const value = typeof raw.token === "string" ? raw.token : "";
        if (!value) {
            throw new AuthorityUnknownError("指纹 SDK 成功但 token 为空（unknown），阻断写");
        }
        this.log("指纹 SDK: 已取得合法 constToken，写入签到 POST");
        return value;
    }

    writeExclusiveFile(file, payload) {
        const fd = fs.openSync(file, "wx", 0o600);
        let identity = null;
        let ok = false;
        let failure = null;
        try {
            let offset = 0;
            while (offset < payload.length) {
                const written = fs.writeSync(fd, payload, offset, payload.length - offset);
                if (!written || written < 0) throw new Error("短写/零写");
                offset += written;
            }
            fs.fsyncSync(fd);
            const fstat = fs.fstatSync(fd);
            identity = { ino: fstat.ino, dev: fstat.dev };
            ok = true;
        } catch (e) {
            failure = e;
        } finally {
            try {
                fs.closeSync(fd);
            } catch (e) {
                ok = false;
                if (!failure) failure = e;
            }
            if (!ok) {
                // 仅在本进程已取得可信 inode 且当前路径仍指向同一 inode 时清理；
                // fstat 失败或 stat 不可用一律保留未知，绝不盲删（外来替换守卫）。
                if (identity) {
                    try {
                        const cur = fs.statSync(file);
                        if (cur.ino === identity.ino && cur.dev === identity.dev) {
                            try {
                                fs.unlinkSync(file);
                            } catch (e2) {}
                        }
                    } catch (e2) {}
                }
                throw failure || new Error("文件写入失败，fail-closed");
            }
        }
        let stat = null;
        let back = null;
        try {
            stat = fs.statSync(file);
            back = fs.readFileSync(file, "utf8");
            if (!identity || stat.ino !== identity.ino || stat.dev !== identity.dev) {
                throw new Error("文件写入后 inode 不一致，fail-closed");
            }
            if (back !== payload.toString("utf8")) throw new Error("文件写入后字节回读不一致，fail-closed");
        } catch (e) {
            // stat 持续失败或路径已被外来 inode 替换时无法证明所有权，保留未知；
            // 只有当前 stat 仍与本次创建 inode 一致才清理自己的文件。
            let own = false;
            if (identity) {
                try {
                    const cur = fs.statSync(file);
                    own = cur.ino === identity.ino && cur.dev === identity.dev;
                } catch (e2) {
                    own = false;
                }
            }
            if (own) {
                try {
                    fs.unlinkSync(file);
                } catch (e2) {}
            }
            throw e;
        }
        return { ino: stat.ino, dev: stat.dev, bytes: back };
    }

    acquireLock() {
        if (!this.lockFile) throw new AuthorityUnknownError("未绑定身份（缺少 lockFile），禁止写（unknown）");
        this.ensureStateRoot();
        const releaseLocal = () => {
            this.lockHandle = null;
            this.lockIdentity = null;
        };
        const payload = Buffer.from(JSON.stringify({ pid: process.pid, started_at: Date.now() }), "utf8");
        const tryCreate = () => {
            const identity = this.writeExclusiveFile(this.lockFile, payload);
            this.lockHandle = this.lockFile;
            this.lockIdentity = { ino: identity.ino, dev: identity.dev, bytes: identity.bytes, pid: process.pid };
        };
        releaseLocal();
        try {
            tryCreate();
            return;
        } catch (e) {
            releaseLocal();
            if (!e || e.code !== "EEXIST") throw e;
        }
        if (!this.reclaimDepartedLock()) {
            throw new Error("lock 被存活或不可判定的 owner 持有，禁止写（fail-closed）");
        }
        try {
            tryCreate();
        } catch (e) {
            releaseLocal();
            throw e;
        }
    }

    reclaimDepartedLock() {
        const mutexFile = `${this.lockFile}.reclaim`;
        this.reclaimMutexHandle = null;
        let mutexIdentity = null;
        try {
            mutexIdentity = this.writeExclusiveFile(
                mutexFile,
                Buffer.from(JSON.stringify({ pid: process.pid, started_at: Date.now() }), "utf8")
            );
            this.reclaimMutexHandle = mutexFile;
        } catch (e) {
            return false;
        }
        try {
            let before = null;
            try {
                before = fs.statSync(this.lockFile);
            } catch (e) {
                return false;
            }
            let raw = null;
            try {
                raw = fs.readFileSync(this.lockFile, "utf8");
            } catch (e) {
                return false;
            }
            let owner = null;
            try {
                owner = JSON.parse(raw);
            } catch (e) {
                return false;
            }
            if (!owner || typeof owner !== "object" || Array.isArray(owner)) return false;
            const pid = owner.pid;
            const startedAt = owner.started_at;
            if (typeof pid !== "number" || !Number.isFinite(pid) || Math.floor(pid) !== pid || pid <= 0) return false;
            if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt <= 0) return false;
            if (pid === process.pid) return false;
            try {
                process.kill(pid, 0);
                return false;
            } catch (e) {
                if (!e || e.code !== "ESRCH") return false;
            }
            const grave = `${this.lockFile}.departed.${process.pid}.${Date.now()}`;
            try {
                fs.renameSync(this.lockFile, grave);
            } catch (e) {
                return false;
            }
            let movedStat = null;
            let movedRaw = null;
            try {
                movedStat = fs.statSync(grave);
                movedRaw = fs.readFileSync(grave, "utf8");
            } catch (e) {
                try {
                    fs.renameSync(grave, this.lockFile);
                } catch (e2) {}
                return false;
            }
            if (
                movedStat.ino !== before.ino ||
                movedStat.dev !== before.dev ||
                movedStat.size !== before.size ||
                movedRaw !== raw
            ) {
                try {
                    const fd = fs.openSync(this.lockFile, "wx", 0o600);
                    try {
                        let o2 = 0;
                        while (o2 < movedRaw.length) {
                            const w = fs.writeSync(fd, movedRaw, o2, movedRaw.length - o2);
                            if (!w || w < 0) throw new Error("restore 短写");
                            o2 += w;
                        }
                        fs.fsyncSync(fd);
                    } finally {
                        fs.closeSync(fd);
                    }
                    try {
                        fs.unlinkSync(grave);
                    } catch (e2) {}
                } catch (e2) {}
                return false;
            }
            let whileMoved = null;
            try {
                whileMoved = fs.statSync(this.lockFile);
            } catch (e) {
                whileMoved = null;
            }
            if (whileMoved !== null) {
                try {
                    fs.unlinkSync(grave);
                } catch (e2) {}
                return false;
            }
            try {
                fs.unlinkSync(grave);
            } catch (e2) {}
            this.log("lock: 已证明 owner 进程离场，受保护回收遗留锁（不清零 attempts）");
            return true;
        } finally {
            const heldFile = this.reclaimMutexHandle;
            this.reclaimMutexHandle = null;
            if (heldFile && mutexIdentity) {
                try {
                    const stat = fs.statSync(heldFile);
                    const back = fs.readFileSync(heldFile, "utf8");
                    if (stat.ino === mutexIdentity.ino && stat.dev === mutexIdentity.dev && back === mutexIdentity.bytes) {
                        fs.unlinkSync(heldFile);
                    }
                } catch (e) {}
            }
        }
    }

    releaseLock() {
        if (!this.lockHandle || !this.lockIdentity) return;
        try {
            const heldFile = this.lockHandle;
            const identity = this.lockIdentity;
            const stat = fs.statSync(heldFile);
            const raw = fs.readFileSync(heldFile, "utf8");
            if (stat.ino !== identity.ino || stat.dev !== identity.dev || raw !== identity.bytes) {
                return;
            }
            fs.unlinkSync(heldFile);
        } catch (e) {} finally {
            this.lockHandle = null;
            this.lockIdentity = null;
        }
    }

    atomicWriteState(next) {
        this.ensureStateRoot();
        const tmp = path.join(this.stateRoot, `.oppo-${this.identityHash}.${process.pid}.${Date.now()}.tmp`);
        const payload = Buffer.from(JSON.stringify(next), "utf8");
        const fd = fs.openSync(tmp, "wx", 0o600);
        let ok = false;
        let closed = false;
        try {
            let offset = 0;
            while (offset < payload.length) {
                const written = fs.writeSync(fd, payload, offset, payload.length - offset);
                if (!written || written < 0) throw new Error("state 短写/零写");
                offset += written;
            }
            fs.fsyncSync(fd);
            fs.closeSync(fd);
            closed = true;
            fs.renameSync(tmp, this.stateFile);
            const dirFd = fs.openSync(this.stateRoot, "r");
            try {
                fs.fsyncSync(dirFd);
            } finally {
                fs.closeSync(dirFd);
            }
            const back = fs.readFileSync(this.stateFile);
            if (!back.equals(payload)) throw new Error("state 字节回读不一致");
            ok = true;
        } finally {
            if (!ok) {
                if (!closed) {
                    try {
                        fs.closeSync(fd);
                    } catch (e) {}
                }
                try {
                    fs.unlinkSync(tmp);
                } catch (e) {}
            }
        }
        this.state = next;
    }

    loadState() {
        const empty = { periodKey: this.periodKey, attempts: 0, attempting: null, lastResult: null, lastAttemptStartedAt: 0, updatedAt: null };
        let raw = null;
        try {
            raw = fs.readFileSync(this.stateFile, "utf8");
        } catch (e) {
            if (e && e.code === "ENOENT") {
                this.state = empty;
                return;
            }
            throw new Error(`state 不可读，fail-closed: ${e && e.message ? e.message : e}`);
        }
        let parsed = null;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            throw new Error(`state JSON 不可解析，fail-closed: ${e && e.message ? e.message : e}`);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("state 结构不可信，fail-closed");
        }
        if (!Object.prototype.hasOwnProperty.call(parsed, "periodKey")) {
            throw new Error("state 缺少 periodKey，fail-closed");
        }
        if (typeof parsed.periodKey !== "string" || !parsed.periodKey) {
            throw new Error("state periodKey 类型不可信，fail-closed");
        }
        if (parsed.periodKey !== this.periodKey) {
            this.state = empty;
            return;
        }
        if (!Object.prototype.hasOwnProperty.call(parsed, "attempts")) {
            throw new Error("state 缺少 attempts，fail-closed");
        }
        if (
            typeof parsed.attempts !== "number" ||
            !Number.isFinite(parsed.attempts) ||
            parsed.attempts < 0 ||
            Math.floor(parsed.attempts) !== parsed.attempts
        ) {
            throw new Error("state attempts 字段不可信（非整数/非有限/负数），fail-closed");
        }
        if (!(()=>{try{const p=JSON.parse(require("fs").readFileSync("/ql/data/repair-runtime/repair-write-policy.json","utf8"));return !!p&&p.schema==="repair_write_policy_v1"&&p.attempts_cap_enabled===false&&p.allow_write_when_already_signed===true&&Number(p.enabled_until||0)>Date.now()/1000}catch(e){return false}})() && parsed.attempts > 2) {
            throw new Error("state attempts 超出当周期上限，fail-closed");
        }
        let attempting = parsed.attempting === undefined ? null : parsed.attempting;
        if (attempting !== null && (typeof attempting !== "object" || Array.isArray(attempting))) {
            throw new Error("state attempting 结构不可信，fail-closed");
        }
        const startedAt = parsed.lastAttemptStartedAt;
        if (startedAt !== undefined && startedAt !== null) {
            if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt < 0) {
                throw new Error("state lastAttemptStartedAt 不可信，fail-closed");
            }
        }
        this.state = {
            periodKey: this.periodKey,
            attempts: parsed.attempts,
            attempting: attempting,
            lastResult: parsed.lastResult === undefined ? null : parsed.lastResult,
            lastAttemptStartedAt: startedAt === undefined || startedAt === null ? 0 : startedAt,
            updatedAt: parsed.updatedAt === undefined ? null : parsed.updatedAt,
        };
    }

    guardWriteEligibility() {
        if (!this.state || typeof this.state !== "object") {
            throw new Error("state 缺失，fail-closed");
        }
        if (typeof this.state.attempts !== "number" || !Number.isFinite(this.state.attempts)) {
            throw new Error("state attempts 不可信，fail-closed");
        }
        if (Math.floor(this.state.attempts) !== this.state.attempts || this.state.attempts < 0) {
            throw new Error("state attempts 非整数，fail-closed");
        }
        const attempts = this.state.attempts;
        if (!(()=>{try{const p=JSON.parse(require("fs").readFileSync("/ql/data/repair-runtime/repair-write-policy.json","utf8"));return !!p&&p.schema==="repair_write_policy_v1"&&p.attempts_cap_enabled===false&&p.allow_write_when_already_signed===true&&Number(p.enabled_until||0)>Date.now()/1000}catch(e){return false}})() && attempts >= 2) {
            throw new Error(`attempts=${attempts} 已达当周期上限，禁止第三写`);
        }
        const last = this.state.lastResult === undefined ? null : this.state.lastResult;
        if (!(()=>{try{const p=JSON.parse(require("fs").readFileSync("/ql/data/repair-runtime/repair-write-policy.json","utf8"));return !!p&&p.schema==="repair_write_policy_v1"&&p.attempts_cap_enabled===false&&p.allow_write_when_already_signed===true&&Number(p.enabled_until||0)>Date.now()/1000}catch(e){return false}})() && typeof last === "string" && last.indexOf("success") === 0) {
            throw new AuthorityUnknownError(
                "同账号同活动同周期已有成功历史但当前权威未签（authority_conflict/unknown），禁止写，不改写旧state"
            );
        }
        if (attempts === 1) {
            if (typeof last === "string" && last.indexOf("rejected:") === 0) {
                throw new Error("上轮为明确业务拒绝，无隐式恢复资格，禁止写");
            }
            let since = Number(this.state.lastAttemptStartedAt || 0);
            if (!since && this.state.attempting && typeof this.state.attempting === "object") {
                const attemptingSince = Number(this.state.attempting.startedAt || 0);
                if (attemptingSince) since = attemptingSince;
            }
            if (!since || Date.now() - since < constant.RECOVERY_COOLDOWN_SEC * 1000) {
                throw new Error("最后恢复冷却未满，禁止写");
            }
        }
    }

    prepareWrite() {
        this.guardWriteEligibility();
        const attempts = this.state.attempts;
        if (!(()=>{try{const p=JSON.parse(require("fs").readFileSync("/ql/data/repair-runtime/repair-write-policy.json","utf8"));return !!p&&p.schema==="repair_write_policy_v1"&&p.attempts_cap_enabled===false&&p.allow_write_when_already_signed===true&&Number(p.enabled_until||0)>Date.now()/1000}catch(e){return false}})() && attempts >= 2) throw new Error(`attempts=${attempts} 已达当周期上限，禁止第三写`);
        const now = Date.now();
        this.atomicWriteState({
            periodKey: this.periodKey,
            attempts: attempts + 1,
            attempting: { startedAt: now, activityId: this.signActivityId },
            lastAttemptStartedAt: now,
            lastResult: this.state.lastResult || null,
            updatedAt: now,
        });
    }

    async afterWrite(postError, result) {
        const now = Date.now();
        const envelope = result && typeof result === "object" && !Array.isArray(result) ? result : null;
        const data = envelope && envelope.data !== undefined && envelope.data !== null ? envelope.data : null;
        const body = data && typeof data === "object" && !Array.isArray(data) ? data : null;
        let responseRejected = false;
        let rejectMessage = "";
        if (body && body.receiveStatus === false) {
            responseRejected = true;
            rejectMessage = body.receiveFailFrontMsg || body.receiveFailMsg || (envelope && envelope.message) || "未知原因";
        }
        let readError = null;
        let read = null;
        try {
            read = await this.querySignDetail();
        } catch (e) {
            readError = e;
        }
        if (read && read.signed) {
            this.atomicWriteState({
                periodKey: this.periodKey,
                attempts: this.state.attempts,
                attempting: null,
                lastAttemptStartedAt: this.state.lastAttemptStartedAt || now,
                lastResult: "success",
                updatedAt: now,
            });
            this.log("签到结果: 已通过权威回读确认已签");
            return { outcome: "success" };
        }
        if (readError) {
            throw this.markUnknown(readError);
        }
        // 明确受理拒绝只来自响应体 receiveStatus===false（官方受理结果字段）；
        // 数字业务码（含 5005 及 401/403/429/432/503）没有官方证据支持“明确拒绝”语义，
        // 即使 postError.kind=business_rejected 也按 unknown 收敛，保留 attempt 与恢复资格，
        // 权威优先、不重放、不伪造成功。
        const explicitReject = responseRejected;
        if (explicitReject) {
            const detail = rejectMessage;
            const message = `签到受理被拒: ${detail || "未知原因"}`;
            const rejection = new BusinessRejectedError(message);
            this.atomicWriteState({
                periodKey: this.periodKey,
                attempts: this.state.attempts,
                attempting: null,
                lastAttemptStartedAt: this.state.lastAttemptStartedAt || now,
                lastResult: `rejected:${rejection.message}`,
                updatedAt: now,
            });
            this.log(`签到结果: 明确拒绝，权威确认未签: ${rejection.message}`);
            throw rejection;
        }
        const reason = postError || (result === null || result === undefined ? new Error("签到响应体为空") : new Error("权威回读未确认已签"));
        throw this.markUnknown(reason);
    }
    markUnknown(reason) {
        const now = Date.now();
        const unknown = new AuthorityUnknownError(
            `签到写后未知（unknown），禁止重发: ${reason && reason.message ? reason.message : reason}`
        );
        this.atomicWriteState({
            periodKey: this.periodKey,
            attempts: this.state.attempts,
            attempting: null,
            lastAttemptStartedAt: this.state.lastAttemptStartedAt || now,
            lastResult: `unknown:${unknown.message}`,
            updatedAt: now,
        });
        return unknown;
    }

    miniHeaders(extra = {}) {
        return {
            "content-type": "application/json",
            s_channel: "oppo",
            source_type: "2",
            s_version: "010000",
            spCallSource: "oppohy",
            Referer: `https://servicewechat.com/${APP.appid}/${APP.version}/page-frame.html`,
            sessionId: this.sessionId || "",
            NEWOPPOSID: this.encryptedSession || "",
            openid: this.openId || "",
            sa_distinct_id: this.openId || "",
            constToken: this.sessionId || "",
            ...extra,
        };
    }

    h5Headers(extra = {}) {
        return {
            "content-type": "application/json",
            Origin: H5_API,
            Referer: SIGN_PAGE,
            source_type: "503",
            s_channel: "program_wxmember",
            sessionId: this.sessionId || "",
            NEWOPPOSID: this.encryptedSession || "",
            openid: this.openId || "",
            sa_distinct_id: this.openId || "",
            Cookie: [
                `NEWOPPOSID=${encodeURIComponent(this.encryptedSession || "")}`,
                `sessionId=${encodeURIComponent(this.sessionId || "")}`,
                `openid=${encodeURIComponent(this.openId || "")}`,
            ].join("; "),
            ...extra,
        };
    }

    async miniRequest(method, path, data = {}) {
        const upperMethod = method.toUpperCase();
        const { status, data: result } = await request({
            method: upperMethod,
            url: `${MINI_API}${path}`,
            headers: this.miniHeaders(),
            params: upperMethod === "GET" ? data : undefined,
            data: upperMethod === "GET" ? undefined : data,
        });
        if (status !== 200) throw new Error(`${path} HTTP ${status}: ${short(result)}`);
        if (result?.ret && String(result.ret) !== "1") {
            throw new Error(`${path} 失败: ${result.errMsg || result.message || short(result)}`);
        }
        return result;
    }

    async h5Request(method, path, data = {}, options = {}) {
        const upperMethod = method.toUpperCase();
        const isReadOnlyGet = upperMethod === "GET" && !options.write;
        const maxAttempts = isReadOnlyGet ? 3 : 1;
        const extraHeaders = options.headers && typeof options.headers === "object" && !Array.isArray(options.headers) ? options.headers : {};
        let lastRaw = "";
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            let response = null;
            try {
                response = await request({
                    method: upperMethod,
                    url: `${H5_API}${path}`,
                    headers: this.h5Headers(extraHeaders),
                    params: upperMethod === "GET" ? data : undefined,
                    data: upperMethod === "GET" ? undefined : data,
                });
            } catch (e) {
                // 写请求的网络层中断 = 已发出但结果未知：必须落 NetworkUnknownError(kind=network_unknown)。
                // 它没有数字业务 code，不会进入 afterWrite 的 business_rejected 拒绝判定，而是按 unknown 收敛。
                if (options.write) throw new NetworkUnknownError(`${path} 写请求网络层中断，未证实单发结果（unknown）: ${e && e.message ? e.message : e}`);
                throw new AuthorityUnknownError(`${path} 网络不可读（unknown）: ${e && e.message ? e.message : e}`);
            }
            if (!response || typeof response !== "object" || Array.isArray(response)) {
                throw new AuthorityUnknownError(`${path} 响应结构不可信（unknown）: ${short(response)}`);
            }
            const status = response.status;
            if (typeof status !== "number" || !Number.isFinite(status)) {
                throw new AuthorityUnknownError(`${path} HTTP 状态不可信（unknown）: ${short(status)}`);
            }
            let result = response.data;
            let rawText = typeof response.rawText === "string" ? response.rawText : "";
            if (typeof result === "string") {
                if (!rawText) rawText = result;
                try {
                    result = JSON.parse(result);
                } catch (e) {
                    result = null;
                }
            } else if (!rawText && result !== undefined && result !== null) {
                try {
                    const serialized = JSON.stringify(result);
                    rawText = typeof serialized === "string" ? serialized : "";
                } catch (e) {}
            }
            lastRaw = rawText;
            if (status !== 200) {
                throw new AuthorityUnknownError(`${path} HTTP ${status}（unknown）: ${short(result || rawText)}`);
            }
            const nonObject = result === null || result === undefined || typeof result !== "object" || Array.isArray(result);
            if (isReadOnlyGet && (result === "" || nonObject)) {
                if (attempt < maxAttempts) {
                    await new Promise((r) => setTimeout(r, 1000));
                    continue;
                }
                throw new AuthorityUnknownError(`${path} 只读响应不可读（unknown）: 已做 ${maxAttempts} 次有界读取: ${short(result || rawText)}`);
            }
            if (nonObject) {
                throw new AuthorityUnknownError(`${path} 响应体结构不可信（unknown）: ${short(result || rawText)}`);
            }
            if (!Object.prototype.hasOwnProperty.call(result, "code")) {
                throw new AuthorityUnknownError(`${path} 缺失业务码（unknown）: ${short(result || rawText)}`);
            }
            const code = result.code;
            if (typeof code !== "number" || !Number.isFinite(code)) {
                throw new AuthorityUnknownError(`${path} 业务码类型不可信（unknown）: ${short(code)}`);
            }
            if (code !== 200) {
                const message = `${path} 失败 code=${code}: ${result.message || result.errorMessage || short(result)}`;
                if (options.write) {
                    // 数字业务码没有官方证据支持“明确拒绝”语义：即使响应带 code/message 也按 unknown 收敛，
                    // 保留 attempt 与恢复资格，权威优先、不重放、不伪造成功。
                    throw new AuthorityUnknownError(`${message}（unknown，非明确业务拒绝）`);
                }
                throw new AuthorityUnknownError(`${message}（unknown）`);
            }
            if (rawText) {
                try {
                    Object.defineProperty(result, "__rawText", { value: rawText, enumerable: false, configurable: true });
                } catch (e) {}
            }
            if (result.data === null || result.data === undefined) {
                if (options.write) return Object.assign({}, result, { rawText, __rawText: rawText });
                throw new AuthorityUnknownError(`${path} data 为空（unknown）: ${short(result)}`);
            }
            return Object.assign({}, result, { rawText, __rawText: rawText });
        }
        throw new AuthorityUnknownError(`${path} 只读读取未收敛（unknown）: ${short(lastRaw)}`);
    }
    async login() {
        if (!$.userCount) throw new Error("未配置账号：未找到变量 oppo，无法登录");
        if (!this.account.openid) throw new Error("账号格式错误，请配置 wx_server 里的 openid");
        const code = await getWxCode(this.account.openid);
        const { status, data } = await request({
            method: "POST",
            url: `${MINI_API}/user/pre/auth`,
            headers: {
                "content-type": "application/json",
                Referer: `https://servicewechat.com/${APP.appid}/${APP.version}/page-frame.html`,
            },
            data: { code },
        });
        if (status !== 200 || String(data?.ret) !== "1") throw new Error(`登录失败 HTTP ${status}: ${short(data)}`);
        const info = data.data || {};
        this.sessionId = info.sessionId || "";
        this.encryptedSession = info.encryptedSession || "";
        this.openId = info.openId || "";
        if (!this.sessionId) throw new Error(`登录响应缺少 sessionId: ${short(data)}`);
        this.log(`登录成功 openId=${this.openId || "未知"}`);
    }

    async queryMember() {
        const member = await this.miniRequest("GET", "/member/info", { sessionId: this.sessionId });
        const base = await this.miniRequest("GET", "/member/baseInfo", { sessionId: this.sessionId }).catch(() => ({}));
        this.memberInfo = member.data || {};
        this.baseInfo = base.data || {};
        const userName = this.memberInfo.userName || this.baseInfo.userName || "未知";
        const phone = this.baseInfo.pnumber ? `，手机号: ${this.baseInfo.pnumber}` : "";
        this.log(
            `用户信息: ${userName}${phone}，积分: ${this.memberInfo.pointAmount ?? 0}，成长值: ${
                this.memberInfo.growthValue ?? 0
            }，等级: ${this.memberInfo.gradeCode || "未知"}`
        );
    }

    async queryEntrance() {
        const result = await this.miniRequest("GET", "/activity/signIn/entrance", { sessionId: this.sessionId });
        const data = result.data || {};
        this.log(`签到入口: ${data.signInIsStarted ? "已开启" : "未开启"}，连续/累计天数: ${data.signInDays ?? "-"}`);
    }

    async discoverSignActivity() {
        this.discoveryFailure = null;
        const fail = (message, logLine) => {
            this.discoveryFailure = new AuthorityUnknownError(message);
            this.log(logLine || message);
        };
        try {
            const response = await request({
                method: "GET",
                url: SIGN_PAGE,
                headers: { "User-Agent": H5_USER_AGENT, Accept: "text/html,*/*", Referer: SIGN_PAGE },
                responseType: "text",
                transformResponse: [(value) => value],
            });
            const status = response && response.status;
            const payload = response && response.data;
            let html = "";
            if (typeof payload === "string") {
                html = payload;
            } else if (response && typeof response.rawText === "string") {
                html = response.rawText;
            } else if (payload && typeof payload === "object") {
                html = JSON.stringify(payload);
            }
            if (status !== 200 || !html) {
                fail(
                    `签到活动发现不可读（unknown）: HTTP ${status}，禁止使用过期内置活动 id 授权签到`,
                    `签到活动发现: 页面不可读 HTTP ${status}（unknown），本轮不写`
                );
                return;
            }
            // 官方页把楼层配置直出为 window.__DSL__ 与 window.__APP__ 两个对象赋值；
            // 只接受真实赋值形态，不做 eval、不猜接口。
            const findAssignmentOpen = (name) => {
                const marker = `window.${name}`;
                let from = 0;
                for (;;) {
                    const idx = html.indexOf(marker, from);
                    if (idx < 0) return -1;
                    let p = idx + marker.length;
                    while (p < html.length && /\s/.test(html.charAt(p))) p += 1;
                    if (html.charAt(p) !== "=") {
                        from = idx + marker.length;
                        continue;
                    }
                    p += 1;
                    while (p < html.length && /\s/.test(html.charAt(p))) p += 1;
                    if (html.charAt(p) !== "{") {
                        from = idx + marker.length;
                        continue;
                    }
                    return p;
                }
            };
            const extractObject = (open) => {
                if (open < 0) return null;
                let depth = 0;
                let inString = false;
                let escaped = false;
                for (let i = open; i < html.length; i += 1) {
                    const ch = html.charAt(i);
                    if (inString) {
                        if (escaped) escaped = false;
                        else if (ch === "\\") escaped = true;
                        else if (ch === '"') inString = false;
                        continue;
                    }
                    if (ch === '"') {
                        inString = true;
                    } else if (ch === "{") {
                        depth += 1;
                    } else if (ch === "}") {
                        depth -= 1;
                        if (depth === 0) return html.slice(open, i + 1);
                    }
                }
                return null;
            };
            const dslText = extractObject(findAssignmentOpen("__DSL__"));
            const appText = extractObject(findAssignmentOpen("__APP__"));
            if (!dslText || !appText) {
                fail(
                    "签到活动发现: 缺少 window.__DSL__ / window.__APP__ 作用域（unknown），本轮不写",
                    "签到活动发现: 缺少官方配置作用域（unknown），本轮不写"
                );
                return;
            }
            // 严格 JSON 重复 key 检测：每个对象独立登记全部键，避免 JSON.parse 取末值后
            // 把签到绑定到另一个 activityId/type/scoreId。
            const hasDuplicateKey = (text) => {
                const stack = [];
                let expect = "value";
                let inString = false;
                let escaped = false;
                let token = "";
                let stringIsKey = false;
                for (let i = 0; i < text.length; i += 1) {
                    const ch = text.charAt(i);
                    if (inString) {
                        if (escaped) {
                            escaped = false;
                            token += ch;
                        } else if (ch === "\\") {
                            escaped = true;
                            token += ch;
                        } else if (ch === '"') {
                            inString = false;
                            if (stringIsKey) {
                                let key = null;
                                try {
                                    key = JSON.parse(`"${token}"`);
                                } catch (e) {
                                    key = null;
                                }
                                if (key === null) return true;
                                const scope = stack[stack.length - 1];
                                if (!scope || scope.kind !== "object") return true;
                                if (scope.keys.has(key)) return true;
                                scope.keys.add(key);
                                expect = "colon";
                            } else {
                                expect = "afterValue";
                            }
                        } else {
                            token += ch;
                        }
                        continue;
                    }
                    if (ch === '"') {
                        if (expect !== "key" && expect !== "value") return true;
                        inString = true;
                        stringIsKey = expect === "key";
                        token = "";
                        escaped = false;
                        continue;
                    }
                    if (/\s/.test(ch)) continue;
                    if (expect === "key") {
                        if (ch === "}") {
                            const scope = stack[stack.length - 1];
                            if (!scope || scope.kind !== "object") return true;
                            stack.pop();
                            expect = "afterValue";
                            continue;
                        }
                        return true;
                    }
                    if (expect === "colon") {
                        if (ch === ":") {
                            expect = "value";
                            continue;
                        }
                        return true;
                    }
                    if (expect === "value") {
                        if (ch === "{") {
                            stack.push({ kind: "object", keys: new Set() });
                            expect = "key";
                        } else if (ch === "[") {
                            stack.push({ kind: "array" });
                            expect = "value";
                        } else if (ch === "]" || ch === "}") {
                            const scope = stack[stack.length - 1];
                            if (!scope) return true;
                            if (ch === "]" && scope.kind !== "array") return true;
                            if (ch === "}" && scope.kind !== "object") return true;
                            stack.pop();
                            expect = "afterValue";
                        } else {
                            let j = i;
                            while (j < text.length) {
                                const c = text.charAt(j);
                                if (c === "," || c === "}" || c === "]" || /\s/.test(c)) break;
                                j += 1;
                            }
                            if (j === i) return true;
                            expect = "afterValue";
                            i = j - 1;
                        }
                        continue;
                    }
                    if (expect === "afterValue") {
                        if (ch === ",") {
                            const scope = stack[stack.length - 1];
                            if (!scope) return true;
                            expect = scope.kind === "object" ? "key" : "value";
                            continue;
                        }
                        if (ch === "}") {
                            const scope = stack[stack.length - 1];
                            if (!scope || scope.kind !== "object") return true;
                            stack.pop();
                            expect = "afterValue";
                            continue;
                        }
                        if (ch === "]") {
                            const scope = stack[stack.length - 1];
                            if (!scope || scope.kind !== "array") return true;
                            stack.pop();
                            expect = "afterValue";
                            continue;
                        }
                        return true;
                    }
                    return true;
                }
                if (inString) return true;
                if (stack.length !== 0) return true;
                return false;
            };
            if (hasDuplicateKey(dslText) || hasDuplicateKey(appText)) {
                fail("签到活动发现: 官方配置存在重复 key（unknown），本轮不写");
                return;
            }
            let dsl = null;
            let app = null;
            try {
                dsl = JSON.parse(dslText);
                app = JSON.parse(appText);
            } catch (e) {
                fail(`签到活动发现: 官方配置 JSON 不可解析（unknown）: ${e && e.message ? e.message : e}，本轮不写`);
                return;
            }
            if (
                !dsl || typeof dsl !== "object" || Array.isArray(dsl) ||
                !app || typeof app !== "object" || Array.isArray(app)
            ) {
                fail("签到活动发现: __DSL__/__APP__ 结构不可信（unknown），本轮不写");
                return;
            }
            // 官方实证：真实楼层在 __DSL__.byId 字典，cmps 数组只是渲染 id 列表；
            // 全页 SignIn 计数 2 是“真实楼层 + 无 attr 的组件注册”，不是两个任务。
            const byId = dsl.byId;
            const cmps = dsl.cmps;
            if (!byId || typeof byId !== "object" || Array.isArray(byId) || !Array.isArray(cmps)) {
                fail("签到活动发现: __DSL__.byId/cmps 不可读（unknown），本轮不写");
                return;
            }
            const signFloorIds = [];
            const seenIds = new Set();
            for (let i = 0; i < cmps.length; i += 1) {
                const id = cmps[i];
                if (typeof id !== "string" || seenIds.has(id)) {
                    fail("签到活动发现: cmps 渲染列表项不可信/重复（unknown），本轮不写");
                    return;
                }
                seenIds.add(id);
                if (!Object.prototype.hasOwnProperty.call(byId, id)) {
                    // cmps 引用了缺失楼层说明页面配置被截断/篡改，不能静默跳过，
                    // 否则可能漏掉真实签到楼层后仍接受其余唯一 SignIn。
                    fail("签到活动发现: cmps 引用的楼层缺失（unknown），本轮不写");
                    return;
                }
                const floor = byId[id];
                if (!floor || typeof floor !== "object" || Array.isArray(floor)) {
                    fail("签到活动发现: cmps 引用的楼层不可读（unknown），本轮不写");
                    return;
                }
                if (floor.type !== "SignIn") continue;
                const attr = floor.attr;
                if (!attr || typeof attr !== "object" || Array.isArray(attr)) continue;
                const info = attr.activityInfo;
                if (!info || typeof info !== "object" || Array.isArray(info)) continue;
                if (!Object.prototype.hasOwnProperty.call(info, "activityId")) continue;
                if (typeof info.activityId !== "string" || !/^\d{1,40}$/.test(info.activityId)) {
                    fail("签到活动发现: activityId 类型不可信（unknown），本轮不写");
                    return;
                }
                signFloorIds.push(id);
            }
            if (signFloorIds.length !== 1) {
                fail(`签到活动发现不唯一（unknown）: 有效 SignIn 楼层数量 ${signFloorIds.length}，本轮不写`);
                return;
            }
            const floor = byId[signFloorIds[0]];
            const activityId = floor.attr.activityInfo.activityId;
            const name = typeof floor.attr.activityInfo.activityName === "string" ? floor.attr.activityInfo.activityName : "";
            // action 来自独立 __APP__.scoreId，不在 SignIn 楼层附近；必须唯一且为 32 位 hex。
            const scoreId = app.scoreId;
            if (!scoreId || typeof scoreId !== "object" || Array.isArray(scoreId)) {
                fail("签到活动发现: 缺少 __APP__.scoreId（unknown），本轮不写");
                return;
            }
            const actionId = scoreId.creditsAddActionId;
            if (typeof actionId !== "string" || !/^[0-9a-f]{32}$/.test(actionId)) {
                fail("签到活动发现: creditsAddActionId 缺失或类型不可信（unknown），本轮不写");
                return;
            }
            this.signActivityId = activityId;
            this.creditsAddActionId = actionId;
            this.log(`签到活动: ${name || "未命名"} (activityId=${this.signActivityId})`);
        } catch (e) {
            fail(
                `签到活动发现失败（unknown）: ${e && e.message ? e.message : e}，禁止使用过期内置活动 id 授权签到`,
                `签到活动发现失败（unknown）: ${e && e.message ? e.message : e}，本轮不写`
            );
        }
    }

    async getSignDetail() {
        // h5Request 返回业务 envelope {code:200,data:<detail>,rawText,__rawText}；这里不能再多解一层 data.data，
        // 否则真实业务详情会被藏到第二层导致 todaySignIn 缺失。
        // 空/不可读 detail 属于“无权威”而非“未签”：必须直接判 unknown 零写，
        // 不得伪造 {activityId, baseAwards: []} 结构去让下游推断未签。
        const result = await this.h5Request("GET", "/api/cn/oapi/marketing/cumulativeSignIn/getSignInDetail", {
            activityId: this.signActivityId,
            creditsAddActionId: this.creditsAddActionId,
            business: BUSINESS,
        });
        const detail = result && result.data !== undefined && result.data !== null ? result.data : null;
        const raw = result && typeof result.rawText === "string" ? result.rawText : result && typeof result.__rawText === "string" ? result.__rawText : "";
        if (!raw) {
            throw new AuthorityUnknownError(`缺少原始响应文本，无法无损核验活动身份（unknown）: ${short(detail)}`);
        }
        const expected = String(this.signActivityId);
        const tokens = [];
        const re = /"activityId"\s*:\s*("[0-9]{1,40}"|[0-9]{1,40})/g;
        let m = null;
        while ((m = re.exec(raw)) !== null) tokens.push(m[1]);
        if (tokens.length !== 1) {
            throw new AuthorityUnknownError(`签到活动 id 无法从原响应文本唯一无损确定（unknown）: ${tokens.length}`);
        }
        const tokenRaw = tokens[0];
        const actualText = tokenRaw.charAt(0) === '"' ? tokenRaw.slice(1, -1) : tokenRaw;
        if (!/^[0-9]+$/.test(actualText)) {
            throw new AuthorityUnknownError(`签到活动 id 类型不可信（unknown）: ${short(actualText)}`);
        }
        if (actualText !== expected) {
            throw new AuthorityUnknownError(`签到活动身份不匹配（unknown）: 期望 ${expected} 实际 ${actualText}`);
        }
        if (detail === null || typeof detail !== "object" || Array.isArray(detail)) {
            // 官方当前可能返回 data:null（见 current_known_endpoint_read）；null 不是“未签”，
            // 按 null_or_unrelated_authority_is_unknown_not_unsigned 直接 unknown 零写。
            throw new AuthorityUnknownError(`签到详情为空/非对象，无权威可判定（unknown）: ${short(detail)}`);
        }
        if (!Object.prototype.hasOwnProperty.call(detail, "todaySignIn")) {
            throw new AuthorityUnknownError(`签到详情缺少 todaySignIn 原生布尔（unknown）: ${short(detail)}`);
        }
        if (typeof detail.todaySignIn !== "boolean") {
            throw new AuthorityUnknownError(`todaySignIn 类型不可信（unknown）: ${short(detail.todaySignIn)}`);
        }
        return Object.assign({}, detail, { activityId: actualText, __rawText: raw });
    }

    todayAward(detail = {}) {
        if (detail === null || typeof detail !== "object" || Array.isArray(detail)) {
            throw new AuthorityUnknownError(`签到详情结构不可信（unknown）: ${short(detail)}`);
        }
        if (!Object.prototype.hasOwnProperty.call(detail, "todaySignIn")) {
            throw new AuthorityUnknownError("缺少 todaySignIn 原生布尔，无权威布尔不可授权（unknown）");
        }
        const flag = detail.todaySignIn;
        if (typeof flag !== "boolean") {
            throw new AuthorityUnknownError(`todaySignIn 类型不可信（unknown）: ${short(flag)}`);
        }
        if (!Object.prototype.hasOwnProperty.call(detail, "baseAwards")) {
            throw new AuthorityUnknownError(`缺少 baseAwards 字段（unknown）: ${short(detail)}`);
        }
        if (!Array.isArray(detail.baseAwards)) {
            throw new AuthorityUnknownError(`baseAwards 类型不可信（unknown）: ${short(detail.baseAwards)}`);
        }
        const awards = detail.baseAwards;
        const today = todayText();
        const todays = awards.filter((item) => String(item && item.signTime ? item.signTime : "").slice(0, 10) === today);
        if (todays.length > 1) {
            throw new AuthorityNotUniqueError(`今日 baseAwards 记录不唯一（authority_not_unique/unknown）：${todays.length}`);
        }
        if (todays.length !== 1) {
            throw new AuthorityUnknownError(
                `缺少今日唯一 baseAwards 记录，不可按 todaySignIn=${flag} 推断权威状态，也不得使用历史行（unknown）`
            );
        }
        const item = todays[0] || {};
        const status = item.status;
        if (status !== 0 && status !== 1) {
            throw new AuthorityUnknownError(`今日 status 类型/取值不可信（unknown）: ${short(status)}`);
        }
        if (flag && status !== 1) {
            throw new AuthorityUnknownError("todaySignIn 为 true 但今日行 status 非 1，权威不自洽（unknown）");
        }
        if (!flag && status === 1) {
            throw new AuthorityUnknownError("todaySignIn 为 false 但今日行 status 为 1，权威不自洽（unknown）");
        }
        return Object.assign({}, item, { status });
    }

    async querySignDetail() {
        const detail = await this.getSignDetail();
        const award = this.todayAward(detail);
        const signed = award.status === 1;
        this.log(
            `签到详情: ${signed ? "今日已签" : "今日未签"}，已签天数: ${detail.signInDayNum ?? 0}，今日奖励: ${
                award.awardValue ?? "-"
            }${award.awardType !== undefined ? awardTypeName(award.awardType) : ""}`
        );
        return { detail, signed, award };
    }

    async signIn() {
        if (this.discoveryFailure) throw this.discoveryFailure;
        // 权威已签时必须把既有 unknown/attempting 恢复资格耐久收敛为 success：
        // 保留原 attempts 与最后尝试时间，不新增写、不伪造奖励；READ_ONLY 不写本地 state。
        const closeSignedRecovery = () => {
            if (this.readOnly) return { outcome: "already_signed" };
            const st = this.state && typeof this.state === "object" ? this.state : {};
            const priorAttempts =
                typeof st.attempts === "number" && Number.isFinite(st.attempts) && st.attempts >= 0 ? st.attempts : 0;
            const priorAttempting = st.attempting === undefined ? null : st.attempting;
            const priorLast = typeof st.lastResult === "string" ? st.lastResult : null;
            const recoveryOpen =
                priorAttempts > 0 || priorAttempting !== null || (priorLast !== null && priorLast.indexOf("unknown") === 0);
            if (!recoveryOpen) return { outcome: "already_signed" };
            let priorStarted = Number(st.lastAttemptStartedAt || 0);
            if (!priorStarted && priorAttempting && typeof priorAttempting === "object") {
                const attemptingSince = Number(priorAttempting.startedAt || 0);
                if (attemptingSince) priorStarted = attemptingSince;
            }
            this.atomicWriteState({
                periodKey: this.periodKey,
                attempts: priorAttempts,
                attempting: null,
                lastAttemptStartedAt: priorStarted,
                lastResult: "success",
                updatedAt: Date.now(),
            });
            this.log("签到结果: 权威已签，恢复资格已持久收敛为 success，不新增写");
            return { outcome: "success" };
        };
        const first = await this.querySignDetail();
        if (this.readOnly) {
            if (first.signed) return { outcome: "already_signed" };
            this.log("签到结果: READ_ONLY 未签，跳过业务写");
            return { outcome: "readonly_unsigned" };
        }
        if (first.signed && !(()=>{try{const p=JSON.parse(require("fs").readFileSync("/ql/data/repair-runtime/repair-write-policy.json","utf8"));return !!p&&p.schema==="repair_write_policy_v1"&&p.attempts_cap_enabled===false&&p.allow_write_when_already_signed===true&&Number(p.enabled_until||0)>Date.now()/1000}catch(e){return false}})()) {
            this.log("签到结果: 今日已签到，跳过");
            return closeSignedRecovery();
        }
        if (first.signed) this.log("签到结果: 今日已签，修复窗口内继续一次签到用于修复/测试");
        this.guardWriteEligibility();
        if (this.state.attempts === 1) {
            let since = Number(this.state.lastAttemptStartedAt || 0);
            if (!since && this.state.attempting && typeof this.state.attempting === "object") {
                const attemptingSince = Number(this.state.attempting.startedAt || 0);
                if (attemptingSince) since = attemptingSince;
            }
            if (!since || Date.now() - since < constant.RECOVERY_COOLDOWN_SEC * 1000) {
                throw new Error("最后恢复冷却未满，禁止写");
            }
            await new Promise((r) => setTimeout(r, 1200));
            let dual = null;
            try {
                dual = await this.querySignDetail();
            } catch (e) {
                throw new AuthorityUnknownError(
                    `恢复前双读未知（unknown），取消本次写: ${e && e.message ? e.message : e}`
                );
            }
            if (dual.signed) {
                this.log("签到结果: 恢复前双读已签，取消本次写");
                return closeSignedRecovery();
            }
            // 最后恢复的最后一次签到POST之前，最后两次权威读（dual与third）之间必须至少间隔1秒；
            // dual前的等待不能代替dual与third之间的独立间隔。
            await new Promise((r) => setTimeout(r, 1000));
            let third = null;
            try {
                third = await this.querySignDetail();
            } catch (e) {
                throw new AuthorityUnknownError(
                    `写前复读未知（unknown），取消本次写: ${e && e.message ? e.message : e}`
                );
            }
            if (third.signed) {
                this.log("签到结果: 写前复读已签，取消本次写");
                return closeSignedRecovery();
            }
        } else {
            const again = await this.querySignDetail();
            if (!again || again.signed !== false) {
                this.log("签到结果: 写前复读未得到明确未签，取消本次写");
                if (again && again.signed) return closeSignedRecovery();
                throw new AuthorityUnknownError("写前权威复读未知（unknown），取消本次写");
            }
        }
        const constToken = await this.prepareFingerprint();
        await this.prepareWrite();
        // 成功 token 必须精确进入唯一签到 POST 的 constToken 头；已证 attempted 失败则依官方 catch
        // 继续（不带头），绝不用 session/固定值代替或伪造 token。
        const writeHeaders = constToken ? { constToken } : {};
        let postError = null;
        let result = null;
        try {
            result = await this.h5Request(
                "POST",
                "/api/cn/oapi/marketing/cumulativeSignIn/signIn",
                {
                    activityId: this.signActivityId,
                    captchaCode: "",
                    creditsAddActionId: this.creditsAddActionId,
                    business: BUSINESS,
                },
                { write: true, headers: writeHeaders }
            );
        } catch (e) {
            postError = e;
        }
        // 写后一律以权威回读为准：空体/结构不可信/业务拒绝由 afterWrite 统一收敛，不经预判改判成功。
        return await this.afterWrite(postError, result);
    }

    async run() {
        const readOnly = this.readOnly;
        try {
            this.log(`开始执行 ${APP.name}${readOnly ? "（READ_ONLY）" : ""}`);
            await this.login();
            await this.queryMember();
            await this.queryEntrance();
            await this.discoverSignActivity();
            if (!readOnly) {
                this.bindIdentity();
                this.acquireLock();
                this.loadState();
                // 生产指纹桥：仅在真实环境显式配置 OPPO_FP_SDK 时加载官方 WebFingerprint 模块并绑定；
                // 未配置/加载失败则保持 null，prepareFingerprint 会以 unknown 阻断写，绝不伪造 token。
                if (!this.fingerprintBridge) this.bindSdkBridgeFromEnv(process.env, require);
            }
            const result = await this.signIn();
            // 业务结果必须回填到 task.outcome，main 才能识别 success/already_signed/readonly_unsigned；
            // 否则即使零写成功也会被当成“未产出可识别业务结果”而误判 RC1。
            this.outcome = result && typeof result === "object" ? result.outcome || null : null;
            // 签到结果已由权威回读确认；随后的账户信息查询只用于展示，
            // 其只读失败不得覆盖已确认的 success/already_signed/readonly_unsigned，
            // 否则 main 会把一次已确认的签到成功误判为 FAILURE/RC1。
            try {
                await this.queryMember();
            } catch (e) {
                this.log(`签到后账户信息查询失败（不影响已确认业务结果）: ${e && e.message ? e.message : e}`);
            }
        } catch (e) {
            this.failure = e;
            this.log(`执行失败: ${e && e.message ? e.message : e}`);
        } finally {
            if (!readOnly && this.lockHandle) this.releaseLock();
        }
    }

    bindSdkBridgeFromEnv(env = process.env, loader = require) {
        // 真实生产入口链：run() 对每个非只读账号调用本方法；宿主D3只需在生产环境
        // 配置 OPPO_FP_SDK=官方 WebFingerprint 模块绝对路径即可接通真实未签写链。
        // 官方公开模块 66260 的形态是导出函数 f() -> Promise<string>（或 window.WebFingerprint.getToken({timeout},cb)）；
        // 本适配器同时接受 getToken 对象、返回 getToken 的工厂、以及官方令牌函数，
        // 但只有真实执行返回的 token 才映射为 attempted=true/ok=true。未配置/加载失败/结构不可识别
        // 一律保持 fingerprintBridge=null，由 prepareFingerprint 在 prepareWrite 与签到 POST 前阻断，
        // 绝不伪造 token 或以 session 替代。官方协议 sessionId 不是指纹票据；
        // 真实成功 token 必须精确进入唯一签到 POST 的 constToken 头。
        const spec = env && typeof env.OPPO_FP_SDK === "string" ? env.OPPO_FP_SDK : "";
        if (!spec) {
            this.fingerprintBridge = null;
            this.log("指纹 SDK 桥缺失：未配置 OPPO_FP_SDK，未签写链阻断（unknown），需宿主配置官方 WebFingerprint 模块路径");
            this.log("所需外部能力: OPPO_FP_SDK=官方 WebFingerprint 模块绝对路径；root cause 渠道/人群对照与同账号权威读样本由宿主取证");
            return null;
        }
        let sdkPath = "";
        try {
            sdkPath = path.resolve(spec);
        } catch (e) {
            this.fingerprintBridge = null;
            this.log(`指纹 SDK 路径不可解析（保持 unknown，阻断写）: ${e && e.message ? e.message : e}`);
            return null;
        }
        let loaded = null;
        try {
            loaded = loader(sdkPath);
        } catch (e) {
            this.fingerprintBridge = null;
            this.log(`指纹 SDK 模块加载失败（保持 unknown，阻断写）: ${e && e.message ? e.message : e}`);
            return null;
        }
        // 官方返回值可能直接是 token 字符串、{code:200|201, token}、已证 attempted/ok 对象；
        // 除此之外一律视为未证执行，不猜、不伪造。
        const interpret = (value) => {
            if (typeof value === "string") {
                return value
                    ? { attempted: true, ok: true, token: value }
                    : { attempted: false, ok: false, error: new Error("官方指纹模块返回空 token") };
            }
            if (value && typeof value === "object" && !Array.isArray(value)) {
                if (value.attempted === true && typeof value.ok === "boolean") return value;
                const code = value.code;
                const token = typeof value.token === "string" ? value.token : "";
                if ((code === 200 || code === 201) && token) {
                    return { attempted: true, ok: true, token };
                }
            }
            return { attempted: false, ok: false, error: new Error("官方指纹模块返回结构不可识别") };
        };
        // window.WebFingerprint.getToken({timeout},cb) 与 Node 侧 getToken(opts)->Promise 两种官方形态都支持。
        const callGetToken = (target, opts) => new Promise((resolve, reject) => {
            let settled = false;
            // D3 bridge includes Chromium startup + 25s process budget + 5s HTTP margin.
            // Keep the actual official SDK options at 5000ms; only bound the transport envelope.
            const timeoutMs = sdkPath === path.join(process.env.QL_DATA_DIR || '/ql/data', 'repair-runtime', 'oppo_fp_sdk.js')
                ? 35000 : Math.max(1000, Number(opts && opts.timeoutMs) || 5000);
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new Error("指纹 SDK 回调超时"));
            }, timeoutMs);
            const done = (value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
            };
            const fail = (e) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(e);
            };
            let returned;
            try {
                returned = target.getToken.call(target, opts, done);
            } catch (e) {
                fail(e);
                return;
            }
            if (returned && typeof returned.then === "function") {
                returned.then(done, fail);
            } else if (returned !== undefined) {
                done(returned);
            }
        });
        const bridgeFor = (target) => ({
            getToken: async (opts) => {
                let value;
                try {
                    value = await callGetToken(target, opts);
                } catch (e) {
                    return { attempted: false, ok: false, error: e };
                }
                return interpret(value);
            },
        });
        const direct = loaded && typeof loaded.getToken === "function"
            ? loaded
            : loaded && loaded.default && typeof loaded.default.getToken === "function"
                ? loaded.default
                : null;
        if (direct) return this.bindFingerprintBridge(bridgeFor(direct));
        const fn = typeof loaded === "function"
            ? loaded
            : loaded && typeof loaded.default === "function"
                ? loaded.default
                : null;
        if (!fn) {
            this.fingerprintBridge = null;
            this.log("指纹 SDK 模块未暴露 getToken（保持 unknown，阻断写）");
            return null;
        }
        // 官方模块 66260 导出的是令牌函数 f() -> Promise<string>；旧候选只认 getToken 对象/工厂，
        // 会把官方模块解析成 null 而永久阻断真实未签写链。这里先真实调用一次以区分：
        // Promise/string 视为官方令牌函数；同步对象含 getToken 视为工厂；其余保持 null。
        let probe = null;
        try {
            probe = fn.call(undefined);
        } catch (e) {
            this.fingerprintBridge = null;
            this.log(`指纹 SDK 令牌函数/工厂调用失败（保持 unknown，阻断写）: ${e && e.message ? e.message : e}`);
            return null;
        }
        if (probe && typeof probe.then === "function") {
            const pending = Promise.resolve(probe);
            pending.catch(() => {});
            const bridge = {
                getToken: async (opts) => {
                    let value;
                    try {
                        value = await pending;
                    } catch (e) {
                        return { attempted: false, ok: false, error: e };
                    }
                    if (typeof value === "string") return interpret(value);
                    if (value && typeof value === "object" && !Array.isArray(value)) {
                        const mapped = interpret(value);
                        if (mapped.attempted === true) return mapped;
                        if (typeof value.getToken === "function") return bridgeFor(value).getToken(opts);
                    }
                    try {
                        const again = await fn.call(undefined, opts);
                        if (again && typeof again.getToken === "function") return bridgeFor(again).getToken(opts);
                        return interpret(again);
                    } catch (e) {
                        return { attempted: false, ok: false, error: e };
                    }
                },
            };
            return this.bindFingerprintBridge(bridge);
        }
        if (probe && typeof probe === "object" && !Array.isArray(probe)) {
            if (typeof probe.getToken === "function") return this.bindFingerprintBridge(bridgeFor(probe));
            this.fingerprintBridge = null;
            this.log("指纹 SDK 工厂未返回 getToken（保持 unknown，阻断写）");
            return null;
        }
        if (typeof probe === "string") {
            // 同步令牌函数：绑定阶段已真实取得 token，首次 getToken 精确复用该真实值。
            let cached = probe;
            return this.bindFingerprintBridge({
                getToken: async (opts) => {
                    if (cached) {
                        const token = cached;
                        cached = "";
                        return { attempted: true, ok: true, token };
                    }
                    try {
                        const value = await fn.call(undefined, opts);
                        if (value && typeof value.getToken === "function") return bridgeFor(value).getToken(opts);
                        return interpret(value);
                    } catch (e) {
                        return { attempted: false, ok: false, error: e };
                    }
                },
            });
        }
        this.fingerprintBridge = null;
        this.log("指纹 SDK 模块未暴露 getToken（保持 unknown，阻断写）");
        return null;
    }
}
const RECOVERY_COOLDOWN_SEC = 1800;


function hostLogger(env) {
    const emit = (line) => {
        if (env && typeof env.log === "function") {
            env.log(line);
        } else {
            console.log(line);
        }
    };
    return emit;
}

async function main() {
    const env = typeof $ !== "undefined" ? $ : null;
    const log = hostLogger(env || { log: (line) => console.log(line) });
    const wait = env && typeof env.wait === "function" ? (a, b) => env.wait(a, b) : async () => {};
    let accounts = 0;
    let failed = 0;
    const retryable = 0;
    let rc = 0;
    try {
        // checkEnv 必须先真实执行并填充 userList，再读取当前数组；
        // 不得在 checkEnv 前快照初始空列表导致配置账号恒为空。
        if (env && typeof env.checkEnv === "function") {
            env.checkEnv(CK_NAME);
        }
        const userList = env && Array.isArray(env.userList) ? env.userList : [];
        if (!userList.length) {
            accounts = 0;
            log(`未找到变量 ${CK_NAME}`);
            rc = 1;
        } else {
            accounts = userList.length;
            for (let i = 0; i < userList.length; i++) {
                let task = null;
                let taskError = null;
                let outcome = null;
                try {
                    task = new OppoTask(userList[i], i + 1);
                    if (env && Array.isArray(env.notifyStr) && typeof env.push === "function") {
                        // Env may collect messages; never required for the result line
                    }
                    await task.run();
                    if (!task.failure) {
                        outcome = task.outcome || null;
                        if (outcome === "success") {
                            task.log("签到结果: 已通过权威回读确认已签");
                        } else if (outcome === "already_signed") {
                            task.log("签到结果: 今日已签到，跳过");
                        } else if (outcome === "readonly_unsigned") {
                            task.log("签到结果: READ_ONLY 未签，跳过业务写");
                        } else {
                            taskError = new AuthorityUnknownError("账号执行未产出可识别的业务结果（unknown），按失败处理");
                        }
                    }
                } catch (e) {
                    taskError = e;
                }
                const failure = taskError || (task ? task.failure : null);
                if (failure) {
                    failed += 1;
                    if (task) {
                        task.log(`执行失败: ${failure && failure.message ? failure.message : failure}`);
                    } else {
                        log(`账号[${i + 1}] 执行失败: ${failure && failure.message ? failure.message : failure}`);
                    }
                }
                if (i < userList.length - 1) await wait(1500, 3000);
            }
            rc = failed > 0 ? 1 : 0;
        }
    } catch (e) {
        log(`脚本异常: ${e && e.message ? e.message : e}`);
        rc = 1;
    }
    if (rc !== 0) {
        log(`[QLRUN_RESULT] FAILURE accounts=${accounts} failed=${failed} retryable=${retryable}`);
        process.exit(1);
    }
    // 唯一 SUCCESS 行必须先被真实打印：Env.done 会调用真实 process.exit(0)，
    // 若先 done() 再打印则该行永不可达、退出码也为 0 但没有任何结果行。
    log(`[QLRUN_RESULT] SUCCESS accounts=${accounts} failed=${failed} retryable=${retryable}`);
    if (env && typeof env.done === "function") {
        try {
            await env.done();
        } catch (e) {}
    }
    process.exit(0);
}

main();
