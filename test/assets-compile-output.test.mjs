import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const index=path.join(root,'catalog/assets-v1/index.json');
const digest=()=>createHash('sha256').update(fs.readFileSync(index)).digest('hex');
// 整库编译实测：空载约 5.6s（4609 个定义 + verify），--test-concurrency=2 满载并发下曾跑到 60s 级（用例 #215
// 历时 64.4s 后 status=null，但旧日志未保留 error/signal，无法确定历史终止原因）。超时只是防挂死的护栏：
// 被它杀掉必须报「超时」，不能混成「编译失败」。
const COMPILE_TIMEOUT_MS=180000;
const TAIL_BYTES=2000;
// 子进程输出写进文件描述符，而不是 spawnSync 的管道：
//  1) 管道有 maxBuffer 上限（默认 1MB），超出时子进程被 ENOBUFS 杀掉并返回 status=null、stdout=null，
//     与「编译真的失败」无法区分；本用例输出现测仅 764B，但把上限彻底去掉才不至于将来被误判；
//  2) Windows 上管道的 stdout 写入是异步的，CLI 结尾的 process.exit() 可能截断尚未落盘的 JSON；
//  3) 受限沙箱下管道 stdio 会直接 EPERM。
function run(args){
 const capture=fs.mkdtempSync(path.join(os.tmpdir(),'bk-assets-capture-'));
 const outFile=path.join(capture,'stdout.json'),errFile=path.join(capture,'stderr.txt');
 const outFd=fs.openSync(outFile,'w'),errFd=fs.openSync(errFile,'w');
 const t0=Date.now();let r;
 try{
  r=spawnSync(process.execPath,['cli/brickkit.mjs','assets','compile',...args],{cwd:root,timeout:COMPILE_TIMEOUT_MS,stdio:['ignore',outFd,errFd]});
 }finally{fs.closeSync(outFd);fs.closeSync(errFd);}
 const elapsedMs=Date.now()-t0;
 const stdout=fs.readFileSync(outFile,'utf8'),stderr=fs.readFileSync(errFile,'utf8');
 fs.rmSync(capture,{recursive:true,force:true});
 return {status:r.status,signal:r.signal,error:r.error,elapsedMs,stdout,stderr};
}
const tail=s=>(s.length<=TAIL_BYTES?s:s.slice(-TAIL_BYTES));
// 把 spawnSync 的三个失败面（error.code / signal / status）翻成结论，避免再出现「null !== 0」这种无从下手的报错
const why=r=>[
 r.error
  ?r.error.code==='ETIMEDOUT'?`超时：子进程在 ${COMPILE_TIMEOUT_MS}ms 内未结束，被 spawnSync 杀掉（不是编译失败）`
   :r.error.code==='ENOBUFS'?`输出溢出：子进程输出超过管道 maxBuffer，被 ENOBUFS 杀掉（不是编译失败）`
   :`启动失败：${r.error.code||r.error.name} ${r.error.message}`
  :r.signal?`被信号 ${r.signal} 终止（没跑完，不是正常退出）`
  :`编译失败：子进程正常退出但退出码为 ${r.status}`,
 `status=${r.status} signal=${r.signal} errorCode=${(r.error&&r.error.code)||'null'} elapsedMs=${r.elapsedMs}`,
 `stdout(${Buffer.byteLength(r.stdout,'utf8')}B)=${JSON.stringify(tail(r.stdout))}`,
 `stderr(${Buffer.byteLength(r.stderr,'utf8')}B)=${JSON.stringify(tail(r.stderr))}`,
].join('\n');
test('assets compile -o writes only the requested directory',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bk-assets-output-')),before=digest();
 try {
  const out=path.join(dir,'store');const r=run(['-o',out]);
  assert.equal(r.status,0,why(r));
  assert.ok(fs.existsSync(path.join(out,'index.json')),'输出目录缺少 index.json\n'+why(r));
  const report=JSON.parse(r.stdout||'null');
  assert.ok(report,'compile 没有输出可解析的 JSON\n'+why(r));
  assert.equal(report.verify.problemCount,0,'verify 报告了问题：'+JSON.stringify(report.verify.problems)+'\n'+why(r));
  assert.equal(digest(),before,'default store must remain byte-identical');
 } finally {
  assert.equal(path.dirname(dir),os.tmpdir());
  assert.ok(path.basename(dir).startsWith('bk-assets-output-'));
  // 被超时杀掉时 Windows 可能还短暂持有句柄，EBUSY 重试几次，别让清理覆盖掉真正的失败原因
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
 }
});
test('assets compile rejects unknown and incomplete output options before writing',()=>{
 const before=digest();
 for(const args of [['--output','somewhere'],['-o'],['--out'],['--out','a','-o','b']]){
  const r=run(args);assert.equal(r.status,2,JSON.stringify(args)+'\n'+why(r));
  assert.equal(digest(),before);
 }
});
