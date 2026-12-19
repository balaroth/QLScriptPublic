
/*
------------------------------------------
@Author: sm
@Date: 2024.06.07 19:15
@Description:  
cron: 30 9 * * 1
------------------------------------------
#Notice:   
可口可乐 微信小程序 签到得积分 
WeChatCodeServer 填写wx_server_url wx_auth 用于获取code 
变量名称：kekoukele
⚠️【免责声明】
------------------------------------------
1、此脚本仅用于学习研究，不保证其合法性、准确性、有效性，请根据情况自行判断，本人对此不承担任何保证责任。
2、由于此脚本仅用于学习研究，您必须在下载后 24 小时内将所有内容从您的计算机或手机或任何存储设备中完全删除，若违反规定引起任何事件本人对此均不负责。
3、请勿将此脚本用于任何商业或非法目的，若违反规定请自行对此负责。
4、此脚本涉及应用与本人无关，本人对因此引起的任何隐私泄漏或其他后果不承担任何责任。
5、本人对任何脚本引发的问题概不负责，包括但不限于由脚本错误引起的任何损失和损害。
6、如果任何单位或个人认为此脚本可能涉嫌侵犯其权利，应及时通知并提供身份证明，所有权证明，我们将在收到认证文件确认后删除此脚本。
7、所有直接或间接使用、查看此脚本的人均应该仔细阅读此声明。本人保留随时更改或补充此声明的权利。一旦您使用或复制了此脚本，即视为您已接受此免责声明。
*/

const {
    Env
} = require("../tools/env")
const $ = new Env("可口可乐小程序");
const WeChatServer = require("./wcs.js");
let ckName = `kekoukele`;
const strSplitor = "#";
const axios = require("axios");
const defaultUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.31(0x18001e31) NetType/WIFI Language/zh_CN miniProgram"
let wechat = new WeChatServer({
    url: process.env.wx_server_url || 'http://192.168.31.196:12081',
    appid: 'wxa5811e0426a94686',
    auth: process.env.wx_auth || "your-api-key",

}
);

// Axios 的完整异常含请求地址、请求头及一次性登录码；只记录阶段和 HTTP 状态。

const fs = require('fs'), path = require('path'), crypto = require('crypto');
const READ_ONLY = process.env.KEKOUKELE_READ_ONLY === '1' || process.env.QL_READ_ONLY === '1';
const STATE_DIR = path.join(__dirname, '.kekoukele-state');
const chinaDate = (now = Date.now()) => new Date(now + 28800000).toISOString().slice(0, 10);
function readState(file) {
    try {
        const v = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v) || !/^\d{4}-\d{2}-\d{2}$/.test(v.date) ||
            !['attempting', 'unknown', 'success'].includes(v.status) || !Number.isInteger(v.attempts) || v.attempts < 0 || v.attempts > 2 ||
            !Number.isFinite(Date.parse(v.lastAttemptAt))) throw Error('state_invalid');
        return v;
    } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function saveState(file, value) {
    if (READ_ONLY) throw Error('readonly_state');
    const b = Buffer.from(JSON.stringify(value)), dir = path.dirname(file);
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    let fd;
    try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        let offset = 0;
        while (offset < b.length) {
            const n = fs.writeSync(fd, b, offset, b.length - offset);
            if (!Number.isInteger(n) || n <= 0 || n > b.length - offset) throw Error('state_short_write');
            offset += n;
        }
        fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
        fs.renameSync(tmp, file);
        const dfd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
        if (!fs.readFileSync(file).equals(b)) throw Error('state_readback');
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
}
function outline(response, date) {
    const r = response.data;
    const serverTime = Date.parse(response.headers?.date || '');
    if (response.status !== 200 || !r || r.success !== true || r.isSuccess !== true || !Array.isArray(r.data) ||
        !Number.isFinite(serverTime) || chinaDate(serverTime) !== date || chinaDate() !== date) throw Error('sign_authority_invalid');
    const days = r.data.map(x => x?.day);
    if (days.some(x => !Number.isInteger(x) || x < 1 || x > 31) || new Set(days).size !== days.length) throw Error('sign_days_invalid');
    return { signed: days.includes(Number(date.slice(-2))), date, days: days.length };
}

