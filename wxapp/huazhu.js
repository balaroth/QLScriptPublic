/*
华住会 - 签到/查询
cron: 35 8 * * *

变量名：huazhu
变量值：
  1. wx_server 中保存的 openid，多账号用 & 或换行分隔
  2. openid#sId，可直接复用 sId/crossAuth
  3. JSON：{"openid":"...","sId":"...","remark":"..."}

依赖变量：wx_server_url、wx_auth
只读：HUAZHU_READ_ONLY=1 或 QL_READ_ONLY=1，零签到及本地state/lock写。
签到GET有副作用：耐久attempting、写后权威确认；未知不由qlall整段重放。
*/

const { Env } = require("../tools/env.js");
const $ = new Env("华住会");
const axios = require("axios");
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {request:directRequest}=require('undici');
const READ_ONLY=process.env.HUAZHU_READ_ONLY==='1'||process.env.QL_READ_ONLY==='1';
const STATE=path.join(__dirname,'.huazhu_write_state.json'),LOCK=path.join(__dirname,'.huazhu_write.lock');
const today=()=>new Date(Date.now()+28800000).toISOString().slice(0,10);
function readState(){try{const d=JSON.parse(fs.readFileSync(STATE,'utf8'));if(!d||typeof d!=='object'||Array.isArray(d))throw Error('invalid_state');return d}catch(e){if(e.code==='ENOENT')return{};throw e}}
function persist(d){
 if(READ_ONLY)throw Error('readonly_persistence_blocked');
 const b=Buffer.from(JSON.stringify(d)),tmp=STATE+'.tmp.'+process.pid+'.'+crypto.randomBytes(6).toString('hex');let fd;
 try{fd=fs.openSync(tmp,'wx',0o600);let o=0;while(o<b.length){const n=fs.writeSync(fd,b,o,b.length-o);if(!Number.isInteger(n)||n<=0||n>b.length-o)throw Error('state_short_write');o+=n}fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,STATE);const dir=fs.openSync(__dirname,'r');try{fs.fsyncSync(dir)}finally{fs.closeSync(dir)}if(!fs.readFileSync(STATE).equals(b))throw Error('state_readback_failed')}
 finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp)}
}
function validEntry(e){if(e&&(!Number.isInteger(e.attempts)||e.attempts<0||e.attempts>2||!['attempting','unknown','success','failed'].includes(e.status)))throw Error('invalid_state_entry')}

const ckName = "huazhu";
const MINI_APP_ID = "wx286efc12868f2559";
const PACKAGE_VERSION = "580";
const WX_SERVER_URL = (process.env.wx_server_url || "http://192.168.31.196:8787").replace(/\/$/, "");
const WX_AUTH = process.env.wx_auth || "";
const LOGIN_BASE = "https://hweb-minilogin.huazhu.com/api";
const PERSONAL_BASE = "https://hweb-personalcenter.huazhu.com";
const SIGN_BASE = "https://appgw.huazhu.com";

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

function mask(value = "") {
  value = String(value || "");
  if (!value) return "";
  if (value.length <= 12) return `${value.slice(0, 3)}***`;
  return `${value.slice(0, 6)}***${value.slice(-6)}`;
}

function parseAccount(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return {};

  if (text.startsWith("{")) {
    const data = JSON.parse(text);
    return {
      openid: data.openid || data.openId || "",
      sId: data.sId || data.sid || data.crossAuth || data.token || "",
      remark: data.remark || data.name || "",
    };
  }

  const [openid, sId, remark] = text.split("#").map((item) => item.trim());
  if (!sId && /^[0-9a-f]{32,}\d*$/i.test(openid) && !/^o[A-Za-z0-9_-]{20,}$/.test(openid)) {
    return { openid: "", sId: openid, remark: "" };
  }
  return { openid, sId, remark };
}

async function request(options) {
  if(options.url===SIGN_BASE+'/game/sign_in'){
    if(READ_ONLY)throw Error('readonly_sign_blocked');
    const proof=typeof options.writeKey==='string'&&readState()[options.writeKey];
    if(!proof||proof.status!=='attempting'||!Number.isInteger(proof.attempts)||proof.attempts<1||proof.attempts>2||!options.writeKey.endsWith('|'+today()))throw Error('durable_write_proof_missing');
    const url=new URL(options.url);for(const[k,v]of Object.entries(options.params||{}))url.searchParams.set(k,String(v));
    const r=await directRequest(url,{method:'GET',headers:options.headers,idempotent:false,maxRedirections:0,headersTimeout:20000,bodyTimeout:20000});const raw=await r.body.text();let data;try{data=JSON.parse(raw)}catch(_){data=null}return{status:r.statusCode,data,headers:r.headers};
  }
  const res = await axios.request({
    timeout: 25000,
    validateStatus: () => true,
    ...options,
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 MicroMessenger MiniProgramEnv/Windows",
      Accept: "application/json, text/plain, */*",
      ...(options.headers || {}),
    },
  });
  return { status: res.status, data: res.data, headers: res.headers || {} };
}

