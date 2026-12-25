"use strict";
// Versioned, credential-free scheduling contract. Legacy result lines keep the
// existing executor fallback; opted-in scripts never transfer request retries
// to a whole-script replay after a sign request may have been sent.
const STAGES = new Set(['preflight','member_query','login','sign_status','sign','reconcile','complete']);
const KINDS = new Set(['none','network','authentication','protocol','business','configuration','storage','security','unknown']);
const WRITES = new Set(['not_sent','sent_unknown','confirmed']);
const OWNERS = new Set(['none','request','script','scheduler']);
const ACTIONS = new Set(['none','retry_read','refresh_auth','authority_read','diagnose','retry_execution']);
function createContext() {
    return { stage:'preflight', error_kind:'none', write_status:'not_sent', retry_owner:'none', next_action:'none', network_attempts:0 };
}
function beginRequest(ctx, stage, write = false) {
    ctx.stage = ctx.write_status === "sent_unknown" && ["sign_status","member_query"].includes(stage) ? "reconcile" : stage;
    ctx.error_kind = 'none'; ctx.retry_owner = 'none'; ctx.next_action = 'none';
    ctx.network_attempts = 0;
    if (write) ctx.write_status = 'sent_unknown';
}
function transportKind(error) {
    if (/CERT|TLS|SSL/.test(error?.code || '')) return 'security';
    if (/^(ECONNABORTED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)$/.test(error?.code || '')) return 'network';
    return 'protocol';
}
function classify(ctx, error, kind = 'protocol', owner = 'none', action = 'diagnose') {
    ctx.error_kind = kind; ctx.retry_owner = owner; ctx.next_action = action;
    if (ctx.write_status === 'sent_unknown') { ctx.retry_owner = 'script'; ctx.next_action = 'authority_read'; }
    return error;
}
function fail(ctx, error) {
    if (ctx.error_kind === 'none') classify(ctx, error, ctx.write_status==='sent_unknown'?'unknown':'protocol');
    if (ctx.write_status === 'sent_unknown') { ctx.retry_owner = 'script'; ctx.next_action = 'authority_read'; }
    return { ...ctx };
}
function format(status, contexts = [], fields = {}) {
    const xs = contexts.length ? contexts : [createContext()];
    const failures = xs.filter(x => x.error_kind !== 'none');
    const write = xs.some(x => x.write_status === 'sent_unknown') ? 'sent_unknown' : xs.some(x => x.write_status === 'confirmed') ? 'confirmed' : 'not_sent';
    const selected = failures.find(x => x.write_status === 'sent_unknown') || failures[0] || xs[0];
    const ctx = status === 'SUCCESS' ? { ...selected, stage:'complete', error_kind:'none', retry_owner:'none', next_action:'none' } : { ...selected };
    ctx.write_status = write;
    if (status==='FAILURE' && ctx.retry_owner==='scheduler' && !failures.every(x=>x.error_kind==='network' && x.retry_owner==='scheduler' && x.next_action==='retry_execution')) { ctx.retry_owner='none'; ctx.next_action='diagnose'; }
    if (status === 'FAILURE' && write === 'sent_unknown') { ctx.retry_owner='script'; ctx.next_action='authority_read'; }
    const extra = Object.entries(fields).filter(([k,v]) => /^[a-z_]+$/.test(k) && /^[A-Za-z0-9_./-]+$/.test(String(v)) && !['schema','retryable',...Object.keys(ctx)].includes(k)).map(([k,v]) => `${k}=${v}`);
    return `[QLRUN_RESULT] ${status} schema=1 stage=${ctx.stage} error_kind=${ctx.error_kind} write_status=${ctx.write_status} retry_owner=${ctx.retry_owner} next_action=${ctx.next_action} network_attempts=${Math.max(...xs.map(x=>x.network_attempts||0))} retryable=0 ${extra.join(' ')}`.trim();
}
function parse(text) {
    const lines = String(text || '').split(/\r?\n/).filter(l=>/^\[QLRUN_RESULT\]\s+(?:SUCCESS|FAILURE)(?:\s|$)/.test(l));
    if (!lines.some(l=>/(?:^|\s)schema=/.test(l))) return { versioned:false };
    if (lines.length !== 1) return { versioned:true, valid:false, reason:'result_count' };
    const parts=lines[0].split(/\s+/), result={status:parts[1]};
    for(const part of parts.slice(2)) { const m=/^([a-z_]+)=([^\s=]+)$/.exec(part); if(!m || !['schema','stage','error_kind','write_status','retry_owner','next_action','network_attempts','retryable','core','accounts','failed','mode','reason'].includes(m[1]) || Object.prototype.hasOwnProperty.call(result,m[1]))return{versioned:true,valid:false,reason:'fields'};result[m[1]]=m[2]; }
    const valid=result.schema==='1' && STAGES.has(result.stage) && KINDS.has(result.error_kind) && WRITES.has(result.write_status) && OWNERS.has(result.retry_owner) && ACTIONS.has(result.next_action) && /^\d+$/.test(result.network_attempts||'') && Number(result.network_attempts)<=1000 && (result.status==='SUCCESS' ? result.error_kind==='none' && result.write_status!=='sent_unknown' && result.retry_owner==='none' && result.next_action==='none' : result.error_kind!=='none');
    return {versioned:true,valid,...result};
}
function decision(text, exitCode = 0) {
    const c=parse(text);
    if(!c.versioned)return { versioned:false };
    if(!c.valid)return {versioned:true,verdict:'fail',retry:false,reason:'invalid_contract'};
    const verdict=c.status==='SUCCESS' && exitCode===0 ? 'ok' : 'fail';
    const retry=verdict==='fail' && c.status==='FAILURE' && c.error_kind==='network' && c.write_status==='not_sent' && c.retry_owner==='scheduler' && c.next_action==='retry_execution';
    return {versioned:true,verdict,retry,contract:c};
}
module.exports={createContext,beginRequest,transportKind,classify,fail,format,parse,decision};
if(require.main===module) {
    const fs=require('fs');
    try { const d=decision(fs.readFileSync(process.argv[2],'utf8'),Number(process.argv[3]||0)); process.stdout.write(!d.versioned?'legacy':d.retry?'retry':'stop'); }
    catch (_) { process.stdout.write('stop'); process.exitCode=1; }
}