let failedAccounts = 0;
let totalWrites = 0, totalAccounts = 0, alreadyAccounts = 0;
function fail(stage, e) {
    const status = e?.response?.status;
    $.log(`${stage}失败${Number.isInteger(status) && status >= 100 && status <= 599 ? ` HTTP ${status}` : ''}`);
    failedAccounts++;
}
class Task {
    constructor(env) {
        this.index = $.userIdx++
        this.user = env.split(strSplitor);
        this.token = null
        this.wcsid = this.user[0]
        this.isSign = false
    }

    async run() {
            //随机延迟5-30s 模拟人工操作
       await $.wait(Math.floor(Math.random() * 20 + 5) * 1000);
        let { data: codeRes } = await wechat.getCode(this.wcsid)
        if (codeRes.status) {
            try { await this.getUserToken(codeRes.data.code); } catch (error) { fail("会员登录", error); return; }
        }
        if (!this.token) {
            fail("获取用户Token");
            return
        }
        if (!(await this.userInfo())) return;
        try { await this.addSign(); } catch (e) { fail("签到核验或执行", e); }
    }
    async getUserToken(code) {
        let options = {
            method: 'POST',
            url: 'https://member-api.icoke.cn/api/sp-portal/store/icoke/wechat/loginNoCache',
            data: { code },
            timeout: 25000,
            maxRedirects: 0,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781 NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF XWEB/50249',
                'Accept': 'application/json, text/plain, */*',
                'xweb_xhr': '1',
                'Content-Type': 'application/json',
                'Sec-Fetch-Site': 'cross-site',
                'Sec-Fetch-Mode': 'cors',
                'Sec-Fetch-Dest': 'empty',
                'Referer': 'https://servicewechat.com/wxa5811e0426a94686/518/page-frame.html',
                'Accept-Language': 'zh-CN,zh;q=0.9'
            }
        };

        let { status, data: result } = await axios.request(options);