async function getWxCode(openid) {
  if (!WX_AUTH) throw new Error("未配置 wx_auth，无法从 wx_server 获取 code");
  const { status, data } = await request({
    method: "POST",
    url: `${WX_SERVER_URL}/wx/code`,
    headers: { auth: WX_AUTH, "Content-Type": "application/json" },
    data: { appid: MINI_APP_ID, openid },
  });
  const code = data?.data?.code || data?.code;
  if (status !== 200 || !code) throw new Error(`获取 code 失败 HTTP ${status}: ${short(data)}`);
  return code;
}

function wxHeaders(sId = "") {
  return {
    "Content-Type": "application/json",
    "Client-Platform": "WX-MP",
    version: "",
    sId,
    Referer: `https://servicewechat.com/${MINI_APP_ID}/${PACKAGE_VERSION}/page-frame.html`,
  };
}

function signHeaders(sId = "") {
  return {
    "Content-Type": "application/json;charset=UTF-8",
    Origin: "https://cdn.huazhu.com",
    "Client-Platform": "WX-MP",
    "User-Agent": "Mozilla/5.0 (Linux; Android 13) MicroMessenger/8.0.49 MiniProgramEnv/android",
    Referer: "https://cdn.huazhu.com/hzapp-signinfe/",
    sId,
  };
}

function ok(data) {
  return String(data?.businessCode) === "1000" || Number(data?.code) === 200;
}

class Huazhu {
  constructor(rawAccount, index) {
    this.index = index;
    this.account = parseAccount(rawAccount);
    this.sId = this.account.sId || "";
    this.memberId = "";
    this.writeAttempted=0;
    this.lastSignAuthority=null;
  }

  log(message) {
    $.log(`账号[${this.index}]${this.account.remark ? `[${this.account.remark}]` : ""} ${message}`);
  }

  async login() {
    if (this.sId) {
      this.log(`使用已有 sId: ${mask(this.sId)}`);
      return;
    }
    if (!this.account.openid) throw new Error("账号格式错误，请配置 wx_server 中的 openid 或直接配置 sId");

    const code = await getWxCode(this.account.openid);
    const { status, data } = await request({
      method: "POST",
      url: `${LOGIN_BASE}/applet/authCheck?code=${encodeURIComponent(code)}`,
      headers: wxHeaders(""),
      data: {},
    });
    if (status !== 200 || !ok(data) || !data?.Result) throw new Error(`登录失败 HTTP ${status}: ${short(data)}`);

    this.sId = data?.Extend?.crossAuth || data?.Data || "";
    this.memberId = data?.Extend?.memberId || "";
    if (!this.sId) throw new Error(`登录响应缺少 sId: ${short(data)}`);
    this.log(`登录成功 memberId=${this.memberId || "-"} sId=${mask(this.sId)}`);
  }

  async queryMember() {
    const { status, data } = await request({
      method: "POST",
      url: `${PERSONAL_BASE}/personalCenter/rightAndInterest/getBriefInfo`,
      headers: wxHeaders(this.sId),
      data: {},
    });
    if (status !== 200 || !ok(data)) throw new Error(`会员查询失败 HTTP ${status}: ${short(data)}`);

    const basic = data?.content?.basicInfo || {};
    const level = data?.content?.standardLevelInfo || {};
    if(!basic.memberId||!Number.isFinite(basic.point))throw Error('member_authority_invalid');
    if(this.memberId&&String(this.memberId)!==String(basic.memberId))throw Error('member_identity_mismatch');
    this.memberId=String(basic.memberId);
    this.log(`会员积分: ${basic.point}，等级: ${basic.memberLevelText||level.levelText||'-'}`);
    return data;
  }

  async querySignHeader() {
    const { status, data } = await request({
      method: "GET",
      url: `${SIGN_BASE}/game/sign_header`,
      headers: signHeaders(this.sId),
    });
    if (status !== 200 || data?.businessCode!=='1000') throw new Error(`签到查询失败 HTTP ${status}: ${short(data)}`);

    const info = data?.content;
    if(!info||typeof info.signToday!=='boolean'||!Number.isFinite(info.memberPoint)||!Array.isArray(info.signValueList))throw Error('sign_authority_invalid');
    const rows=info.signValueList.filter(x=>x?.today===true);
    const date=today();if(rows.length!==1||(typeof rows[0].date!=='string'||!/^\d{1,2}\.\d{1,2}$/.test(rows[0].date)||rows[0].date.split('.').map(Number).join('.')!==date.slice(5).split('-').map(Number).join('.'))||typeof rows[0].signToday!=='boolean'||rows[0].signToday!==info.signToday)throw Error('sign_authority_ambiguous');
    this.lastSignAuthority={date,signed:info.signToday,points:info.memberPoint};
    this.log(
      `签到信息: 今日${info.signToday ? "已签" : "未签"}，签到积分: ${info.point ?? "-"}，会员积分: ${
        info.memberPoint ?? "-"
      }，年签到: ${info.yearSignInCount ?? "-"}，下个奖励: ${info.nextAwardName || "-"}`
    );
    return info;
  }