        if (status === 200 && typeof result?.jwtString === 'string' && result.jwtString) {
            this.token = result?.jwtString
            $.log(`🌸账号[${this.index}] 获取用户Token成功`)
        } else {
            $.log(`🌸账号[${this.index}] 获取用户Token失败`)
        }
    }
    async querySign(date) {
        const response = await axios.request({
            method: 'GET', url: 'https://member-api.icoke.cn/api/icoke-sign/icoke/mini/sign/main/getSignOutline',
            headers: { authorization: this.token, 'Content-Type': 'application/json', Referer: 'https://servicewechat.com/wxa5811e0426a94686/518/page-frame.html' },
            timeout: 20000, maxRedirects: 0
        });
        const result = outline(response, date);
        $.log(`签到记录 ${date} ${result.signed ? '已签' : '未签'} 本月${result.days}天`);
        return result;
    }
    async addSign() {
        const date = chinaDate();
        const initial = await this.querySign(date);
        if (READ_ONLY) { $.log(initial.signed ? '只读确认今日已签到' : '只读确认今日未签到'); return; }
        if (initial.signed) { alreadyAccounts++; $.log('今日已签到（服务端记录），不重复请求'); return; }
        fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
        const parentFd = fs.openSync(__dirname, 'r');
        try { fs.fsyncSync(parentFd); } finally { fs.closeSync(parentFd); }
        const id = crypto.createHash('sha256').update(this.wcsid + '::daily-sign').digest('hex');
        const file = path.join(STATE_DIR, id + '.json'), lock = path.join(STATE_DIR, id + '.lock');
        const fd = fs.openSync(lock, 'wx', 0o600);
        try {
            const previous = readState(file), current = previous?.date === date ? previous : null;
            let before = await this.querySign(date);
            if (before.signed) { alreadyAccounts++; return; }
            const attempts = current?.attempts || 0;
            if (current) {
                if (current.status === 'success' || attempts >= 2) throw Error('daily_write_exhausted');
                if (Date.now() - Date.parse(current.lastAttemptAt) < 1800000) throw Error('write_unknown_cooldown');
                await $.wait(1000);
                before = await this.querySign(date);
                if (before.signed) { alreadyAccounts++; return; }
            }
            if (chinaDate() !== date) throw Error('period_changed');
            const state = { date, status: 'attempting', attempts: attempts + 1, lastAttemptAt: new Date().toISOString() };
            saveState(file, state);
            totalWrites++;
            let reply = null;
            // 该 GET 有签到副作用；必须单发，不走重定向/嵌套重试。
            try {
                reply = await axios.request({ method: 'GET',
                    url: 'https://member-api.icoke.cn/api/icoke-sign/icoke/mini/sign/main/sign',
                    headers: { authorization: this.token, 'Content-Type': 'application/json', Referer: 'https://servicewechat.com/wxa5811e0426a94686/518/page-frame.html' },
                    timeout: 20000, maxRedirects: 0 });
            } catch (_) { /* 发出后先回查权威记录，不能重发。 */ }
            let confirmed = false;
            for (const delay of [0, 1000, 3000]) {
                if (delay) await $.wait(delay);
                try { if ((await this.querySign(date)).signed) { confirmed = true; break; } } catch (_) {}
            }
            saveState(file, { ...state, status: confirmed ? 'success' : 'unknown', ...(confirmed ? { confirmedAt: new Date().toISOString() } : {}) });
            if (!confirmed) throw Error('sign_result_unconfirmed');
            const point = reply?.status === 200 && reply.data?.success === true ? reply.data.point : null;
            $.log(Number.isFinite(point) ? `签到成功 获得【${point}】快乐瓶（服务端记录已确认）` : '签到成功（服务端记录已确认）');
        } finally {
            try { fs.closeSync(fd); } finally { fs.unlinkSync(lock); }
        }
    }
    async userInfo() {
        let options = {
            method: "GET",
            url: "https://member-api.icoke.cn/api/icoke-customer/icoke/mini/customer/main/points",
            headers: {
                "accept": "application/json, text/plain, */*",
                "accept-language": "zh-CN,zh;q=0.9",
                "authorization": "" + this.token,
                "content-type": "application/json",
                "sec-fetch-dest": "empty",
                "sec-fetch-mode": "cors",
                "sec-fetch-site": "cross-site",
                "xweb_xhr": "1",
                "Referer": "https://servicewechat.com/wxa5811e0426a94686/421/page-frame.html",
                "Referrer-Policy": "unsafe-url"
            },

        }
        try {
            const { status, data: res } = await axios.request(options);
            const point = res && typeof res === 'object' && !Array.isArray(res) && Object.hasOwn(res, 'point') ? res.point : null;
            const validPoint = (typeof point === 'number' && Number.isFinite(point)) ||
                (typeof point === 'string' && /^\d+(?:\.\d+)?$/u.test(point) && Number.isFinite(Number(point)));
            if (status !== 200 || !validPoint || res.success === false) {
                fail("用户信息查询回执无效", { response: { status } });
                return false;
            }
            $.log(Number.isFinite(point) ? `目前还剩【${point}】瓶 ` : "用户信息查询完成");
            return true;

        } catch (e) {
            fail("用户信息查询", e);
            return false;

        }
    }








}

!(async () => {
    await getNotice()
    $.checkEnv(ckName);
    if ($.userList.length && process.env['wx_server_url'] && process.env['wx_auth']) {
        totalAccounts = $.userList.length;
        for (let user of $.userList) {
            try { await new Task(user).run(); } catch (e) { fail("账号执行", e); }
        }
    } else {
        
        fail("账号或服务配置");
        return
    }

})()
    .catch((e) => fail('脚本执行', e))
    .finally(async () => {
        const rc = failedAccounts ? 1 : 0;
        $.log(`[QLRUN_RESULT] ${rc ? 'FAILURE' : 'SUCCESS'} retryable=0 failures=${failedAccounts} accounts=${totalAccounts} already=${alreadyAccounts} writeAttempted=${totalWrites} mode=${READ_ONLY ? 'read_only' : 'normal'}`);
        process.exitCode = rc;
        await $.sendMsg();
    });

async function getNotice() {
    try {
        let options = {
            url: `https://ghproxy.net/https://raw.githubusercontent.com/smallfawn/Note/refs/heads/main/Notice.json`,
            headers: {
                "User-Agent": defaultUserAgent,
            },
            timeout: 3000
        }
        let {
            data: res
        } = await axios.request(options);
        $.log(res)
        return res
    } catch (e) { }

}