  async sign() {
    let before=await this.querySignHeader();
    if(READ_ONLY)return{already:Number(before.signToday),writeAttempted:0,points:before.memberPoint};
    fs.mkdirSync(LOCK,{mode:0o700});
    try{
      if(READ_ONLY===false&&(!this.memberId||!/^[A-Za-z0-9_-]{1,128}$/.test(String(this.memberId))))throw Error('state_identity_invalid');
      before=await this.querySignHeader();const date=today(),key=crypto.createHash('sha256').update(String(this.memberId)).digest('hex')+'|'+date;
      if(this.lastSignAuthority.date!==date)throw Error('date_changed_before_write');
      const state=readState(),old=state[key];if(Object.prototype.hasOwnProperty.call(state,key)&&(!old||typeof old!=='object'||Array.isArray(old)))throw Error('invalid_state_entry');validEntry(old);
      if(before.signToday){if(old){state[key]={...old,status:'success',authorityConfirmed:true,confirmedAt:Date.now()};persist(state)}this.log('今日已签（权威记录）');return{already:1,writeAttempted:0,points:before.memberPoint}}
      if(this.writeAttempted)throw Error('same_process_write_no_replay');
      if(old){
        if(old.attempts>=2||!['unknown','attempting'].includes(old.status)||!Number.isFinite(old.at)||Date.now()-old.at<1800000)throw Error('write_limit_or_cooldown');
        await new Promise(resolve=>setTimeout(resolve,1000));const second=await this.querySignHeader();if(today()!==date)throw Error('date_changed_before_recovery');
        if(second.signToday){state[key]={...old,status:'success',authorityConfirmed:true};persist(state);return{already:1,writeAttempted:0,points:second.memberPoint}}
      }
      if(today()!==date)throw Error('date_changed_before_write');
      const attempts=(old?.attempts||0)+1;state[key]={status:'attempting',attempts,at:Date.now()};persist(state);
      if(today()!==date)throw Error('date_changed_after_persist');this.writeAttempted=1;
      let response=null;try{response=await request({method:'GET',url:SIGN_BASE+'/game/sign_in',params:{date:Math.floor(Date.now()/1000)},headers:signHeaders(this.sId),writeKey:key})}catch(_){/* unknown: never repeat GET */}
      let confirmed=null,negativeConfirmed=false;for(let i=0;i<2;i++){try{const a=await this.querySignHeader();if(today()===date){if(a.signToday){confirmed=a;break}negativeConfirmed=true}}catch(_){/* keep unknown */}}
      const restricted=response?.status===429&&response.data?.code===429&&negativeConfirmed;
      state[key]={status:confirmed?'success':restricted?'failed':'unknown',attempts,at:Date.now(),authorityConfirmed:!!confirmed,responseHttp:response?.status??null,responseBusinessCode:response?.data?.businessCode??null};persist(state);
      if(!confirmed)throw Error(restricted?'server_restricted_429_no_replay':'sign_unconfirmed_no_replay');
      this.log('签到成功（权威回读）');return{already:0,writeAttempted:1,beforePoints:before.memberPoint,points:confirmed.memberPoint};
    }finally{fs.rmdirSync(LOCK)}
  }

  async run() {
    try {
      this.log("开始执行");
      await this.login();
      await this.queryMember();
      const result=await this.sign();
      await this.queryMember();return{ok:true,...result};
    } catch (e) {
      this.log(`执行失败: ${String(e.message||e).replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g,'<redacted>')}`);
      return{ok:false,writeAttempted:this.writeAttempted};
    }
  }
}

async function main() {
  $.checkEnv(ckName);
  const accounts = $.userList && $.userList.length ? $.userList : splitAccounts(process.env[ckName]);
  if (!accounts.length) {
    $.log(`未找到变量 ${ckName}`);
    console.log('[QLRUN_RESULT] FAILURE {"script":"huazhu.js","reason":"empty_accounts","retryable":0}');process.exitCode=1;return;
  }
  let success=0,writes=0,already=0;
  for (let i = 0; i < accounts.length; i++) {
    const r=await new Huazhu(accounts[i], i + 1).run();if(r.ok)success++;writes+=r.writeAttempted||0;already+=r.already||0;
    if (i < accounts.length - 1) await $.wait(1500, 3000);
  }
  const valid=accounts.length>0&&success===accounts.length;
  try{await $.sendMsg()}catch(_){/* notification does not change result */}
  console.log('[QLRUN_RESULT] '+(valid?'SUCCESS ':'FAILURE ')+JSON.stringify({script:'huazhu.js',accounts:accounts.length,failed:accounts.length-success,already,writeAttempted:writes,retryable:0,mode:READ_ONLY?'read_only':'normal'}));process.exitCode=valid?0:1;
}

if(require.main===module)main().catch(e=>{console.error(e.message);console.log('[QLRUN_RESULT] FAILURE {"script":"huazhu.js","retryable":0}');process.exitCode=1});
module.exports={Huazhu,main,request,signHeaders,wxHeaders,today,readState,persist,STATE,LOCK};
