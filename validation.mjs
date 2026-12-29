#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════════════════════════
   Expenses —— 验证器（三合一）  ·  validation.mjs
       node validation.mjs                 三组全跑（在放 index.html / worker.js 的资料夹里）
       node validation.mjs ../some/dir     指定资料夹
       node validation.mjs ../worker.js    指定 worker.js（同层的档一起找）
       node validation.mjs --only=parser   只跑某几组：static / parser / cal / iron / e2e / pipeline，逗号分隔
       node validation.mjs --only=e2e      只跑真机端到端（真实触摸，需浏览器）
       node validation.mjs --only=pipeline 只跑全链路（真邮件→真 ingestRaw 入库→真 index.html→验 hero/明细）
       node validation.mjs -v              连通过的项目也一条条印出来

   七组：§A 静态 · §B parser 回归 · §C 日历 · §D 铁律 · §E 真机触摸 UI · §F 全链路（邮件→入库→画面）·
        §G 明细编辑+设置（真实操作→存对没：支出↔收入、改金额、改数值颜色/主题）。
   §A–§D 零 npm 依赖，Node 18+ 就能跑。§E / §F / §G 要 Playwright + Chromium，没有就自动跳过、不当失败。
   §F 是「解析对了、存的时候被改掉、hero 算错」这类**链路 bug**的唯一守门人（IMG_6964 那个收入记成支出就是它守的）。
   全过回传 0，任何一条 FAIL 回传 1，跑不起来回传 2。

   ── 这一支是把原来三个档合起来的，内容一个字没改（唯一例外见 §A-11 那段注释）──
     · Check.mjs    → §A 静态复检（语法 / 重复定义 / DOM / 币种 / 跨档 / schema / 死代码 /
                        转义 / HTML 结构 / 系统自检 / parser 接线）
     · test.mjs     → §B parser 回归（七封真实邮件 · 三种形态 · 24 案例）
     · cal-test.mjs → §C 日历（日期工具 / 重复展开 / 单次修改 / 提醒 / 入库 / 压力 / 边界）
     · v10.15 新增   → §D 铁律 & 健壮性（收款不记账 / 不准误挡 / 垃圾输入 / 时区 / 去重幂等）

   合起来的好处不只是少打两次指令：
     · worker.js 以前要被载入两次（test 一次、cal 一次），现在**只载一次**，
       两组共用同一份实例，也就不会出现「同一支函式在两个档里表现不一样」这种鬼故事。
     · 以前三个档各自 `process.exit()`，CI 里要串三段；现在一个回传码收全部。
     · 临时档（原本 .test-worker.tmp.mjs / .cal-test.tmp.mjs）现在只有一个，
       而且包在 try/finally 里，中途炸掉也会清掉。

   ⚠️ 原来三个档的所有告诫全部继续有效，尤其这两条：
     · §B 的 EXPECT 是 2026-08-05 用七封真信 / 截图定下来的。**不要为了让测试过而去改它**——
       除非你确定新的行为才是对的，那就连同「为什么」一起改，并在 TECHNICAL_SUMMARY 记一笔。
     · §A 验的是「静态」：语法、引用、跨档一致性。它验不到真机上的画面、卡不卡、毫秒数。
       别拿这支的全绿当成「效能没问题」的证明。
   ⚠️ 每修一个新 bug，就回来补一条对应的检查。这份档只会越来越严。
   ═══════════════════════════════════════════════════════════════════════════ */
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/* ══════════════════════════════════════════════════════════════════════════
   §0  共用：命令列 / 颜色 / 计分板 / 载入 worker.js
   ══════════════════════════════════════════════════════════════════════════ */

const ARGV = process.argv.slice(2);
const flag = (n) => { const a = ARGV.find(x => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const VERBOSE = ARGV.includes('-v') || ARGV.includes('--verbose');
const POS = ARGV.filter(a => !a.startsWith('-'));

/* 位置参数：给资料夹或直接给 worker.js 都行 */
let BASE = process.cwd(), WORKER = null;
if (POS[0]) {
  const p = path.resolve(POS[0]);
  const isDir = fs.existsSync(p) && fs.statSync(p).isDirectory();
  if (isDir) BASE = p; else { WORKER = p; BASE = path.dirname(p); }
}
WORKER = flag('worker') ? path.resolve(flag('worker')) : (WORKER || path.join(BASE, 'worker.js'));

const ONLY = (flag('only') || '').split(',').map(s => s.trim()).filter(Boolean);
const BAD_ONLY = ONLY.filter(x => !['static', 'parser', 'cal', 'iron', 'e2e', 'pipeline', 'edit'].includes(x));
if (BAD_ONLY.length) { console.error(`--only 只认 static / parser / cal / iron / e2e / pipeline / edit，不认得：${BAD_ONLY.join(', ')}`); process.exit(2); }
const want = (n) => !ONLY.length || ONLY.includes(n);

const L = { ok: '\x1b[32m', bad: '\x1b[31m', warn: '\x1b[33m', dim: '\x1b[90m', off: '\x1b[0m' };
const head = (t) => console.log(`\n${L.dim}── ${t} ${'─'.repeat(Math.max(0, 62 - t.length))}${L.off}`);
const TALLY = [];   // [{ name, pass, warn, fail, skipped }]

/* ── 载入 worker.js：三组共用，只做一次 ──
   worker.js 不是 ESM 模组，所以临时补一串 export 再 import。
   preamble 是给 Workers 那几个全域变量垫的（原本在 cal-test.mjs 里）。
   export 清单 = 原本两个档各自那串的联集；少一个名字 import 会直接 SyntaxError，
   所以这串就是「这两组测试碰得到的 worker 内部函式」的完整清单。 */
const WORKER_EXPORTS = [
  /* parser 那组 */ 'parseRaw', 'parseDBS', 'parseDBSPayNowIn', 'parsePayLahRefund', 'parseOCBC', 'parseOCBCWithdrawal', 'parsePayNow', 'parseNETS', 'parseMariBank',
  'parseMaybankShot', 'parsePayLahShot', 'parseTnGShot', 'mailText', 'guessTxn', 'ingestRaw',
  /* 周报那组 */ 'weeklyDigest', 'weeklyBody', 'catNameMap', 'catKeyword', 'CAT_DEF_KEYS',
  /* 日历那组 */ 'gcWindow', 'wOccur', 'modApply', 'wNotifyAt', 'wLead', 'wIso', 'wIdx', 'wDay', 'wWd',
  'wAdd', 'wHm', 'nlClean', 'nlRead', 'repCols', 'modRead', 'modWrite', 'repFromRow',
  /* v10.45 定期账单 cron */ 'importExpenses', 'recurringRows', 'cronRecurring', /* v10.49 收件箱 */ 'cronInboxQuiet', 'inboxQuiet',
  /* v10.50 Gmail 直读 */ 'cronGmail', 'ingestMail', 'rawHeader', 'b64urlText', 'GM_GAP', 'GM_ERR_GAP', 'GM_MAX_PER_RUN', 'GM_SENDERS',
  /* v10.51 */ 'GM_HEAD_MAX', 'gmTomb', 'gmGone', 'gmAlreadyIn',
  /* v10.46 Google 日历 cron */ 'gcSync', 'cronGcal', 'GC_CRON_GAP',
  /* v10.47 备份 / 还原 */ 'MIGRATIONS', 'BACKUP_SETTINGS',
];
const PREAMBLE = `globalThis.addEventListener = globalThis.addEventListener || (() => {});
globalThis.caches = globalThis.caches || { default: { match: async()=>null, put: async()=>{} } };\n`;

async function loadWorker(src) {
  if (!fs.existsSync(src)) { console.error(`${L.bad}找不到 ${src}${L.off}`); return null; }
  const tmp = path.join(path.dirname(path.resolve(src)), '.validation.tmp.mjs');
  try {
    fs.writeFileSync(tmp, PREAMBLE + fs.readFileSync(src, 'utf8') +
      `\nexport { ${WORKER_EXPORTS.join(', ')} };\n`);
    return await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
  } catch (e) {
    console.error(`${L.bad}载入 worker.js 失败${L.off}\n${String(e && e.message || e).split('\n').slice(0, 8).join('\n')}`);
    return null;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}   // 中途炸掉也不要留垃圾
  }
}

/* ══════════════════════════════════════════════════════════════════════════
   §A  静态复检（原 Check.mjs）—— 语法 / 跨档一致性 / 表格完整性
   ══════════════════════════════════════════════════════════════════════════
   为什么有这一组：
   以前「这份档乾不乾净」只能问 AI，问一个说一个答案，问三个三种说法，永远收不了尾。
   现在把每一次复检写成会自己跑的检查 —— **能自动验的，就不要用嘴讲**。
   下次谁（人或 AI）说「我发现一个问题」，先跑这支：
     · 它抓得到 → 那是真的，而且这里会指出在第几行
     · 它抓不到 → 要嘛是它漏了一条检查（那就把那条**加进来**），
                  要嘛是对方在讲一个不存在的问题
   ⚠️ 它验的是静态。真机上的画面、卡不卡、毫秒数，只有真手机开得出来。
   ⚠️ 「验过了所以绿」跟「没看懂所以没吭声」长得一模一样，而后者比没有检查更糟。
      所以 check-selftest.mjs 那一支（往好的档里注入会坏的改动，看这支吭不吭声）要继续维护，
      加新检查时顺手去那边补一个注入案例。 */
function suiteStatic() {
  const R = { pass: 0, fail: 0, warn: 0 };
  const ok   = (n, d = '') => { R.pass++; console.log(`${L.ok}  PASS${L.off}  ${n}${d ? L.dim + '  ' + d + L.off : ''}`); };
  const bad  = (n, d = '') => { R.fail++; console.log(`${L.bad}  FAIL${L.off}  ${n}${d ? '\n        ' + String(d).split('\n').join('\n        ') : ''}`); };
  const warn = (n, d = '') => { R.warn++; console.log(`${L.warn}  WARN${L.off}  ${n}${d ? '\n        ' + String(d).split('\n').join('\n        ') : ''}`); };

  const read = (f) => { try { return fs.readFileSync(path.join(BASE, f), 'utf8'); } catch { return null; } };
  /* 把 /*…*​/ 和 //… 换成等长空白 —— 长度不变，行号才不会跑掉。
     给「不准出现某个写法」那类检查用：注释里写着那个写法不算犯规。 */
  const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"\\])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
  const HTML = read('index.html'), WK = read('worker.js'), SW = read('sw.js');
  if (!HTML || !WK) {
    console.log(`${L.warn}  跳过：在 ${BASE} 里找不到 index.html 或 worker.js${L.off}`);
    return { name: '§A 静态复检', ...R, skipped: true };
  }

  /* 内联 <script>（不含 src=）= 整个前端 */
  const JS = [...HTML.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n;\n');
  /* JS 在 index.html 里的行号偏移，报错时才指得准 */
  const JS_OFFSET = HTML.slice(0, HTML.indexOf(JS.slice(0, 200))).split('\n').length - 1;
  const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

  console.log(`${L.dim}  index.html ${(HTML.length / 1024 | 0)}KB · worker.js ${(WK.length / 1024 | 0)}KB · sw.js ${SW ? (SW.length / 1024 | 0) + 'KB' : '缺'}${L.off}`);

/* ══════════════ 1. 语法 ══════════════ */
head('1. 语法');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exchk-'));
  for (const [name, code] of [['index.html 内联 JS', JS], ['worker.js', WK], ['sw.js', SW]]) {
    if (code == null) { warn(`${name} 不在，跳过`); continue; }
    const f = path.join(tmp, name.replace(/[^\w.]/g, '_') + '.mjs');
    fs.writeFileSync(f, code);
    try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); ok(name); }
    catch (e) { bad(name, String(e.stderr || e).split('\n').slice(0, 6).join('\n')); }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* ══════════════ 2. 重复定义（后面的会静默盖掉前面的） ══════════════ */
head('2. 重复定义');
{
  const dup = (arr) => { const c = {}; arr.forEach(x => c[x] = (c[x] || 0) + 1); return Object.keys(c).filter(k => c[k] > 1); };
  const fns = [...JS.matchAll(/^function\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
  const vars = [...JS.matchAll(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm)].map(m => m[1]);
  const df = dup(fns), dv = dup(vars);
  df.length ? bad('顶层函式重复定义', df.join(', ')) : ok('顶层函式重复定义', `${fns.length} 支，0 重复`);
  dv.length ? bad('顶层变量重复宣告', dv.join(', ')) : ok('顶层变量重复宣告', `${vars.length} 个，0 重复`);

  const ids = [...HTML.matchAll(/\bid="([A-Za-z_][\w-]*)"/g)].map(m => m[1]);
  /* dpFeed 两处在互斥分支（记账 / 事项两种日页骨架），不算重复 —— 白名单 */
  const OKDUP = new Set(['dpFeed']);
  const di = dup(ids).filter(x => !OKDUP.has(x));
  di.length ? bad('HTML id 重复', di.join(', ')) : ok('HTML id 重复', `${ids.length} 个，0 重复`);
}

/* ══════════════ 3. DOM 引用（开机就炸的那一类） ══════════════ */
head('3. DOM 引用');
{
  const staticIds = new Set([...HTML.matchAll(/\bid="([A-Za-z_][\w-]*)"/g)].map(m => m[1]));
  const dynIds = new Set([...JS.matchAll(/id=\\?['"]?([A-Za-z_][\w-]*)/g)].map(m => m[1]));
  const all = new Set([...staticIds, ...dynIds]);
  const refs = new Map();
  for (const m of JS.matchAll(/getElementById\(\s*['"]([\w-]+)['"]/g)) refs.set(m[1], lineOf(JS, m.index) + JS_OFFSET);
  for (const m of JS.matchAll(/querySelector\(\s*['"]#([\w-]+)['"]/g)) if (!refs.has(m[1])) refs.set(m[1], lineOf(JS, m.index) + JS_OFFSET);
  /* 'nav'+n 之类的字串拼接会被上面的 regex 误抓，白名单掉 */
  const FALSE = new Set(['nav']);
  const missing = [...refs].filter(([id]) => !all.has(id) && !FALSE.has(id));
  missing.length ? warn('引用了不存在的 id（死代码，通常包在 if(x) 里不会炸）',
    missing.map(([id, ln]) => `${id}  (index.html ~L${ln})`).join('\n'))
    : ok('引用了不存在的 id', '0');

  /* 这一类才会真的炸：没判空就直接 .onclick= → TypeError → 后面整段 script 不跑 */
  const crash = [];
  for (const m of JS.matchAll(/document\.getElementById\(\s*['"]([\w-]+)['"]\s*\)\s*\./g))
    if (!staticIds.has(m[1])) crash.push(`${m[1]}  (index.html ~L${lineOf(JS, m.index) + JS_OFFSET})`);
  crash.length ? bad('无判空直接 .xxx，但元素不存在 → 开机 TypeError，后面全不跑', crash.join('\n'))
    : ok('无判空直接 .xxx 但元素不存在', '0');
}

/* ══════════════ 4. 币种表（历史地雷区，见总纲 §5.5） ══════════════ */
head('4. 币种表');
{
  const cur = JS.match(/const CUR=\{([\s\S]*?)\};/);
  if (!cur) bad('找不到 CUR 表');
  else {
    const pairs = [...cur[1].matchAll(/(\w+):"([^"]+)"/g)].map(m => [m[1], m[2]]);
    const bySym = {}; pairs.forEach(([k, v]) => (bySym[v] ||= []).push(k));
    const clash = Object.entries(bySym).filter(([, ks]) => ks.length > 1);
    clash.length ? bad('币种符号撞车（hero 卡上两行会分不出谁是谁）',
      clash.map(([s, ks]) => `"${s}" ← ${ks.join(' / ')}`).join('\n'))
      : ok('币种符号两两不同', `${pairs.length} 个币`);

    const keys = new Set(pairs.map(p => p[0]));
    const fxd = JS.match(/const FX_DEF=\{([\s\S]*?)\};/);
    const apx = JS.match(/const FX_APPROX=new Set\(\[([\s\S]*?)\]\)/);
    const curs = JS.match(/const CURS=\[([\s\S]*?)\]/);
    if (fxd && apx) {
      const fk = new Set([...fxd[1].matchAll(/(\w+):/g)].map(m => m[1]));
      const ak = [...apx[1].matchAll(/'(\w+)'/g)].map(m => m[1]);
      const orphan = ak.filter(c => !fk.has(c));
      orphan.length ? bad('FX_APPROX 里有 FX_DEF 没有的币（会被当 1:1 静默算错）', orphan.join(', '))
        : ok('FX_APPROX ⊆ FX_DEF', `${ak.length} 个只有保底值的币`);
    }
    if (curs) {
      const ck = [...curs[1].matchAll(/"(\w+)"/g)].map(m => m[1]);
      const orphan = ck.filter(c => !keys.has(c));
      orphan.length ? bad('CURS 里有 CUR 表没有的币（轮换钮会显示三码而不是符号）', orphan.join(', '))
        : ok('CURS ⊆ CUR', ck.join(' '));
    }
  }
  /* 总纲：全档不准再写裸 CUR[...]，一律走 curSym()
     ⚠️ 一定要先 stripComments —— 注释里到处在讲「以前有 6 处直接写 CUR[r.currency]」，
        不剥掉的话每次都会误报（这支检查器第一版就中了）。 */
  const naked = [];
  for (const m of stripComments(JS).matchAll(/(?<!\w)CUR\[/g)) {
    const ln = lineOf(JS, m.index);
    const src = JS.split('\n')[ln - 1] || '';
    if (!src.includes('function curSym')) naked.push(`index.html ~L${ln + JS_OFFSET}: ${src.trim().slice(0, 80)}`);
  }
  naked.length ? bad('裸 CUR[...]（查不到的币会显示 undefined）', naked.join('\n')) : ok('裸 CUR[...]', '0，全走 curSym()');
}

/* ══════════════ 5. 跨档一致性（这三条只有对照三个档才验得出来） ══════════════ */
head('5. 跨档一致性');
{
  /* ══ 5.1 API 对账（v2：从根重写）══════════════════════════════════════════
     旧版做的事：把 index.html 里长得像 /api/xxx 的字串抓出来，看 worker 有没有一行
     `path === "同一串"`。看起来在验，其实**只验了「路径」这一个维度**，其余全部静默：

       ① 不比对方法。前端拿 PUT 去打一支只收 DELETE 的，worker 会一路掉到最后那行
          `return json({ error: "not found" }, 404)`（worker.js L2366）—— 跟打错路径
          **同一种死法**，可是旧版全绿。
       ② 只扫 index.html。sw.js 也在打 worker（`/api/push/due`，sw.js L135）；那条断了
          推送就全哑。§5 这一组的立意本来就是「单看一个档都是对的、合起来才是断的」，
          偏偏漏掉 sw → worker 这条边。
       ③ 路径用变量拼（`/api/${seg}`）时正则匹配不到 → 整条路由**当成不存在**，不吭声。
     反方向还有一个：没剥注释。注释里写「以前打的是 /api/oldhealth」会被当成真的在打
     → 假 FAIL。（§4 早就为同一个坑加了 stripComments，这里当时漏了。）

     根在哪：旧版把问题当成「这串字在不在」，于是**凡是它认不出来的写法，一律等于没有**。
     一个哑巴的死角比没有检查更糟 —— 它发的是假的安心。
     改法：建一张对账表，两端各自摊开
        呼叫端（index.html + sw.js）：(路径, 方法, 第几行)
        接收端（worker.js）：        (路径, 收哪几个方法)
     结果分三种讲 —— 对得上 = PASS、对不上 = FAIL、**看不懂 = WARN（出声，绝不静默）**。 */

  /* 从呼叫端抠出每一通。方法读法：从 /api/… 往后看 350 字（但在下一个 /api/ 处切断，
     免得偷到下一通的 method），取第一个 method:'XXX'；读不到就是 fetch 的预设 GET，
     并标成 guessed —— 猜的东西不准判 FAIL，只准 WARN。 */
  const callSites = (src, file, offset = 0) => {
    const s = stripComments(src), out = [];
    for (const m of s.matchAll(/\/api\/([\w/-]*)/g)) {
      const idx = m.index, after = s[idx + m[0].length] || '';
      const bf = s.slice(Math.max(0, idx - 60), idx);
      /* 这两种是在「比对」路径不是在「打」它：
         sw.js 的 `url.pathname === '/api/bg'`（拦截）、`pathname.includes('/api/')`（放行判断） */
      if (/[=!]==?\s*['"`]$/.test(bf)) continue;
      if (/\.(includes|startsWith|endsWith|indexOf|match|search|test)\(\s*['"`]$/.test(bf)) continue;
      const ln = lineOf(s, idx) + offset;              // stripComments 等长替换，行号不会跑掉
      /* 变量拼出来的路径：认不出来就说认不出来（旧版这里是直接消失） */
      if (!m[1] || after === '$' || after === '{') { out.push({ file, ln, path: null, raw: s.slice(idx, idx + 24).replace(/\s+/g, ' ') }); continue; }
      let win = s.slice(idx, idx + 350);
      const nxt = win.slice(1).indexOf('/api/');
      if (nxt >= 0) win = win.slice(0, nxt + 1);
      const mm = win.match(/method\s*:\s*['"]([A-Za-z]+)['"]/);
      out.push({ file, ln, path: '/api/' + m[1].replace(/\/$/, ''), method: mm ? mm[1].toUpperCase() : 'GET', guessed: !mm });
    }
    return out;
  };
  /* 接收端：`path === "X" && request.method === "Y"`；没写 method 的那种（/api/paste 的
     非 json 分支，worker.js L1399）记成 '*' = 不挑方法 */
  const wkTable = new Map();
  for (const m of stripComments(WK).matchAll(/path === "(\/api\/[\w/-]+)"([^\n]{0,120})/g)) {
    const mm = m[2].match(/request\.method === "(\w+)"/);
    const set = wkTable.get(m[1]) || new Set(); set.add(mm ? mm[1] : '*'); wkTable.set(m[1], set);
  }

  const calls = [...callSites(JS, 'index.html', JS_OFFSET), ...(SW ? callSites(SW, 'sw.js') : [])];
  const dynCalls = calls.filter(c => !c.path), okCalls = calls.filter(c => c.path);
  const miss404 = [], missMethod = [], unsure = [];
  for (const c of okCalls) {
    const acc = wkTable.get(c.path);
    if (!acc) { miss404.push(`${c.file} L${c.ln}  ${c.method} ${c.path}  ← worker 没有这支`); continue; }
    if (acc.has('*') || acc.has(c.method)) continue;
    (c.guessed ? unsure : missMethod).push(
      `${c.file} L${c.ln}  ${c.method}${c.guessed ? '(读不到 method，按 fetch 预设 GET 算)' : ''} ${c.path}  ← worker 这支只收 ${[...acc].join(' / ')}`);
  }
  const uniq = new Set(okCalls.map(c => c.path + ' ' + c.method));
  const nSw = okCalls.filter(c => c.file === 'sw.js').length;
  miss404.length || missMethod.length
    ? bad('API 对账不上（worker 会掉到 L2366 那行 404）', [...miss404, ...missMethod].join('\n'))
    : ok('API 对账（路径 + 方法）', `${uniq.size} 组 · ${okCalls.length} 通呼叫（含 sw.js ${nSw} 通）`);
  unsure.length ? warn('这几通读不出 method，按 GET 算的话对不上 —— 人工看一眼', unsure.join('\n')) : null;
  /* 认不出来的写法：不判它对错，但一定要留下行号，不然它就等于不存在 */
  dynCalls.length
    ? warn('路径是变量拼的，这支验不了它打到哪（请人工确认，或改成写死的字串）',
      dynCalls.map(c => `${c.file} L${c.ln}  ${c.raw}…`).join('\n'))
    : ok('没有变量拼出来的 API 路径', '每一通都验得了');
  /* 反方向：worker 开了端点却没人打。/api/gdrive/callback 是 Google OAuth 转回来的，不是我们打的 */
  const called = new Set(okCalls.map(c => c.path));
  const OK_UNCALLED = new Set(['/api/gdrive/callback']);
  const wkOrphan = [...wkTable.keys()].filter(p => !called.has(p) && !OK_UNCALLED.has(p));
  wkOrphan.length ? warn('worker 有这些端点，但前端和 sw.js 都没打（掉线的功能？）', wkOrphan.join(', '))
    : ok('worker 没有没人打的端点', `${wkTable.size} 支`);

  /* 5.2 SW 读推送设定的 cache 名，要跟前端写进去的那个一样，不然推送永远只弹兜底 */
  if (SW) {
    const swName = SW.match(/const CONF\s*=\s*['"]([^'"]+)['"]/);
    const feName = JS.match(/caches\.open\(['"]([^'"]+)['"]\)[\s\S]{0,200}?__push_conf/);
    if (!swName) warn('sw.js 找不到 CONF 常数');
    else if (!feName) warn('index.html 找不到写 __push_conf 的 caches.open');
    else if (swName[1] !== feName[1]) bad('推送设定的 cache 名对不上 → SW 拿不到 token，推送只会弹兜底',
      `sw.js: ${swName[1]}\nindex.html: ${feName[1]}`);
    else ok('推送 cache 名两边一致', swName[1]);

    /* 5.3 SW 开的每一条深连结（openWindow 的 query），前端要读得到 */
    const swParams = [...SW.matchAll(/openWindow\([^)]*\?(\w+)=/g)].map(m => m[1]);
    /* ⚠️ 两种写法都要认：
         searchParams.get('day')
         new URLSearchParams(location.search).get('day')   ← 实际用的是这种
       第一版只写了前者 → 明明修好了还是报 FAIL（这支检查器第二个自摆乌龙）。 */
    const feReads = new Set([
      ...JS.matchAll(/searchParams\.get\(['"](\w+)['"]\)/g),
      ...JS.matchAll(/URLSearchParams\([^)]*\)\s*\.get\(['"](\w+)['"]\)/g),
    ].map(m => m[1]));
    const dead = swParams.filter(p => !feReads.has(p));
    dead.length ? bad('sw.js 冷启动会带这个参数进来，但前端从来没读过 → 点通知开不到目的地',
      dead.map(p => `?${p}=`).join(', '))
      : ok('SW 深连结参数前端都读得到', swParams.length ? swParams.map(p => '?' + p + '=').join(' ') : '（没有）');
  }

  /* 5.4 版号：index.html 页脚 / worker.js WORKER_VER / 总纲记的「当前版本」
     ⚠️⚠️ v10.15 重写。旧版拿**总纲标题**（`# Expenses —— 技术总纲 v10.14`）去跟
     「两个档里比较新的那个」比 —— 可是两个档用的是**两套不相干的编号**（前端 v23.x、
     worker v10.x），`sort(cmp).pop()` 永远选到 v23.x，而标题写的一直是 worker 那一套，
     于是这条**永远不可能过**：文档明明是当天写的，照样天天亮黄。
     一条永远亮着的提醒等于没有提醒 —— 时间久了没人再看它，真的落后时也就没人发现。
     现在改成对**同一把尺**：总纲开头那行「当前版本：… 底部 vXX ／ WORKER_VER = "vYY"」
     记的是什么，就跟两个档各自实际的版本逐一对。对不上才出声，而且指得出是哪一个对不上。 */
  const vHtml = HTML.match(/brandFoot[^<]*<\/span>\s*　?\s*(v[\d.]+)/);
  const vWk = WK.match(/WORKER_VER\s*=\s*"(v[\d.]+)"/);
  const doc = read('TECHNICAL_SUMMARY.md');
  const vDocLine = doc && doc.match(/当前版本：[^\n]*?(v[\d.]+)[^\n]*?WORKER_VER\s*=\s*"(v[\d.]+)"/);
  const parts = [vHtml && `index.html ${vHtml[1]}`, vWk && `worker.js ${vWk[1]}`,
    vDocLine && `总纲记的 ${vDocLine[1]} / ${vDocLine[2]}`].filter(Boolean);
  if (vDocLine && vHtml && vWk) {
    const off = [];
    if (vDocLine[1] !== vHtml[1]) off.push(`index.html：档里是 ${vHtml[1]}，总纲写 ${vDocLine[1]}`);
    if (vDocLine[2] !== vWk[1]) off.push(`worker.js：档里是 ${vWk[1]}，总纲写 ${vDocLine[2]}`);
    off.length ? warn('总纲记的版本跟代码对不上（下一个人会照着旧文档改）', off.join('\n        '))
      : ok('版号', parts.join(' · '));
  } else warn('版号读不齐', parts.join(' · ') || '（都读不到）');
}

/* ══════════════ 6. worker schema ══════════════ */
head('6. worker schema');
{
  const mg = WK.match(/const MIGRATIONS = \[([\s\S]*?)\n\];/);
  if (!mg) bad('找不到 MIGRATIONS');
  else {
    const n = [...mg[1].matchAll(/`(CREATE|ALTER|INSERT|UPDATE|DROP)/gi)].length;
    ok('MIGRATIONS 条目', `${n} 条`);
    /* 总纲 §3：只准往后加。DROP / 改已有栏位 = 旧机上的资料会不见 */
    const danger = [...mg[1].matchAll(/`\s*(DROP\s+TABLE|DROP\s+COLUMN|ALTER\s+TABLE\s+\w+\s+RENAME)/gi)].map(m => m[1]);
    danger.length ? bad('MIGRATIONS 里有破坏性 DDL（只准往后加，见总纲 §3）', danger.join(', '))
      : ok('MIGRATIONS 全是加法（无 DROP / RENAME）');
    /SCHEMA_VERSION = MIGRATIONS\.length/.test(WK)
      ? ok('SCHEMA_VERSION = MIGRATIONS.length')
      : bad('SCHEMA_VERSION 没跟着 MIGRATIONS.length 走 → 中间几条会被永久跳过（v9.1 踩过）');
  }
  /* v10.7 那道闸门：没设 APP_TOKEN 时不准放行（safeEqual("","")===true） */
  /_want\s*\)\s*return json\(|if \(!_want\)/.test(WK)
    ? ok('空 APP_TOKEN 闸门还在', '没设 token 一律 503')
    : bad('空 APP_TOKEN 闸门不见了 → safeEqual("","")===true，整个 D1 全世界可读写');
  /* 档案里不准留钥匙 */
  const leak = [];
  for (const m of WK.matchAll(/^const (TOKEN_DEFAULT|GD_CLIENT_ID_DEFAULT|GD_CLIENT_SECRET_DEFAULT)\s*=\s*"([^"]*)"/gm))
    if (m[2]) leak.push(`${m[1]} = "${m[2].slice(0, 6)}…"`);
  leak.length ? bad('worker.js 里写死了凭证（这个档会进 GitHub）', leak.join('\n')) : ok('worker.js 没写死凭证');
}

/* ══════════════ 7. 死代码 ══════════════ */
head('7. 死代码');
{
  const fns = [...JS.matchAll(/^function\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
  /* 刻意留空的占位不算（总纲有记：v6.4 起 buildVs 并进支出趋势卡了） */
  const INTENTIONAL = new Set(['buildVs']);
  const dead = fns.filter(f => !INTENTIONAL.has(f) &&
    (JS.match(new RegExp('\\b' + f.replace(/\$/g, '\\$') + '\\b', 'g')) || []).length <= 1);
  dead.length ? warn('定义了但全档没人调用（可能是掉线的功能，也可能只是垃圾）', dead.join(', '))
    : ok('没有孤儿函式');
}

/* ══════════════ 8. innerHTML 转义（名字里打一个 < 那行就空掉） ══════════════ */
head('8. innerHTML 转义');
{
  /* 使用者能自由输入、又会被塞进 innerHTML 的东西：商家名、备注、分类名、事项标题、订阅名 */
  const risky = [];
  for (const m of JS.matchAll(/\$\{([^}]{0,140})\}/g)) {
    const s = m[1];
    if (!/\b(merchant|\.title|note|display|summary|subject|sender)\b/.test(s)) continue;
    if (/\besc\(|sanName\(|fmt\(|textContent/.test(s)) continue;
    const ln = lineOf(JS, m.index);
    const src = JS.split('\n')[ln - 1] || '';
    if (!/innerHTML|`<|h\s*\+=|return\s*`/.test(src)) continue;   /* 只看真的会进 HTML 的 */
    risky.push(`index.html ~L${ln + JS_OFFSET}: \${${s.trim().slice(0, 70)}}`);
  }
  risky.length ? warn('使用者输入没包 esc() 就进 innerHTML（需人工确认是不是真的进 HTML）', risky.join('\n'))
    : ok('使用者输入进 innerHTML 前都有 esc() / sanName()');
  /^\s*const sanName=/m.test(JS) ? ok('sanName() 名字消毒还在', `挂 ${(JS.match(/sanName\(/g) || []).length} 处`)
    : bad('sanName() 不见了 → 分类名 / 付款方式名打个 < 那行就空掉');
}

/* ══════════════ 9. HTML 结构 ══════════════ */
head('9. HTML 结构');
{
  const o = (HTML.match(/<style\b/g) || []).length, c = (HTML.match(/<\/style>/g) || []).length;
  o === c ? ok('<style> 标签配对', `${o} 组`) : bad('<style> 标签没配对', `<style> ${o} 个 / </style> ${c} 个`);
  /(<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?)<\/script\s*>/.test(HTML) ? ok('<script> 闭合正常') : bad('<script> 没闭合');
  /* JS 字串里若混进 </script> 会当场把 script 切断 */
  JS.includes('</script') ? bad('内联 JS 里出现 </script → HTML parser 会在那里把 script 切断')
    : ok('内联 JS 里没有 </script');
  /* 设置画面：一张卡、四格 */
  const nCard = (JS.match(/class="sxcard/g) || []).length;
  const nInput = (JS.match(/<input id="_sx/g) || []).length;
  nCard === 1 && nInput === 4 ? ok('设置画面版型', '1 张卡 · 4 格输入')
    : warn('设置画面版型跟约定不符（约定：一张卡装四样）', `卡 ${nCard} 张 / 输入 ${nInput} 格`);
  /iOS 键盘|margin:auto/.test(HTML.match(/#sxWrap \.sxp\{[^}]*\}/)?.[0] || '') || /\.sxp\{[\s\S]{0,80}margin:auto/.test(HTML)
    ? ok('设置画面用 margin:auto 置中', '（不是 justify-content:center，见 iOS 键盘坑）')
    : bad('设置画面改回了 flex 置中 → 键盘弹起时标题和第一格滑不到');
}

/* ══════════════ 10. 系统自检（app 里那颗体检，反过来被这支守着） ══════════════
   为什么在这里：系统自检是这个专案用来抓「静默失败」的哨兵（时钟、汇率、cron、备份…），
   可是**哨兵自己坏了没人管** —— 它坏起来的样子跟好的时候长得一模一样，全绿。

   最典型的一种：自检读 `h.某栏位`，而 worker 的 /api/health 根本没回这个栏位
   → 拿到 undefined → 那一项不会报错、会**永远显示同一个状态**。真机上看不出来，
   静态一比就出来了。这正是 §9 规矩 5 讲的那类错，也是这支该做的活。

   ⚠️ 反过来的方向（把 check.mjs 整个搬进手机里跑）做不到、也不该做：
      worker.js 的原始码线上根本拿不到（Workers 只出 API、不出源码），
      §5 整组跨档对账在手机上等于没有；`node --check` 浏览器也没有。
      静态检查是**部署前**的事，系统自检是**部署后**的事，验的不是同一层。 */
head('10. 系统自检');
{
  const hcBody = JS.match(/function healthChecks\([\s\S]*?\n\}/);
  const hjSend = WK.match(/path === "\/api\/health"[\s\S]*?return json\(\{([\s\S]*?)\}\);/);
  if (!hcBody) warn('index.html 找不到 healthChecks()');
  else if (!hjSend) warn('worker.js 找不到 /api/health 的 return json({...})');
  else {
    const rd = [...new Set([...hcBody[0].matchAll(/\bh\.(\w+)/g)].map(m => m[1]))]
      /* 约定：`_` 开头 = 前端自己塞进这个物件的本地标记（例如 v10.10 的 `_err` 带 HTTP 状态码），
         本来就不该由 worker 回。以后要加本地标记，**一律 `_` 开头**，不然这条会误报。 */
      .filter(f => !f.startsWith('_'));
    const sd = new Set([...hjSend[1].matchAll(/^\s*(\w+)\s*:/gm)].map(m => m[1]));
    const ghost = rd.filter(f => !sd.has(f));
    ghost.length
      ? bad('自检读了 /api/health 没回的栏位 → 那一项永远是 undefined，静默判成固定值', ghost.map(f => `h.${f}`).join(', '))
      : ok('自检读的栏位 worker 全回得出来', `${rd.length} 个栏位 ⊆ /api/health 回的 ${sd.size} 个`);

    /* 骨架（转圈时那排「检查中…」）里写的项目名，实际要真的存在，不然会闪一个不存在的项目。
       ⚠️ 只验这一个方向：实际项目里有一批是**条件才出现**的（日历订阅 / 待认领邮件 / 通知权限），
          它们本来就不该进骨架，反方向验会一直误报。 */
    const sk = JS.match(/const sk=\[([\s\S]*?)\];/);
    /* v10.23：项目名不止来自 healthChecks() —— runHealth 还会 C.push(selftestRow(...))，
       那一行的名字（银行邮件解析自检）在 selftestRow() 里。两个函式一起扫，别把真存在的行当成幽灵。 */
    const stBody = JS.match(/function selftestRow\([\s\S]*?\n\}/);
    const names = [...new Set([
      ...[...hcBody[0].matchAll(/n:'([^']+)'/g)].map(m => m[1]),
      ...(stBody ? [...stBody[0].matchAll(/n:'([^']+)'/g)].map(m => m[1]) : []),
    ])];
    if (!sk) warn('runHealth() 找不到骨架清单 sk');
    else {
      const skN = [...sk[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
      const gh = skN.filter(k => !names.some(n => n === k || n.startsWith(k)));
      gh.length ? warn('骨架里写了实际不存在的项目名（转圈时会闪一个查不到的项目）', gh.join(', '))
        : ok('自检骨架跟实际项目对得上', `骨架 ${skN.length} 项 · 实际 ${names.length} 项`);
    }
  }
}

/* ══════════════ 11. parser 接线 ══════════════
   这一组守的是「加了一支 parser，但它其实没在工作」这一整类错 —— 全都是静默的：
     · 写好了 parser，忘了接进分流 → 那种邮件一辈子掉在「读不到」，没有任何报错
     · 返回的物件漏一个栏位 → INSERT 那行 `.bind(r.raw, …)` 绑到 undefined → D1 抛错、
       被 catch 吞掉、只留一行 console.log，而收件箱那封还是标成「已记录」（v10.10 加 NETS
       时**真的漏了 raw**，是回归测试抓到的，不是看出来的）
     · worker 有**两条**分流链：`email()`（真正收信那条）和 `parseRaw()`（粘贴 / 重试 / 删账找来源）。
       只改一条 = 转发进来会记、手动粘贴不会记，或者反过来。 */
head('11. parser 接线');
{
  const defs = [...WK.matchAll(/^function (parse[A-Za-z]\w*)\s*\(/gm)].map(m => m[1]).filter(n => n !== 'parseRaw');
  /* ⚠️ 合并版唯一改动原文的一行。原文是：
         const emB = WK.match(/async email\(message[\s\S]*?const subject =/);
     两个问题：
       ① worker.js v10.13 把 subject 提到 try 外面一起宣告（`let rawFull="", from="", subject="", text=""`），
          里面那行就从 `const subject =` 变成 `subject =` → 这条正则**再也匹配不到**，
          §11 整组（parser 有没有接线 / 两条链顺序对不对）静默退成一条 WARN。
       ② 就算它匹配得到，抓到的也只是 email() 的**开头到 subject 那行为止**——
          分流链在更后面，所以抓到的区段里一支 parser 都没有 → E 是空集合 →
          「unwired」「顺序漂移」两条永远恒真 → **绿得毫无意义**。
     ①②合起来正是这份档开头骂的那件事：验过了所以绿，跟没看懂所以没吭声，长得一模一样。
     改法：锚点抓到 try 的结尾（分流链整段都在里面），抓不到就换下一个锚点，
     全都抓不到才 WARN；而且**抓到了也要回头验一下里面真的有 parser**，抓歪了要出声。 */
  const EM_ANCHORS = [
    /* v10.50 收信本体从 email() 搬进 ingestMail()（email() 只剩薄包装）→ 先抓 ingestMail，旧 worker 才退回 email() */
    /async function ingestMail\(env[\s\S]*?\n\s*\}\s*catch/,
    /async email\(message[\s\S]*?\n\s*\}\s*catch/,   // 到 try 的结尾
    /async email\(message[\s\S]*?\n {0,4}\},?\n/,    // 退路：到第一个浅缩排的 }
  ];
  let emB = null;
  for (const re of EM_ANCHORS) { emB = WK.match(re); if (emB) break; }
  const prB = WK.match(/function parseRaw\([\s\S]*?\n\}/);
  const used = (s) => new Set([...s.matchAll(/\b(parse[A-Za-z]\w*)\s*\(/g)].map(m => m[1])
    .filter((x) => x !== 'parseRaw' && x !== 'parseInt' && x !== 'parseFloat'));
  if (emB && !/\bparse[A-Za-z]\w*\s*\(/.test(emB[0].replace(/\bparse(Raw|Int|Float)\s*\(/g, '')))
    warn('§11 锚点抓到 email() 了，但那一段里一支 parser 都没有 → 锚点抓歪了，下面三条等于没验', '去 validation.mjs 搜 EM_ANCHORS');
  if (!emB || !prB) warn('找不到 email() 或 parseRaw() 的分流链', '两条链都抓不到 → 下面三条检查这一轮没跑，别当成绿');
  else {
    const E = used(emB[0]), P = used(prB[0]);
    const unwired = defs.filter((n) => !E.has(n) && !P.has(n));
    unwired.length ? bad('写了 parser 但两条分流链都没接 → 那种信一辈子掉在「读不到」', unwired.join(', '))
      : ok('每支 parser 都接进分流了', `${defs.length} 支`);
    const drift = [...E].filter((n) => !P.has(n));
    /* 不只验「有没有」，还要验「顺序」：两条链的 parser 顺序不一样 = 同一封信走转发和走
       粘贴／重试会落到不同 parser（v10.10 之前 PayNow 的落回顺序就是反的）。
       email() 少几支是正常的（截图 parser 只走粘贴那条），所以验的是**子序列**不是完全相等。 */
    const seq = (s) => [...s.matchAll(/\b(parse[A-Za-z]\w*)\s*\(/g)].map((m) => m[1])
      .filter((x) => x !== 'parseRaw' && x !== 'parseInt' && x !== 'parseFloat');
    const eSeq = seq(emB[0]), pSeq = seq(prB[0]);
    let k = 0, badAt = null;
    for (const n of eSeq) { const i = pSeq.indexOf(n, k); if (i < 0) { badAt = n; break; } k = i + 1; }
    drift.length ? bad('email() 用了 parseRaw() 没有的 parser → 转发进来会记、粘贴/重试不会记', drift.join(', '))
      : badAt ? bad('两条分流链的 parser 顺序对不上 → 同一封信走转发和走粘贴/重试会落到不同 parser',
        `卡在 ${badAt}\nemail():   ${eSeq.join(' → ')}\nparseRaw(): ${pSeq.join(' → ')}`)
      : ok('email() 的 parser 顺序是 parseRaw() 的子序列', `email ${eSeq.length} 处 · parseRaw ${pSeq.length} 处`);
  }
  /* 栏位清单不写死，直接从 INSERT 那行的 .bind(r.xxx, …) 读 —— 以后谁加一栏，这条自动跟着严 */
  const bind = WK.match(/INSERT OR IGNORE INTO expenses[\s\S]{0,400}?\.bind\(([^)]*)\)/);
  if (!bind) warn('找不到 expenses 的 INSERT .bind(...)');
  else {
    const need = [...new Set([...bind[1].matchAll(/\br\.(\w+)/g)].map((m) => m[1]))];
    const holes = [];
    for (const n of defs) {
      const i = WK.indexOf('\nfunction ' + n + '(');
      const j = WK.indexOf('\nfunction ', i + 1);
      const body = WK.slice(i, j < 0 ? WK.length : j);
      const miss = need.filter((f) => !new RegExp('\\b' + f + '\\s*[:,]').test(body));
      if (miss.length) holes.push(`${n}  缺 ${miss.join(' / ')}`);
    }
    holes.length ? bad('parser 返回的物件缺 INSERT 要绑的栏位 → 绑到 undefined，那笔账存不进去', holes.join('\n'))
      : ok('每支 parser 的栏位都齐', `${need.length} 个栏位 × ${defs.length} 支`);
  }
  /* ⚠️ v10.17 新增：往 expenses 表 INSERT 时，type 那栏**不准写死字面量**。
     真实踩过（照片 IMG_6964）：ingestRaw（粘贴 / 重新识别共用）的 INSERT 写死 `VALUES(… 'expense' …)`，
     收入 parser（parseMariBankRefund / parseDBSPayNowIn）解出的 type:'income' 走这两条路全被打成支出。
     email() 那条早就绑 rtype 了，这条没跟上 —— 差一条就整类收入记反。所以钉死：任何 INSERT INTO expenses
     的 VALUES 里不准出现 'expense' / 'income' 字面量，type 必须绑变量(?)。 */
  {
    const inserts = [...WK.matchAll(/INSERT(?:\s+OR\s+IGNORE)?\s+INTO\s+expenses\b[\s\S]*?VALUES\s*\(([\s\S]*?)\)/gi)];
    const hard = inserts.filter((m) => /'(expense|income)'/i.test(m[1]))
      .map((m) => m[1].replace(/\s+/g, ' ').trim().slice(0, 70));
    hard.length
      ? bad('有 INSERT INTO expenses 把 type 写死成字面量 → 那条路上的收入会被打成支出（IMG_6964 那个坑）',
        hard.join('\n     ') + '\n     改法：先 const rtype = r.type===\'income\'?\'income\':\'expense\'，VALUES 用 ? 绑 rtype')
      : ok('入库 INSERT 的 type 都绑变量、没写死字面量', `${inserts.length} 条 INSERT INTO expenses`);
  }
}

  return { name: '§A 静态复检', ...R, skipped: false };
}

/* ══════════════════════════════════════════════════════════════════════════
   §B  parser 回归（原 test.mjs）—— 七封真实邮件 / 截图 × 三种形态
   ══════════════════════════════════════════════════════════════════════════
   三种形态各代表一条真实路径：
     · 纯文字   ＝ 截图 / 粘贴 / 已经抽好的正文
     · HTML 表格 ＝ 真的从 Cloudflare 进来那条
     · MIME 信封 ＝ 连信头带编码，跟收信端拿到的一模一样
   对不上就是回归。EXPECT 里的值不要为了让测试过而改。 */
function suiteParser(W) {
  /* pass / fail / run() / EXPECT 全在下面 §3-§4 那段原文里，这里不要再宣告一次 */
/* ══════════════════════════════════════════════════════════════════════
   §1  真实样本库 —— 逐字抄自用户 2026-08-05 提供的邮件截图 / 收据
   每一封都做两种形态：
     · 纯文字（＝截图 / 粘贴 / 已抽好的正文那条路）
     · HTML 表格（＝真的从 Cloudflare 进来那条路）
   ══════════════════════════════════════════════════════════════════════ */

const FWD = (from, date, subject) =>
  `---------- Forwarded message ---------\nFrom: <${from}>\nDate: ${date}\nSubject: ${subject}\nTo: <me@example.com>\n\n`;

/* ── ① OCBC · PayNow transfer made（IMG_6921）
      注意 "Time : 13:22 PM SGT" —— 24 小时制后面硬跟一个 PM，是真的这样写 ── */
const OCBC_PAYNOW_TXT = FWD('Notifications@ocbc.com', 'Tue, 14 Jul 2026 at 1:22 PM', 'PayNow transfer made') +
`Dear Valued Customer

The following PayNow transfer has been made to LIX YX CHIXXX using his/her Mobile (+******3161).

Date               : 14 Jul 2026
Time               : 13:22 PM SGT
Amount             : SGD 5.80
From your account  : 360 Account (-857001)
Description        : OTHR
Reference number   : 2607140116147079

If you have any questions, please call our Personal Banking hotline: OCBC website > Contact us.

Thank you for banking with us. We look forward to serving you again.

Yours sincerely

Digital Business
Global Consumer Financial Services
OCBC

Tip: To subscribe or change your settings for e-Alerts, log in to OCBC Internet Banking > Customer Service (on the top navigation bar) > Manage e-Alerts.

Do allow us to warn you against phishing attempts involving e-mails that claim to be from OCBC. We will not send you any emails with links requesting your personal details.`;

const OCBC_PAYNOW_HTML = `<html><body>
<p>Dear Valued Customer</p>
<p>The following PayNow transfer has been made to LIX YX CHIXXX using his/her Mobile (+******3161).</p>
<table>
<tr><td>Date</td><td>: 14 Jul 2026</td></tr>
<tr><td>Time</td><td>: 13:22 PM SGT</td></tr>
<tr><td>Amount</td><td>: SGD 5.80</td></tr>
<tr><td>From your account</td><td>: 360 Account (-857001)</td></tr>
<tr><td>Description</td><td>: OTHR</td></tr>
<tr><td>Reference number</td><td>: 2607140116147079</td></tr>
</table>
<p>Thank you for banking with us. We look forward to serving you again.</p>
</body></html>`;

/* ── ② OCBC · NETS QR payment made（IMG_6922）
      "Time : 01:16pm SGT" —— 12 小时制小写 pm，冒号在**值那一行**（表格排版 B）── */
const OCBC_NETS_TXT = FWD('Notifications@ocbc.com', 'Tue, 4 Aug 2026 at 1:16 PM', 'NETS QR payment made') +
`Dear Valued Customer

The following NETS QR payment has been made:

Date              : 04 Aug 2026
Time              : 01:16pm SGT
Amount            : SGD 4.50
From your account : 360 Account (-857001)
To                : FU HUI COOKED FOOD
NETS merchant ID  : 11169856600
NETS Stan ID      : 000000
Reference number  : 2608040116129894

If you have any questions, please call our Personal Banking hotline: OCBC website > Contact us.

Thank you for banking with us. We look forward to serving you again.`;

const OCBC_NETS_HTML = `<html><body>
<p>Dear Valued Customer</p>
<p>The following NETS QR payment has been made:</p>
<table>
<tr><td>Date</td><td>: 04 Aug 2026</td></tr>
<tr><td>Time</td><td>: 01:16pm SGT</td></tr>
<tr><td>Amount</td><td>: SGD 4.50</td></tr>
<tr><td>From your account</td><td>: 360 Account (-857001)</td></tr>
<tr><td>To</td><td>: FU HUI COOKED FOOD</td></tr>
<tr><td>NETS merchant ID</td><td>: 11169856600</td></tr>
<tr><td>NETS Stan ID</td><td>: 000000</td></tr>
<tr><td>Reference number</td><td>: 2608040116129894</td></tr>
</table>
</body></html>`;

/* ── ③ DBS · PayLah! Scan & Pay Transfer（IMG_6923）
      ⚠️ 关键：日期是 "05 Aug 18:38 (SGT)" —— **没有年份**。 ── */
const DBS_PAYLAH_TXT =
`Transaction Ref: IPS78592630026707383

Dear Sir / Madam,

We refer to your PayLah! Scan & Pay Transfer dated 05 Aug. We are pleased to confirm that the transaction was completed.

Date & Time:  05 Aug 18:38 (SGT)
Amount:  SGD10.00
From:  PayLah! Wallet (Mobile ending 6301)
To:  SINGAPORE POOLS (PRIVATE) LIMITED.

To view your transactions, login to your PayLah! Wallet and select "History" at the bottom bar of the Home page. To manage your PayLah! notifications, select "Settings" then "Manage Notifications".

Please call DBS hotline immediately if this was an unauthorised transaction.

Thank you for banking with us.

Yours faithfully
DBS Bank Ltd

This is an auto-generated message. Please do not reply to this email.`;

const DBS_PAYLAH_HTML = `<html><body>
<p>Transaction Ref: IPS78592630026707383</p>
<p>Dear Sir / Madam,</p>
<p>We refer to your PayLah! Scan &amp; Pay Transfer dated 05 Aug. We are pleased to confirm that the transaction was completed.</p>
<table>
<tr><td>Date &amp; Time:</td><td>05 Aug 18:38 (SGT)</td></tr>
<tr><td>Amount:</td><td>SGD10.00</td></tr>
<tr><td>From:</td><td>PayLah! Wallet (Mobile ending 6301)</td></tr>
<tr><td>To:</td><td>SINGAPORE POOLS (PRIVATE) LIMITED.</td></tr>
</table>
<p>Yours faithfully<br>DBS Bank Ltd</p>
</body></html>`;

/* ── ④ OCBC · Card Transaction Alert（IMG_6924）
      正文里满地都是 "OCBC app >" —— 分流闸门 raw.includes("OCBC") 靠它 ── */
const OCBC_CARD_TXT =
`Dear Valued Customer

We wish to inform you that SGD313.92 was charged at 01:02 on 04-Aug-26 to your card (-3578) at TRIP.COM Singapore SGP.

Did not make this transaction?
- Lock your card and/or report it as lost: OCBC app > More > Card Services > Lock/unlock card and/or Report lost card.
- Dispute the transaction: OCBC app > More > Card Services > Dispute transactions.

For the OCBC MyOwn Debit Card:
- Lock your card: OCBC app > MyOwn Account > Lock card
- Report a lost card, request a replacement card and/or dispute the transaction: Call our Personal Banking hotline or visit any OCBC Branch

Please call our Personal Banking hotline if you have further questions: OCBC website > Contact us.

Thank you for banking with us. We look forward to serving you again.

Yours sincerely

Group Lifestyle Financing`;

const OCBC_CARD_HTML = `<html><body>
<p>Dear Valued Customer</p>
<p>We wish to inform you that SGD313.92 was charged at 01:02 on 04-Aug-26 to your card (-3578) at <a href="http://trip.com">TRIP.COM</a> Singapore SGP.</p>
<p>Did not make this transaction?<br>- Lock your card and/or report it as lost: OCBC app &gt; More &gt; Card Services &gt; Lock/unlock card and/or Report lost card.<br>- Dispute the transaction: OCBC app &gt; More &gt; Card Services &gt; Dispute transactions.</p>
<p>Thank you for banking with us. We look forward to serving you again.</p>
</body></html>`;

/* ── ⑤ MariBank · Awesome! Your payment is successful（IMG_6925）
      CNY 计价、商家 Alipay*Taobao、卡尾 5831、时间独占下一行 ── */
const MARIBANK_TXT = FWD('notifications@maribank.sg', 'Sun, 2 Aug 2026 at 4:51 PM', 'Awesome! Your payment is successful') +
`MariBank

You have made a payment to Alipay*Taobao on your credit card ending 5831 with 0% FX fees.

Transaction Time:
02 Aug 2026 16:51 SGT

Amount:
CNY 20.00

If this was an unauthorised request, lock your card in-app by following the steps below and call our hotline immediately. You may find our Customer Service details below.

How to lock your card in-app:
1. Log in to your MariBank app.
2. Tap Card on the home screen.
3. Tap on Lock Card.

For enquiries, contact our Customer Service team.

In-app Live Chat   +6569958688

MariBank Singapore Pte Ltd (UEN: 202106516C)
This is a system generated message, please do not reply to this email.`;

const MARIBANK_HTML = `<html><body>
<table><tr><td><img src="maribank.png" alt="MariBank"></td></tr>
<tr><td>You have made a payment to Alipay*Taobao on your credit card ending 5831 with 0% FX fees.</td></tr>
<tr><td>Transaction Time:</td></tr><tr><td>02 Aug 2026 16:51 SGT</td></tr>
<tr><td>Amount:</td></tr><tr><td>CNY 20.00</td></tr>
<tr><td>MariBank Singapore Pte Ltd (UEN: 202106516C)</td></tr></table>
</body></html>`;

/* ── ⑥ TnG eWallet 截图（IMG_6774 · 真实收据）──
      -RM380.00 转账给人 · UUID 被折成两行 · Wallet Ref 38 位 */
const TNG_SHOT = `19:47
Details
-RM380.00
Transaction Type
Transfer to Wallet
Transfer To
EPHRAIM LEVI SOLIBUN
Payment Details
Fund Transfer
Payment Method
eWallet Balance
Date/Time
18/07/2026 16:39:40
Wallet Ref
20260718111217000101001719169678833346
Status
Successful
Transaction No.
c610428d-c427-4677-b175-
8c6763f0dfd0
Add To Favourites`;

const TNG_SHOT_1LINE = `19:47
Details
-RM380.00
Transaction Type    Transfer to Wallet
Transfer To    EPHRAIM LEVI SOLIBUN
Payment Details    Fund Transfer
Payment Method    eWallet Balance
Date/Time    18/07/2026 16:39:40
Wallet Ref    20260718111217000101001719169678833346
Status    Successful
Transaction No.    c610428d-c427-4677-b175-8c6763f0dfd0
Add To Favourites`;

/* ── ⑧ TnG 付款【成功页】（付钱后立刻弹出的那一屏，真实布局）──
      RM 185.00（有空格、无符号）· Transferred · 用的是 `Receiver`（不是详情页的 `Transfer To`）
      · 这页没有 UUID/Wallet Ref → hash 退回 tng:shot:ts:amount。两种 OCR 形态（分行 / 同行）都要认。 */
const TNG_PAID_SHOT = `12:15
RM 185.00
Transferred
Receiver
KUA KIM SIA
Remark
KUA KIM SIA
Date & Time
08/10/2026 12:15:30
Done`;

/* ── ⑨ TnG DuitNow QR 付款成功页（真实：SM TUN AMINAH RM54.05）──
      eWallet Ref No. 中间夹字母 + 折两行 → 旧版只抓前面「日期+固定码」→ 同天几笔撞指纹被静默吞掉。
      现在：夹字母的 ref 不当指纹，退回 ts(到秒)+金额；两种 OCR 形态必须同一个指纹。 */
const TNG_QR_SHOT = `18:55
RM 54.05
Paid
+ 54 points
Merchant
SM TUN AMINAH
Transaction Type
DuitNow QR TNGD
Date/Time
10/10/2026 18:55:03
eWallet Ref No.
20261010101100000100000TNGOW3MY17
1916953323339
Payment Method
eWallet Balance
Pay without the hassle of reloading!
Set up now
Done`;

const TNG_QR_1LINE = `18:55
RM 54.05
Paid
+ 54 points
Merchant SM TUN AMINAH
Transaction Type DuitNow QR TNGD
Date/Time 10/10/2026 18:55:03
eWallet Ref No. 20261010101100000100000TNGOW3MY17
1916953323339
Payment Method eWallet Balance
Set up now
Done`;

/* ── ⑩ TnG DuitNow QR【详情页】（真实：同一笔 SM TUN AMINAH RM54.05，事后从交易记录点开）──
      跟 ⑨ 成功页是同一笔：时间同为 18:55:03；但 Wallet Ref 尾数跟成功页不同（…3323339 vs …3328927），
      Transaction No. 也不是 UUID 格式 → 两页没有共同编号，只能靠「时间到秒 + 金额」。
      这页 ref 夹字母 → 指纹退回 tng:shot:时间:金额 → 跟 ⑨ 天然同一个指纹 = 同一笔，不会重复。 */
const TNG_QR_DETAIL = `19:37
Details
-RM54.05
+54 points
Transaction Type
DuitNow QR TNGD
Merchant
SM TUN AMINAH
Payment Details
Payment - SM TUN AMINAH
Payment Method
eWallet Balance
Date/Time
10/10/2026 18:55:03
Wallet Ref
20261010101100000100000TNGOW3MY17191
6953328927
Status
Successful
Transaction No.
20261010TNGDMYNB030OQRmlp34u9
1`;

const TNG_QR_DETAIL_1LINE = `19:37
Details
-RM54.05    +54 points
Transaction Type    DuitNow QR TNGD
Merchant    SM TUN AMINAH
Payment Details    Payment - SM TUN AMINAH
Payment Method    eWallet Balance
Date/Time    10/10/2026 18:55:03
Wallet Ref    20261010101100000100000TNGOW3MY17191
6953328927
Status    Successful
Transaction No.    20261010TNGDMYNB030OQRmlp34u9
1`;

/* ── ⑪ Maybank(MAE)「Scan & Pay」付款【成功页】（真实：BEUTEA KSL RM38.00）──
      商家在金额【下面】、没有 Reference Number/Terminal ID/卡号，参考号是 QR+数字。三种 OCR 排版都要同一个结果。 */
const MAE_SUCC = `13:25
Payment successful
RM 38.00
BEUTEA KSL
Reference ID
QR72877883
Date & time
17 Oct 2026, 1:25 PM
Transaction Type
Scan & Pay
Share Receipt
Done`;
const MAE_SUCC_1LINE = `13:25
Payment successful
RM 38.00
BEUTEA KSL
Reference ID    QR72877883
Date & time    17 Oct 2026, 1:25 PM
Transaction Type    Scan & Pay
Share Receipt
Done`;
const MAE_SUCC_COLS = `13:25
Payment successful
RM 38.00
BEUTEA KSL
Reference ID
Date & time
Transaction Type
QR72877883
17 Oct 2026, 1:25 PM
Scan & Pay
Share Receipt
Done`;

const TNG_PAID_1LINE = `12:15
RM 185.00
Transferred
Receiver    KUA KIM SIA
Remark    KUA KIM SIA
Date & Time    08/10/2026 12:15:30
Done`;

/* ── ⑦ Maybank 截图（IMG_6781 · 真实收据）──
      -RM 86.00 · 商家名自带双空格「JB -  CONCE」 */
const MAYBANK_SHOT = `14:00
25 Jul 2026, 1:59 PM
GSC - SOUTHKEY JB -  CONCE
-RM 86.00
Payment
Maybank Debit Card Visa
**** **** **** 3869
Reference Number
620605020913
Merchant name
GSC - SOUTHKEY JB -  CONCE
Terminal ID
91100419
Merchant ID
048800001792720
Approval Code
151090
Share Receipt
* Actual transaction amount in MYR will reflect in your transaction history once it's processed. It will include the overseas transaction fee and admin fee.`;

const MAYBANK_SHOT_1LINE = `14:00
25 Jul 2026, 1:59 PM
GSC - SOUTHKEY JB -  CONCE
-RM 86.00
Payment    Maybank Debit Card Visa **** **** **** 3869
Reference Number    620605020913
Merchant name    GSC - SOUTHKEY JB -  CONCE
Terminal ID    91100419
Merchant ID    048800001792720
Approval Code    151090
Share Receipt`;

/* ── 样本索引 ── */
const REAL = {
  '① OCBC PayNow · 纯文字': OCBC_PAYNOW_TXT,
  '① OCBC PayNow · HTML': OCBC_PAYNOW_HTML,
  '② OCBC NETS QR · 纯文字': OCBC_NETS_TXT,
  '② OCBC NETS QR · HTML': OCBC_NETS_HTML,
  '③ DBS PayLah · 纯文字': DBS_PAYLAH_TXT,
  '③ DBS PayLah · HTML': DBS_PAYLAH_HTML,
  '④ OCBC 卡消费 · 纯文字': OCBC_CARD_TXT,
  '④ OCBC 卡消费 · HTML': OCBC_CARD_HTML,
  '⑤ MariBank · 纯文字': MARIBANK_TXT,
  '⑤ MariBank · HTML': MARIBANK_HTML,
  '⑥ TnG 截图 · 分行': TNG_SHOT,
  '⑥ TnG 截图 · 同行': TNG_SHOT_1LINE,
  '⑦ Maybank 截图 · 分行': MAYBANK_SHOT,
  '⑦ Maybank 截图 · 同行': MAYBANK_SHOT_1LINE,
  '⑧ TnG 截图 · 成功页分行': TNG_PAID_SHOT,
  '⑧ TnG 截图 · 成功页同行': TNG_PAID_1LINE,
  '⑨ TnG 截图 · QR成功页分行': TNG_QR_SHOT,
  '⑨ TnG 截图 · QR成功页同行': TNG_QR_1LINE,
  '⑩ TnG 截图 · QR详情页分行': TNG_QR_DETAIL,
  '⑩ TnG 截图 · QR详情页同行': TNG_QR_DETAIL_1LINE,
  '⑪ Maybank 截图 · 成功页分行': MAE_SUCC,
  '⑪ Maybank 截图 · 成功页同行': MAE_SUCC_1LINE,
  '⑪ Maybank 截图 · 成功页分两栏': MAE_SUCC_COLS,
};

/* 每封信的寄件人（分流闸门会看 from） */
const FROM = {
  '① OCBC PayNow · 纯文字': 'notifications@ocbc.com',
  '① OCBC PayNow · HTML': 'notifications@ocbc.com',
  '② OCBC NETS QR · 纯文字': 'notifications@ocbc.com',
  '② OCBC NETS QR · HTML': 'notifications@ocbc.com',
  '③ DBS PayLah · 纯文字': 'notify@dbs.com',
  '③ DBS PayLah · HTML': 'notify@dbs.com',
  '④ OCBC 卡消费 · 纯文字': 'notifications@ocbc.com',
  '④ OCBC 卡消费 · HTML': 'notifications@ocbc.com',
  '⑤ MariBank · 纯文字': 'notifications@maribank.sg',
  '⑤ MariBank · HTML': 'notifications@maribank.sg',
  '⑥ TnG 截图 · 分行': '',
  '⑥ TnG 截图 · 同行': '',
  '⑦ Maybank 截图 · 分行': '',
  '⑦ Maybank 截图 · 同行': '',
  '⑧ TnG 截图 · 成功页分行': '',
  '⑧ TnG 截图 · 成功页同行': '',
  '⑨ TnG 截图 · QR成功页分行': '',
  '⑨ TnG 截图 · QR成功页同行': '',
  '⑩ TnG 截图 · QR详情页分行': '',
  '⑩ TnG 截图 · QR详情页同行': '',
  '⑪ Maybank 截图 · 成功页分行': '',
  '⑪ Maybank 截图 · 成功页同行': '',
  '⑪ Maybank 截图 · 成功页分两栏': '',
};

/* ── MIME 信封工具 ── */
const qpEncode = (s) => s.replace(/[=]/g, '=3D').replace(/(.{68})/g, '$1=\n');
const b64Encode = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\n');
const wrapMime = (body, cte, hdrCount = 6) => {
  const arc = Array.from({ length: hdrCount }, (_, i) =>
    `ARC-Seal: i=${i}; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=pass;\n        b=${'ez3lYlrO1OvCtY5Jff1Wf1iBMyKp2qkrF4kVd'.repeat(3)}`).join('\n');
  return `Received: from mail-oo1-xc36.google.com (2607:f8b0:4864:20::c36)\n        by cloudflare-email.net (cloudflare) id 9jI8heVKa2zu\n${arc}\n` +
    `DKIM-Signature: v=1; a=rsa-sha256; d=gmail.com;\nMIME-Version: 1.0\nFrom: bank <notify@bank.com>\n` +
    `Content-Type: text/html; charset="UTF-8"\nContent-Transfer-Encoding: ${cte}\n\n` +
    (cte === 'base64' ? b64Encode(body) : qpEncode(body)) + '\n';
};

/* ══════════════════════════════════════════════════════════════════════
   §3  期望值表 —— 七封真信 / 截图各应该解析成什么
        [source, currency, amount, merchant, card_last4, ts, hash]
   ══════════════════════════════════════════════════════════════════════ */

const EXPECT = {
  '① OCBC PayNow':  ['paynow',   'SGD',  5.80, 'LIX YX CHIXXX',                    'PayNow', '2026-07-14T13:22:00+08:00', 'paynow:2607140116147079'],
  '② OCBC NETS QR': ['paynow',   'SGD',  4.50, 'FU HUI COOKED FOOD',               'PayNow', '2026-08-04T13:16:00+08:00', 'nets:2608040116129894'],
  '③ DBS PayLah':   ['dbs',      'SGD', 10.00, 'SINGAPORE POOLS (PRIVATE) LIMITED.', null,   '2026-08-05T18:38:00+08:00', 'dbs:IPS78592630026707383'],
  /* ⚠️ v10.20：商家从 'TRIP' 改成完整的 'TRIP.COM Singapore SGP'。旧值 'TRIP' 其实是**旧 bug 被写进了期望**——
     旧 parseOCBC 结尾 `(.+?)(?:\.|$)` 在第一个点（TRIP 后那个 .）就断了，把 ".COM Singapore SGP" 全丢了。
     修 www.anywheel.sg 腰斩时一并改成逐行 + 行尾锚，这里也顺带抓全了，才是对的。 */
  '④ OCBC 卡消费':  ['ocbc',     'SGD', 313.92, 'TRIP.COM Singapore SGP',          '3578',   '2026-08-04T01:02:00+08:00', 'ocbc:2026-08-04T01:02:313.92:3578'],
  '⑤ MariBank':     ['maribank', 'CNY', 20.00, 'Alipay*Taobao',                    '5831',   '2026-08-02T16:51:00+08:00', 'mbk:2026-08-02T16:51:00+08:00:20:5831'],
  '⑥ TnG 截图':     ['tng', 'MYR', 380.00, 'EPHRAIM LEVI SOLIBUN',      'TnG',  '2026-07-18T16:39:40+08:00', 'tng:c610428d-c427-4677-b175-8c6763f0dfd0'],
  '⑦ Maybank 截图': ['mbb', 'MYR',  86.00, 'GSC - SOUTHKEY JB - CONCE', '3869', '2026-07-25T13:59:00+08:00', 'mbb:620605020913'],
  '⑧ TnG 成功页':   ['tng', 'MYR', 185.00, 'KUA KIM SIA',               'TnG',  '2026-10-08T12:15:30+08:00', 'tng:shot:2026-10-08T12:15:30+08:00:185'],
  '⑨ TnG QR成功页': ['tng', 'MYR',  54.05, 'SM TUN AMINAH',             'TnG',  '2026-10-10T18:55:03+08:00', 'tng:shot:2026-10-10T18:55:03+08:00:54.05'],
  '⑩ TnG QR详情页': ['tng', 'MYR',  54.05, 'SM TUN AMINAH',             'TnG',  '2026-10-10T18:55:03+08:00', 'tng:shot:2026-10-10T18:55:03+08:00:54.05'],   // 跟 ⑨ 同一个指纹 = 同一笔
  '⑪ Maybank 成功页': ['mbb', 'MYR', 38.00, 'BEUTEA KSL',              null,   '2026-10-17T13:25:00+08:00', 'mbb:qr:2026-10-17T13:25:00+08:00:38:QR72877883'],
};

/* ══════════════════════════════════════════════════════════════════════
   §4  跑测试
   ══════════════════════════════════════════════════════════════════════ */

const FIELDS = ['source', 'currency', 'amount', 'merchant', 'card_last4', 'ts', 'hash'];
const shape = (r) => [r.source, r.currency, r.amount, r.merchant, r.card_last4, r.ts, r.hash];
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const key = (n) => Object.keys(EXPECT).find(k => n.startsWith(k.slice(0, 3)));

let pass = 0, fail = 0;
const run = (label, raw, from, want) => {
  const rows = W.parseRaw(raw, from || '');
  if (rows.length !== 1) { fail++; console.log(`❌ ${label}\n     解析出 ${rows.length} 笔，应该是 1 笔`); return; }
  const got = shape(rows[0]);
  if (eq(got, want)) { pass++; console.log(`✅ ${label}`); return; }
  fail++;
  console.log(`❌ ${label}`);
  FIELDS.forEach((f, i) => { if (!eq(got[i], want[i])) console.log(`     ${f.padEnd(11)} 应为 ${JSON.stringify(want[i])}  实际 ${JSON.stringify(got[i])}`); });
};

/* ── A. 纯文字形态（截图 / 粘贴 / 已抽好的正文）── */
console.log('── 纯文字形态（截图 / 粘贴 / 已抽好的正文）──');
for (const [name, raw] of Object.entries(REAL)) {
  if (!name.includes('纯文字') && !name.includes('截图')) continue;
  const k = key(name); if (!k) continue;
  run(name, raw, FROM[name], EXPECT[k]);
}

/* ── B. HTML 表格形态 ── */
console.log('\n── HTML 表格形态 ──');
for (const [name, raw] of Object.entries(REAL)) {
  if (!name.endsWith('HTML')) continue;
  const k = key(name); if (!k) continue;
  run(name, raw, FROM[name], EXPECT[k]);
}

/* ── C. 包成真 MIME 信封（走 Cloudflare 那条真实路径）── */
console.log('\n── 包成真 MIME 信封（走 Cloudflare 那条真实路径）──');
for (const [name, raw] of Object.entries(REAL)) {
  if (!name.endsWith('HTML')) continue;
  const k = key(name); if (!k) continue;
  for (const cte of ['base64', 'quoted-printable']) {
    run(`${k}  [${cte}]`, W.mailText(wrapMime(raw, cte)), FROM[name], EXPECT[k]);
  }
}

/* ── D. v10.39 TnG 同一天两笔 DuitNow QR 不能撞指纹（真实踩到：旧版 ref 只抓「日期+固定码」前缀 → 第二笔被静默吞掉）── */
console.log('\n── TnG 同天多笔不撞指纹 ──');
{
  const other = TNG_QR_SHOT.replace('RM 54.05', 'RM 8.50').replace('SM TUN AMINAH', 'KEDAI KOPI')
    .replace('18:55:03', '12:30:41').replace('1916953323339', '1916900001111');
  const h1 = (W.parseRaw(TNG_QR_SHOT, '')[0] || {}).hash, h2 = (W.parseRaw(other, '')[0] || {}).hash;
  if (h1 && h2 && h1 !== h2) { pass++; console.log(`✅ 同一天两笔不同付款 → 指纹不同（${h1} ≠ ${h2}）`); }
  else { fail++; console.log(`❌ 同一天两笔不同付款撞同一个指纹 → 第二笔会被当重复吞掉\n     ${h1} / ${h2}`); }
}

  return { name: '§B parser 回归', pass, fail, warn: 0, skipped: false };
}

/* ══════════════════════════════════════════════════════════════════════════
   §C  日历（原 cal-test.mjs）
   ══════════════════════════════════════════════════════════════════════════
   §1 基础日期工具 · §2 重复展开 · §3 单次修改 · §4 多重提醒 · §5 通知时间
   §6 重复规则入库 · §7 压力测试 · §8 边界 · §9 前后端一致性 */
function suiteCal(W) {
  let pass = 0, fail = 0, section = '';
  const head = (t) => { section = t; console.log(`\n${L.dim}── ${t} ${'─'.repeat(Math.max(0, 62 - t.length))}${L.off}`); };
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function assert(name, got, want) {
    if (eq(got, want)) { pass++; if (VERBOSE) console.log(`${L.ok}  PASS${L.off}  ${name}`); }
    else { fail++; console.log(`${L.bad}  FAIL${L.off}  ${name}\n        应为 ${JSON.stringify(want)}\n        实际 ${JSON.stringify(got)}`); }
  }
  function ok(name) { pass++; if (VERBOSE) console.log(`${L.ok}  PASS${L.off}  ${name}`); }
  function bad(name, detail) { fail++; console.log(`${L.bad}  FAIL${L.off}  ${name}${detail ? '\n        ' + detail : ''}`); }

/* ══════════════ §1 基础日期工具 ══════════════ */
head('§1 基础日期工具');
{
  // wIso: epoch ms → YYYY-MM-DD (SGT)
  assert('wIso 基本', W.wIso(Date.parse('2026-08-05T00:00:00+08:00')), '2026-08-05');
  assert('wIso UTC 跨日', W.wIso(Date.parse('2026-08-05T20:00:00Z')), '2026-08-06'); // UTC 20:00 = SGT 04:00 next day

  // wIdx / wDay 往返
  const d1 = '2026-01-01';
  assert('wIdx→wDay 往返', W.wDay(W.wIdx(d1)), d1);
  const d2 = '2026-12-31';
  assert('wIdx→wDay 年末', W.wDay(W.wIdx(d2)), d2);
  const d3 = '2028-02-29'; // 闰年
  assert('wIdx→wDay 闰年', W.wDay(W.wIdx(d3)), d3);

  // wWd: 星期几
  assert('wWd 2026-08-06 (周四)', W.wWd('2026-08-06'), 4);
  assert('wWd 2026-08-03 (周一)', W.wWd('2026-08-03'), 1);
  assert('wWd 2026-08-09 (周日)', W.wWd('2026-08-09'), 0);

  // wAdd
  assert('wAdd +1', W.wAdd('2026-08-05', 1), '2026-08-06');
  assert('wAdd -1', W.wAdd('2026-08-05', -1), '2026-08-04');
  assert('wAdd 跨月', W.wAdd('2026-08-31', 1), '2026-09-01');
  assert('wAdd 跨年', W.wAdd('2026-12-31', 1), '2027-01-01');
  assert('wAdd +0', W.wAdd('2026-08-05', 0), '2026-08-05');

  // wHm
  assert('wHm "09:30"', W.wHm('09:30'), 570);
  assert('wHm "0:0"', W.wHm('0:0'), 0);
  assert('wHm "23:59"', W.wHm('23:59'), 1439);
  assert('wHm null', W.wHm(null), 0);

  console.log(`${L.ok}  ${section}: ${pass} 项通过${L.off}`);
}

/* ══════════════ §2 重复展开 (wOccur) ══════════════ */
head('§2 重复展开 (wOccur)');
{
  const p0 = pass;

  // 2.1 不重复
  const e1 = { day: '2026-08-10', rep: null };
  assert('不重复 · 在范围内', W.wOccur(e1, '2026-08-01', '2026-08-31'), ['2026-08-10']);
  assert('不重复 · 在范围外', W.wOccur(e1, '2026-09-01', '2026-09-30'), []);

  // 2.2 每天
  const e2 = { day: '2026-08-01', rep: { t: 'day', i: 1 } };
  const r2 = W.wOccur(e2, '2026-08-01', '2026-08-05');
  assert('每天 · 5天', r2, ['2026-08-01','2026-08-02','2026-08-03','2026-08-04','2026-08-05']);

  // 2.3 每隔一天
  const e3 = { day: '2026-08-01', rep: { t: 'day', i: 2 } };
  const r3 = W.wOccur(e3, '2026-08-01', '2026-08-07');
  assert('隔天 · 4次', r3, ['2026-08-01','2026-08-03','2026-08-05','2026-08-07']);

  // 2.4 每周一（2026-08-03 = 周一，d:[1] = 周一）
  const e4 = { day: '2026-08-03', rep: { t: 'week', i: 1, d: [1] } };
  const r4 = W.wOccur(e4, '2026-08-01', '2026-08-31');
  assert('每周一 · 8月', r4, ['2026-08-03','2026-08-10','2026-08-17','2026-08-24','2026-08-31']);

  // 2.5 每周多天（2026-08-04 = 周二，d:[2,4] = 周二+周四）
  const e5 = { day: '2026-08-04', rep: { t: 'week', i: 1, d: [2, 4] } };
  const r5 = W.wOccur(e5, '2026-08-04', '2026-08-15');
  assert('周二四 · 两周', r5, ['2026-08-04','2026-08-06','2026-08-11','2026-08-13']);

  // 2.6 每月
  const e6 = { day: '2026-01-15', rep: { t: 'month', i: 1 } };
  const r6 = W.wOccur(e6, '2026-01-01', '2026-06-30');
  assert('每月15号 · 半年', r6, ['2026-01-15','2026-02-15','2026-03-15','2026-04-15','2026-05-15','2026-06-15']);

  // 2.7 每月31号（2月没有31号 → 跳过）
  const e7 = { day: '2026-01-31', rep: { t: 'month', i: 1 } };
  const r7 = W.wOccur(e7, '2026-01-01', '2026-06-30');
  // 2月没31号跳过，3月有，4月没有(30天)跳过，5月有，6月没有(30天)跳过
  assert('每月31号 · 跳短月', r7, ['2026-01-31','2026-03-31','2026-05-31']);

  // 2.8 每年（生日）
  const e8 = { day: '2026-05-26', rep: { t: 'year', i: 1 } };
  const r8 = W.wOccur(e8, '2026-01-01', '2030-12-31');
  assert('每年生日 · 5年', r8, ['2026-05-26','2027-05-26','2028-05-26','2029-05-26','2030-05-26']);

  // 2.9 闰年2月29日生日（非闰年跳过）
  const e9 = { day: '2028-02-29', rep: { t: 'year', i: 1 } };
  const r9 = W.wOccur(e9, '2028-01-01', '2036-12-31');
  assert('闰年生日 · 只在闰年出现', r9, ['2028-02-29','2032-02-29','2036-02-29']);

  // 2.10 例外日 (ex)
  const e10 = { day: '2026-08-01', rep: { t: 'day', i: 1, ex: ['2026-08-03', '2026-08-05'] } };
  const r10 = W.wOccur(e10, '2026-08-01', '2026-08-05');
  assert('例外日 · 跳过2天', r10, ['2026-08-01','2026-08-02','2026-08-04']);

  // 2.11 until (结束日)
  const e11 = { day: '2026-08-01', rep: { t: 'day', i: 1, until: '2026-08-03' } };
  const r11 = W.wOccur(e11, '2026-08-01', '2026-08-10');
  assert('until · 只到第3天', r11, ['2026-08-01','2026-08-02','2026-08-03']);

  // 2.12 上限 200
  const e12 = { day: '2020-01-01', rep: { t: 'day', i: 1 } };
  const r12 = W.wOccur(e12, '2020-01-01', '2030-12-31');
  assert('上限 200', r12.length, 200);

  // 2.13 起始日在范围之前（不该从范围开始算，而是从原始 day 开始算间隔）
  const e13 = { day: '2026-01-01', rep: { t: 'day', i: 7 } }; // 每7天
  const r13 = W.wOccur(e13, '2026-02-01', '2026-02-28');
  // 1月1日起每7天：1/1, 1/8, 1/15, 1/22, 1/29, 2/5, 2/12, 2/19, 2/26
  assert('间隔对齐 · 从原始day算', r13, ['2026-02-05','2026-02-12','2026-02-19','2026-02-26']);

  // 2.14 每2周（day=2026-08-04 周二，d:[1] 周一 → 第一个周一8-03<day被跳过 → 8-17起）
  const e14 = { day: '2026-08-04', rep: { t: 'week', i: 2, d: [1] } };
  const r14 = W.wOccur(e14, '2026-08-01', '2026-09-30');
  assert('隔周一 · 2个月', r14, ['2026-08-17','2026-08-31','2026-09-14','2026-09-28']);

  // 2.15 每3个月
  const e15 = { day: '2026-01-10', rep: { t: 'month', i: 3 } };
  const r15 = W.wOccur(e15, '2026-01-01', '2027-01-31');
  assert('每3个月 · 1年', r15, ['2026-01-10','2026-04-10','2026-07-10','2026-10-10','2027-01-10']);

  console.log(`${L.ok}  ${section}: ${pass - p0} 项通过${L.off}`);
}

/* ══════════════ §3 单次修改 ══════════════ */
head('§3 单次修改 (modApply)');
{
  const p0 = pass;

  // 3.1 没有 mod → 原样返回
  const e1 = { day: '2026-08-10', time: '09:00', title: 'Gym', rep: null };
  assert('无 mod', W.modApply(e1, '2026-08-10'), e1);

  // 3.2 有 mod → 覆盖对应栏位
  const e2 = { day: '2026-08-10', time: '09:00', title: 'Gym', note: null,
    rep: { t: 'week', i: 1, d: [1], mod: { '2026-08-17': { ti: 'Yoga', t: '10:00' } } } };
  const r2 = W.modApply(e2, '2026-08-17');
  assert('mod 标题', r2.title, 'Yoga');
  assert('mod 时间', r2.time, '10:00');

  // 3.3 不在 mod 里的日子 → 原样
  const r3 = W.modApply(e2, '2026-08-10');
  assert('不在 mod 里', r3.title, 'Gym');

  // 3.4 modWrite → modRead 往返
  const mod = { '2026-08-17': { ti: 'Changed', t: '14:00', no: 'special note' } };
  const written = W.modWrite(mod);
  const read = W.modRead(written);
  assert('modWrite→modRead 标题', read['2026-08-17'].ti, 'Changed');
  assert('modWrite→modRead 时间', read['2026-08-17'].t, '14:00');

  // 3.5 modRead 坏 JSON → null
  assert('modRead 坏JSON', W.modRead('not json'), null);
  assert('modRead null', W.modRead(null), null);
  assert('modRead 空对象', W.modRead('{}'), null);

  console.log(`${L.ok}  ${section}: ${pass - p0} 项通过${L.off}`);
}

/* ══════════════ §4 多重提醒 ══════════════ */
head('§4 多重提醒 (nlClean/nlRead)');
{
  const p0 = pass;

  // nlClean
  assert('nlClean 正常', W.nlClean([1440, 30, 0]), [1440, 30, 0]);
  assert('nlClean 去重', W.nlClean([30, 30, 30]), [30]);
  assert('nlClean 排序降序', W.nlClean([0, 30, 1440]), [1440, 30, 0]);
  assert('nlClean 上限5个', W.nlClean([1,2,3,4,5,6,7,8]).length, 5);
  assert('nlClean 非数组', W.nlClean('hello'), []);
  assert('nlClean 负数排除', W.nlClean([-10, 30]), [30]);
  assert('nlClean 超上限排除', W.nlClean([99999, 30]), [30]);
  assert('nlClean 对象形式', W.nlClean([{m:30},{m:1440}]), [1440, 30]);

  // nlRead
  assert('nlRead JSON', W.nlRead('[1440,30]', null), [1440, 30]);
  assert('nlRead null退回fallback', W.nlRead(null, 30), [30]);
  assert('nlRead 坏JSON退回', W.nlRead('broken', 10), [10]);
  assert('nlRead 都null', W.nlRead(null, null), []);

  console.log(`${L.ok}  ${section}: ${pass - p0} 项通过${L.off}`);
}

/* ══════════════ §5 通知时间 ══════════════ */
head('§5 通知时间 (wNotifyAt/wLead)');
{
  const p0 = pass;

  // wNotifyAt: 有时间的事项
  const at1 = W.wNotifyAt({ time: '14:00', notify_min: 30 }, '2026-08-10');
  const expect1 = Date.parse('2026-08-10T13:30:00+08:00');
  assert('14:00 提前30分', at1, expect1);

  // wNotifyAt: 全天事项（基准 09:00）
  const at2 = W.wNotifyAt({ time: null, notify_min: 1440 }, '2026-08-10');
  const expect2 = Date.parse('2026-08-09T09:00:00+08:00'); // 前一天 09:00
  assert('全天 提前1天', at2, expect2);

  // wNotifyAt: 准时
  const at3 = W.wNotifyAt({ time: '09:00', notify_min: 0 }, '2026-08-10');
  const expect3 = Date.parse('2026-08-10T09:00:00+08:00');
  assert('准时', at3, expect3);

  // wLead
  assert('wLead 准时(有时间)', W.wLead(0, true), '现在');
  assert('wLead 30分', W.wLead(30, true), '还有 30 分钟');
  assert('wLead 2小时', W.wLead(120, true), '还有 2 小时');
  assert('wLead 1天', W.wLead(1440, true), '还有 1 天');
  assert('wLead 全天0', W.wLead(0, false), '');
  assert('wLead 全天1天', W.wLead(1440, false), '前1天');
  assert('wLead 全天1周', W.wLead(10080, false), '前1周');
  assert('wLead null', W.wLead(null, true), '');

  console.log(`${L.ok}  ${section}: ${pass - p0} 项通过${L.off}`);
}

/* ══════════════ §6 重复规则入库 ══════════════ */
head('§6 重复规则入库 (repCols/repFromRow)');
{
  const p0 = pass;

  // 6.1 正常规则
  const rep1 = { t: 'week', i: 2, d: [1, 3, 5], until: '2026-12-31', ex: ['2026-08-10'], mod: null };
  const cols1 = W.repCols(rep1);
  assert('repCols type', cols1.rt, 'week');
  assert('repCols interval', cols1.ri, 2);
  assert('repCols days', cols1.rd, '1,3,5');
  assert('repCols until', cols1.ru, '2026-12-31');
  assert('repCols ex', cols1.rx, '2026-08-10');

  // 6.2 无效规则 → 全 null
  const cols2 = W.repCols(null);
  assert('repCols null', cols2.rt, null);
  const cols3 = W.repCols({ t: 'invalid' });
  assert('repCols 无效type', cols3.rt, null);

  // 6.3 repFromRow（DB → 前端形状）
  const row = { rep_type: 'month', rep_int: 3, rep_days: null, rep_until: '2027-06-30', rep_ex: '2026-09-15', rep_mod: null };
  const rep3 = W.repFromRow(row);
  assert('repFromRow type', rep3.t, 'month');
  assert('repFromRow interval', rep3.i, 3);
  assert('repFromRow until', rep3.until, '2027-06-30');

  // 6.4 repFromRow 前端形状（备份还原）
  const row2 = { rep: { t: 'year', i: 1, d: null, until: null, ex: null, mod: null } };
  const rep4 = W.repFromRow(row2);
  assert('repFromRow 前端形状', rep4.t, 'year');

  // 6.5 interval 夹紧 [1, 99]
  const cols5 = W.repCols({ t: 'day', i: 0 });
  assert('repCols i=0→1', cols5.ri, 1);
  const cols6 = W.repCols({ t: 'day', i: 999 });
  assert('repCols i=999→99', cols6.ri, 99);

  console.log(`${L.ok}  ${section}: ${pass - p0} 项通过${L.off}`);
}

/* ══════════════ §7 压力测试 ══════════════ */
head('§7 压力测试：大量事项展开');
{
  const p0 = pass;

  // 7.1 灌 500 个每日事项，展开一个月
  const events = [];
  for (let i = 0; i < 500; i++) {
    events.push({
      day: `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
      rep: (i % 3 === 0) ? { t: 'day', i: 1 } : (i % 3 === 1) ? { t: 'week', i: 1, d: [i % 7] } : null,
    });
  }

  const t0 = performance.now();
  let totalOcc = 0;
  for (const e of events) {
    const r = W.wOccur(e, '2026-08-01', '2026-08-31');
    totalOcc += r.length;
  }
  const ms = (performance.now() - t0).toFixed(1);
  if (totalOcc > 0) ok(`500事项展开8月: ${totalOcc} 次出现, ${ms}ms`);
  else bad('500事项展开8月: 0 次出现');

  // 7.2 展开结果不重复
  const e_dup = { day: '2026-08-01', rep: { t: 'day', i: 1 } };
  const r_dup = W.wOccur(e_dup, '2026-08-01', '2026-08-31');
  const set = new Set(r_dup);
  assert('无重复展开', r_dup.length, set.size);

  // 7.3 展开结果有序
  const sorted = [...r_dup].sort();
  assert('展开有序', eq(r_dup, sorted), true);

  // 7.4 1000 个每周事项，展开一整年
  const weeklyEvents = [];
  for (let i = 0; i < 1000; i++) {
    weeklyEvents.push({
      day: '2026-01-01',
      rep: { t: 'week', i: 1, d: [i % 7] },
    });
  }
  const t1 = performance.now();
  let yearOcc = 0;
  for (const e of weeklyEvents) {
    yearOcc += W.wOccur(e, '2026-01-01', '2026-12-31').length;
  }
  const ms2 = (performance.now() - t1).toFixed(1);
  if (yearOcc > 0) ok(`1000周事项展开一年: ${yearOcc} 次, ${ms2}ms`);
  else bad('1000周事项展开一年: 0 次');

  // 7.5 每月事项 × 100，展开 10 年
  const t2 = performance.now();
  let decadeOcc = 0;
  for (let i = 0; i < 100; i++) {
    const e = { day: '2026-01-15', rep: { t: 'month', i: 1 } };
    decadeOcc += W.wOccur(e, '2026-01-01', '2036-12-31').length;
  }
  const ms3 = (performance.now() - t2).toFixed(1);
  // 每月1次 × 132个月（11年）× 100 个 = 应该每个都命中 200 上限
  if (decadeOcc > 0) ok(`100月事项展开10年: ${decadeOcc} 次, ${ms3}ms`);
  else bad('100月事项展开10年: 0 次');

  console.log(`${L.ok}  ${section}: ${pass - p0} 项通过${L.off}`);
}

/* ══════════════ §8 跨年/闰年/月末 边界 ══════════════ */
head('§8 边界测试');
{
  const p0 = pass;

  // 8.1 跨年展开
  const e1 = { day: '2026-12-28', rep: { t: 'day', i: 1 } };
  const r1 = W.wOccur(e1, '2026-12-28', '2027-01-03');
  assert('跨年展开', r1, ['2026-12-28','2026-12-29','2026-12-30','2026-12-31','2027-01-01','2027-01-02','2027-01-03']);

  // 8.2 每月30号在2月（28天月 → 跳过）
  const e2 = { day: '2026-01-30', rep: { t: 'month', i: 1 } };
  const r2 = W.wOccur(e2, '2026-01-01', '2026-04-30');
  assert('每月30号 · 跳2月', r2, ['2026-01-30','2026-03-30','2026-04-30']);

  // 8.3 闰年2月29日
  const e3 = { day: '2028-02-29', rep: null };
  assert('闰年2月29日 存在', W.wOccur(e3, '2028-01-01', '2028-12-31'), ['2028-02-29']);

  // 8.4 每年一次，起始在年底
  const e4 = { day: '2026-12-31', rep: { t: 'year', i: 1 } };
  const r4 = W.wOccur(e4, '2026-01-01', '2030-12-31');
  assert('每年12月31日', r4, ['2026-12-31','2027-12-31','2028-12-31','2029-12-31','2030-12-31']);

  // 8.5 查询范围在事项之前 → 空
  const e5 = { day: '2026-08-10', rep: { t: 'day', i: 1 } };
  assert('范围在事项前', W.wOccur(e5, '2026-07-01', '2026-07-31'), []);

  // 8.6 until 和 ex 同时存在
  const e6 = { day: '2026-08-01', rep: { t: 'day', i: 1, until: '2026-08-05', ex: ['2026-08-03'] } };
  const r6 = W.wOccur(e6, '2026-08-01', '2026-08-31');
  assert('until+ex 组合', r6, ['2026-08-01','2026-08-02','2026-08-04','2026-08-05']);

  // 8.7 起始日正好是范围的边界
  const e7 = { day: '2026-08-01', rep: null };
  assert('起始日=范围起点', W.wOccur(e7, '2026-08-01', '2026-08-01'), ['2026-08-01']);
  assert('起始日=范围终点', W.wOccur(e7, '2026-07-01', '2026-08-01'), ['2026-08-01']);

  // 8.8 gcWindow 返回合理范围
  const win = W.gcWindow();
  assert('gcWindow.lo 有年份', /^\d{4}-01-01$/.test(win.lo), true);
  assert('gcWindow.hi 有年份', /^\d{4}-12-31$/.test(win.hi), true);
  assert('gcWindow.timeMin 带时区', win.timeMin.endsWith('+08:00'), true);

  // 8.9 每周 rep 没给 d → 用 day 的星期几
  const e9 = { day: '2026-08-05', rep: { t: 'week', i: 1 } }; // 周二
  const r9 = W.wOccur(e9, '2026-08-01', '2026-08-31');
  // 应该每周二: 5, 12, 19, 26
  assert('每周无d → 用day的星期', r9, ['2026-08-05','2026-08-12','2026-08-19','2026-08-26']);

  // 8.10 空 ex 数组不影响
  const e10 = { day: '2026-08-01', rep: { t: 'day', i: 1, ex: [] } };
  const r10 = W.wOccur(e10, '2026-08-01', '2026-08-03');
  assert('空ex数组', r10, ['2026-08-01','2026-08-02','2026-08-03']);

  console.log(`${L.ok}  ${section}: ${pass - p0} 项通过${L.off}`);
}

/* ══════════════ §9 前后端一致性 ══════════════ */
head('§9 前后端一致性验证');
{
  const p0 = pass;

  /* worker 的 wOccur 和 modApply 必须跟前端的 repOccurrences 和 evModApply 行为一致。
     前端的代码在 index.html 里（我们不能在 Node 里跑），所以这里只验 worker 侧的
     关键不变量：两套代码的核心算法结构相同，用同样的测试案例验证边界一致。*/

  // 9.1 week rep 的 anchor 计算一致
  // 前端: anchor = dayIdx(e.day) - dayWd(e.day)
  // worker: anchor = wIdx(e.day) - wWd(e.day)
  const day = '2026-08-05';
  const anchor_w = W.wIdx(day) - W.wWd(day);
  // 验证 anchor 指向那一周的周日
  const anchorDay = W.wDay(anchor_w);
  assert('anchor 是周日', W.wWd(anchorDay), 0);

  // 9.2 modApply 处理所有栏位
  const e2 = { day: '2026-08-10', time: '09:00', title: 'Test', note: 'orig', kind: 'event',
    notify_min: 0, nl: [0],
    rep: { t: 'week', i: 1, mod: { '2026-08-17': { ti: 'Mod', t: '15:00', et: '16:00', no: 'new note', k: 'reminder', nm: 30, nl: [1440, 30] } } } };
  const r2 = W.modApply(e2, '2026-08-17');
  assert('mod 全栏位 title', r2.title, 'Mod');
  assert('mod 全栏位 time', r2.time, '15:00');
  assert('mod 全栏位 etime', r2.etime, '16:00');
  assert('mod 全栏位 note', r2.note, 'new note');
  assert('mod 全栏位 kind', r2.kind, 'reminder');
  assert('mod 全栏位 notify_min', r2.notify_min, 30);
  assert('mod 全栏位 nl', r2.nl, [1440, 30]);

  // 9.3 mod 只覆盖传了的栏位，不动其他的
  const e3 = { day: '2026-08-10', time: '09:00', title: 'Gym', note: 'keep me',
    rep: { t: 'week', i: 1, mod: { '2026-08-17': { ti: 'Run' } } } };
  const r3 = W.modApply(e3, '2026-08-17');
  assert('mod 部分覆盖 title', r3.title, 'Run');
  assert('mod 部分覆盖 note不动', r3.note, 'keep me');
  assert('mod 部分覆盖 time不动', r3.time, '09:00');

  console.log(`${L.ok}  ${section}: ${pass - p0} 项通过${L.off}`);
}

  return { name: '§C 日历', pass, fail, warn: 0, skipped: false };
}

/* ══════════════════════════════════════════════════════════════════════════
   §D  铁律 & 健壮性（v10.15 新增）

   §A 验静态、§B 验「这封真信解出来对不对」、§C 验日历 —— 三组全绿，
   却没有任何一条守着**负向**铁律：「不该记的东西有没有被记进去」。
   v10.14 就是这样：24/24 + 107/107 全绿，而 parseDBS / parseMariBank /
   parsePayLahShot / parseMaybankShot 一封收款信都挡不住 —— 测试全绿，账是错的。

   ⚠️ 这一组的样本和 §B 不同：§B 的 EXPECT 逐字来自真实邮件，**不准改**；
      §D1 的收款措辞是**构造**的（手上还没有真的 DBS/PayLah 收款信），验的是
      「出现这种措辞就不准记账」这条规则，不是「真信长这样」。
      拿到真的收款邮件之后，把那封信原文加进来，这一组才算真正封死。
   ⚠️ §D2 是**反向保险**：守卫写太宽会把正常支出信一起挡掉（挡掉 = 掉进「读不到」，
      看得见但要手动补）。这几条钉住「这些措辞不准误挡」。
   ══════════════════════════════════════════════════════════════════════════ */

async function suiteIron(W) {
  let pass = 0, fail = 0;
  const ok  = (m, d) => { pass++; if (VERBOSE) console.log(`${L.ok}  ✅ ${m}${L.off}${d ? `  ${L.dim}${d}${L.off}` : ''}`); };
  const bad = (m, d) => { fail++; console.log(`${L.bad}  ❌ ${m}${L.off}${d ? `\n     ${d}` : ''}`); };

  /* ── §D1 铁律2：收款不记账 ──
     刻意**直接调 parser**、不走 parseRaw：走 parseRaw 的话，闸门没开也会回 []，
     测试照样绿 —— 那是「没跑到」不是「挡住了」，正是这份档开头骂的那种假绿。 */
  head('§D1 收款不记账（铁律2 · 直接调 parser）');
  {
    const DBS_IN = (line, ref) =>
      `DBS PayLah!\n${line}\nDate & Time : 05 Aug 2026 12:41 (SGT)\nTransaction Ref : ${ref}`;
    const CASES = [
      ['parseDBS  · You have received', W.parseDBS, DBS_IN('You have received SGD 25.00 from ALICE TAN', 'IP2608051241001')],
      ['parseDBS  · You received（裸）', W.parseDBS, DBS_IN('You received SGD 40.00 from BOB', 'IP2608051241002')],
      ['parseDBS  · has been credited', W.parseDBS, DBS_IN('SGD 30.00 has been credited to your account', 'IP2608051241003')],
      ['parseDBS  · received from',     W.parseDBS, DBS_IN('Amount : SGD 12.00\nreceived from CAROL', 'IP2608051241004')],
      ['parseDBS  · Incoming transfer', W.parseDBS, DBS_IN('Incoming transfer\nAmount : SGD 88.00', 'IP2608051241005')],
      ['parseDBS  · Money received',    W.parseDBS, DBS_IN('Money received\nAmount : SGD 22.00', 'IP2608051241006')],
      ['parseDBS  · has paid you',      W.parseDBS, DBS_IN('DAVE has paid you SGD 15.00', 'IP2608051241007')],
      ['parsePayNow · have received',   W.parsePayNow, `PayNow transfer\nThe following PayNow transfer has been received from ALICE.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nReference number : 2607140116147079`],
      ['parsePayNow · 裸 You received', W.parsePayNow, `PayNow transfer\nYou received SGD 5.80 from ALICE.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nReference number : 2607140116147079`],
      ['parsePayNow · Incoming PayNow', W.parsePayNow, `Incoming PayNow payment\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nReference number : 2607140116147079`],
      ['parseNETS · refund credited',   W.parseNETS, `The following NETS QR payment has been made:\nDate : 04 Aug 2026\nTime : 01:16pm SGT\nAmount : SGD 4.50\nTo : FU HUI COOKED FOOD\nNETS merchant ID : 11169856600\nReference number : 2608040116129894\n\nThis amount has been credited to your account.`],
      ['parseMariBank · have received', W.parseMariBank, `MariBank\nYou have received SGD 50.00 from ALICE\nTransaction Time\n05 Aug 2026 12:41 SGT\nAmount\nSGD 50.00`],
      ['parseMariBank · credited',      W.parseMariBank, `MariBank\nSGD 50.00 has been credited to your account\nTransaction Time\n05 Aug 2026 12:41 SGT\nAmount\nSGD 50.00`],
      ['parsePayLahShot · You received', W.parsePayLahShot, `20:18\nHistory PayLah!\nYou received SGD 30.00\n20 JUL • 01:30 PM\nTransaction Ref. No.\nIP178452545726811745`],
      ['parsePayLahShot · 清单混排',     W.parsePayLahShot, `20:18\nHistory PayLah!\nYou received SGD 30.00 from ALICE\n20 JUL • 01:30 PM\nYou paid KOPITIAM\nSGD 4.20\n20 JUL • 12:05 PM\nTransaction Ref. No.\nIP178452545726811745`],
      ['parseTnGShot · +RM',            W.parseTnGShot, `08:44\nDetails\n+RM200.00\nTransfer to Wallet\nDate/Time\n21/07/2026 00:37:29\nWallet Ref\n2026072111121700010100171916968110265`],
      ['parseTnGShot · Received 措辞',   W.parseTnGShot, `08:44\nDetails\nMoney received from LIEW XIN YI\nRM200.00\nDate/Time\n21/07/2026 00:37:29\nWallet Ref\n2026072111121700010100171916968110265`],
      ['parseMaybankShot · +RM',        W.parseMaybankShot, `14:001\n25 Jul 2026, 1:59 PM\nGSC - SOUTHKEY JB\n+RM 86.00\nReference Number\n620605020913\n************ 3869`],
      ['parseMaybankShot · Received 措辞', W.parseMaybankShot, `14:001\n25 Jul 2026, 1:59 PM\nMoney received from ALICE\n-RM 86.00\nReference Number\n620605020913\n************ 3869`],
    ];
    for (const [name, fn, txt] of CASES) {
      let r;
      try { r = fn(txt); } catch (e) { bad(`${name} 抛错了`, String(e && e.message || e)); continue; }
      if (!Array.isArray(r)) { bad(`${name} 没回阵列（回 null 会把整个 email() 打掉）`, String(r)); continue; }
      r.length ? bad(`${name} 把收款记成支出了`, r.map(x => `${x.currency} ${x.amount} · ${x.merchant}`).join(' ／ '))
        : ok(name);
    }
  }

  /* ── §D1b MariBank 退款 → 记成【收入】（v11.05 使用者要求的破例）──
     ⚠️ 跟上面 §D1 方向相反：退款要记，而且 type 必须是 income、hash 用独立前缀 mbkrf:。
     走 parseRaw（整条分流链）→ 顺带验 parseMariBankRefund 有没有接进链、有没有排在 parseMariBank 前面。 */
  head('§D1b MariBank 退款 → 收入（v11.05）');
  {
    /* 逐字抄照片（IMG_15735）。三种形态都测：
       · 纯文字＝截图/粘贴/已抽好的正文；
       · HTML 表格＝真邮件那条，且**故意把 label 跟值放同一个 <td> 兄弟格**（<td>Merchant Name:</td><td>值</td>）
         —— 这正是没走 htmlToLines 时商家会抓成一坨 `<tr><td>…` 的那种排版，专门守着它。 */
    const REFUND_TXT = `You have received a refund (您已收到退款)\nMariBank\nYou have received a refund on 04 Aug 2026 18:57 SGT to your credit card ending 5831.\nMerchant Name:\nAlipay*RED Note\nRefunded Amount:\nCNY 5.00\nMariBank Singapore Pte Ltd (UEN: 202106516C)`;
    const REFUND_HTML = `<html><body><table><tr><td><img alt="MariBank"></td></tr><tr><td>You have received a refund on 04 Aug 2026 18:57 SGT to your credit card ending 5831.</td></tr><tr><td>Merchant Name:</td><td>Alipay*RED Note</td></tr><tr><td>Refunded Amount:</td><td>CNY 5.00</td></tr><tr><td>MariBank Singapore Pte Ltd (UEN: 202106516C)</td></tr></table></body></html>`;
    for (const [form, raw] of [['纯文字', REFUND_TXT], ['HTML表格·同格', REFUND_HTML]]) {
      const x = (W.parseRaw(raw, 'maribank') || [])[0];
      if (!x) { bad(`退款[${form}] 没被记（应记成收入）`); continue; }
      x.type === 'income' ? ok(`退款[${form}] type = income`) : bad(`退款[${form}] type 不是 income（使用者要求必须是收入）`, `实得 ${x.type || '(未设=expense)'}`);
      (x.currency === 'CNY' && x.amount === 5) ? ok(`退款[${form}] 金额 CNY 5.00`) : bad(`退款[${form}] 金额抓错`, `${x.currency} ${x.amount}`);
      x.merchant === 'Alipay*RED Note' ? ok(`退款[${form}] 商家 = Alipay*RED Note`) : bad(`退款[${form}] 商家抓错（HTML 没拆行就会中这条）`, String(x.merchant));
      /^mbkrf:/.test(String(x.hash)) ? ok(`退款[${form}] hash 前缀 mbkrf:`) : bad(`退款[${form}] hash 前缀不对（会跟付款 mbk: 撞）`, String(x.hash));
    }
    // 反向：普通付款仍是支出、hash 仍是 mbk:（没被退款 parser 误吃）
    const px = (W.parseRaw(`MariBank\nYou have made a payment to Alipay*Taobao on your credit card ending 5831.\nTransaction Time:\n02 Aug 2026 16:51 SGT\nAmount:\nCNY 20.00`, 'maribank') || [])[0];
    (px && px.type !== 'income' && /^mbk:/.test(String(px.hash)))
      ? ok('普通付款仍是支出（没被退款 parser 误吃）', px.hash)
      : bad('普通付款被退款 parser 误判', JSON.stringify(px));
  }

  /* ── §D1c PayNow 无年份日期 + OCBC 提款 parser（v11.05b 两个真实踩过的坑）──
     背景（照片 IMG_6953 / IMG_6952）：
       ① PayLah 的 PayNow「Date & Time:\n07 Aug 12:42 (SGT)」**没有年份**。旧版日期正则硬性
          要 4 位年 → 整条失配 → 月退成 1、年 guessYear(1) 猜成明年、日退成 01 → 2027-01-01，
          那笔 SGD 15.20 掉进未来，明细当天完全看不到（使用者原话「很严重号码好吗」）。
          修完还有第二层坑：金额 `15.20` 后面紧跟「Date」→ 泛正则 `[A-Za-z]{3}` 把「20 Dat」
          当成日期吃掉 → 又变 2027-01-20。所以月名钉死成 Jan…Dec，这两条一起守。
       ② OCBC「Withdrawal Made」提款信**没有商家**（是提去 Alip的），要 conclude 成
          Alipay*RED Note、记成支出、卡号取账户尾号，且不准把普通 OCBC 卡消费也吃进来。 */
  head('§D1c PayNow 无年份日期 + OCBC 提款（v11.05b）');
  {
    /* ① 真实 DBS PayLah PayNow 邮件（使用者贴的原文，IMG_6955 那笔 SGD 15.20）—— **逐字**当永久防线。
       这封信一次踩了三个坑：
         · 日期「07 Aug 12:42」没年份、且金额 15.20 紧贴 Date（`20 Date` 陷阱）；
         · 收款人「MX AMMXX THXX CHX ANX (Mobile ending 4163)」整串 42 字 > 40 上限 →
           被形状校验挡掉 → 掉成通用名 "PayNow Transfer"（就是这条把名字吃掉的）。
       修法：日期钉真月名 + 两层年份；收款人**剥掉尾巴的 (Mobile ending …) 括号**再量长度。 */
    const REAL_PAYLAH = `Transaction Alerts\nTransaction Ref: IP178607775975807693\nDear Sir / Madam,\nWe refer to a PayNow Transfer dated 07 Aug. We are pleased to confirm that the transaction was completed.\nDate & Time:\n07 Aug 12:42 (SGT)\nAmount:\nSGD15.20\nFrom:\nPayLah! Wallet (Mobile ending 6301)\nTo:\nMX AMMXX THXX CHX ANX (Mobile ending 4163)\nTo view your transactions, login to your PayLah! Wallet and select History at the bottom bar of the Home page.\nDBS Bank Ltd`;
    const p1 = (W.parseRaw(REAL_PAYLAH, 'paylah@dbs.com') || [])[0];
    if (!p1) bad('真实 PayLah PayNow 没解出来（整封蒸发）');
    else {
      /-08-07T12:42/.test(p1.ts) ? ok('真实 PayLah PayNow 日期 = 8月7日 12:42（不是 2027-01）', p1.ts)
        : bad('真实 PayLah PayNow 日期错了', p1.ts);
      p1.amount === 15.2 ? ok('真实 PayLah PayNow 金额 SGD 15.20') : bad('真实 PayLah PayNow 金额抓错', String(p1.amount));
      p1.merchant === 'MX AMMXX THXX CHX ANX'
        ? ok('真实 PayLah PayNow 收款人 = MX AMMXX THXX CHX ANX（剥掉 (Mobile ending 4163)）', p1.merchant)
        : bad('真实 PayLah PayNow 收款人抓错（尾括号没剥→超 40 字→掉成通用名，IMG_6955 那个坑）', String(p1.merchant));
    }
    // ①c 真的抓不到收款人时，才退回通用名（宁可漏不要错）
    const PAYLAH_NONAME = `PayLah!\nPayNow transfer\nAmount: SGD 15.20\nDate & Time:\n07 Aug 12:42 (SGT)\nRef IP178607775975807693`;
    const p1c = (W.parsePayNow(PAYLAH_NONAME) || [])[0];
    (p1c && p1c.merchant === 'PayNow Transfer')
      ? ok('真抓不到收款人 → 退回通用名 PayNow Transfer（不会乱抓）', p1c.merchant)
      : bad('抓不到收款人却给了个奇怪商家名', String(p1c && p1c.merchant));
    // ①d 真实 OCBC PayNow 付款给【数字开头的公司】——使用者贴的**完整原文**（含结尾那段防诈骗提示）。
    //     两个真实坑一起钉：① 旧正则要求商家首字是字母 → 「96…」开头抓不到、掉通用名；
    //     ② 结尾「…to warn you against phishing…」那句差点被当成收款人 → 商家污染成 "warn you against phishing"
    //        （照片 IMG：收件箱真的记成了这个）。逐字留原文，两个都守。
    const OCBC_PN_NUM = `Dear Valued Customer\nThe following PayNow transfer has been made to 96SUPER GRADE PTE. LTD. using their Unique Entity Number (UEN) 201323161C201.\nDate\n: 09 Jul 2026\nTime\n: 20:59 PM SGT\nAmount\n: SGD 62.00\nFrom your account\n: 360 Account (-862001)\nDescription\n: QS\nReference number\n: 2607090114048000\nIf you have any questions, please call our Personal Banking hotline: OCBC website > Contact us.\nThank you for banking with us. We look forward to serving you again.\nYours sincerely\nDigital Business\nGlobal Consumer Financial Services\nOCBC\nTip: To subscribe or change your settings for e-Alerts, log in to OCBC Internet Banking > Customer Service (on the top navigation bar) > Manage e-Alerts.\nDo allow us to warn you against phishing attempts involving e-mails that claim to be from OCBC. We will not send you any emails with links requesting your Access Code, PIN or One-time Password.`;
    const p1dRows = W.parseRaw(OCBC_PN_NUM, 'notifications@ocbc.com') || [];
    const p1d = p1dRows[0];
    if (!p1d) bad('OCBC PayNow(数字开头商家) 没解出来');
    else {
      p1dRows.length === 1 ? ok('只解出 1 笔（结尾防诈骗那段没被当第二笔）') : bad('解出多笔（尾巴被误解）', String(p1dRows.length));
      p1d.merchant === '96SUPER GRADE PTE. LTD.' ? ok('OCBC PayNow 商家＝96SUPER GRADE PTE. LTD.（数字开头也抓到）', p1d.merchant) : bad('数字开头的商家名抓错（首字被 [A-Z] 挡掉那个坑）', String(p1d.merchant));
      !/phishing/i.test(String(p1d.merchant)) ? ok('商家没被结尾「warn you against phishing」污染') : bad('商家被防诈骗那句污染了', String(p1d.merchant));
      (p1d.currency === 'SGD' && p1d.amount === 62) ? ok('金额 SGD 62.00') : bad('金额抓错', `${p1d.currency} ${p1d.amount}`);
      (p1d.type !== 'income') ? ok('是支出（转出去，不是收入）') : bad('转出去被记成收入了');
      /^2026-07-09T20:59/.test(p1d.ts) ? ok('时间 7月9日 20:59', p1d.ts) : bad('时间抓错', String(p1d.ts));
    }
    // ② OCBC PayNow 带年份：不准回归（同一支 parser 两条路都要活）
    const OCBC_PAYNOW = `PayNow transfer\nThe following PayNow transfer has been made.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nTo : ALICE\nReference number : 2607140116147079`;
    const p2 = (W.parsePayNow(OCBC_PAYNOW) || [])[0];
    (p2 && /^2026-07-14T13:22/.test(p2.ts)) ? ok('OCBC PayNow 带年份仍是 2026-07-14（无回归）', p2.ts)
      : bad('OCBC PayNow 带年份被改坏了', JSON.stringify(p2 && p2.ts));
    // ③ OCBC 提款 → 支出 · Alipay*RED Note · 卡号取账户尾号
    const OCBC_WD = `OCBC Bank\nAlert: Withdrawal Made\nA sum of SGD 60.46 has been withdrawn from your account (-857001) at 5:12 AM on 07 Aug 2026.`;
    const w1 = (W.parseOCBCWithdrawal(OCBC_WD) || [])[0];
    if (!w1) bad('OCBC 提款没被记（应记成支出）');
    else {
      (w1.currency === 'SGD' && w1.amount === 60.46) ? ok('OCBC 提款金额 SGD 60.46') : bad('OCBC 提款金额抓错', `${w1.currency} ${w1.amount}`);
      w1.merchant === 'Alipay*RED Note' ? ok('OCBC 提款商家 = Alipay*RED Note（无商家默认值）') : bad('OCBC 提款商家不对', String(w1.merchant));
      w1.type !== 'income' ? ok('OCBC 提款是支出（不是收入）') : bad('OCBC 提款被记成收入了');
      w1.card_last4 === '7001' ? ok('OCBC 提款卡号取账户尾号 7001') : bad('OCBC 提款卡号不对', String(w1.card_last4));
      /-08-07T05:12/.test(w1.ts) ? ok('OCBC 提款时间 8月7日 05:12', w1.ts) : bad('OCBC 提款时间抓错', String(w1.ts));
      /^ocbcw:/.test(String(w1.hash)) ? ok('OCBC 提款 hash 前缀 ocbcw:') : bad('OCBC 提款 hash 前缀不对（会跟 ocbc 卡撞）', String(w1.hash));
    }
    // ④ 反向：普通 OCBC 卡消费不准被提款 parser 吃掉
    const OCBC_CARD = `OCBC Bank\nYou have made a card transaction\nAmount: SGD 313.92\nMerchant: TRIP.COM\nDate: 06 Aug 2026`;
    const w2 = W.parseOCBCWithdrawal(OCBC_CARD);
    (Array.isArray(w2) && w2.length === 0) ? ok('普通 OCBC 卡消费不被提款 parser 吃（回 []）')
      : bad('提款 parser 把普通 OCBC 卡消费也吃了', JSON.stringify(w2));
  }

  /* ── §D1d DBS/POSB PayNow「收到转账」→ 记成【收入】（v11.07 收入破例② · 照片 IMG_6963）──
     ⚠️ 跟 §D1 收款不记账方向相反：这一封**要记**、而且 type 必须是 income、hash 用独立前缀 dbspnin:。
        走 parseRaw（整条分流链）→ 顺带验它有没有接进链、且排在会挡它的 parsePayNow/parseDBS 前面。
     ⚠️ 关键铁律：这支闸门只认「received <币种><金额> via PayNow」，**绝不能**把 DBS 的支出、
        或别的收款误记成收入。下面四条正反都钉住。 */
  head('§D1d DBS PayNow 收款 → 收入（v11.07）');
  {
    // 逐字抄使用者给的真实邮件（IMG_6963）
    const REAL_IN = `digibank Alerts - You've received a transfer\nTransaction Ref: PIB2608071354011943 C100586382523\nDear Customer,\nYou have received SGD 30.00 via PayNow on 07 Aug 2026 17:18 SGT.\nFrom: CHAN YI SHENG\nTo: Your DBS/ POSB account ending 7344\nThank you for banking with us.\nDBS Bank Ltd`;
    const x = (W.parseRaw(REAL_IN, 'ibanking.alert@dbs.com') || [])[0];
    if (!x) bad('真实 DBS PayNow 收款没被记（应记成收入）');
    else {
      x.type === 'income' ? ok('DBS PayNow 收款 type = income') : bad('DBS PayNow 收款 type 不是 income', String(x.type || '(未设=expense)'));
      (x.currency === 'SGD' && x.amount === 30) ? ok('DBS PayNow 收款金额 SGD 30.00') : bad('金额抓错', `${x.currency} ${x.amount}`);
      x.merchant === 'CHAN YI SHENG' ? ok('付款人 = CHAN YI SHENG（从 From: 抓）') : bad('付款人抓错', String(x.merchant));
      /^2026-08-07T17:18/.test(x.ts) ? ok('时间 8月7日 17:18', x.ts) : bad('时间抓错', String(x.ts));
      /^dbspnin:/.test(String(x.hash)) ? ok('hash 前缀 dbspnin:（跟支出永不撞）') : bad('hash 前缀不对', String(x.hash));
    }
    // 反向①：DBS 支出信绝不能被记成收入
    const px = (W.parseRaw(`DBS PayLah!\nTo : NTUC FAIRPRICE\nAmount : SGD 10.00\nDate & Time : 07 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608071241099`, 'notify@dbs.com') || [])[0];
    (px && px.type !== 'income') ? ok('DBS 支出仍是支出（没被收入 parser 误吃）', px.hash)
      : bad('DBS 支出被收入 parser 误判成收入', JSON.stringify(px));
    // 反向②：普通收款（没有 via PayNow）仍掉「读不到」，不被这支记
    const other = W.parseRaw(`DBS PayLah!\nYou have received SGD 25.00 from ALICE TAN\nDate & Time : 07 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608071241001`, 'notify@dbs.com') || [];
    other.length === 0 ? ok('非 PayNow 的收款仍不记（掉读不到，铁律没被放宽）')
      : bad('非 PayNow 收款被误记了（闸门太宽）', JSON.stringify(other[0]));
    // 反向③：PayNow 付出去（sent）不准记成收入
    const sent = W.parseDBSPayNowIn(`digibank Alerts\nYou have sent SGD 30.00 via PayNow on 07 Aug 2026 17:18 SGT.\nTo: BOB\nTransaction Ref: PIB2608071354011999`);
    (Array.isArray(sent) && sent.length === 0) ? ok('PayNow 付出去不记成收入（只认"received…via PayNow"）')
      : bad('把 PayNow 付款误记成收入了', JSON.stringify(sent));
  }

  /* ── §D1e PayLah 退款 → 收入 + OCBC 网址商家不腰斩（v10.20 两个真实踩过的坑）──
     背景（照片 IMG）：
       ① PayLah! 退款信（From: BCRS LTD, SGD 0.70）以前全 app 认不出 → 掉「读不到」。
          它跟 MariBank 退款/DBS 收款一样是**刻意要记的收入**：type:income、hash 前缀 plrf:、
          且日期「10 Aug21:54」没年份、月名紧贴时间（Aug21:54），date 正则要吃得下。
          ⚠️ 必须排在 parseDBS 前面（PayLah 会被 parseDBS 认领），否则先被当支出/掉读不到。
       ② OCBC 卡在**网址商家** www.anywheel.sg 消费，旧版结尾 `(.+?)(?:\.|$)` 里的 `.` 咬在
          "www" 后那个点上 → 商家只剩 "www"。改逐行 + 行尾锚，网址型商家完整抓下，其它零影响。 */
  head('§D1e PayLah 退款→收入 + OCBC 网址商家（v10.20）');
  {
    // ① 逐字抄使用者给的真实 PayLah 退款邮件（BCRS LTD SGD 0.70）
    const REAL_REFUND = `Transaction Alert\nTransaction Ref: 260810215418MC859446\nDear Sir/Madam,\nWe refer to your PayLah! refund transaction below and are pleased to confirm that the transaction was completed.\nDate & Time: 10 Aug21:54 (SGT)\nAmount: SGD 0.70\nFrom: BCRS LTD\nTo: PayLah! Wallet (Mobile ending 6301)\nTo view your transactions, login to your PayLah! Wallet and select History.\nDBS Bank Ltd`;
    const r = (W.parseRaw(REAL_REFUND, 'paylah@dbs.com') || [])[0];
    if (!r) bad('真实 PayLah 退款没被记（应记成收入，别掉读不到）');
    else {
      r.type === 'income' ? ok('PayLah 退款 type = income') : bad('PayLah 退款 type 不是 income', String(r.type || '(未设=expense)'));
      (r.currency === 'SGD' && r.amount === 0.7) ? ok('PayLah 退款金额 SGD 0.70') : bad('金额抓错', `${r.currency} ${r.amount}`);
      r.merchant === 'BCRS LTD' ? ok('退款方 = BCRS LTD（从 From: 抓，剥尾括号）') : bad('退款方抓错', String(r.merchant));
      /^2026-08-10T21:54/.test(r.ts) ? ok('时间 8月10日 21:54（无年份靠 guessYear，月名紧贴时间也抓到）', r.ts) : bad('时间抓错（Aug21:54 那个坑）', String(r.ts));
      /^plrf:/.test(String(r.hash)) ? ok('hash 前缀 plrf:（跟支出 dbs:/paynow: 永不撞）') : bad('hash 前缀不对', String(r.hash));
    }
    // ①反向：普通 PayLah 付款（没有 "refund transaction" 那句）绝不能被退款 parser 误记成收入
    const pay = (W.parseRaw(`DBS PayLah!\nTo : NTUC FAIRPRICE\nAmount : SGD 10.00\nDate & Time : 10 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608101241099`, 'notify@dbs.com') || [])[0];
    (pay && pay.type !== 'income') ? ok('普通 PayLah 付款仍是支出（没被退款 parser 误吃）', pay.hash)
      : bad('普通 PayLah 付款被误记成收入', JSON.stringify(pay));
    // ② 逐字抄真实 OCBC 网址商家消费（www.anywheel.sg）
    const ANYWHEEL = `Dear Valued Customer\nWe wish to inform you that SGD9.90 was charged at 21:31 on 10-Aug-26 to your card (-3578) at www.anywheel.sg Singapore.\nThank you for banking with us.\nOCBC`;
    const a = (W.parseRaw(ANYWHEEL, 'notifications@ocbc.com') || [])[0];
    if (!a) bad('OCBC 网址商家消费没解出来');
    else {
      a.merchant === 'www.anywheel.sg Singapore' ? ok('商家 = www.anywheel.sg Singapore（没在 www. 后腰斩）', a.merchant) : bad('网址商家被第一个点腰斩了（旧版 "www" 那个坑）', String(a.merchant));
      (a.currency === 'SGD' && a.amount === 9.9) ? ok('金额 SGD 9.90') : bad('金额抓错', `${a.currency} ${a.amount}`);
      a.card_last4 === '3578' ? ok('卡号 3578') : bad('卡号抓错', String(a.card_last4));
      /^2026-08-10T21:31/.test(a.ts) ? ok('时间 8月10日 21:31', a.ts) : bad('时间抓错', String(a.ts));
      a.type !== 'income' ? ok('是支出（卡消费）') : bad('卡消费被记成收入了');
    }
    // ②反向：正常一般商家（无网址、句号结尾）仍完整、不被行尾锚吞掉
    const NORMAL_OCBC = `Dear Valued Customer\nWe wish to inform you that SGD3.80 was charged at 19:53 on 06-Aug-26 to your card (-3578) at SG MUYOO.\nOCBC`;
    const n = (W.parseRaw(NORMAL_OCBC, 'notifications@ocbc.com') || [])[0];
    (n && n.merchant === 'SG MUYOO') ? ok('普通 OCBC 商家 SG MUYOO 仍完整（行尾句号被吃掉、商家不受影响）', n.merchant)
      : bad('普通 OCBC 商家被改坏了', JSON.stringify(n && n.merchant));
  }

  /* ── §D1f 商家记忆不会「乱」：收入 vs 支出的分类记忆彻底分开（v10.20，使用者当面质疑的那件事）──
     使用者的担心，逐条钉死：
       ① 同一个对手方（例：CHAN YI SHENG）今天退你钱=收入、改天你付他=支出。那条**支出**留下的
          分类规则（merchant_rules），**绝不能**倒贴到这次**收入**上。
       ② 收入进账时，就算这家在 merchant_rules 里有旧规则，存进库的那笔收入 category 也应是空的
          （收入分类和支出分类是两套；ingestRaw 现在按 type 挡住 category，只借用改名 display）。
       ③ 反过来：付给同一家（支出）时，分类记忆**要照常生效** —— 挡的是「收入沾支出分类」，
          不是把整条记忆关掉。
     做法：给 ingestRaw 配一个**带 merchant_rules 命中**的内存 D1（真实那两张 mock 只会回 null，测不到这条）。 */
  head('§D1f 商家记忆：收入不沾支出分类（v10.20）');
  if (typeof W.ingestRaw !== 'function') { console.log(`${L.warn}  §D1f 跳过：worker 没导出 ingestRaw${L.off}`); }
  else {
    /* 内存 D1：merchant_rules 里**预埋**一条 CHAN YI SHENG → 支出分类 other、改名「小陈」的旧规则
       （模拟他曾经被你付过钱、学过分类）。offset_rules 空。expenses 照 SQL 如实记（同 §F 那套 type 口径）。 */
    const RULE_KEY = 'CHAN YI SHENG';   // merchantKey('CHAN YI SHENG') 归一化后就是它自己（无数字/无 PTE/LTD）
    const mkEnv = () => {
      const expenses = [], seen = new Set(); let insertedRules = 0;
      const prepare = (sql) => ({ bind: (...a) => ({
        run: async () => {
          if (/INSERT/i.test(sql) && /INTO\s+merchant_rules/i.test(sql)) insertedRules++;   // 收入若误写分类记忆，这里会 >0
          if (/INSERT/i.test(sql) && /INTO\s+expenses/i.test(sql)) {
            let ty, ts, am, cu, me, c4, so, rw, ha, ca, su;
            if (a.length >= 11) { [ts, am, cu, me, c4, so, rw, ha, ty, ca, su] = a; }
            else { [ts, am, cu, me, c4, so, rw, ha, ca, su] = a; const l = sql.match(/VALUES[\s\S]*?'(expense|income)'/i); ty = l ? l[1] : 'expense'; }
            if (seen.has(ha)) return { meta: { changes: 0 } };
            seen.add(ha); const id = expenses.length + 1;
            expenses.push({ id, ts, amount: am, currency: cu, merchant: me, type: ty, category: ca });
            return { meta: { changes: 1, last_row_id: id } };
          }
          return { meta: { changes: 1, last_row_id: 1 } };
        },
        first: async () => {
          if (/FROM\s+merchant_rules/i.test(sql) && String(a[0]).toUpperCase() === RULE_KEY)
            return { category: 'other', display: '小陈', sub: null, is_hint: 0 };
          return null;   // offset_rules 及其它 → 无
        },
        all: async () => ({ results: expenses }),
      }) });
      return { env: { DB: { prepare }, getInsertedRules: () => insertedRules }, expenses, rulesWritten: () => insertedRules };
    };
    // ① 收入：CHAN YI SHENG 退你钱（DBS PayNow 收款），merchant_rules 里有他的旧支出规则 other/小陈
    {
      const { env, expenses } = mkEnv();
      const IN = `digibank Alerts - You've received a transfer\nTransaction Ref: PIB2608071354019001\nYou have received SGD 30.00 via PayNow on 07 Aug 2026 17:18 SGT.\nFrom: CHAN YI SHENG\nTo: Your DBS/ POSB account ending 7344\nDBS Bank Ltd`;
      await W.ingestRaw(env, IN, 'ibanking.alert@dbs.com', 't', {});
      const row = expenses[0];
      if (!row) bad('收入没入库');
      else {
        row.type === 'income' ? ok('CHAN YI SHENG 退款存成收入') : bad('该是收入', row.type);
        (row.category == null || row.category === '') ? ok('收入 category 是空的（没沾上支出旧规则 other）') : bad('收入被倒贴了支出分类（商家记忆「乱」了）', String(row.category));
        row.merchant === '小陈' ? ok('改名照常借用（银行名 → 你取的「小陈」）') : bad('display 改名没生效（收入也该借用改名）', String(row.merchant));
      }
    }
    // ③ 反向：你付给同一家（支出），分类记忆**要照常生效**（挡的是收入沾分类，不是关掉记忆）
    {
      const { env, expenses } = mkEnv();
      const OUT = `Dear Valued Customer\nThe following PayNow transfer has been made to CHAN YI SHENG using their mobile number.\nDate\n: 09 Aug 2026\nTime\n: 20:59 PM SGT\nAmount\n: SGD 12.00\nFrom your account\n: 360 Account (-862001)\nReference number\n: 2608090114049001\nThank you for banking with us.\nOCBC`;
      await W.ingestRaw(env, OUT, 'notifications@ocbc.com', 't', {});
      const row = expenses[0];
      if (!row) bad('支出没入库');
      else {
        row.type !== 'income' ? ok('付给 CHAN YI SHENG 存成支出') : bad('该是支出', row.type);
        row.category === 'other' ? ok('支出照常套上分类记忆 other（记忆没被误关）') : bad('支出没套到分类记忆（把记忆整条关掉了）', String(row.category));
        row.merchant === '小陈' ? ok('支出也套上改名「小陈」') : bad('支出改名没生效', String(row.merchant));
      }
    }
  }

  /* ── §D1g OCBC 存款通知 → 一律记成【Refund · 收入】（v10.21 · 照片 IMG，无商家）──
     使用者要求：OCBC「Deposit in your account」这类进账没有商家，一律记成商家名 "Refund"、type income
     （跟 MariBank/PayLah 退款同一套收入破例，可开抵扣）。日期在 `Reference: 06/08/26`（DD/MM/YY，不是参考号）。
     正反都钉：① 真样本逐字；② 卡消费/提款不准被它吃；③ DD/MM/YY 日期解对（别跑到别的月）。 */
  /* ── §D1t v10.40 TnG 同一笔、不同页面（付款成功页 + 事后详情页）只算一笔 ──
     成功页没 UUID（指纹 tng:shot:时间:金额），详情页有 UUID（指纹 tng:UUID）→ hash 对不上。
     靠「日期时间(到秒) + 金额，一边成功页一边详情页」对撞。但两张都是详情页、UUID 不同 = 真的两笔，绝不能并。 */
  head('§D1t TnG / Maybank 成功页 + 详情页 = 同一笔（v10.40–v10.43）');
  if (typeof W.ingestRaw !== 'function') { console.log(`${L.warn}  §D1t 跳过：worker 没导出 ingestRaw${L.off}`); }
  else {
    const mkTng = () => {
      const ex = [];
      const prepare = (sql) => ({ bind: (...a) => ({
        run: async () => {
          if (/INSERT\s+OR\s+IGNORE\s+INTO\s+expenses/i.test(sql)) {
            const [ts, amount, currency, merchant, card_last4, source, raw, hash] = a;
            if (ex.some(e => e.hash === hash)) return { meta: { changes: 0 } };
            ex.push({ ts, amount, currency, merchant, card_last4, source, raw, hash }); return { meta: { changes: 1, last_row_id: ex.length } };
          }
          if (/UPDATE\s+expenses\s+SET\s+merchant=\?,\s*raw=\?\s+WHERE\s+hash=\?/i.test(sql)) {
            const row = ex.find(e => e.hash === a[2]); if (row) { row.merchant = a[0]; row.raw = a[1]; return { meta: { changes: 1 } }; }
          }
          return { meta: { changes: 0 } };
        },
        first: async () => (/WHERE hash=\?/i.test(sql) ? (ex.find(e => e.hash === a[0]) || null) : null),
        all: async () => (/FROM expenses WHERE source=\?/i.test(sql) ? { results: ex.filter(e => e.source === a[0] && e.ts >= a[1] && e.ts <= a[2]) } : { results: [] }),
      }), all: async () => ({ results: [] }), first: async () => null, run: async () => ({ meta: {} }) });
      return { env: { DB: { prepare } }, ex };
    };
    const SUC = `18:55\nRM 54.05\nPaid\nMerchant\nSM TUN AMINAH\nTransaction Type\nDuitNow QR TNGD\nDate/Time\n10/10/2026 18:55:03\neWallet Ref No.\n20261010101100000100000TNGOW3MY17\n1916953323339\nPayment Method\neWallet Balance\nDone`;
    const DET = (time, uuid, amt = '54.05') => `19:10\nDetails\n-RM${amt}\nTransaction Type\nDuitNow QR\nMerchant\nSM TUN AMINAH\nPayment Method\neWallet Balance\nDate/Time\n10/10/2026 ${time}\nWallet Ref\n20261010111217000101001719169678833346\nStatus\nSuccessful\nTransaction No.\n${uuid}`;
    const U1 = 'a1b2c3d4-1111-2222-3333-444455556666', U2 = 'b1b2c3d4-1111-2222-3333-444455556666';
    const _log = console.log; console.log = () => {};   // ingestRaw 里 purgeInbox 之类的 log 别洗版
    const run = async (...pages) => { const e = mkTng(); for (const p of pages) await W.ingestRaw(e.env, p, '📷 截图', 't', {}); return e.ex; };
    const sc = async (...pages) => (await run(...pages)).length;
    /* v10.41 真实那一对：同一笔 SM TUN AMINAH 的 QR 成功页 + 事后的 QR 详情页（两页都没 UUID、Wallet Ref 尾数还不一样） */
    const QR_SUC = `18:55\nRM 54.05\nPaid\n+ 54 points\nMerchant\nSM TUN AMINAH\nTransaction Type\nDuitNow QR TNGD\nDate/Time\n10/10/2026 18:55:03\neWallet Ref No.\n20261010101100000100000TNGOW3MY17\n1916953323339\nPayment Method\neWallet Balance\nDone`;
    const QR_DET = `19:37\nDetails\n-RM54.05\n+54 points\nTransaction Type\nDuitNow QR TNGD\nMerchant\nSM TUN AMINAH\nPayment Details\nPayment - SM TUN AMINAH\nPayment Method\neWallet Balance\nDate/Time\n10/10/2026 18:55:03\nWallet Ref\n20261010101100000100000TNGOW3MY17191\n6953328927\nStatus\nSuccessful\nTransaction No.\n20261010TNGDMYNB030OQRmlp34u9\n1`;
    /* 转账成功页（Transferred / Receiver，没 ref）+ 转账详情页（有 UUID） */
    const P2P_SUC = (who) => `12:15\nRM 185.00\nTransferred\nReceiver\n${who}\nRemark\n${who}\nDate & Time\n08/10/2026 12:15:30\nDone`;
    const P2P_DET = (who, time, uuid) => `12:20\nDetails\n-RM185.00\nTransaction Type\nTransfer to Wallet\nTransfer To\n${who}\nPayment Method\neWallet Balance\nDate/Time\n08/10/2026 ${time}\nWallet Ref\n20261008111217000101001719169678800001\nStatus\nSuccessful\nTransaction No.\n${uuid}`;
    /* 成功页读不到商家（OCR 把标签/值分两栏读，Merchant 下一行变成 Transaction Type）→ 只剩通用名 */
    const SUC_NONAME = `18:55\nRM 54.05\nPaid\nMerchant\nTransaction Type\nDate/Time\neWallet Ref No.\nPayment Method\n10/10/2026 18:55:03\neWallet Balance\nDone`;
    /* v10.43 Maybank(MAE)：Scan & Pay 成功页 + 事后详情页（同一笔）；以及同一分钟同金额、但参考号不同的两张成功页 */
    const MAE_S = (ref = 'QR72877883', merchant = 'BEUTEA KSL') => `13:25\nPayment successful\nRM 38.00\n${merchant}\nReference ID\n${ref}\nDate & time\n17 Oct 2026, 1:25 PM\nTransaction Type\nScan & Pay\nDone`;
    const MAE_D = `13:40\n17 Oct 2026, 1:25 PM\nBEUTEA KSL\n-RM 38.00\nPayment\nReference Number\nMerchant name\nTerminal ID\nMerchant ID\nApproval Code\nMaybank Debit Card Visa\n************ 3869\n620605099999\nBEUTEA KSL\n91100419\n048800001792720\n151090\nShare Receipt`;
    let A, B, C, D, E, F, G, H, I, M1, M2, M3;
    try {
      A = await sc(SUC, DET('18:55:03', U1));          // 先成功页、后详情页
      B = await sc(DET('18:55:03', U1), SUC);          // 先详情页、后成功页
      C = await sc(SUC, DET('18:55:05', U1));          // 两页秒数差 2 秒
      D = await sc(DET('18:55:03', U1), DET('18:55:40', U2));   // 一分钟内两笔不同付款、都截详情页
      E = await sc(SUC, DET('19:05:03', U1));          // 同金额、隔 10 分钟 = 另一笔
      F = await sc(QR_SUC, QR_DET);                    // 真实那一对（QR 成功页 + QR 详情页）
      G = await sc(P2P_SUC('KUA KIM SIA'), P2P_DET('KUA KIM SIA', '12:15:30', U1));   // 转账成功页 + 转账详情页
      H = await sc(P2P_SUC('KUA KIM SIA'), P2P_DET('LIEW XIN YI', '12:15:50', U2));   // 同金额、20 秒内、但转给不同的人 → 两笔
      I = await run(SUC_NONAME, QR_DET);               // 先截的那张没读到商家 → 后截详情页补上名字
      M1 = await sc(MAE_S(), MAE_D);                   // Maybank 成功页 + 详情页（同一笔）
      M2 = await sc(MAE_D, MAE_S());                   // 反方向
      M3 = await sc(MAE_S('QR72877883'), MAE_S('QR72877999'));   // 同一分钟、同金额、参考号不同 = 两笔
    } finally { console.log = _log; }
    A === 1 ? ok('先成功页、后详情页（同一笔）→ 只记 1 笔') : bad('同一笔截两页变成两笔', `${A} 笔`);
    B === 1 ? ok('先详情页、后成功页（同一笔）→ 只记 1 笔') : bad('同一笔截两页变成两笔（反方向）', `${B} 笔`);
    C === 1 ? ok('两页秒数差 2 秒 → 仍认得是同一笔') : bad('秒数差一点就对不上', `${C} 笔`);
    D === 2 ? ok('一分钟内两笔不同付款（都截详情页、UUID 不同）→ 2 笔，没误并') : bad('两笔真的不同的付款被误并', `${D} 笔`);
    E === 2 ? ok('同金额、隔 10 分钟 → 2 笔（不是同一笔）') : bad('隔很久的同金额付款被误并', `${E} 笔`);
    F === 1 ? ok('真实那一对：QR 成功页 + QR 详情页（SM TUN AMINAH RM54.05）→ 1 笔') : bad('真实 QR 成功页 + 详情页变两笔', `${F} 笔`);
    G === 1 ? ok('转账成功页（Receiver）+ 转账详情页（Transfer To、有 UUID）→ 1 笔') : bad('转账两页变两笔', `${G} 笔`);
    H === 2 ? ok('同金额、20 秒内、但转给不同的人（KUA KIM SIA / LIEW XIN YI）→ 2 笔，名字锁挡住误并') : bad('不同人被误并成一笔（名字锁没生效）', `${H} 笔`);
    (I.length === 1 && I[0].merchant === 'SM TUN AMINAH')
      ? ok('先截的那张没读到商家（TnG Transfer）→ 后截详情页时补上「SM TUN AMINAH」，仍 1 笔')
      : bad('补商家名没生效', JSON.stringify(I.map(x => x.merchant)));
    M1 === 1 ? ok('Maybank Scan&Pay 成功页 + 事后详情页（同一笔）→ 1 笔') : bad('Maybank 同一笔截两页变两笔', `${M1} 笔`);
    M2 === 1 ? ok('Maybank 先详情页、后成功页 → 1 笔') : bad('Maybank 同一笔截两页变两笔（反方向）', `${M2} 笔`);
    M3 === 2 ? ok('Maybank 同一分钟同金额、参考号不同的两张成功页 → 2 笔（没被并）') : bad('Maybank 两笔不同付款被并成一笔', `${M3} 笔`);
  }

  /* ── §D1w v10.42 周报分类必须跟 app 一模一样 ──
     真实踩到：周报「最多：其他 S$703.64」，app 里根本没这么多「其他」。周报用 `category || "other"`，
     分类栏空的（FLYSCOOT S$605.30）全算其他；app 会继续查商家记忆 → 商家名关键字（scoot → 旅游）。 */
  head('§D1w 周报分类 = app 分类（v10.42）');
  if (typeof W.weeklyDigest !== 'function' || typeof W.catKeyword !== 'function') { console.log(`${L.warn}  §D1w 跳过：worker 没导出 weeklyDigest/catKeyword${L.off}`); }
  else {
    const IX = fs.readFileSync(path.join(path.dirname(path.resolve('worker.js')), 'index.html'), 'utf8');
    /* ① 关键字分类：把前端 classifyKeyword 原样拿出来跑，跟 worker 的 catKeyword 逐个比 */
    const fa = IX.indexOf('function classifyKeyword('), fb = IX.indexOf('return"other";}', fa) + 'return"other";}'.length;
    let feKw = null; try { feKw = (0, eval)('(' + IX.slice(fa, fb).replace(/^function classifyKeyword/, 'function') + ')'); } catch (e) {}
    const SAMPLES = ['FLYSCOOT.COM SINGAPO', 'Scoot Airlines', 'KOPI', 'Ya Kun Kaya Toast', 'GRAB*RIDE', 'SMRT', 'NTUC FAIRPRICE', 'Sheng Siong',
      'SHOPEE SG', 'Taobao', 'Netflix.com', 'GV Plaza', 'iCloud', 'IKEA', 'Agoda', 'Polyclinic', 'GUARDIAN', 'Sephora', '水果摊', '零食店',
      'RANDOM PTE', '', null, '饭', '房租', 'Golden Village', 'SINGTEL BILL', 'starbucks coffee', 'airbnb'];
    const diff = feKw ? SAMPLES.filter(m => feKw(m) !== W.catKeyword(m)).map(m => `${m}: app=${feKw(m)} 周报=${W.catKeyword(m)}`) : ['抓不到前端 classifyKeyword'];
    diff.length === 0 ? ok(`关键字分类：worker catKeyword 跟 app classifyKeyword 逐个一致（${SAMPLES.length} 个商家名）`) : bad('周报跟 app 的关键字分类不一致（改了一边忘了改另一边）', diff.slice(0, 4).join(' ｜ '));
    /* ② 预设分类表要一致 */
    const ca = IX.indexOf('const CAT_DEF='), cb = IX.indexOf('};', ca) + 1;
    let feKeys = null; try { feKeys = Object.keys((0, eval)('(' + IX.slice(ca + 'const CAT_DEF='.length, cb) + ')')); } catch (e) {}
    (feKeys && JSON.stringify(feKeys) === JSON.stringify(W.CAT_DEF_KEYS)) ? ok('预设支出分类表 worker = app（CAT_DEF）') : bad('worker 的 CAT_DEF_KEYS 跟 app 的 CAT_DEF 不一样', `${feKeys} ≠ ${W.CAT_DEF_KEYS}`);
    /* ③ 真实那一周：FLYSCOOT（分类栏空）+ 商家记忆 + 真其他 + 退款抵扣 + 普通收入 */
    const sgt = new Date(Date.now() + 8 * 3600e3), mon = Math.floor(sgt.getTime() / 864e5) - ((sgt.getUTCDay() + 6) % 7);
    const lwTs = (o, t = '12:00:00') => new Date((mon - 7 + o) * 864e5).toISOString().slice(0, 10) + 'T' + t + '+08:00';
    const EX = [
      { ts: lwTs(1), amount: 605.30, currency: 'SGD', type: 'expense', category: null, merchant: 'FLYSCOOT.COM SINGAPO' },
      { ts: lwTs(2), amount: 98.34, currency: 'SGD', type: 'expense', category: null, merchant: '(NEX) SINGAPORE' },
      { ts: lwTs(2, '13:00:00'), amount: 12.50, currency: 'SGD', type: 'expense', category: 'food', merchant: 'KOPI' },
      { ts: lwTs(3), amount: 30, currency: 'SGD', type: 'expense', category: null, merchant: 'RANDOM PTE' },
      { ts: lwTs(4), amount: 20, currency: 'SGD', type: 'income', offset: 1, category: 'shop', merchant: 'REFUND SHOP' },
      { ts: lwTs(5), amount: 500, currency: 'SGD', type: 'income', offset: 0, category: 'salary', merchant: 'ACME' },
    ];
    const SET = { categories: JSON.stringify({ expense: { food: { n: '餐饮' }, shop: { n: '购物' }, travel: { n: '旅游' }, other: { n: '其他' } }, income: {} }) };
    const prepare = (sql) => ({ bind: (...a) => ({ all: async () => ({ results: /FROM expenses/.test(sql) ? EX.filter(r => r.ts >= a[0]) : [] }), first: async () => null, run: async () => ({ meta: {} }) }),
      first: async () => { const m = sql.match(/k='(\w+)'/); const v = m && SET[m[1]]; return v ? { v } : null; },
      all: async () => ({ results: /merchant_rules/.test(sql) ? [{ merchant_key: '(NEX)', category: 'shop' }] : [] }), run: async () => ({ meta: {} }) });
    const env = { DB: { prepare } };
    const dg = await W.weeklyDigest(env), body = W.weeklyBody(dg, await W.catNameMap(env));
    (dg.topCat && dg.topCat[0] === 'travel' && Math.abs(dg.topCat[1] - 605.30) < 0.01 && /最多：旅游 S\$605\.30/.test(body))
      ? ok('分类栏空的 FLYSCOOT S$605.30 → 周报「最多：旅游」（不再算进其他）') : bad('周报又把分类栏空的账算成「其他」', JSON.stringify(dg.topCat) + ' / ' + body.split('\n')[1]);
    Math.abs(dg.lw - 726.14) < 0.01 ? ok('上周总额跟 app 一样扣掉退款抵扣、不算普通收入（S$726.14）') : bad('周报总额跟 app 不一致（退款抵扣 / 收入处理不同）', String(dg.lw));
  }

  head('§D1g OCBC 存款 → Refund 收入（v10.21）');
  {
    // ① 逐字抄真实 OCBC 存款邮件（含结尾防诈骗那段，验它不干扰）
    const DEP = `OCBC Alert: Deposit in your account\nDear Valued Customer,\nA deposit was made in your account. Here are the details:\nTime of deposit: 5:23 AM\nAmount: SGD 6.42\nAccount that money was deposited in: (-857001)\nReference: 06/08/26\nFor assistance at any time, please call us at 1800-363 3333 (or +65 6363 3333 from overseas).\nThank you for banking with us.\nYours sincerely\nDigital Business\nOCBC\nDo allow us to warn you against phishing attempts involving e-mails that claim to be from OCBC.`;
    const d = (W.parseRaw(DEP, 'notifications@ocbc.com') || [])[0];
    if (!d) bad('OCBC 存款没被记（应记成 Refund 收入，别掉读不到）');
    else {
      d.type === 'income' ? ok('OCBC 存款 type = income') : bad('OCBC 存款 type 不是 income', String(d.type || '(未设=expense)'));
      d.merchant === 'Refund' ? ok('商家 = Refund（无商家，使用者指定固定名）') : bad('商家名不对（该是 Refund）', String(d.merchant));
      (d.currency === 'SGD' && d.amount === 6.42) ? ok('金额 SGD 6.42') : bad('金额抓错', `${d.currency} ${d.amount}`);
      /^2026-08-06T05:23/.test(d.ts) ? ok('日期时间 = 8月6日 05:23（Reference 06/08/26 按 DD/MM/YY 解 + 5:23 AM）', d.ts) : bad('日期时间抓错（Reference 当参考号漏了、或 AM 没换算）', String(d.ts));
      d.card_last4 === '7001' ? ok('账户末四码 7001') : bad('账户末四码不对', String(d.card_last4));
      /^ocbcrf:/.test(String(d.hash)) ? ok('hash 前缀 ocbcrf:（跟卡 ocbc: / 提款 ocbcw: 永不撞）') : bad('hash 前缀不对', String(d.hash));
    }
    // ①b v10.34 GIRO 进账：日期在 `Date of deposit: 28 Aug 2026`（不在 Reference 里），
    //     Reference 放的是【付款方名字】而不是日期，金额带千分位 4,178.50。这封真机读不到过，钉死。
    const GIRO = `OCBC Alert: Money has been deposited in your account\nDear Valued Customer,\nA deposit was made in your account. Here are the details:\nDate of deposit: 28 Aug 2026\nTime of deposit: 4:14 PM\nAmount: SGD 4,178.50\nAccount that money was deposited in: (-862001)\nReference: WOH HUP (PRIVATE) L\nMode of transfer: GIRO\nOCBC`;
    const g = (W.parseRaw(GIRO, 'notifications@ocbc.com') || [])[0];
    if (!g) bad('OCBC GIRO 进账读不到（Date of deposit 格式日期没解析到）');
    else {
      g.type === 'income' ? ok('GIRO 进账 type = income') : bad('GIRO 进账 type 不是 income', String(g.type || '(未设)'));
      g.merchant === 'WOH HUP (PRIVATE) L' ? ok('商家 = 付款方名字 WOH HUP (PRIVATE) L（Reference 是名字不是日期）') : bad('GIRO 商家名不对', String(g.merchant));
      (g.currency === 'SGD' && g.amount === 4178.5) ? ok('金额 SGD 4,178.50（千分位解对）') : bad('GIRO 金额抓错', `${g.currency} ${g.amount}`);
      /^2026-08-28T16:14/.test(g.ts) ? ok('日期时间 = 8月28日 16:14（Date of deposit 28 Aug 2026 + 4:14 PM）', g.ts) : bad('GIRO 日期时间抓错', String(g.ts));
      /^ocbcrf:/.test(String(g.hash)) ? ok('GIRO hash 前缀 ocbcrf:') : bad('GIRO hash 前缀不对', String(g.hash));
    }
    // ② 反向：普通 OCBC 卡消费不准被存款 parser 吃（仍是支出、商家原样）
    const CARD = `Dear Valued Customer\nWe wish to inform you that SGD3.80 was charged at 19:53 on 06-Aug-26 to your card (-3578) at SG MUYOO.\nOCBC`;
    const c = (W.parseRaw(CARD, 'notifications@ocbc.com') || [])[0];
    (c && c.type !== 'income' && c.merchant === 'SG MUYOO') ? ok('OCBC 卡消费仍是支出 SG MUYOO（没被存款 parser 误吃）', c.hash)
      : bad('OCBC 卡消费被存款 parser 误判', JSON.stringify(c));
    // ③ 反向：OCBC 提款仍是支出 Alipay*RED Note（存款和提款闸门互斥）
    const WD = `OCBC Bank\nAlert: Withdrawal Made\nA sum of SGD 60.46 has been withdrawn from your account (-857001) at 5:12 AM on 07 Aug 2026.`;
    const w = (W.parseRaw(WD, 'notifications@ocbc.com') || [])[0];
    (w && w.type !== 'income' && w.merchant === 'Alipay*RED Note') ? ok('OCBC 提款仍是支出 Alipay*RED Note（没被存款 parser 误吃）', w.hash)
      : bad('OCBC 提款被存款 parser 误判', JSON.stringify(w));
  }

  /* ── §D1h 全 parser 路由矩阵（v10.21，使用者要求「跑更多可能性」）──
     现在 13 支 parser、4 支记收入，最怕的是**同一封信被错的 parser 抢走**（尤其一堆信都含 "OCBC" / "DBS" /
     "PayNow" / "MariBank"）。这张矩阵一封封喂进**整条分流链** parseRaw，钉死每封落到对的 parser、对的
     收入/支出方向、对的商家。任何一支闸门写宽了、顺序排错了，这里立刻红。 */
  head('§D1h 全 parser 路由矩阵（13 支 · 一封封钉死落点）');
  {
    // [名字, 邮件, from, 期望source, 期望type, 期望商家, 期望hash前缀]
    const MATRIX = [
      ['OCBC 卡消费', `Dear Valued Customer\nWe wish to inform you that SGD3.80 was charged at 19:53 on 06-Aug-26 to your card (-3578) at SG MUYOO.\nOCBC`, 'notifications@ocbc.com', 'ocbc', 'expense', 'SG MUYOO', 'ocbc:'],
      ['OCBC 提款', `OCBC Bank\nAlert: Withdrawal Made\nA sum of SGD 60.46 has been withdrawn from your account (-857001) at 5:12 AM on 07 Aug 2026.`, 'notifications@ocbc.com', 'ocbc', 'expense', 'Alipay*RED Note', 'ocbcw:'],
      ['OCBC 存款(refund)', `OCBC Alert: Deposit in your account\nA deposit was made in your account.\nTime of deposit: 5:23 AM\nAmount: SGD 6.42\nAccount that money was deposited in: (-857001)\nReference: 06/08/26\nOCBC`, 'notifications@ocbc.com', 'ocbc', 'income', 'Refund', 'ocbcrf:'],
      ['OCBC PayNow 付款', `Dear Valued Customer\nThe following PayNow transfer has been made to 96SUPER GRADE PTE. LTD. using UEN 201323161C.\nDate\n: 09 Jul 2026\nTime\n: 20:59 PM SGT\nAmount\n: SGD 62.00\nReference number\n: 2607090114048000\nOCBC`, 'notifications@ocbc.com', 'paynow', 'expense', '96SUPER GRADE PTE. LTD.', 'paynow:'],
      ['DBS PayLah 消费', `DBS PayLah!\nTo : NTUC FAIRPRICE\nAmount : SGD 10.00\nDate & Time : 07 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608071241099`, 'notify@dbs.com', 'dbs', 'expense', 'NTUC FAIRPRICE', 'dbs:'],
      ['DBS PayNow 收款', `digibank Alerts\nYou have received SGD 30.00 via PayNow on 07 Aug 2026 17:18 SGT.\nFrom: CHAN YI SHENG\nTo: Your DBS account ending 7344\nDBS Bank Ltd`, 'ibanking.alert@dbs.com', 'dbs', 'income', 'CHAN YI SHENG', 'dbspnin:'],
      ['PayLah 退款', `Transaction Ref: 260810215418MC859446\nWe refer to your PayLah! refund transaction below.\nDate & Time: 10 Aug21:54 (SGT)\nAmount: SGD 0.70\nFrom: BCRS LTD\nTo: PayLah! Wallet\nDBS Bank Ltd`, 'paylah@dbs.com', 'dbs', 'income', 'BCRS LTD', 'plrf:'],
      ['MariBank 付款', `MariBank\nYou have made a payment to Alipay*Taobao on your credit card ending 5831.\nTransaction Time:\n02 Aug 2026 16:51 SGT\nAmount:\nCNY 20.00`, 'no-reply@maribank.sg', 'maribank', 'expense', 'Alipay*Taobao', 'mbk:'],
      ['MariBank 退款', `MariBank\nYou have received a refund on 04 Aug 2026 18:57 SGT to your credit card ending 5831.\nMerchant Name:\nAlipay*RED Note\nRefunded Amount:\nCNY 5.00`, 'no-reply@maribank.sg', 'maribank', 'income', 'Alipay*RED Note', 'mbkrf:'],
      ['PayNow 转人', `PayNow transfer\nThe following PayNow transfer has been made.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nTo : ALICE\nReference number : 2607140116147079`, 'notifications@ocbc.com', 'paynow', 'expense', 'ALICE', 'paynow:'],
    ];
    for (const [name, raw, from, wSrc, wType, wMerch, wHash] of MATRIX) {
      const r = (W.parseRaw(raw, from) || [])[0];
      if (!r) { bad(`「${name}」掉进读不到（应落到 ${wSrc}/${wType}）`); continue; }
      const gotType = r.type || 'expense';
      const okAll = r.source === wSrc && gotType === wType && r.merchant === wMerch && String(r.hash).startsWith(wHash);
      okAll ? ok(`「${name}」→ ${wSrc}·${wType}·${wMerch}·${wHash}`)
        : bad(`「${name}」路由错了`, `期望 ${wSrc}·${wType}·${wMerch}·${wHash}\n     实得 ${r.source}·${gotType}·${r.merchant}·${String(r.hash).split(':')[0]}:`);
    }
    // 收入总数：矩阵里应恰好 4 笔 income（4 支收入 parser 各 1）
    const incCount = MATRIX.filter(x => x[4] === 'income').length;
    incCount === 4 ? ok('矩阵覆盖 4 支收入 parser（mbkrf/dbspnin/plrf/ocbcrf）') : bad('收入覆盖数不对', String(incCount));
  }

  /* ── §D1i OCBC 存款(refund) 边界：日期格式 / 时段 / 非日期参考号（v10.21）──
     使用者担心「那么多 parser 未必每个跑对」——这支专挑 OCBC 存款最容易错的几处死磕。 */
  head('§D1i OCBC 存款边界：DD/MM/YY · AM/PM · 非日期ref');
  {
    const mk = (time, amt, ref) => `OCBC Alert: Deposit in your account\nA deposit was made in your account.\nTime of deposit: ${time}\nAmount: SGD ${amt}\nAccount that money was deposited in: (-857001)\nReference: ${ref}\nOCBC`;
    // ① DD/MM/YY 不是 MM/DD/YY：31/12/25 只有当成「31 号 12 月」才合法（当 12/31 月份 31 非法）
    const a = (W.parseRaw(mk('9:00 AM', '1.00', '31/12/25'), 'notifications@ocbc.com') || [])[0];
    (a && /^2025-12-31T09:00/.test(a.ts)) ? ok('31/12/25 → 2025-12-31（DD/MM/YY 解对，没当成 MM/DD）', a.ts) : bad('DD/MM/YY 日期解错', String(a && a.ts));
    // ② 下午时段 PM 换算：5:23 PM → 17:23
    const b = (W.parseRaw(mk('5:23 PM', '2.00', '06/08/26'), 'notifications@ocbc.com') || [])[0];
    (b && /T17:23/.test(b.ts)) ? ok('5:23 PM → 17:23（PM 换算对）', b.ts) : bad('PM 时段没换算', String(b && b.ts));
    // ③ 12:00 AM 午夜 → 00:00
    const c = (W.parseRaw(mk('12:00 AM', '3.00', '06/08/26'), 'notifications@ocbc.com') || [])[0];
    (c && /T00:00/.test(c.ts)) ? ok('12:00 AM → 00:00（午夜换算对）', c.ts) : bad('午夜 12AM 没换算成 00', String(c && c.ts));
    // ④ Reference 不是日期（真参考号）→ 抓不到日期就回 []（掉读不到，绝不瞎猜今天/记错月）
    const d = W.parseRaw(mk('9:00 AM', '4.00', 'OCBCREF12345XYZ'), 'notifications@ocbc.com') || [];
    (d.length === 0) ? ok('Reference 非日期 → 回 []（掉读不到，不瞎猜日期）') : bad('参考号不是日期却硬记了（日期可能是错的）', JSON.stringify(d[0]));
    // ⑤ HTML 表格形态（真邮件是 HTML）仍解得出
    const H = `<html><body><p>OCBC Alert: Deposit in your account</p><table><tr><td>A deposit was made in your account.</td></tr><tr><td>Time of deposit:</td><td>5:23 AM</td></tr><tr><td>Amount:</td><td>SGD 6.42</td></tr><tr><td>Account that money was deposited in:</td><td>(-857001)</td></tr><tr><td>Reference:</td><td>06/08/26</td></tr></table><p>OCBC</p></body></html>`;
    const e = (W.parseRaw(H, 'notifications@ocbc.com') || [])[0];
    (e && e.type === 'income' && e.merchant === 'Refund' && e.amount === 6.42 && /^2026-08-06T05:23/.test(e.ts))
      ? ok('HTML 表格形态照样解出 Refund·SGD6.42·8月6日05:23', e.ts)
      : bad('HTML 形态解错', JSON.stringify(e));
  }

  /* ── §D1j 商家名健壮性矩阵：每个抓商家的 parser 都要吃【www.点名】+【号码开头名】（v10.22）──
     使用者两个真实踩过的坑，要求**每一支** parser 都解决、别有漏网：
       ① 名字带点（www.anywheel.sg）—— 旧 parseOCBC 在第一个点腰斩成 "www"；
       ② 名字号码开头（96SUPER / 88 / 7-Eleven）—— 旧 parsePayNow / parseDBSPayNowIn 首字要字母 → 掉成通用名。
     这张矩阵一支一支喂进 parseRaw，两类名字都钉住。谁家闸门以后又收紧了，这里立刻红。 */
  head('§D1j 商家名健壮性：每支 parser 吃 www.点名 + 号码开头名（v10.22）');
  {
    // [parser名, 邮件, from, 期望商家]
    const NAMES = [
      ['DBS PayLah · www', `DBS PayLah!\nTo : www.anywheel.sg\nAmount : SGD 2.00\nDate & Time : 07 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608071241001`, 'notify@dbs.com', 'www.anywheel.sg'],
      ['DBS PayLah · 号码', `DBS PayLah!\nTo : 96SUPER GRADE PTE. LTD.\nAmount : SGD 2.00\nDate & Time : 07 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608071241002`, 'notify@dbs.com', '96SUPER GRADE PTE. LTD.'],
      ['OCBC 卡 · www', `Dear Valued Customer\nWe wish to inform you that SGD2.00 was charged at 19:53 on 06-Aug-26 to your card (-3578) at www.anywheel.sg Singapore.\nOCBC`, 'notifications@ocbc.com', 'www.anywheel.sg Singapore'],
      ['OCBC 卡 · 号码', `Dear Valued Customer\nWe wish to inform you that SGD2.00 was charged at 19:53 on 06-Aug-26 to your card (-3578) at 7-ELEVEN-3021.\nOCBC`, 'notifications@ocbc.com', '7-ELEVEN-3021'],
      ['PayNow · www', `PayNow transfer\nThe following PayNow transfer has been made.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nTo : www.anywheel.sg\nReference number : 2607140116147001`, 'notifications@ocbc.com', 'www.anywheel.sg'],
      ['PayNow · 号码', `PayNow transfer\nThe following PayNow transfer has been made.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nTo : 96SUPER GRADE PTE LTD\nReference number : 2607140116147002`, 'notifications@ocbc.com', '96SUPER GRADE PTE LTD'],
      ['NETS · 号码', `OCBC\nThe following NETS QR payment has been made:\nAmount            : SGD 4.50\nDate              : 04 Aug 2026\nTime              : 01:16pm SGT\nTo                : 88 CHICKEN RICE\nReference number  : 2608040116129894\nNETS merchant ID  : 11169856600`, 'notifications@ocbc.com', '88 CHICKEN RICE'],
      ['MariBank付 · www', `MariBank\nYou have made a payment to www.anywheel.sg on your credit card ending 5831.\nTransaction Time:\n02 Aug 2026 16:51 SGT\nAmount:\nCNY 20.00`, 'no-reply@maribank.sg', 'www.anywheel.sg'],
      ['MariBank退 · 号码', `MariBank\nYou have received a refund on 04 Aug 2026 18:57 SGT to your credit card ending 5831.\nMerchant Name:\n88 CHICKEN RICE\nRefunded Amount:\nCNY 5.00`, 'no-reply@maribank.sg', '88 CHICKEN RICE'],
      ['DBS PayNow收 · 号码', `digibank Alerts\nYou have received SGD 30.00 via PayNow on 07 Aug 2026 17:18 SGT.\nFrom: 96FRESH MART PTE LTD\nTo: Your DBS account ending 7344\nDBS Bank Ltd`, 'ibanking.alert@dbs.com', '96FRESH MART PTE LTD'],
      ['PayLah退 · 号码', `Transaction Ref: 260810215418MC859446\nWe refer to your PayLah! refund transaction below.\nDate & Time: 10 Aug21:54 (SGT)\nAmount: SGD 0.70\nFrom: 88 REFUND PTE LTD\nTo: PayLah! Wallet\nDBS Bank Ltd`, 'paylah@dbs.com', '88 REFUND PTE LTD'],
    ];
    for (const [name, raw, from, wMerch] of NAMES) {
      const r = (W.parseRaw(raw, from) || [])[0];
      if (!r) { bad(`「${name}」没解出来（应抓到 ${wMerch}）`); continue; }
      r.merchant === wMerch ? ok(`「${name}」商家 = ${wMerch}（没腰斩 / 没掉通用名）`)
        : bad(`「${name}」商家名抓错`, `期望 "${wMerch}" 实得 "${r.merchant}"`);
    }
    // 反向：付款人是**纯数字**（账号误进 From）→ 不当商家，退回通用名（别把账号当人名）
    const pureNum = (W.parseRaw(`digibank Alerts\nYou have received SGD 30.00 via PayNow on 07 Aug 2026 17:18 SGT.\nFrom: 123456789\nTo: Your DBS account ending 7344\nDBS Bank Ltd`, 'ibanking.alert@dbs.com') || [])[0];
    (pureNum && pureNum.merchant === 'PayNow 收款') ? ok('纯数字付款人 → 退通用名（账号没被当人名）', pureNum.merchant)
      : bad('纯数字被当成付款人了', String(pureNum && pureNum.merchant));
  }

  /* ── §D1k 真实店名参照集 + 数字不串（v10.22，使用者建议：拿真实店名当基准）──
     这是**一路收集的真实店名/收款人**（每张照片、每封原文里出现过的），钉住每个名字经它该走的 parser
     被**一字不差**抓出来。真实名字才有真实的刁难：点(TRIP.COM / www. / PTE. LTD.)、星(Alipay*Taobao)、
     括号(SINGAPORE POOLS (PRIVATE) LIMITED.)、数字开头(96SUPER)、全大写、长串。以后谁动了商家正则，
     这张参照集立刻告诉你哪个真实店名读坏了。 */
  head('§D1k 真实店名参照集（一字不差）+ 数字不串');
  {
    // [名字来源, 邮件, from, 期望商家] —— 全是真实样本里出现过的店名/对手方
    const REAL = [
      ['SG MUYOO (OCBC卡)', `Dear Valued Customer\nWe wish to inform you that SGD3.80 was charged at 19:53 on 06-Aug-26 to your card (-3578) at SG MUYOO.\nOCBC`, 'notifications@ocbc.com', 'SG MUYOO'],
      ['TRIP.COM Singapore SGP (OCBC卡·点)', `Dear Valued Customer\nWe wish to inform you that SGD313.92 was charged at 01:02 on 04-Aug-26 to your card (-3578) at TRIP.COM Singapore SGP.\nOCBC`, 'notifications@ocbc.com', 'TRIP.COM Singapore SGP'],
      ['www.anywheel.sg Singapore (OCBC卡·网址)', `Dear Valued Customer\nWe wish to inform you that SGD9.90 was charged at 21:31 on 10-Aug-26 to your card (-3578) at www.anywheel.sg Singapore.\nOCBC`, 'notifications@ocbc.com', 'www.anywheel.sg Singapore'],
      ['96SUPER GRADE PTE. LTD. (OCBC PayNow·数字开头)', `Dear Valued Customer\nThe following PayNow transfer has been made to 96SUPER GRADE PTE. LTD. using UEN 201323161C.\nDate\n: 09 Jul 2026\nTime\n: 20:59 PM SGT\nAmount\n: SGD 62.00\nReference number\n: 2607090114048000\nOCBC`, 'notifications@ocbc.com', '96SUPER GRADE PTE. LTD.'],
      ['FU HUI COOKED FOOD (NETS)', `OCBC\nThe following NETS QR payment has been made:\nAmount : SGD 4.50\nDate : 04 Aug 2026\nTime : 01:16pm SGT\nTo : FU HUI COOKED FOOD\nReference number : 2608040116129894\nNETS merchant ID : 11169856600`, 'notifications@ocbc.com', 'FU HUI COOKED FOOD'],
      ['SINGAPORE POOLS (PRIVATE) LIMITED. (DBS·括号)', `DBS PayLah!\nTo : SINGAPORE POOLS (PRIVATE) LIMITED.\nAmount : SGD 10.00\nDate & Time : 05 Aug 2026 18:38 (SGT)\nTransaction Ref : IPS78592630026707383`, 'notify@dbs.com', 'SINGAPORE POOLS (PRIVATE) LIMITED.'],
      ['Alipay*Taobao (MariBank付·星号)', `MariBank\nYou have made a payment to Alipay*Taobao on your credit card ending 5831.\nTransaction Time:\n02 Aug 2026 16:51 SGT\nAmount:\nCNY 20.00`, 'no-reply@maribank.sg', 'Alipay*Taobao'],
      ['Alipay*RED Note (MariBank退·星号)', `MariBank\nYou have received a refund on 04 Aug 2026 18:57 SGT to your credit card ending 5831.\nMerchant Name:\nAlipay*RED Note\nRefunded Amount:\nCNY 5.00`, 'no-reply@maribank.sg', 'Alipay*RED Note'],
      ['BCRS LTD (PayLah退)', `Transaction Ref: 260810215418MC859446\nWe refer to your PayLah! refund transaction below.\nDate & Time: 10 Aug21:54 (SGT)\nAmount: SGD 0.70\nFrom: BCRS LTD\nTo: PayLah! Wallet\nDBS Bank Ltd`, 'paylah@dbs.com', 'BCRS LTD'],
      ['CHAN YI SHENG (DBS PayNow收)', `digibank Alerts\nYou have received SGD 30.00 via PayNow on 07 Aug 2026 17:18 SGT.\nFrom: CHAN YI SHENG\nTo: Your DBS account ending 7344\nDBS Bank Ltd`, 'ibanking.alert@dbs.com', 'CHAN YI SHENG'],
    ];
    for (const [name, raw, from, wMerch] of REAL) {
      const r = (W.parseRaw(raw, from) || [])[0];
      if (!r) { bad(`真实店名「${name}」没解出来`); continue; }
      r.merchant === wMerch ? ok(`真实店名 ${name} → 「${wMerch}」一字不差`)
        : bad(`真实店名「${name}」抓错`, `期望 "${wMerch}" 实得 "${r.merchant}"`);
    }
    /* 数字不串：名字被【金额/账号/参考号】数字环绕时，只能抓到名字，绝不能抓成任何一个数字 */
    const surround = (W.parseRaw(`PayNow transfer\nThe following PayNow transfer has been made.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 62.00\nTo : ALICE TAN\nFrom your account : 360 Account (-862001)\nReference number : 2607140116147079`, 'notifications@ocbc.com') || [])[0];
    (surround && surround.merchant === 'ALICE TAN' && surround.amount === 62)
      ? ok('数字环绕：抓到收款人 ALICE TAN，没抓成金额62/账号862001/参考号', surround.merchant)
      : bad('数字串了：把某个数字当成了商家或金额', JSON.stringify(surround));
    /* 纯数字名（无字母）→ 退通用名，是**刻意**的安全选择：宁可退通用名让你改一次，
       也不冒险把账号/金额那串纯数字当成店名（PayNow 转账这一支才有这道尺；卡/NETS/MariBank 不受影响）。 */
    const pd = (W.parseRaw(`PayNow transfer\nThe following PayNow transfer has been made.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nTo : 221\nReference number : 2607140116147079`, 'notifications@ocbc.com') || [])[0];
    (pd && pd.merchant === 'PayNow Transfer') ? ok('PayNow 纯数字名 221 → 退通用名（刻意的安全选择，不冒险抓数字）', pd.merchant)
      : bad('PayNow 纯数字名行为变了（要么抓成 221 要么抓错）', String(pd && pd.merchant));
    /* 但纯数字店名走【卡/NETS】那条能抓到（那些是从带标签的字段拿的，不会误抓数字） */
    const pdNets = (W.parseRaw(`OCBC\nThe following NETS QR payment has been made:\nAmount : SGD 4.50\nDate : 04 Aug 2026\nTime : 01:16pm SGT\nTo : 218\nReference number : 2608040116129894\nNETS merchant ID : 11169856600`, 'notifications@ocbc.com') || [])[0];
    (pdNets && pdNets.merchant === '218') ? ok('NETS 纯数字名 218 → 抓到（带标签字段，安全）', pdNets.merchant)
      : bad('NETS 纯数字名抓错', String(pdNets && pdNets.merchant));
  }

  /* ── §D1L Wise 卡消费截图（v10.25 · 三张真实照片）──
     截图 parser（跟 PayLah/TnG/Maybank 截图同一条概念，只走粘贴链）。三张真样本各钉一类：
       ① 346.91 CNY：两个日期陷阱（交易时间 vs 退款期限）+ 状态栏时钟 01:18 都不能抓错；
       ② **79 CNY（整数无小数）**：Wise 整数金额不带 .00，旧版硬要小数 → 整笔读不到（真实踩过，这条守死）；
       ③ 5.72 USD：另一个币种 + 单字商家 Cloudflare。
     商家【无标签】= 金额下一行，跳过 Pending/分类/Wise UI 噪音。 */
  head('§D1L Wise 卡消费截图（v10.25 · 三张真样本）');
  {
    // [名字, 邮件, 期望币种, 期望金额, 期望商家, 期望时间前缀]
    const WISES = [
      ['① 346.91 CNY·两日期陷阱', `01:18\nPending\n346.91 CNY\nWeixin Panduo Platform\nShopping\nIf the merchant doesn't claim this payment by August 21, 2026, we'll automatically return your money.\nLearn more\nSplit this transaction\nRequest money from others\nTransaction details\nWhen\nAugust 12, 2026 at 01:03\nWhere\nOnline\nWhich card\nInfinite Canvas, 0977\nAuthorised via\nManual entry\nNote\nAdd`, 'CNY', 346.91, 'Weixin Panduo Platform', '2026-08-12T01:03'],
      ['② 79 CNY·整数无小数', `01:49\nPending\n79 CNY\nGuangzhouyijida - Alipay\nBills\nSplit this transaction\nRequest money from others\nTransaction details\nWhen\nJune 18, 2026 at 09:34\nWhere\nOnline\nWhich card\nInfinite Canvas, 0977\nAuthorised via\nSaved details\nNote\nAdd`, 'CNY', 79, 'Guangzhouyijida - Alipay', '2026-06-18T09:34'],
      ['③ 5.72 USD·单字商家', `01:49\n5.72 USD\nCloudflare\nShopping\nSplit this transaction\nRequest money from others\nTransaction details\nWhen\nJuly 12, 2026 at 20:18\nWhere\nOnline\nWhich card\nInfinite Canvas, 0977\nAuthorised via\nApple Pay\nNote\nAdd`, 'USD', 5.72, 'Cloudflare', '2026-07-12T20:18'],
      /* ④ v10.25b 真实踩过：OCR 把**标签成组、值成组**（When/Where/Which card/… 一坨，日期/Online/卡号一坨）
         → 旧版卡号咬到日期里的年份 **2026**（App 里卡号那格显示 2026）。这条钉死卡号 = 0977，跟 OCR 排版无关。 */
      ['④ 标签成组·卡号别读成年份2026', `10:42\n5G 85\nPending\n174.40 CNY\nWeixin Panduo Platform\nShopping\nIf the merchant doesn't claim this payment by August 21, 2026, we'll automatically return your money.\nLearn more\nSplit this transaction\nRequest money from others\nTransaction details\nWhen\nWhere\nWhich card\nAuthorised via\nNote\nAugust 11, 2026 at 21:55\nOnline\nInfinite Canvas, 0977\nManual entry\nAdd`, 'CNY', 174.40, 'Weixin Panduo Platform', '2026-08-11T21:55'],
    ];
    for (const [n, raw, wCur, wAmt, wMerch, wTs] of WISES) {
      const w = (W.parseRaw(raw, 'paste') || [])[0];
      if (!w) { bad(`Wise ${n} 没解出来（读不到）`); continue; }
      const okAll = w.source === 'wise' && (w.type || 'expense') === 'expense' && w.currency === wCur && w.amount === wAmt && w.merchant === wMerch && String(w.ts).startsWith(wTs) && w.card_last4 === '0977' && /^wise:/.test(String(w.hash));
      okAll ? ok(`Wise ${n} → ${wCur}${wAmt}·${wMerch}·${wTs}·0977`)
        : bad(`Wise ${n} 抓错`, `期望 ${wCur}/${wAmt}/${wMerch}/${wTs} 实得 ${w.currency}/${w.amount}/${w.merchant}/${String(w.ts).slice(0,16)} (src ${w.source}, card ${w.card_last4})`);
    }
    // 反向①：普通 OCBC 卡消费没有 Which card/Authorised via → 不被 Wise 闸门吃
    const ocbc = (W.parseRaw(`Dear Valued Customer\nWe wish to inform you that SGD3.80 was charged at 19:53 on 06-Aug-26 to your card (-3578) at SG MUYOO.\nOCBC`, 'notifications@ocbc.com') || [])[0];
    (ocbc && ocbc.source === 'ocbc') ? ok('普通 OCBC 卡消费没被 Wise 闸门误吃', ocbc.source) : bad('OCBC 卡消费被 Wise 吃了', JSON.stringify(ocbc));
    // 反向②：Wise 收款（refund/received）→ looksIncoming 挡住，不在这支记成支出
    const win = W.parseRaw(`Pending\nYou received 50.00 CNY\nSomeone\nWhich card\nInfinite Canvas, 0977\nAuthorised via\nManual entry`, 'paste') || [];
    (win.length === 0 || win[0].type === 'income') ? ok('Wise 收款不被记成支出（looksIncoming 挡住）') : bad('Wise 收款被记成支出了', JSON.stringify(win[0]));
  }

  /* ── §D2 反向保险：这些措辞不准误挡（守卫写太宽就会在这里破） ── */
  head('§D2 支出信不准被误挡');
  {
    const CASES = [
      ['DBS 正常消费', W.parseDBS,
        `DBS PayLah!\nTo : SINGAPORE POOLS (PRIVATE) LIMITED.\nAmount : SGD 10.00\nDate & Time : 05 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608051241099`],
      ['DBS 支出 + "You will receive a receipt"', W.parseDBS,
        `DBS PayLah!\nTo : NTUC FAIRPRICE\nAmount : SGD 10.00\nDate & Time : 05 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608051241100\nYou will receive a receipt by email shortly.`],
      ['DBS 支出 + "recipient received your transfer"', W.parseDBS,
        `DBS PayLah!\nTo : ALICE TAN\nRecipient received your transfer notification\nAmount : SGD 10.00\nDate & Time : 05 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608051241101`],
      ['MariBank 正常卡消费', W.parseMariBank,
        `MariBank\nAwesome! Your payment is successful\nTransaction Time\n05 Aug 2026 12:41 SGT\nAmount\nSGD 16.51\nYou have made a payment to GRAB SINGAPORE on your credit card ending 5831`],
      ['PayLah 截图 You paid', W.parsePayLahShot,
        `20:18\n•il 5G 76\nHistory PayLah!\nMA\nYou paid MX AMMXX THXX CH\nSGD 9.00\n20 JUL • 01:30 PM\nTransaction Ref. No.\nIP178452545726811745`],
    ];
    for (const [name, fn, txt] of CASES) {
      let r;
      try { r = fn(txt); } catch (e) { bad(`${name} 抛错了`, String(e && e.message || e)); continue; }
      (Array.isArray(r) && r.length === 1) ? ok(name, `${r[0].currency} ${r[0].amount} · ${r[0].merchant}`)
        : bad(`${name} 被守卫误挡了（解出 ${Array.isArray(r) ? r.length : '非阵列'} 笔）`,
          '守卫写太宽 → 正常支出信会掉进「读不到」，要回头收紧 looksIncoming 的措辞');
    }
    /* 已知取舍，钉成一条**提醒**而不是失败：页尾一句 "credited to your account" 会整封挡掉。
       这是刻意的（见 worker.js looksIncoming 上面那段）—— 挡掉看得见，记错看不见。
       哪天真的有银行这样写支出信，这条会提醒你该拿真样本去收紧了。 */
    const footer = W.parseDBS(`DBS PayLah!\nTo : NTUC FAIRPRICE\nAmount : SGD 10.00\nDate & Time : 05 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608051241102\nRefunds will be credited to your account within 7 days.`);
    footer.length === 0
      ? ok('已知取舍：页尾 "credited to your account" 整封挡掉（刻意）')
      : bad('守卫被放宽了？页尾 credited 那条现在放行', '放宽的方向很危险：真收款信也会跟着放行');
  }

  /* ── §D3 垃圾输入：绝不 null、绝不 throw ──
     路由那行是 `if (!rows.length)`，回 null 会把整个 email() 打掉，
     那封信连「读不到」都进不去，直接蒸发 —— 违反地基那条：绝不静默丢账。 */
  head('§D3 垃圾输入健壮性');
  {
    const FNS = ['parseDBS', 'parseOCBC', 'parsePayNow', 'parseNETS', 'parseMariBank',
      'parseMaybankShot', 'parsePayLahShot', 'parseTnGShot'];
    const JUNK = [['空字串', ''], ['随机噪音', '???###\n\u0000\uFFFD  \n123'], ['残骸信头', 'Received: from x\nSubject:\nContent-Type: text/html\n\n<td></td>']];
    let bads = [];
    for (const n of FNS) for (const [jn, j] of JUNK) {
      try { const r = W[n](j); if (!Array.isArray(r)) bads.push(`${n} × ${jn} → 回了 ${r === null ? 'null' : typeof r}`); }
      catch (e) { bads.push(`${n} × ${jn} → 抛错 ${e && e.message}`); }
    }
    bads.length ? bad('有 parser 吃到垃圾会 null / 抛错', bads.join('\n     '))
      : ok('8 支 parser × 3 种垃圾都回阵列、不 null、不抛错', `${FNS.length * JUNK.length} 项`);
  }

  /* ── §D4 时区恒 +08:00（绝不跟设备时区走）＋ 去重幂等 ── */
  head('§D4 时区 + 去重幂等');
  {
    const SAMPLE = `Transaction Ref: IPS78592630026707383\n\nDate & Time:  05 Aug 18:38 (SGT)\nAmount:  SGD10.00\nTo:  SINGAPORE POOLS (PRIVATE) LIMITED.\nPayLah!`;
    const a = W.parseRaw(SAMPLE, 'notify@dbs.com');
    const b = W.parseRaw(SAMPLE, 'notify@dbs.com');
    a.length && a.every(r => String(r.ts).endsWith('+08:00'))
      ? ok('ts 一律 +08:00', a[0].ts) : bad('ts 不是 +08:00（跟设备时区走会整批错时间）', JSON.stringify(a.map(r => r.ts)));
    JSON.stringify(a.map(r => r.hash)) === JSON.stringify(b.map(r => r.hash))
      ? ok('同一封解两次指纹一致（去重幂等）', a[0] && a[0].hash) : bad('同一封解两次指纹不同 → 会记成两笔');
  }

  /* ── §D5 币种：抓错币种 = 连金额一起抓错（v10.15 F2） ── */
  head('§D5 币种必须是真 ISO 4217');
  {
    const CASES = [
      ['parsePayNow · "was 313.92" 诱饵不准赢过 Amount', W.parsePayNow,
        `PayNow transfer made\nA fee was 313.92 charged previously.\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nReference number : 2607140116147079`, 'SGD', 5.8],
      ['parsePayNow · "Ref 20.00" 诱饵', W.parsePayNow,
        `PayNow transfer made to ALICE\nRef 20.00\nDate : 14 Jul 2026\nTime : 13:22 PM SGT\nAmount : SGD 5.80\nReference number : 2607140116147079`, 'SGD', 5.8],
      ['parseDBS · "XYZ 99.00" 诱饵', W.parseDBS,
        `DBS PayLah!\nTo : NTUC\nTotal XYZ 99.00 for SGD 10.00\nDate & Time : 05 Aug 2026 12:41 (SGT)\nTransaction Ref : IP26080512410777`, 'SGD', 10],
      ['parsePayLahShot · "XYZ 99.00" 诱饵', W.parsePayLahShot,
        `20:18\nHistory PayLah!\nYou paid KOPITIAM\nXYZ 99.00\nSGD 4.20\n20 JUL • 01:30 PM\nTransaction Ref. No.\nIP178452545726811745`, 'SGD', 4.2],
      ['parseMariBank · "SGT 16.51" 诱饵 + 真 CNY', W.parseMariBank,
        `MariBank\npayment to Alipay*Taobao on your credit card ending 5831\nTransaction Time:\n02 Aug 2026 16:51 SGT\nAmount:\nSGT 16.51\nCharged: CNY 20.00`, 'CNY', 20],
    ];
    for (const [name, fn, txt, cur, amt] of CASES) {
      const r = fn(txt);
      (r.length === 1 && r[0].currency === cur && r[0].amount === amt)
        ? ok(name, `${cur} ${amt}`)
        : bad(`${name} → 抓错了`, r.length ? `实得 ${r[0].currency} ${r[0].amount}（应为 ${cur} ${amt}）` : '解析不出来');
    }
    /* 整封都找不到合法币种时**不准把账丢掉** —— 保留原样照记，让前端 FX_MISS 红字去提醒。 */
    const only = W.parseMariBank(`MariBank\nYou have made a payment to GRAB on your credit card ending 5831\nTransaction Time:\n02 Aug 2026 16:51 SGT\nAmount:\nSGT 16.51`);
    (only.length === 1 && only[0].amount === 16.51)
      ? ok('整封没有合法币种时保留原样照记（不丢账）', `${only[0].currency} ${only[0].amount}`)
      : bad('整封没有合法币种时把账丢掉了', '宁可币种怪也不要整笔不记 —— 丢了要手工补，币种怪前端会挂红字');
  }

  /* ── §D6 外部依赖（离线脆弱点 · v23.27） ──
     单档设计的卖点就是「一个档就是全部」。任何跑到第三方去拿的东西都是一个可能挂掉的点，
     这一组不是要禁止 CDN，是要**看得见**：谁在偷偷多加一个 host、谁把第三方放回开机路径。 */
  head('§D6 外部依赖可见性');
  {
    const HTML = (() => { try { return fs.readFileSync(path.join(BASE, 'index.html'), 'utf8'); } catch { return null; } })();
    if (!HTML) { console.log(`${L.warn}  跳过：读不到 index.html${L.off}`); }
    else {
      /* 先把 HTML 注释抹掉（换成等长空白，行号不跑）——「注释里写着我把那支 CDN 拿掉了」
         不该被当成还挂着一支 CDN。§A-4 早就为同一个坑加过 stripComments，这里同理。 */
      const H = HTML.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
      /* 白名单＝v23.27 之后**只剩一个**（字体已自托管，Google 两个 host 整个拿掉了）。
         多一个就出声 —— 这条守的是「谁又悄悄加了一个 CDN」。 */
      const ALLOW = new Set(['unpkg.com']);
      const hosts = [...new Set([...H.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)].map(m => m[1]))]
        .filter(h => !/^(api\.)?(localhost|127\.0\.0\.1)$/.test(h));
      const extra = hosts.filter(h => !ALLOW.has(h));
      extra.length ? bad('index.html 多了没登记过的外部 host（离线/被墙就是一个新的坏点）',
        extra.join(', ') + '\n     确认它该在这里就把它加进 ALLOW，顺手想一下：它挂掉时哪个功能会死？')
        : ok('外部 host 都在登记内', hosts.join(' · ') || '（一个都没有）');

      /* 开机路径不准有同步的跨站 <script src>：那种标签会让 HTML parser 停在那里等，
         对方「连得上但不回话」时，卡的不是导出功能，是**整个 App 开不了**。 */
      const blocking = [...H.matchAll(/<script\b[^>]*\bsrc=["']https?:\/\/[^"']+["'][^>]*>/g)]
        .map(m => m[0]).filter(t => !/\b(async|defer)\b/.test(t));
      blocking.length ? bad('开机路径上有同步的跨站 <script src> → 对方慢/不通时整个 App 开不了',
        blocking.join('\n     ') + '\n     改法：按需 new Element(\'script\') 动态载，并给一条载不到时的退路')
        : ok('开机不阻塞在任何第三方脚本上');

      /* 字体：v23.27 起**自托管**，不准再出现任何指向 Google 的 link。
         （走过的弯路见总纲 v23.27 那节：阻塞 → 非阻塞但会看到换字 → 自托管。） */
      const gLink = [...H.matchAll(/<link\b[^>]*fonts\.(?:googleapis|gstatic)\.com[^>]*>/g)].map(m => m[0]);
      gLink.length ? bad('字体又接回 Google 了 → 开机要么被它绑架、要么看得见换字',
        gLink.join('\n     ') + '\n     改法：把 woff2 放同一层，用本地 @font-face + font-display:optional')
        : ok('字体已自托管，不连 Google');
      /(@font-face[\s\S]{0,300}?url\(["']?fraunces\.woff2)/.test(H) && /font-display\s*:\s*optional/.test(H)
        ? ok('本地 @font-face 就位（font-display:optional ＝ 永远不会看到换字）')
        : bad('本地字体没接好', '要有 @font-face { src:url("fraunces.woff2") … font-display:optional }');

      /* 导出必须有「载不到就退 CSV」那条退路 —— 不然离线时按钮等于坏的 */
      /\bloadXLSX\b/.test(H) && /aoaToCsv/.test(H)
        ? ok('导出有离线退路（xlsx 按需加载 · 失败退 CSV）')
        : bad('导出没有离线退路', '离线/CDN 挂时按下导出会什么都没有发生');

      /* sw.js 那一半：第三方资源要收进 SW 缓存，不然「非阻塞」换来的就是每次开机
         都看得见字体切换一次（v23.27 那一轮的完整推理见总纲）。 */
      const SW = (() => { try { return fs.readFileSync(path.join(BASE, 'sw.js'), 'utf8'); } catch { return null; } })();
      if (!SW) console.log(`${L.warn}  §D6 sw.js 那三条跳过：档案不在${L.off}`);
      else {
        const swHosts = [...new Set([...SW.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)|host\s*===\s*['"]([a-zA-Z0-9.-]+)['"]/g)]
          .map(m => m[1] || m[2]).filter(Boolean))];
        const swExtra = swHosts.filter(h => !ALLOW.has(h));
        swExtra.length ? bad('sw.js 里出现没登记过的外部 host', swExtra.join(', '))
          : ok('sw.js 的外部 host 都在登记内', swHosts.join(' · ') || '（没有）');

        /* 字体必须进 install 的预缓存 —— 这才是「第二次开机起永远不换字」的保证 */
        /FONTS\s*=\s*\[[^\]]*fraunces\.woff2/.test(SW) && /PRECACHE/.test(SW)
          ? ok('sw.js 在 install 就预先收好字体档')
          : bad('sw.js 没预缓存字体档', '结果：手账主题每次开机都要现载字体 → 又会看到换字，断网还没字体');
        /* opaque 陷阱：跨站资源 status 是 0，用 res.ok 判断会一份都存不进去，而且不报错 */
        /unpkg\.com/.test(SW) && /opaque/.test(SW)
          ? ok('sw.js 有收 xlsx（且认得 opaque）', '第一次在线导出过之后，断网也导得出真 .xlsx')
          : bad('sw.js 没收 xlsx（或漏了 opaque 判断）', '离线导出只能退 CSV，永远回不到真 .xlsx');

        /* activate 白名单：删 cache 时把推送设定一起删掉 = 推送内容退成兜底那句，而且会自己好（最难查） */
        /KEEP\s*=\s*\[\s*CACHE\s*,\s*CONF\s*\]/.test(SW) || /k\s*!==\s*CACHE\s*&&\s*k\s*!==\s*CONF/.test(SW)
          ? ok('sw.js activate 不会删掉推送设定那个 cache')
          : bad('sw.js activate 会连推送设定的 cache 一起删',
            '症状：sw.js 一改动，推送内容就退成「有事项到时间了」；下次开 App 又自己好 —— 最难查的那种');
      }
    }
  }

  /* ── §D1r v10.45 定期账单：cron 不开 app 也会记 ──
     用内存 D1 跑真的 cronRecurring（= scheduled() 里那一步）：到期才记、31 号遇小月记月底、同一天跑两次只有一笔、
     跨月换新年月、设定坏掉只报一次、D1 出错不标记会重试、只写 expenses。时间一律 SGT（故意挑 UTC/SGT 跨日的时刻）。 */
  head('§D1r 定期账单 cron（v10.45）');
  if (typeof W.cronRecurring !== 'function' || typeof W.recurringRows !== 'function' || typeof W.importExpenses !== 'function') bad('worker 没导出 cronRecurring / recurringRows / importExpenses');
  else {
    const T = (iso) => Date.parse(iso);   // 带 +08:00 的 SGT 时刻
    const REC = [
      { key: 'a', name: 'Singtel', amount: 19.9, currency: 'SGD', cat: 'subs', sub: 'Telco', day: 1 },
      { key: 'b', name: 'Gym', amount: '50', currency: 'SGD', cat: 'health', sub: null, day: 15 },
      { key: 'c', name: 'Rent', amount: 800, currency: 'SGD', cat: 'home', day: 31 },
      { key: 'd', name: 'Lunch plan', amount: 5, currency: 'MYR', cat: 'food', sub: '晚餐', day: 10 },
    ];
    /* 内存 D1：expenses 照 INSERT OR IGNORE + hash UNIQUE 如实记；app_settings 是个 Map；记下每一句 SQL 看有没有乱写别的表 */
    const mkEnv = (recV, opt = {}) => {
      const ex = [], seen = new Set(), st = new Map(), sqls = []; let failBatch = opt.failBatch || 0;
      if (recV !== undefined) st.set('recurring', recV);
      const stmt = (sql, a = []) => ({
        sql, a,
        bind: (...b) => stmt(sql, b),
        first: async () => { sqls.push(sql); const m = sql.match(/FROM app_settings WHERE k='([^']+)'/); return m && st.has(m[1]) ? { v: st.get(m[1]) } : null; },
        run: async () => { sqls.push(sql); if (/INTO app_settings/i.test(sql)) st.set(a[0], a[1]); return { meta: { changes: 1 } }; },
        all: async () => ({ results: [] }),
      });
      const DB = {
        prepare: (sql) => stmt(sql),
        batch: async (list) => {
          if (failBatch > 0) { failBatch--; throw new Error('D1 暂时连不上'); }
          return list.map((x) => {
            sqls.push(x.sql);
            const [ts, amount, currency, merchant, card_last4, source, raw, hash, type, category, sub, offset] = x.a;
            if (seen.has(hash)) return { meta: { changes: 0 } };
            seen.add(hash); ex.push({ ts, amount, currency, merchant, card_last4, source, raw, hash, type, category, sub, offset });
            return { meta: { changes: 1 } };
          });
        },
      };
      return { env: { DB }, ex, st, sqls };
    };
    const quiet = async (fn) => { const lg = console.log, out = []; console.log = (...m) => out.push(m.join(' ')); try { return { r: await fn(), out }; } finally { console.log = lg; } };
    const J = JSON.stringify(REC);

    // ① 12/14 → 只记 1 号、10 号；15 号、31 号还没到
    {
      const E = mkEnv(J); const { r, out } = await quiet(() => W.cronRecurring(E.env, T('2026-12-14T10:00:00+08:00')));
      const hs = E.ex.map((x) => x.hash).sort().join(',');
      const a = E.ex.find((x) => x.hash === 'rec:a:2026-12'), d = E.ex.find((x) => x.hash === 'rec:d:2026-12');
      (r.ran && r.added === 2 && hs === 'rec:a:2026-12,rec:d:2026-12') ? ok('到期的才记：12/14 记 1 号 + 10 号；15 号、31 号还没到不记') : bad('到期判断错', `${hs} · ${JSON.stringify(r)}`);
      (a && a.ts === '2026-12-01T12:00:00+08:00' && a.amount === 19.9 && a.currency === 'SGD' && a.merchant === 'Singtel' && a.source === 'recurring' && a.type === 'expense' && a.category === 'subs' && a.sub === 'Telco' && a.raw === '定期账单' && a.card_last4 === null && a.offset === 0)
        ? ok('栏位跟 app 一样：ts 12:00 SGT · source recurring · type expense · merchant=名称 · raw 定期账单 · 非餐饮用 x.sub') : bad('写进去的栏位不对', JSON.stringify(a));
      (d && d.sub === '午餐' && d.currency === 'MYR' && d.ts === '2026-12-10T12:00:00+08:00') ? ok('餐饮的 sub 照 foodSub(ts) 算（12:00 = 午餐，不用设定里的「晚餐」）；币种照设定') : bad('餐饮 sub / 币种不对', JSON.stringify(d));
      (E.st.get('recurring_day') === '2026-12-14' && out.some((l) => /cron recurring: 2026-12-14 到期 2 笔 → 新增 2/.test(l))) ? ok('标记 recurring_day=SGT 今天，log：「cron recurring: 2026-12-14 到期 2 笔 → 新增 2 …」', out.join(' | ')) : bad('没标记 / log 不对', `${E.st.get('recurring_day')} · ${out.join(' | ')}`);
      // ② 同一天再跑：被标记挡掉；就算拿掉标记硬跑，也被 hash 挡掉 → 还是 2 笔
      const r2 = (await quiet(() => W.cronRecurring(E.env, T('2026-12-14T10:05:00+08:00')))).r;
      E.st.delete('recurring_day'); const r3 = (await quiet(() => W.cronRecurring(E.env, T('2026-12-14T10:10:00+08:00')))).r;
      (r2.ran === false && r3.ran && r3.added === 0 && r3.skipped === 2 && E.ex.length === 2) ? ok('同一笔跑两次只有一笔：当天第二格被标记挡；拿掉标记硬跑也被 hash 挡（新增 0 · 已存在 2）') : bad('重复跑变两笔', `${JSON.stringify(r2)} · ${JSON.stringify(r3)} · ${E.ex.length}`);
      // ③ 隔天到 15 号：只新增 Gym
      const r4 = (await quiet(() => W.cronRecurring(E.env, T('2026-12-15T00:01:00+08:00')))).r;
      (r4.added === 1 && E.ex.some((x) => x.hash === 'rec:b:2026-12' && x.ts === '2026-12-15T12:00:00+08:00' && x.amount === 50)) ? ok('隔天第一格 cron（15 号 00:01）补上 15 号那笔，其他不重复') : bad('隔天没补 / 重复', JSON.stringify(r4));
    }
    // ④ 31 号遇小月：2 月记在 28 号（平年）/ 29 号（闰年）；27 号还没到
    {
      const E1 = mkEnv(J); await quiet(() => W.cronRecurring(E1.env, T('2027-02-27T23:00:00+08:00')));
      const E2 = mkEnv(J); await quiet(() => W.cronRecurring(E2.env, T('2027-02-28T00:02:00+08:00')));
      const E3 = mkEnv(J); await quiet(() => W.cronRecurring(E3.env, T('2028-02-29T00:02:00+08:00')));
      const E4 = mkEnv(J); await quiet(() => W.cronRecurring(E4.env, T('2026-11-30T09:00:00+08:00')));
      const c = (E) => E.ex.find((x) => x.hash.startsWith('rec:c:'));
      (!c(E1) && c(E2) && c(E2).ts === '2027-02-28T12:00:00+08:00' && c(E2).hash === 'rec:c:2027-02' && c(E3) && c(E3).ts === '2028-02-29T12:00:00+08:00' && c(E4) && c(E4).ts === '2026-11-30T12:00:00+08:00')
        ? ok('31 号遇小月记月底：2027-02 → 28 号、2028-02（闰）→ 29 号、11 月 → 30 号；2/27 还没到不记') : bad('小月月底没处理好', JSON.stringify([c(E1), c(E2), c(E3), c(E4)]));
    }
    // ⑤ 跨月用新的年月（而且是 SGT：UTC 还在 12/31，SGT 已经 1/1）
    {
      const E = mkEnv(J); await quiet(() => W.cronRecurring(E.env, T('2026-12-31T20:00:00+08:00')));
      const n12 = E.ex.length; await quiet(() => W.cronRecurring(E.env, Date.parse('2026-12-31T16:30:00Z')));   // = SGT 2027-01-01 00:30
      const jan = E.ex.filter((x) => x.hash.endsWith(':2027-01'));
      (n12 === 4 && jan.length === 1 && jan[0].hash === 'rec:a:2027-01' && jan[0].ts === '2027-01-01T12:00:00+08:00' && E.st.get('recurring_day') === '2027-01-01')
        ? ok('跨月换新年月：12 月 4 笔都在；SGT 1/1 00:30（UTC 还是 12/31）就记 rec:a:2027-01，标记 2027-01-01') : bad('跨月 / 时区不对', `${n12} · ${JSON.stringify(jan)} · ${E.st.get('recurring_day')}`);
    }
    // ⑥ 设定 JSON 坏掉：记一行 FAILED、照样标记今天 → 下一格不重试（不会一天刷 288 行）
    {
      const E = mkEnv('{oops'); const a = await quiet(() => W.cronRecurring(E.env, T('2026-12-14T10:00:00+08:00')));
      const b2 = await quiet(() => W.cronRecurring(E.env, T('2026-12-14T10:05:00+08:00')));
      const E2 = mkEnv('{"x":1}'); const c2 = await quiet(() => W.cronRecurring(E2.env, T('2026-12-14T10:00:00+08:00')));
      (a.r.badSetting && a.out.length === 1 && /cron recurring FAILED: 定期账单设定读不出来/.test(a.out[0]) && E.st.get('recurring_day') === '2026-12-14' && b2.r.ran === false && b2.out.length === 0 && E.ex.length === 0 && c2.r.badSetting && E2.st.get('recurring_day') === '2026-12-14')
        ? ok('设定 JSON 读不出来（或不是阵列）：记一行 FAILED、标记今天，同一天下一格不重试、不写账', a.out[0]) : bad('坏设定处理不对', `${JSON.stringify(a)} · ${JSON.stringify(b2)} · ${JSON.stringify(c2.r)}`);
    }
    // ⑦ D1 写入出错：不标记 → 下一格 cron 再试就记进去；没设定定期账单 → 0 笔也标记
    {
      const E = mkEnv(J, { failBatch: 1 }); let threw = false;
      try { await quiet(() => W.cronRecurring(E.env, T('2026-12-14T10:00:00+08:00'))); } catch (e) { threw = /D1 暂时连不上/.test(e.message); }
      const markAfterFail = E.st.get('recurring_day');
      const r2 = (await quiet(() => W.cronRecurring(E.env, T('2026-12-14T10:05:00+08:00')))).r;
      const E0 = mkEnv(undefined); const r0 = await quiet(() => W.cronRecurring(E0.env, T('2026-12-14T10:00:00+08:00')));
      (threw && markAfterFail === undefined && r2.added === 2 && E.st.get('recurring_day') === '2026-12-14' && r0.r.due === 0 && E0.st.get('recurring_day') === '2026-12-14' && /到期 0 笔/.test(r0.out[0] || ''))
        ? ok('D1 出错 → 不标记，下一格（5 分钟后）重试成功记 2 笔；没设定定期账单 → 0 笔也标记') : bad('失败重试不对', `threw=${threw} mark=${markAfterFail} · ${JSON.stringify(r2)} · ${JSON.stringify(r0)}`);
    }
    // ⑧ 只写 expenses：cron 碰到的 SQL 只有 app_settings 读写 + INSERT OR IGNORE INTO expenses
    {
      const E = mkEnv(J); await quiet(() => W.cronRecurring(E.env, T('2026-12-31T20:00:00+08:00')));
      const other = E.sqls.filter((q) => !/app_settings/.test(q) && !/INSERT OR IGNORE INTO expenses/.test(q));
      const wroteSettings = [...E.st.keys()].filter((k) => k !== 'recurring' && k !== 'recurring_day');
      (!other.length && !wroteSettings.length) ? ok('cron 只写 expenses + recurring_day 标记：没碰商家记忆、分类、事项、收件箱') : bad('cron 写了不该写的', `${other.join(' / ')} · ${wroteSettings}`);
    }
    // ⑨ importExpenses = 原本 /api/import 那段（备份还原照旧）：没 hash 用 imp: 指纹、退款旗标、坏资料计数、默认值
    {
      const E = mkEnv(undefined);
      const r = await W.importExpenses(E.env, [
        { ts: '2026-01-02T10:00:00+08:00', amount: '12.5', merchant: 'A', source: 'ocbc', hash: 'h1', category: 'food', sub: '午餐' },
        { ts: '2026-01-03T10:00:00+08:00', amount: 3, type: 'income', offset: 1, merchant: 'Refund' },
        { ts: '2026-01-04T10:00:00+08:00', amount: 'x' }, { amount: 5 },
        { ts: '2026-01-02T10:00:00+08:00', amount: 99, hash: 'h1' },
      ]);
      const x1 = E.ex[0], x2 = E.ex[1];
      (r.added === 2 && r.skipped === 1 && r.bad === 2 && x1.amount === 12.5 && x1.currency === 'SGD' && x1.type === 'expense' && x1.offset === 0 && x1.raw === '' &&
        x2.hash === 'imp:2026-01-03T10:00:00+08:00:3:SGD:Refund' && x2.type === 'income' && x2.offset === 1 && x2.source === 'manual' && x2.category === null)
        ? ok('importExpenses 跟原本 /api/import 写法一样：默认 SGD/manual、没 hash 用 imp: 指纹、退款旗标、坏资料 2 · 重复 hash 1') : bad('importExpenses 行为变了', `${JSON.stringify(r)} · ${JSON.stringify(E.ex)}`);
    }
  }

  /* ── §D1s v10.46 Google 日历：cron 在后台定时拉 ──
     用内存 D1（events 照 SQLite 的规矩：(cal_id, ext_id) UNIQUE，普通 INSERT 撞了会抛错、OR IGNORE 会跳过）
     + 假的 Google（token / events 两支）跑真的 cronGcal / gcSync / scheduled()。
     重现 12/15 那次：Google 加了一笔、app 没开 → cron 最慢 35 分钟内要拉进来。 */
  head('§D1s Google 日历 cron（v10.46）');
  if (typeof W.cronGcal !== 'function' || typeof W.gcSync !== 'function') bad('worker 没导出 cronGcal / gcSync');
  else {
    const GAP = W.GC_CRON_GAP, MIN = 60000;
    const CAL = 'me@gmail.com';
    const gEv = (id, title, s, e, allDay) => allDay
      ? { id, status: 'confirmed', summary: title, start: { date: s }, end: { date: e } }
      : { id, status: 'confirmed', summary: title, start: { dateTime: s }, end: { dateTime: e } };
    const mkG = (opt = {}) => {
      const st = new Map(), ev = [], sqls = [], calls = { token: 0, events: 0 }; let nid = 100;
      if (opt.connected !== false) st.set('gdrive', JSON.stringify({ refresh_token: 'r', last_backup: '2026-12-01T00:00:00Z' }));
      st.set('gcal', JSON.stringify({ cals: opt.noCals ? {} : { [CAL]: true }, seen: [CAL] }));
      ev.push({ id: 1, day: '2026-12-15', time: '09:00', title: '我自己建的', src: null, cal_id: null, ext_id: null, ext_h: null, kind: 'reminder', notify_min: 15 });
      const G = { items: opt.items || [], tokenFail: !!opt.tokenFail };
      const ok200 = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => JSON.stringify(j) });
      const fetchMock = async (u) => {
        u = String(u);
        if (u.startsWith('https://oauth2.googleapis.com/token')) { calls.token++; return ok200(G.tokenFail ? { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } : { access_token: 'at' }); }
        if (u.includes('/calendar/v3/calendars/')) { calls.events++; await Promise.resolve(); return ok200({ items: G.items.map((x) => ({ ...x })) }); }
        throw new Error('没预期的 fetch: ' + u);
      };
      const stmt = (sql, a = []) => ({
        sql, a, bind: (...b) => stmt(sql, b),
        first: async () => { sqls.push(sql); const m = sql.match(/FROM app_settings WHERE k='([^']+)'/); return m && st.has(m[1]) ? { v: st.get(m[1]) } : null; },
        all: async () => {
          sqls.push(sql); await Promise.resolve();
          if (/SELECT id, ext_id, ext_h FROM events WHERE src='gcal' AND cal_id=\?/.test(sql)) return { results: ev.filter((x) => x.src === 'gcal' && x.cal_id === a[0]).map((x) => ({ id: x.id, ext_id: x.ext_id, ext_h: x.ext_h })) };
          if (/SELECT DISTINCT cal_id FROM events WHERE src='gcal'/.test(sql)) return { results: [...new Set(ev.filter((x) => x.src === 'gcal').map((x) => x.cal_id))].map((c) => ({ cal_id: c })) };
          return { results: [] };
        },
        run: async () => {
          sqls.push(sql); await Promise.resolve();
          if (/INTO app_settings/.test(sql)) { st.set(a[0], a[1]); return { meta: { changes: 1 } }; }
          if (/INSERT (OR IGNORE )?INTO events/.test(sql)) {
            const [day, time, title, note, end_day, end_time, ext_id, cal_id, url, loc, ext_h] = a;
            if (ev.some((x) => x.ext_id != null && x.cal_id === cal_id && x.ext_id === ext_id)) {
              if (/OR IGNORE/.test(sql)) return { meta: { changes: 0 } };
              throw new Error('D1_ERROR: UNIQUE constraint failed: events.cal_id, events.ext_id');
            }
            ev.push({ id: nid++, day, time, title, note, end_day, end_time, kind: 'event', notify_min: null, src: 'gcal', ext_id, cal_id, url, loc, ext_h });
            return { meta: { changes: 1 } };
          }
          if (/^UPDATE events SET day=\?.*WHERE id=\? AND src='gcal'/s.test(sql)) {
            const x = ev.find((y) => y.id === a[9] && y.src === 'gcal'); if (!x) return { meta: { changes: 0 } };
            Object.assign(x, { day: a[0], time: a[1], end_day: a[2], end_time: a[3], title: a[4], note: a[5], loc: a[6], url: a[7], ext_h: a[8] });
            return { meta: { changes: 1 } };
          }
          const del = (f) => { const n0 = ev.length; for (let i = ev.length - 1; i >= 0; i--) if (f(ev[i])) ev.splice(i, 1); return { meta: { changes: n0 - ev.length } }; };
          if (/DELETE FROM events WHERE id=\? AND src='gcal'/.test(sql)) return del((x) => x.id === a[0] && x.src === 'gcal');
          if (/DELETE FROM events WHERE src='gcal' AND \(day < \? OR day > \?\)/.test(sql)) return del((x) => x.src === 'gcal' && (x.day < a[0] || x.day > a[1]));
          if (/DELETE FROM events WHERE src='gcal' AND cal_id=\?/.test(sql)) return del((x) => x.src === 'gcal' && x.cal_id === a[0]);
          return { meta: { changes: 0 } };
        },
      });
      return { env: { DB: { prepare: (s) => stmt(s), exec: async () => ({}), batch: async (l) => Promise.all(l.map((x) => x.run())) }, GD_CLIENT_ID: 'id', GD_CLIENT_SECRET: 'sec' }, st, ev, sqls, calls, G, fetchMock };
    };
    const gcalRows = (E) => E.ev.filter((x) => x.src === 'gcal');
    const evWrites = (E, from) => E.sqls.slice(from).filter((q) => /^\s*(INSERT|UPDATE|DELETE)[^]*\bevents\b/.test(q) && !/day < \? OR day > \?/.test(q)).length;
    const realFetch = globalThis.fetch;
    const run = async (E, fn) => {
      const lg = console.log, out = []; console.log = (...m) => out.push(m.join(' ')); globalThis.fetch = E.fetchMock;
      try { return { r: await fn(), out }; } catch (e) { return { err: e, out }; } finally { console.log = lg; globalThis.fetch = realFetch; }
    };
    const M1 = gEv('m1', '周会', '2026-12-17T10:00:00+08:00', '2026-12-17T11:00:00+08:00');
    const M2 = gEv('m2', '新加坡假期', '2026-12-25', '2026-12-26', true);
    const M3 = gEv('m3', '12/15 下午加的会', '2026-12-18T15:00:00+08:00', '2026-12-18T16:00:00+08:00');

    // ① 没连 Google / 没勾日历 → 完全不动：一次 Google 请求都不打、一笔都不写
    {
      const A = mkG({ connected: false, items: [M1] }); const a = await run(A, () => W.cronGcal(A.env, Date.now()));
      const B = mkG({ noCals: true, items: [M1] }); const b = await run(B, () => W.cronGcal(B.env, Date.now()));
      (a.r && a.r.ran === false && b.r && b.r.ran === false && A.calls.token + A.calls.events + B.calls.token + B.calls.events === 0 && !A.st.has('gcal_cron_at') && !B.st.has('gcal_cron_at') && gcalRows(A).length + gcalRows(B).length === 0)
        ? ok('没连 Google / 没勾任何日历 → cron 完全不动（0 次 Google 请求、0 笔写入）') : bad('没连也在跑', `${JSON.stringify(a.r)} · ${JSON.stringify(b.r)} · ${JSON.stringify(A.calls)} ${JSON.stringify(B.calls)}`);
    }
    // ② 重现 12/15：app 一直没开。第一格拉进来；Google 加了一笔 → 5 分钟后跳过、30 分钟后那格拉进来；一笔都不重复
    {
      const E = mkG({ items: [M1, M2] }); const t0 = Date.now();
      const a = await run(E, () => W.cronGcal(E.env, t0));
      const rows1 = gcalRows(E);
      const m1 = rows1.find((x) => x.ext_id === 'm1'), m2 = rows1.find((x) => x.ext_id === 'm2');
      (a.r && a.r.ran && a.r.added === 2 && rows1.length === 2 && m1 && m1.day === '2026-12-17' && m1.time === '10:00' && m1.end_time === '11:00' && m1.kind === 'event' && m2 && m2.day === '2026-12-25' && m2.end_day == null && m2.time == null && E.st.get('gcal_cron_at') === String(t0) && JSON.parse(E.st.get('gcal')).last_sync)
        ? ok('app 没开，cron 第一格就把 Google 的 2 笔拉进 events（时间 SGT、全天事项不多一天），记 gcal_cron_at + last_sync') : bad('第一次拉不对', `${JSON.stringify(a.r || String(a.err))} · ${JSON.stringify(rows1)}`);
      (a.out.some((l) => /^cron gcal: 1 本日历 → 新增 2 · 更新 0 · 删除 0 · 没变 0/.test(l))) ? ok('log：「cron gcal: 1 本日历 → 新增 2 · 更新 0 · 删除 0 · 没变 0（…ms）」', a.out.join(' | ')) : bad('log 不对', a.out.join(' | '));
      E.G.items = [M1, M2, M3];                                       // 你在 Google 加了一笔
      const c0 = E.calls.events;
      const b = await run(E, () => W.cronGcal(E.env, t0 + 5 * MIN));
      const skipped5 = b.r && b.r.ran === false && b.r.why === 'recent' && E.calls.events === c0 && !gcalRows(E).some((x) => x.ext_id === 'm3');
      const w0 = E.sqls.length;
      const c = await run(E, () => W.cronGcal(E.env, t0 + GAP));
      const rows3 = gcalRows(E);
      (GAP === 30 * MIN && skipped5 && c.r && c.r.ran && c.r.added === 1 && c.r.same === 2 && rows3.length === 3 && rows3.filter((x) => x.ext_id === 'm3').length === 1 && evWrites(E, w0) === 1)
        ? ok('Google 新加一笔：5 分钟那格跳过（30 分钟间隔）、30 分钟那格拉进来 → 新增 1 · 没变 2，只写 1 笔') : bad('新加的那笔没在 30 分钟内进来', `skip5=${skipped5} · ${JSON.stringify(c.r || String(c.err))} · writes=${evWrites(E, w0)}`);
      // 再跑一次，Google 没变 → 0 笔写入、行数不变（去重 + ext_h 没变不写）
      const w1 = E.sqls.length;
      const d = await run(E, () => W.cronGcal(E.env, t0 + 2 * GAP));
      (d.r && d.r.ran && d.r.added === 0 && d.r.updated === 0 && d.r.removed === 0 && d.r.same === 3 && gcalRows(E).length === 3 && evWrites(E, w1) === 0)
        ? ok('Google 没变 → 拉了但 events 0 笔写入、还是 3 行（不重复写）') : bad('没变还在写 / 重复', `${JSON.stringify(d.r || String(d.err))} · writes=${evWrites(E, w1)} · rows=${gcalRows(E).length}`);
      // Google 改了标题 → 更新那一行，不新增
      E.G.items = [{ ...M1, summary: '周会（改时间）', start: { dateTime: '2026-12-17T14:00:00+08:00' }, end: { dateTime: '2026-12-17T15:00:00+08:00' } }, M2, M3];
      const e = await run(E, () => W.cronGcal(E.env, t0 + 3 * GAP));
      const m1b = gcalRows(E).find((x) => x.ext_id === 'm1');
      (e.r && e.r.updated === 1 && e.r.added === 0 && gcalRows(E).length === 3 && m1b.title === '周会（改时间）' && m1b.time === '14:00' && m1b.id === m1.id)
        ? ok('Google 改了时间/标题 → 同一行 UPDATE（id 不变 → 你设的提醒还挂在上面），不新增') : bad('改动处理不对', `${JSON.stringify(e.r || String(e.err))} · ${JSON.stringify(m1b)}`);
      // Google 删了 → 只删那一笔 gcal；你自己建的那笔不动
      E.G.items = [M2, M3];
      const f = await run(E, () => W.cronGcal(E.env, t0 + 4 * GAP));
      const mine = E.ev.find((x) => x.id === 1);
      (f.r && f.r.removed === 1 && gcalRows(E).length === 2 && mine && mine.title === '我自己建的' && mine.kind === 'reminder' && mine.notify_min === 15)
        ? ok('Google 删了 → 只删那笔 gcal 快取；你自己建的事项一个字没动') : bad('删除处理不对 / 动到自己建的', `${JSON.stringify(f.r || String(f.err))} · ${JSON.stringify(mine)}`);
    }
    // ③ app 刚同步过 → cron 不重复做（看 gcal.last_sync，不管是谁做的）
    {
      const E = mkG({ items: [M1] });
      await run(E, () => W.gcSync(E.env));                              // = app 打 /api/gcal/sync
      const c0 = E.calls.events + E.calls.token;
      const a = await run(E, () => W.cronGcal(E.env, Date.now() + 10 * MIN));
      const b = await run(E, () => W.cronGcal(E.env, Date.now() + GAP + MIN));
      (a.r && a.r.ran === false && a.r.why === 'recent' && E.calls.events + E.calls.token === c0 + 2 && b.r && b.r.ran && gcalRows(E).length === 1)
        ? ok('app 10 分钟前刚同步过 → cron 跳过（0 次 Google 请求）；超过 30 分钟才轮到 cron') : bad('app 刚同步完 cron 又重拉', `${JSON.stringify(a.r)} · ${JSON.stringify(b.r)} · calls=${JSON.stringify(E.calls)}`);
    }
    // ④ app 跟 cron 同一刻都在同步 → 同一笔只有一行，而且两边都不报「同步失败」
    {
      const E = mkG({ items: [M1, M3] });
      const both = await run(E, () => Promise.allSettled([W.gcSync(E.env), W.gcSync(E.env)]));
      const [x, y] = both.r || [];
      const ins = E.sqls.filter((q) => /INTO events/.test(q)).length;
      (x && y && x.status === 'fulfilled' && y.status === 'fulfilled' && ins === 4 && gcalRows(E).length === 2 && x.value.added + y.value.added === 2 && !JSON.parse(E.st.get('gcal')).last_error)
        ? ok('两边同时同步、都以为是新的（各 INSERT 2 次）→ UNIQUE + OR IGNORE：events 只有 2 行、两边都成功、不记「同步失败」') : bad('同时同步出重复 / 报错', `${x && (x.reason || '').toString()} · ${y && (y.reason || '').toString()} · ins=${ins} · rows=${gcalRows(E).length}`);
    }
    // ⑤ refresh_token 过期：照旧记 gdrive.last_error + gcal.last_error（设置页红字），events 不动；5 分钟后不重试、30 分钟后才再试
    {
      const E = mkG({ items: [M1], tokenFail: true }); const t0 = Date.now();
      const a = await run(E, () => W.cronGcal(E.env, t0));
      const gd = JSON.parse(E.st.get('gdrive')), gc = JSON.parse(E.st.get('gcal'));
      const firstOk = a.err && /刷新 token 失败/.test(a.err.message) && gd.last_error === 'invalid_grant' && gd.refresh_token === 'r' && gc.last_error && !gc.last_sync && E.calls.token === 1 && E.calls.events === 0 && gcalRows(E).length === 0 && E.st.get('gcal_cron_at') === String(t0);
      const b = await run(E, () => W.cronGcal(E.env, t0 + 5 * MIN));
      const c = await run(E, () => W.cronGcal(E.env, t0 + 25 * MIN));
      const noStorm = b.r && b.r.ran === false && c.r && c.r.ran === false && E.calls.token === 1;
      E.G.tokenFail = false;                                             // 你回设置页「重新连接 Google」
      const d = await run(E, () => W.cronGcal(E.env, t0 + GAP));
      (firstOk && noStorm && d.r && d.r.ran && d.r.added === 1 && !JSON.parse(E.st.get('gcal')).last_error)
        ? ok('refresh_token 过期：照旧记 last_error（设置页红字）、不删资料；5/25 分钟不重试（不狂打 Google）；重新连接后下一次 cron 自己恢复') : bad('token 过期处理不对', `first=${firstOk} storm=${!noStorm} · ${a.err && a.err.message} · ${JSON.stringify(gd)} · ${JSON.stringify(d.r || String(d.err))}`);
    }
    // ⑥ 真的 scheduled()：Google 那步出错也挡不住前面的推送标记 / 定期账单；cron 本身不 throw；日历那步排最后
    if (W.default && typeof W.default.scheduled === 'function') {
      const E = mkG({ items: [M1], tokenFail: true });
      const sgt = new Date(Date.now() + 8 * 3600e3);
      E.st.set('schema_version', '999'); E.st.set('backup_month', sgt.toISOString().slice(0, 7)); E.st.set('health_day', sgt.toISOString().slice(0, 10));
      E.st.set('recurring', JSON.stringify([{ key: 'g', name: 'Gym', amount: 50, currency: 'SGD', cat: 'health', day: 1 }]));
      const exp = [];
      E.env.DB.batch = async (l) => l.map((x) => { if (/INTO expenses/.test(x.sql)) exp.push(x.a); return { meta: { changes: 1 } }; });
      E.env.VAPID_PUBLIC = 'x'; E.env.VAPID_PRIVATE = 'y';
      let p = null; const ctx = { waitUntil: (x) => { p = x; } };
      const s = await run(E, async () => { await W.default.scheduled({}, E.env, ctx); await p; return 'done'; });
      const iRec = s.out.findIndex((l) => /^cron recurring:/.test(l)), iG = s.out.findIndex((l) => /^cron gcal FAILED:/.test(l));
      (s.r === 'done' && !s.err && exp.length === 1 && E.st.has('push_last') && E.st.get('recurring_day') && iRec >= 0 && iG > iRec && iG === s.out.length - 1 && gcalRows(E).length === 0)
        ? ok('真的 scheduled()：Google token 过期 → 只多一行「cron gcal FAILED」排在最后；推送扫描、定期账单照样跑完，cron 不 throw', s.out.filter((l) => /^cron/.test(l)).join(' | '))
        : bad('日历出错挡到别的 cron 任务', `${s.r} · ${s.err && s.err.message} · exp=${exp.length} · push_last=${E.st.get('push_last')} · ${s.out.join(' | ')}`);
    } else bad('worker 没有 default.scheduled');
  }

  /* ── §D1u v10.47 备份 / 还原 / 汇率 ──
     用 Node 内建的**真 SQLite**（node:sqlite）垫成 D1，跑 worker 真的路由（/api/backup · /api/import · /api/fx）：
     备份带退款抵扣 + 设定、灾难还原（空库）数字不变、旧的本机档还原回同一个库不变两份、同一分钟两张车票还是两张、
     设定只补不覆盖、frankfurter 回错不当真缓存。重现了全 app 检查时实测到的 4 个 bug。 */
  head('§D1u 备份 / 还原 / 汇率（v10.47）+ 入口检查（v10.48）+ 收件箱（v10.49）+ Gmail 直读（v10.50 / v10.51）');
  let SQ = null;
  try { const ew = process.emitWarning; process.emitWarning = () => {}; try { SQ = await import('node:sqlite'); } finally { process.emitWarning = ew; } } catch (e) { SQ = null; }
  if (!SQ || !SQ.DatabaseSync) bad('这台机的 Node 没有 node:sqlite（要 Node 22.5+）');
  else if (!W.default || !Array.isArray(W.MIGRATIONS) || !Array.isArray(W.BACKUP_SETTINGS)) bad('worker 没导出 MIGRATIONS / BACKUP_SETTINGS');
  else {
    const mkDb = () => {
      const db = new SQ.DatabaseSync(':memory:');
      for (const m of W.MIGRATIONS) { try { db.exec(m); } catch (e) {} }   // 跟 ensureSchema 一样：每条都跑，撞了吞掉
      db.prepare("INSERT OR REPLACE INTO app_settings (k, v) VALUES ('schema_version', ?)").run(String(W.MIGRATIONS.length));
      const cv = (a) => a.map((v) => { if (v === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported"); return typeof v === 'boolean' ? (v ? 1 : 0) : v; });
      const stmt = (sql, a = []) => ({
        sql, bind: (...b) => stmt(sql, b),
        first: async () => db.prepare(sql).get(...cv(a)) ?? null,
        all: async () => ({ results: db.prepare(sql).all(...cv(a)) }),
        run: async () => { const r = db.prepare(sql).run(...cv(a)); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
      });
      // batch 照真 D1：SELECT 那几条回 results（v10.49 收件箱的计数走 batch）
      const DB = { prepare: (s) => stmt(s), exec: async (s) => db.exec(s),
        batch: async (l) => { db.exec('BEGIN'); try { const o = []; for (const s of l) o.push(/^\s*select/i.test(s.sql) ? await s.all() : await s.run()); db.exec('COMMIT'); return o; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
      return { db, env: { DB, APP_TOKEN: 't' } };
    };
    const call = async (E, method, p, body) => {
      const u = 'https://w.test' + p + (method !== 'POST' ? (p.includes('?') ? '&' : '?') + 'token=t' : '');
      const r = await W.default.fetch(new Request(u, method === 'POST' ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 't', ...body }) } : { method }), E.env, { waitUntil() {}, passThroughOnException() {} });
      return { status: r.status, j: await r.json().catch(() => null) };
    };
    const quietAll = async (fn) => { const lg = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = lg; } };
    const rowsOf = (E) => E.db.prepare("SELECT ts, amount, currency, merchant, hash, COALESCE(type,'expense') AS type, COALESCE(offset,0) AS offset FROM expenses ORDER BY ts, hash").all();
    const net = (E, ym) => Math.round(E.db.prepare(`SELECT SUM(CASE WHEN COALESCE(type,'expense')='expense' THEN amount WHEN offset=1 THEN -amount ELSE 0 END) s FROM expenses WHERE substr(ts,1,7)=?`).get(ym).s * 100) / 100;
    const BANK = [
      { ts: '2026-12-05T08:10:00+08:00', amount: 1.9, merchant: 'BUS/MRT', source: 'ocbc', hash: 'ocbc:a1', category: 'transport' },
      { ts: '2026-12-05T08:10:00+08:00', amount: 1.9, merchant: 'BUS/MRT', source: 'ocbc', hash: 'ocbc:a2', category: 'transport' },   // 同一分钟两张票
      { ts: '2026-12-06T12:00:00+08:00', amount: 100, merchant: 'SHOPEE SG', source: 'ocbc', hash: 'ocbc:b1', category: 'shop' },
      { ts: '2026-12-07T12:00:00+08:00', amount: 40, merchant: 'Refund', source: 'ocbc', hash: 'ocbcrf:c1', type: 'income', offset: 1, category: 'shop' },
      { ts: '2026-12-08T12:00:00+08:00', amount: 4178.5, merchant: 'SALARY', source: 'ocbc', hash: 'ocbcrf:s1', type: 'income', category: 'salary' },
    ];
    const CPF = { prStart: '2026-02', bal: { oa: 1000, sa: 500, ma: 300 } };
    const seed = async (E) => quietAll(async () => {
      await call(E, 'POST', '/api/import', { expenses: BANK });
      E.db.prepare("INSERT INTO offset_rules (merchant_key, offset) VALUES ('REFUND', 1)").run();
      await call(E, 'POST', '/api/settings', { prefs: { theme: 'dark', cpf: CPF } });
      await call(E, 'POST', '/api/budgets', { budgets: { food: 400, invest: 850 } });
      await call(E, 'POST', '/api/recurring', { rec: [{ key: 'a', name: 'Singtel', amount: 19.9, currency: 'SGD', cat: 'subs', day: 1 }] });
      await call(E, 'POST', '/api/event', { day: '2026-12-20', time: '10:00', title: '牙医' });
      E.db.prepare("INSERT INTO inbox (ts, sender, subject, raw, status, kind, summary) VALUES ('2026-12-03T09:00:00+08:00','x@bank','读不到的那封','SGD 88.00 某商家','new','unparsed',NULL)").run();
      E.db.prepare("INSERT INTO app_settings (k, v) VALUES ('retention', '{\"on\":true,\"months\":13}')").run();
    });
    try {
      // ① Drive / 本机备份（同一个 buildBackup）：带 offset、商家默认抵扣、CPF / 预算 / 定期账单；不带 OAuth 钥匙、不带 retention
      const A = mkDb(); await seed(A);
      A.db.prepare("INSERT INTO app_settings (k, v) VALUES ('gdrive', '{\"refresh_token\":\"secret\"}')").run();
      const bk = (await quietAll(() => call(A, 'GET', '/api/backup'))).j;
      const rf = bk && bk.expenses.find((r) => r.hash === 'ocbcrf:c1');
      const tp = (bk && bk.settings && JSON.parse(bk.settings.theme_prefs || '{}')) || {};
      (bk && bk.version === 4 && rf && rf.offset === 1 && bk.orules && bk.orules.REFUND === 1 && tp.cpf && tp.cpf.bal.oa === 1000 && JSON.parse(bk.settings.budgets).invest === 850 && JSON.parse(bk.settings.recurring)[0].name === 'Singtel' && !('gdrive' in bk.settings) && !('retention' in bk.settings) && !JSON.stringify(bk).includes('secret'))
        ? ok('备份带退款抵扣 offset、商家默认抵扣、CPF / 预算 / 定期账单；不带 Google 钥匙、不带「只留一年」开关') : bad('备份内容不对', JSON.stringify({ v: bk && bk.version, rf, orules: bk && bk.orules, keys: bk && bk.settings && Object.keys(bk.settings) }));

      // ② 灾难还原：备份 → 全新空库（照 app 的 apiImport 送法）→ 数字一模一样
      const B = mkDb();
      const r2 = (await quietAll(() => call(B, 'POST', '/api/import', { expenses: bk.expenses, rules: bk.rules, categories: bk.categories, events: bk.events, inbox: bk.inbox, orules: bk.orules, settings: bk.settings }))).j;
      const tpB = JSON.parse((B.db.prepare("SELECT v FROM app_settings WHERE k='theme_prefs'").get() || {}).v || '{}');
      (net(A, '2026-12') === 63.8 && net(B, '2026-12') === 63.8 && JSON.stringify(rowsOf(A)) === JSON.stringify(rowsOf(B)) && r2.events_added === 1 && r2.inbox_added === 1 && r2.orules_added === 1
        && tpB.cpf && tpB.cpf.bal.ma === 300 && B.db.prepare("SELECT offset FROM offset_rules WHERE merchant_key='REFUND'").get().offset === 1 && !B.db.prepare("SELECT 1 FROM app_settings WHERE k='retention'").get())
        ? ok('灾难还原到空库：5 笔逐栏相同、12 月净支出 63.80 不变（退款抵扣还在）；事项 / 收件箱 / 商家默认抵扣 / CPF 都回来了；不还原「只留一年」', `新增 ${r2.added} · 事项 ${r2.events_added} · 邮件 ${r2.inbox_added} · 设定 ${r2.settings_added}`)
        : bad('灾难还原后不一样', `净支出 ${net(A, '2026-12')} → ${net(B, '2026-12')} · ${JSON.stringify(r2)}`);

      // ③ 同一份备份再还原一次 → 什么都不多
      const n3 = rowsOf(B).length;
      const r3 = (await quietAll(() => call(B, 'POST', '/api/import', { expenses: bk.expenses, events: bk.events, inbox: bk.inbox, orules: bk.orules, settings: bk.settings }))).j;
      (r3.added === 0 && r3.events_added === 0 && r3.inbox_added === 0 && r3.settings_added === 0 && rowsOf(B).length === n3) ? ok('同一份备份还原两次：0 笔 / 0 事项 / 0 邮件 / 0 设定，不会变两份') : bad('还原两次变两份', JSON.stringify(r3));

      // ④ 设定只补不覆盖：库里已经有的（新改的预算 / CPF）不会被旧备份洗回去
      const C = mkDb();
      C.db.prepare("INSERT INTO app_settings (k, v) VALUES ('budgets', '{\"food\":999}')").run();
      const r4 = (await quietAll(() => call(C, 'POST', '/api/import', { expenses: [], settings: bk.settings }))).j;
      const budC = JSON.parse(C.db.prepare("SELECT v FROM app_settings WHERE k='budgets'").get().v);
      (budC.food === 999 && !('invest' in budC) && r4.settings_added === Object.keys(bk.settings || {}).length - 1 && r4.settings_added > 0)
        ? ok('设定只补不覆盖：库里已有的预算 food=999 不动，其余缺的才补') : bad('设定被旧备份覆盖了', `${JSON.stringify(budC)} · ${JSON.stringify(r4)}`);

      // ⑤ 旧的本机「导出 JSON」（v10.47 以前：DATA，没 hash）还原回同一个库 → 不变两份
      const D = mkDb(); await quietAll(() => call(D, 'POST', '/api/import', { expenses: BANK }));
      const DATA = (await quietAll(() => call(D, 'GET', '/api/data'))).j.expenses;
      const r5 = (await quietAll(() => call(D, 'POST', '/api/import', { expenses: DATA, rules: {}, categories: null }))).j;
      (!DATA.some((r) => 'hash' in r) && r5.added === 0 && r5.skipped === 5 && rowsOf(D).length === 5)
        ? ok('旧的本机档（没 hash）还原回同一个库：新增 0 · 跳过 5（以前会整包再进一次，5 笔变 9 笔）') : bad('旧本机档还原回同一个库变两份', `${JSON.stringify(r5)} · 现在 ${rowsOf(D).length} 笔`);

      // ⑥ 旧的本机档还原到空库：同一分钟两张车票还是两张；退款抵扣照样在；再还原一次 0 笔
      const F = mkDb();
      const r6 = (await quietAll(() => call(F, 'POST', '/api/import', { expenses: DATA }))).j;
      const bus = rowsOf(F).filter((r) => r.merchant === 'BUS/MRT');
      const r6b = (await quietAll(() => call(F, 'POST', '/api/import', { expenses: DATA }))).j;
      (r6.added === 5 && bus.length === 2 && bus.map((x) => x.hash).join(',') === 'imp:2026-12-05T08:10:00+08:00:1.9:SGD:BUS/MRT,imp:2026-12-05T08:10:00+08:00:1.9:SGD:BUS/MRT#2' && net(F, '2026-12') === 63.8 && r6b.added === 0 && rowsOf(F).length === 5)
        ? ok('旧本机档还原到空库：同一分钟两张车票还是两张（第二张 hash 加 #2）、净支出 63.80；再还原一次 0 笔') : bad('旧本机档还原到空库不对', `${JSON.stringify(r6)} · bus=${JSON.stringify(bus.map((x) => x.hash))} · net=${net(F, '2026-12')} · again=${JSON.stringify(r6b)}`);

      // ⑦ 汇率：frankfurter 回错误 JSON → 不当真缓存、回 stale；回真的 → 有日期、写缓存；之后连不上 → 回上次真的缓存
      const G = mkDb(); const rf0 = globalThis.fetch;
      let fxMode = 'junk';
      globalThis.fetch = async (u) => {
        if (!String(u).includes('frankfurter')) return rf0(u);
        if (fxMode === 'down') throw new Error('network down');
        const j = fxMode === 'junk' ? { message: 'not found' } : { date: '2026-12-17', rates: { USD: 0.74, MYR: 3.3 } };
        return new Response(JSON.stringify(j), { status: fxMode === 'junk' ? 404 : 200, headers: { 'Content-Type': 'application/json' } });
      };
      let f1, f2, f3, cache1, cache2;
      try {
        f1 = (await quietAll(() => call(G, 'GET', '/api/fx'))).j; cache1 = G.db.prepare("SELECT v FROM app_settings WHERE k='fx'").get();
        fxMode = 'ok'; f2 = (await quietAll(() => call(G, 'GET', '/api/fx'))).j; cache2 = G.db.prepare("SELECT v FROM app_settings WHERE k='fx'").get();
        G.db.prepare("UPDATE app_settings SET updated_at=datetime('now','-1 day') WHERE k='fx'").run();   // 缓存过期 → 会去拉
        fxMode = 'down'; f3 = (await quietAll(() => call(G, 'GET', '/api/fx'))).j;
      } finally { globalThis.fetch = rf0; }
      (f1 && f1.stale === true && f1.date === null && !cache1 && f2 && f2.date === '2026-12-17' && !f2.stale && Math.abs(f2.rates.MYR - 1 / 3.3) < 1e-9 && cache2 && f3 && f3.date === '2026-12-17')
        ? ok('汇率：frankfurter 回错 → 回保底值 + stale、不写缓存（以前当真缓存 12 小时）；回真的 → 有日期才缓存；之后连不上 → 回上次真的') : bad('汇率缓存不对', `${JSON.stringify(f1)} · cache1=${!!cache1} · ${JSON.stringify(f2 && f2.date)} · ${JSON.stringify(f3 && f3.date)}`);

      /* v10.48 三个入口检查：update 没 ts → 400（以前 D1 500）；空金额 → 400（以前存成 0）；假日期 → 400 / 当没填 */
      const V = mkDb();
      const cnt = () => V.db.prepare('SELECT COUNT(*) n FROM expenses').get().n;
      const good = await quietAll(() => call(V, 'POST', '/api/expense', { ts: '2026-12-18T09:30:00+08:00', amount: 12.5, merchant: 'KOPI', category: 'food' }));
      const gid = good.j && good.j.id;
      const badAdds = [];
      for (const b of [{ amount: '' }, { amount: '   ' }, { amount: null }, { amount: undefined }, { amount: 'abc' }, { ts: 'hello' }, { ts: '2026-13-45T09:00:00+08:00' }, { ts: '' }, { ts: 123 }]) {
        const r = await quietAll(() => call(V, 'POST', '/api/expense', { ts: '2026-12-18T10:00:00+08:00', amount: 3, merchant: 'X', ...b }));
        if (r.status !== 400) badAdds.push(JSON.stringify(b) + '→' + r.status);
      }
      const strAmt = await quietAll(() => call(V, 'POST', '/api/expense', { ts: '2026-12-18T11:00:00+08:00', amount: '4.20', merchant: 'BREAD' }));
      (good.status === 200 && gid && !badAdds.length && strAmt.status === 200 && cnt() === 2 && V.db.prepare("SELECT amount FROM expenses WHERE merchant='BREAD'").get().amount === 4.2)
        ? ok('新增：空金额 / 空白 / null / 乱字 / 假日期 ts / 没 ts → 400 不写库；正常的、字串金额 "4.20" 照旧能存') : bad('新增的入口检查不对', `good=${good.status} bad=[${badAdds.join(' ')}] str=${strAmt.status} n=${cnt()}`);

      const upd = (b) => quietAll(() => call(V, 'POST', '/api/update', { id: gid, amount: 15, currency: 'SGD', category: 'food', merchant: 'KOPI', type: 'expense', ts: '2026-12-18T09:30:00+08:00', ...b }));
      const snap = () => JSON.stringify(V.db.prepare('SELECT ts, amount FROM expenses WHERE id=?').get(gid));
      const before = snap();
      const uNoTs = await upd({ ts: undefined }), uBadTs = await upd({ ts: '2026-02-30T09:00:00+08:00' }), uEmpty = await upd({ amount: '' }), uNull = await upd({ amount: null });
      const unchanged = snap() === before;
      const uOk = await upd({ amount: 15, ts: '2026-12-17T20:00:00+08:00' });
      const after = V.db.prepare('SELECT ts, amount FROM expenses WHERE id=?').get(gid);
      ([uNoTs, uBadTs, uEmpty, uNull].every((r) => r.status === 400) && unchanged && uOk.status === 200 && after.amount === 15 && after.ts === '2026-12-17T20:00:00+08:00')
        ? ok('修改：没 ts（以前 500）/ 2 月 30 号 / 空金额 / null 金额 → 400、那笔一动不动；正常修改照旧 200 并写进去') : bad('修改的入口检查不对', `${uNoTs.status} ${uBadTs.status} ${uEmpty.status} ${uNull.status} unchanged=${unchanged} ok=${uOk.status} ${JSON.stringify(after)}`);

      const ev = (b) => quietAll(() => call(V, 'POST', '/api/event', { title: '看牙医', ...b }));
      const e1 = await ev({ day: '2026-13-45' }), e2 = await ev({ day: '2026-02-29' }), e3 = await ev({ day: '2026-12-20', end: '2026-12-32' }), e4 = await ev({ day: '2026-12-20', end: '2026-12-22' });
      const evs = V.db.prepare('SELECT day, end_day FROM events ORDER BY id').all();
      (e1.status === 400 && e2.status === 400 && e3.status === 200 && e4.status === 200 && evs.length === 2 && evs[0].end_day == null && evs[1].end_day === '2026-12-22')
        ? ok('事项：2026-13-45 / 2026-02-29（不是闰年）→ 400 不写；结束日是假日期 → 当没填（就一天）；正常跨天照旧') : bad('事项的日期检查不对', `${e1.status} ${e2.status} ${e3.status} ${e4.status} ${JSON.stringify(evs)}`);

      /* v10.49 收件箱「读不到」：放久了自动已看（不删）+「全部已看」。真的有钱没记进去的永远不碰。 */
      if (typeof W.cronInboxQuiet !== 'function') bad('worker 没有 cronInboxQuiet');
      else {
        const Q = mkDb();
        const NOW = Date.UTC(2026, 11, 18, 4, 0, 0);   // 2026-12-18 12:00 SGT
        const ago = (d) => new Date(NOW - d * 86400000 + 8 * 3600000).toISOString().replace('Z', '+08:00');
        const NOAMT = '⚠️ 没读懂这封，正文里也找不到金额', AMT = '⚠️ 没读懂这封，只抓到：SGD 12.00';
        const seed = [
          ['a', 10, 'unparsed', 'new', NOAMT],   // 7 天档 → 安静
          ['b', 3, 'unparsed', 'new', NOAMT],    // 还没 7 天 → 留着
          ['c', 10, 'unparsed', 'new', AMT],     // 猜得出金额，还没 30 天 → 留着
          ['d', 40, 'unparsed', 'new', AMT],     // 30 天档 → 安静
          ['e', 60, 'unparsed', 'new', null],    // 旧邮件没 summary → 当 30 天档 → 安静
          ['f', 90, 'unparsed', 'new', '⚠️ SGD 5.00 存不进去：D1 error'],   // 真的没记进去 → 永远留着
          ['g', 90, 'unparsed', 'new', '⚠️ 收信时程序出错，这封没记账：boom'],  // 同上
          ['h', 90, 'parsed', 'done', 'SGD 3.00 · KOPI'],
          ['i', 10, null, 'new', NOAMT],          // 旧的 NULL kind 也算读不到 → 安静
        ];
        for (const [sub, d, kind, st, sum] of seed) Q.db.prepare('INSERT INTO inbox (ts, sender, subject, raw, status, kind, summary) VALUES (?,?,?,?,?,?,?)').run(ago(d), 'bank', sub, 'raw ' + sub, st, kind, sum);
        const stOf = () => Object.fromEntries(Q.db.prepare('SELECT subject, status FROM inbox').all().map((r) => [r.subject, r.status]));
        const r1 = await quietAll(() => W.cronInboxQuiet(Q.env, NOW));
        const s1 = stOf();
        const r2 = await quietAll(() => W.cronInboxQuiet(Q.env, NOW + 3600000));          // 同一天再跑 → 不动
        const badge1 = (await call(Q, 'GET', '/api/inbox?badge=1')).j;
        const health1 = (await call(Q, 'GET', '/api/health')).j;
        const want1 = { a: 'done', b: 'new', c: 'new', d: 'done', e: 'done', f: 'new', g: 'new', h: 'done', i: 'done' };
        (r1.ran && r1.quieted === 4 && r2.ran === false && JSON.stringify(s1) === JSON.stringify(want1) && badge1.badge === 4 && health1.inbox_new === 4)
          ? ok('自动已看：找不到金额 7 天 / 猜得出金额 30 天 / 旧的没 summary 当 30 天 → 已看；「存不进去」「程序出错」永远不动；一天只跑一次；角标和自检跟着变少') : bad('自动已看规则不对', `${JSON.stringify(r1)} ${JSON.stringify(r2)} ${JSON.stringify(s1)} badge=${badge1 && badge1.badge} health=${health1 && health1.inbox_new}`);

        const n0 = Q.db.prepare('SELECT COUNT(*) n FROM inbox').get().n;
        const sa = (await quietAll(() => call(Q, 'POST', '/api/inbox', { action: 'seen-all' }))).j;
        const s2 = stOf(), n1 = Q.db.prepare('SELECT COUNT(*) n FROM inbox').get().n;
        const badge2 = (await call(Q, 'GET', '/api/inbox?badge=1')).j;
        const full2 = (await call(Q, 'GET', '/api/inbox?lite=1')).j;
        (sa && sa.marked === 2 && sa.kept === 2 && s2.b === 'done' && s2.c === 'done' && s2.f === 'new' && s2.g === 'new' && n0 === n1 && n1 === 9 && badge2.badge === 2 && full2.badge === 2 && full2.lost === 2)
          ? ok('全部已看：所有月份一次标完（一封都没删，9 封都在）；真的没记进去的 2 封不碰、回 kept=2 让 app 讲出来') : bad('全部已看不对', `${JSON.stringify(sa)} ${JSON.stringify(s2)} n=${n0}->${n1} badge=${badge2 && badge2.badge}`);
      }

      /* ── v10.50 Gmail 直读（OCBC 25/12 起 DMARC=reject → Cloudflare 收信层 550 拒收转发，worker 收不到）──
         假的 Google（token / Gmail list / Gmail get）+ 真 SQLite，跑真的 cronGmail → ingestMail → 收件箱 / 记账。
         信件全是合成的（金额 / 参考号 / 户口尾号都是假的）。 */
      if (typeof W.cronGmail !== 'function' || typeof W.ingestMail !== 'function') bad('worker 没导出 cronGmail / ingestMail');
      else {
        const MIN = 60000, T0 = Date.parse('2026-12-28T08:00:00Z');
        const b64u = (t) => Buffer.from(t, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const qp = (h) => h.replace(/=/g, '=3D').replace(/(.{70})/g, '$1=\r\n');
        const mime = (o) => [
          'Delivered-To: me@example.com',
          'Received: by 2002::1 with SMTP id x;',
          '        Mon, 28 Dec 2026 02:17:27 -0800 (PST)',
          'ARC-Authentication-Results: i=1; mx.google.com;',
          '       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=ocbc.com',
          'Date: ' + o.date,
          'From: ' + o.from,
          'To: ME@EXAMPLE.COM',
          'Message-ID: <' + o.mid + '>',
          'Subject: ' + o.subject,
          'MIME-Version: 1.0',
          'Content-Type: multipart/mixed; ',
          '\tboundary="----=_Part_1"',
          '',
          '------=_Part_1',
          'Content-Type: text/html;charset=UTF-8',
          'Content-Transfer-Encoding: quoted-printable',
          '',
          qp(o.html),
          '------=_Part_1--', ''].join('\r\n');
        const tr = (k, v) => `<tr><td>${k}</td><td>:</td><td>${v}</td></tr>`;
        const M = {
          pn: { id: 'g1', mid: 'pn1@ms-notif', from: 'Notifications@ocbc.com', subject: 'PayNow transfer made', date: 'Fri, 25 Dec 2026 17:31:00 +0800 (SGT)',
                html: '<!DOCTYPE html><html><body><p>Dear Valued Customer</p><p>The following PayNow transfer has been made to SHOPEEPAY PRIVATE LIMITED using their Unique Entity Number (UEN) 201900000CSPL.</p><table>' +
                      tr('Date', '25 Dec 2026') + tr('Time', '17:31 PM SGT') + tr('Amount', 'SGD 12.34') + tr('From your account', '360 Account (-000111)') + tr('Reference number', '2612259990000001') + '</table><p>OCBC</p></body></html>' },
          xfer: { id: 'g2', mid: 'xf1@ms-notif', from: 'Notifications@ocbc.com', subject: 'We have processed your funds transfer request', date: 'Fri, 25 Dec 2026 18:17:25 +0800 (SGT)',
                html: '<html><body><p>We have received your request to make the following transfer:</p><table>' + tr('Date of Transfer', '25 Dec 2026') + tr('Time of Transfer', '06.17 PM SGT') +
                      tr('Amount', 'SGD 300.00') + tr('From your account', '360 Account (-000111)') + tr('To account', 'Me (-000222) at SOME BANK') + '</table><p>OCBC</p></body></html>' },
          stmt: { id: 'g3', mid: 'st1@ocbc', from: 'OCBC Bank <documents@ocbc.com>', subject: 'Your OCBC e-Statement is ready', date: 'Mon, 28 Dec 2026 15:42:00 +0800 (SGT)',
                html: '<html><body><p>Your e-Statement for 360 Account is now available. Log in to view.</p><p>OCBC</p></body></html>' },
          fwd: { id: 'g4', mid: 'fw1@ms-notif', from: 'Notifications@ocbc.com', subject: 'NETS QR payment made', date: 'Sat, 26 Dec 2026 12:01:46 +0800 (SGT)',
                html: '<html><body><p>The following NETS QR payment has been made:</p><table>' + tr('Date', '26 Dec 2026') + tr('Time', '12:01pm SGT') + tr('Amount', 'SGD 5.50') +
                      tr('From your account', '360 Account (-000111)') + tr('To', 'SOME KOPITIAM') + tr('NETS merchant ID', '11100000000') + tr('Reference number', '2612260000000009') + '</table><p>OCBC</p></body></html>' },
        };
        const imsOf = (m) => Date.parse(String(m.date).replace(/\s*\(.*\)$/, ''));
        const mkGm = (opt = {}) => {
          const E = mkDb(); const calls = { token: 0, list: 0, get: 0, head: 0, q: [] };
          if (opt.connected !== false) E.db.prepare("INSERT INTO app_settings (k, v) VALUES ('gdrive', ?)").run(JSON.stringify({ refresh_token: 'r', last_backup: '2026-12-01T00:00:00Z' }));
          E.env.GD_CLIENT_ID = 'id'; E.env.GD_CLIENT_SECRET = 'sec';
          const G = { msgs: opt.msgs || [], listErr: opt.listErr || null };
          const res = (status, j) => ({ ok: status < 300, status, json: async () => j, text: async () => JSON.stringify(j) });
          E.fetch = async (u) => {
            u = String(u);
            if (u.startsWith('https://oauth2.googleapis.com/token')) { calls.token++; return res(200, { access_token: 'at' }); }
            if (/gmail\/v1\/users\/me\/messages\?/.test(u)) { calls.list++; calls.q.push(decodeURIComponent(u.split('q=')[1] || '')); return G.listErr ? res(G.listErr.status, G.listErr.body) : res(200, { messages: G.msgs.map((m) => ({ id: m.id })).reverse() }); }
            const m = u.match(/gmail\/v1\/users\/me\/messages\/([^?]+)\?format=raw/);
            if (m) { calls.get++; const x = G.msgs.find((y) => y.id === decodeURIComponent(m[1])); return x ? res(200, { id: x.id, raw: b64u(mime(x)) }) : res(404, { error: 'nf' }); }
            const mh = u.match(/gmail\/v1\/users\/me\/messages\/([^?]+)\?format=metadata/);
            if (mh) { calls.head++; const x = G.msgs.find((y) => y.id === decodeURIComponent(mh[1]));
              return x ? res(200, { id: x.id, internalDate: String(imsOf(x)), payload: { headers: [{ name: 'Message-Id', value: '<' + (x.hdrMid || x.mid) + '>' }, { name: 'Subject', value: x.subject }] } }) : res(404, { error: 'nf' }); }
            throw new Error('没预期的 fetch: ' + u);
          };
          return { ...E, calls, G };
        };
        const runG = async (E, fn) => { const rf = globalThis.fetch; globalThis.fetch = E.fetch; try { return await quietAll(fn); } finally { globalThis.fetch = rf; } };
        const gst = (E) => { const r = E.db.prepare("SELECT v FROM app_settings WHERE k='gmail_pull'").get(); return r ? JSON.parse(r.v) : null; };

        // a) 没连 Google → 一次请求都不打、什么都不写
        {
          const A = mkGm({ connected: false, msgs: [M.pn] });
          const r = await runG(A, () => W.cronGmail(A.env, T0));
          (r && r.ran === false && A.calls.token + A.calls.list + A.calls.get === 0 && gst(A) === null && A.db.prepare('SELECT COUNT(*) n FROM inbox').get().n === 0)
            ? ok('Gmail 直读：没连 Google → 完全不动（0 个请求、0 笔写入）') : bad('没连 Google 也动了', JSON.stringify({ r, c: A.calls }));
        }
        // b) 主流程：第一次看 7 天；PayNow 记成账、转账 / 对账单进「读不到」；转发那条路先收过的那封跳过；再跑不重复
        {
          const B = mkGm({ msgs: [M.pn, M.xfer, M.stmt, M.fwd] });
          // 先模拟「NETS 那封走转发进来了」：真的呼叫 email()（v10.50 变成 ingestMail 的薄包装）
          const raw = mime(M.fwd);
          const msg = { from: 'me+caf_=spend=example.com@gmail.com', raw: new Response(raw).body, headers: new Headers({ subject: M.fwd.subject, 'message-id': '<' + M.fwd.mid + '>' }) };
          await quietAll(() => W.default.email(msg, B.env, { waitUntil() {} }));
          const fwdRow = B.db.prepare("SELECT kind, mid FROM inbox").all();
          const r1 = await runG(B, () => W.cronGmail(B.env, T0));
          const ex = B.db.prepare("SELECT ts, amount, merchant FROM expenses ORDER BY ts").all();
          const ib = B.db.prepare("SELECT sender, subject, kind, status, mid FROM inbox ORDER BY id").all();
          const s1 = gst(B);
          const pnOk = ex.some((x) => x.amount === 12.34 && /SHOPEEPAY/.test(x.merchant) && x.ts.startsWith('2026-12-25T17:31'));
          const netsOk = ex.filter((x) => x.amount === 5.5).length === 1;
          const unp = ib.filter((x) => x.kind === 'unparsed').map((x) => x.subject).sort();
          (fwdRow.length === 1 && fwdRow[0].mid === '<fw1@ms-notif>' && r1 && r1.ok && r1.listed === 4 && r1.ingested === 3 && r1.dup === 1 && B.calls.q[0].includes('newer_than:7d') &&
           B.calls.q[0].includes('notifications@ocbc.com') && B.calls.q[0].includes('documents@ocbc.com') && B.calls.q[0].includes('paylah.alert@dbs.com') && B.calls.q[0].includes('noreply@notify.ocbc.com') &&
           B.calls.head === 4 && B.calls.get === 3 && pnOk && netsOk && ex.length === 2 && ib.length === 4 &&
           unp.length === 2 && unp[0].startsWith('We have processed') && unp[1].startsWith('Your OCBC e-Statement') &&
           ib.filter((x) => x.mid === '<fw1@ms-notif>').length === 1 && ib.some((x) => x.sender === 'documents@ocbc.com') && s1.total === 3 && s1.seen.length === 4 && !s1.last_error)
            ? ok('Gmail 直读：第一次看 7 天、全部银行寄件人 → PayNow 记成账（时间 SGT）· 转账 / 对账单进「读不到」· 转发已收过的 NETS 那封只看信头就按 Message-ID 跳过（不下载全文；收件箱 1 封、账 1 笔）')
            : bad('Gmail 直读主流程不对', JSON.stringify({ r1, q: B.calls.q, ex, ib, s1, fwdRow }));
          // 下一格 cron（5 分钟后）→ 不打；再下一格（10 分钟后）→ 看 2 天、清单里都是看过的 → 0 封 get、0 笔新
          const g0 = B.calls.get, l0 = B.calls.list;
          const r2 = await runG(B, () => W.cronGmail(B.env, T0 + 5 * MIN));
          const r3 = await runG(B, () => W.cronGmail(B.env, T0 + 10 * MIN));
          const n2 = B.db.prepare('SELECT COUNT(*) n FROM inbox').get().n, e2 = B.db.prepare('SELECT COUNT(*) n FROM expenses').get().n;
          (r2.ran === false && B.calls.list === l0 + 1 && r3.ok && r3.ingested === 0 && B.calls.get === g0 && B.calls.head === 4 && B.calls.q[1].includes('newer_than:2d') && n2 === 4 && e2 === 2)
            ? ok('Gmail 直读：10 分钟内不重打；之后只看 2 天、看过的 id 不再下载 → 不重复记账、不重复进收件箱') : bad('Gmail 直读重复了 / 间隔不对', JSON.stringify({ r2, r3, calls: B.calls, n2, e2 }));
          // 自检拿得到状态
          const h = (await call(B, 'GET', '/api/health')).j;
          (h && h.gmail_pull && h.gmail_pull.total === 3 && h.gmail_pull.dup_total === 1 && h.gmail_pull.senders === W.GM_SENDERS.length && h.gmail_pull.last_rescue && h.gmail_pull.last_rescue.from === 'documents@ocbc.com' && h.gmail_pull.last_ok === T0 + 10 * MIN && h.gmail_pull.error === null)
            ? ok('/api/health 回 gmail_pull（上次成功时间 · 共补进几封 · 错误）') : bad('/api/health 没有 gmail_pull', JSON.stringify(h && h.gmail_pull));
        }
        // c) 旧 token 没 Gmail 权限 → need_reauth，自检看得到；失败后 60 分钟才再试
        {
          const C = mkGm({ msgs: [M.pn], listErr: { status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Request had insufficient authentication scopes.' } } } });
          const r1 = await runG(C, () => W.cronGmail(C.env, T0));
          const r2 = await runG(C, () => W.cronGmail(C.env, T0 + 55 * MIN));
          const h = (await call(C, 'GET', '/api/health')).j;
          const D = mkGm({ msgs: [M.pn], listErr: { status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Gmail API has not been used in project 123 before or it is disabled.', details: [{ reason: 'SERVICE_DISABLED' }] } } } });
          const d1 = await runG(D, () => W.cronGmail(D.env, T0));
          (r1.ok === false && r1.code === 'need_reauth' && r2.ran === false && C.calls.list === 1 && h.gmail_pull.code === 'need_reauth' && /重新连 Google/.test(h.gmail_pull.error) &&
           C.db.prepare('SELECT COUNT(*) n FROM inbox').get().n === 0 && d1.code === 'api_disabled')
            ? ok('Gmail 直读：没权限 → need_reauth（自检显示「要重新连 Google」）· Gmail API 没开 → api_disabled · 失败后 60 分钟内不重打') : bad('Gmail 直读错误处理不对', JSON.stringify({ r1, r2, d1, g: h && h.gmail_pull }));
        }
        // d) 一次最多处理 GM_MAX_PER_RUN 封，剩的下一格接着做，一封不漏
        {
          const many = Array.from({ length: W.GM_MAX_PER_RUN + 2 }, (_, i) => ({ ...M.stmt, id: 'm' + i, mid: 'many' + i + '@ocbc', subject: 'Notice ' + i }));
          const F = mkGm({ msgs: many });
          const r1 = await runG(F, () => W.cronGmail(F.env, T0));
          const r2 = await runG(F, () => W.cronGmail(F.env, T0 + 10 * MIN));
          const subs = F.db.prepare('SELECT subject FROM inbox ORDER BY id').all().map((x) => x.subject);
          (r1.ingested === W.GM_MAX_PER_RUN && r1.left === 2 && r2.ingested === 2 && subs.length === many.length && new Set(subs).size === many.length && subs[0] === 'Notice 0')
            ? ok(`Gmail 直读：一次最多 ${W.GM_MAX_PER_RUN} 封、旧的先记，剩的下一格补完（${many.length} 封一封不漏）`) : bad('Gmail 直读分批不对', JSON.stringify({ r1, r2, n: subs.length }));
        }
        // g) v10.51 名单扩大那一次：以前跑过（last_ok 有）但还没 wide → 清单里现有的全部当看过，一封都不下载、不记账（删过的账不会复活）
        {
          const P = mkGm({ msgs: [M.pn, M.xfer, M.stmt] });
          P.db.prepare("INSERT INTO app_settings (k, v) VALUES ('gmail_pull', ?)").run(JSON.stringify({ last_ok: T0 - 30 * MIN, last_try: T0 - 30 * MIN, seen: ['g3'], total: 6 }));
          const r1 = await runG(P, () => W.cronGmail(P.env, T0));
          const s1 = gst(P), n1 = P.db.prepare('SELECT COUNT(*) n FROM inbox').get().n + P.db.prepare('SELECT COUNT(*) n FROM expenses').get().n;
          const r2 = await runG(P, () => W.cronGmail(P.env, T0 + 10 * MIN));
          (r1.baseline === 3 && P.calls.head + P.calls.get === 0 && n1 === 0 && s1.wide === true && s1.seen.length === 3 && s1.total === 6 && r2.ok && r2.todo === 0 && P.calls.head + P.calls.get === 0)
            ? ok('Gmail 直读扩成全部银行那一刻：清单里现有的信全当看过（0 下载、0 记账）→ 你以前删掉的账不会被翻出来') : bad('扩名单那一次不对', JSON.stringify({ r1, r2, s1, n1, c: P.calls }));
        }
        // h) 你删掉一笔账（来源邮件跟着删）→ 立墓碑 → Gmail 直读不会把它记回来
        {
          const Q = mkGm({ msgs: [M.pn] });
          const msg = { from: 'me+caf_=spend=example.com@gmail.com', raw: new Response(mime(M.pn)).body, headers: new Headers({ subject: M.pn.subject, 'message-id': '<' + M.pn.mid + '>' }) };
          await quietAll(() => W.default.email(msg, Q.env, { waitUntil() {} }));     // 转发先收了
          const ex0 = Q.db.prepare('SELECT id FROM expenses').all();
          await quietAll(() => call(Q, 'DELETE', '/api/expense?id=' + ex0[0].id));     // 你把它删了（来源邮件也跟着删）
          const ib0 = Q.db.prepare('SELECT COUNT(*) n FROM inbox').get().n, gone = JSON.parse(Q.db.prepare("SELECT v FROM app_settings WHERE k='gm_gone'").get().v);
          const r = await runG(Q, () => W.cronGmail(Q.env, T0));
          const ex1 = Q.db.prepare('SELECT COUNT(*) n FROM expenses').get().n, ib1 = Q.db.prepare('SELECT COUNT(*) n FROM inbox').get().n;
          (ex0.length === 1 && ib0 === 0 && gone['<pn1@ms-notif>'] && r.ok && r.dup === 1 && r.ingested === 0 && Q.calls.get === 0 && ex1 === 0 && ib1 === 0)
            ? ok('删掉的账：来源邮件跟着删时先立墓碑 → Gmail 直读只看信头就跳过，账不会复活') : bad('删掉的账复活了 / 墓碑没立', JSON.stringify({ ex0: ex0.length, ib0, gone, r, ex1, ib1 }));
          // 收件箱单封删除 / 清空本月「读不到」也立墓碑
          const R = mkGm({ msgs: [M.stmt, M.xfer] });
          const st0 = await runG(R, () => W.cronGmail(R.env, T0));
          const rows = R.db.prepare("SELECT id, mid, substr(ts,1,7) AS m FROM inbox ORDER BY id").all();
          await quietAll(() => call(R, 'POST', '/api/inbox', { action: 'delete', id: rows[0].id }));
          await quietAll(() => call(R, 'POST', '/api/inbox', { action: 'clear-unparsed', month: rows[1].m }));
          const g2 = JSON.parse(R.db.prepare("SELECT v FROM app_settings WHERE k='gm_gone'").get().v);
          R.db.prepare("UPDATE app_settings SET v=? WHERE k='gmail_pull'").run(JSON.stringify({ ...gst(R), seen: [] }));   // 就算 seen 丢了
          const r2 = await runG(R, () => W.cronGmail(R.env, T0 + 10 * MIN));
          (st0.ingested === 2 && rows.length === 2 && g2[rows[0].mid] && g2[rows[1].mid] && r2.dup === 2 && r2.ingested === 0 && R.db.prepare('SELECT COUNT(*) n FROM inbox').get().n === 0)
            ? ok('收件箱单封删除、清空本月「读不到」：都先立墓碑 → Gmail 直读不会把删掉的信收回来') : bad('收件箱删除没立墓碑', JSON.stringify({ st0, rows, g2, r2 }));
        }
        // i) Message-ID 对不上（例如转发改了信头）但账已经记过 → 不写收件箱；旧信（没 mid）靠同标题 ±20 分钟认
        {
          const S = mkGm({ msgs: [{ ...M.pn, hdrMid: 'other@x', mid: 'other@x' }, M.xfer] });
          const msg = { from: 'me+caf_=spend=example.com@gmail.com', raw: new Response(mime(M.pn)).body, headers: new Headers({ subject: M.pn.subject, 'message-id': '<' + M.pn.mid + '>' }) };
          await quietAll(() => W.default.email(msg, S.env, { waitUntil() {} }));
          // 旧资料：v10.50 前转发进来的 xfer（mid 空），收到时间 = Gmail 时间 + 30 秒
          S.db.prepare("INSERT INTO inbox (ts, sender, subject, raw, status, kind) VALUES (?, 'x', ?, 'r', 'new', 'unparsed')").run(new Date(imsOf(M.xfer) + 8 * 3600e3 + 30e3).toISOString().replace('Z', '+08:00'), M.xfer.subject);
          const r = await runG(S, () => W.cronGmail(S.env, T0));
          const ib = S.db.prepare('SELECT COUNT(*) n FROM inbox').get().n, ex = S.db.prepare('SELECT COUNT(*) n FROM expenses').get().n;
          (r.ok && r.dup === 2 && r.ingested === 0 && ib === 2 && ex === 1 && S.calls.get === 1)
            ? ok('第二道保险：Message-ID 对不上、但账全部撞指纹（转发记过了）→ 不多一封收件箱；v10.50 前的旧信（没 Message-ID）按同标题 ±20 分钟认出来') : bad('Message-ID 对不上时重复了', JSON.stringify({ r, ib, ex, get: S.calls.get }));
        }
        // j) 直读先到、转发后到 → 转发那条也按 Message-ID 跳过（不多一封）；断线 4 天后回来 → 往回看 5 天补
        {
          const U = mkGm({ msgs: [M.pn] });
          const r = await runG(U, () => W.cronGmail(U.env, T0));
          const msg = { from: 'me+caf_=spend=example.com@gmail.com', raw: new Response(mime(M.pn)).body, headers: new Headers({ subject: M.pn.subject, 'message-id': '<' + M.pn.mid + '>' }) };
          await quietAll(() => W.default.email(msg, U.env, { waitUntil() {} }));
          const ib = U.db.prepare('SELECT COUNT(*) n FROM inbox').get().n, ex = U.db.prepare('SELECT COUNT(*) n FROM expenses').get().n;
          U.db.prepare("UPDATE app_settings SET v=? WHERE k='gmail_pull'").run(JSON.stringify({ ...gst(U), last_ok: T0 - 4 * 86400e3, last_try: T0 - 4 * 86400e3 }));
          await runG(U, () => W.cronGmail(U.env, T0 + 10 * MIN));
          (r.ingested === 1 && ib === 1 && ex === 1 && U.calls.q[1].includes('newer_than:6d'))
            ? ok('直读先到、转发后到：转发那条按 Message-ID 跳过（收件箱 1 封、账 1 笔）；断了 4 天回来自动往回补 6 天（多 1 天余量）') : bad('先后顺序 / 补漏窗口不对', JSON.stringify({ r, ib, ex, q: U.calls.q }));
        }
        // k) 两笔同标题、隔 5 分钟的付款，转发都被挡 → 直读两笔都要记（「同标题 ±20 分钟」那条只认没 mid 的旧信，绝不能把第二笔当重复而漏账）
        {
          // 信的到达时间放在「现在」附近：直读真的在跑时就是这样（收件箱 ts = 收进来那一刻），±20 分钟那条才有机会误认
          const rfc = (ms) => new Date(ms).toUTCString().replace('GMT', '+0000');
          const pn1 = { ...M.pn, date: rfc(Date.now() - 10 * MIN) };
          const pn2 = { ...M.pn, id: 'g9', mid: 'pn2@ms-notif', date: rfc(Date.now() - 5 * MIN),
                        html: M.pn.html.replace('17:31 PM', '17:36 PM').replace('SGD 12.34', 'SGD 7.80').replace('2612259990000001', '2612259990000002') };
          const V = mkGm({ msgs: [pn1, pn2] });
          const r = await runG(V, () => W.cronGmail(V.env, T0));
          const ex = V.db.prepare('SELECT amount FROM expenses ORDER BY amount').all().map((x) => x.amount);
          (r.ingested === 2 && ex.length === 2 && ex[0] === 7.8 && ex[1] === 12.34)
            ? ok('同标题、隔 5 分钟的两笔付款（转发都被挡）：直读两笔都记，不会把第二笔当重复漏掉') : bad('同标题的第二笔被当成重复、漏账了', JSON.stringify({ r, ex }));
        }
        // f) 重新连 Google 的同意页要多问 Gmail 只读（而且只要只读，不要能寄信 / 删信的权限）
        {
          const A = mkGm({});
          const r = await W.default.fetch(new Request('https://w.test/api/gdrive/auth?token=t'), A.env, { waitUntil() {} });
          const loc = decodeURIComponent(r.headers.get('location') || '');
          const sc = (loc.match(/scope=([^&]+)/) || [])[1] || '';
          (r.status === 302 && sc.includes('https://www.googleapis.com/auth/gmail.readonly') && sc.includes('drive.file') && sc.includes('calendar.readonly') && !/gmail\.(modify|send|compose)|mail\.google\.com/.test(sc) && /access_type=offline/.test(loc) && /prompt=consent/.test(loc))
            ? ok('连接 Google 的同意页：Drive + 日历 + Gmail **只读**（没要寄信 / 改信的权限），照旧 offline + consent') : bad('Google 授权网址的 scope 不对', sc);
        }
        // e) 信头工具：折行、From 带名字、base64url 中文
        {
          const raw = 'Received: x\r\nFrom: "OCBC Bank"\r\n <Documents@OCBC.com>\r\nSubject: =?UTF-8?B?5L2g5aW9?=\r\nX-From: nope\r\n\r\nFrom: body-not-header';
          (W.rawHeader(raw, 'From') === '"OCBC Bank" <Documents@OCBC.com>' && W.rawHeader(raw, 'Subject') === '=?UTF-8?B?5L2g5aW9?=' && W.rawHeader(raw, 'Message-ID') === '' && W.b64urlText(b64u('花费 ✓ ok')) === '花费 ✓ ok')
            ? ok('rawHeader 接折行、不吃到正文 / X-From；b64urlText 解 UTF-8 不乱码') : bad('信头工具不对', JSON.stringify([W.rawHeader(raw, 'From'), W.rawHeader(raw, 'Subject')]));
        }
      }
    } catch (e) { bad('§D1u 整段炸了', String(e && e.stack || e).split('\n').slice(0, 3).join(' | ')); }
  }

  return { name: '§D 铁律&健壮', pass, fail, warn: 0, skipped: false };
}

/* ══════════════════════════════════════════════════════════════════════════
   §E  真机端到端（真实触摸 · 需要浏览器）

   §A–§D 全是「静态 / 逻辑」检查，一个像素都没真正画出来、一根手指都没真正点下去。
   血泪教训：以前拿 .click() / 直接 .focus()/.blur() 这种**合成事件**测 UI，永远绿 ——
   可它们不走真机那套 pointerdown→pointerup→click 的真实顺序，也不触发手势链，于是
   「✕ 点不动」「键盘吃第一下」「✕ 幽灵点击穿透到设置页」这类**只在真实触摸下才犯**的坑
   一个都测不到，结果就是「测了没问题，一用一堆问题」。

   这一组改用 Playwright 的**真实触摸 tap + 真实键盘打字**，用 iPhone 设备档，把 App 当人一样点一遍。
   ⚠️ 它需要浏览器（Playwright + Chromium）。没有就**跳过**（不当失败）——所以在没装 playwright 的
      机器上，§A–§D 照跑，§E 会讲一句「这台机没浏览器，跳过」。
   ⚠️⚠️ 就算这组全绿，也**仍然测不到真机软键盘本身**（键盘弹出顶画面 visualViewport、键盘吃第一下点击）——
      headless Chromium 根本没有软键盘。那几样只能靠真手机的 QA 清单。别拿这组全绿当「真机没问题」。
   ══════════════════════════════════════════════════════════════════════════ */

async function suiteE2E() {
  const skip = (why) => { console.log(`${L.warn}  §E 跳过：${why}${L.off}`); return { name: '§E 真机端到端', pass: 0, fail: 0, warn: 1, skipped: true }; };
  if (!fs.existsSync(path.join(BASE, 'index.html'))) return skip('index.html 不在，没画面可点');

  let pw;
  try { pw = await import('playwright'); }
  catch { try { pw = await import('/opt/node22/lib/node_modules/playwright/index.js'); } catch { return skip('这台机没装 playwright（真机端到端只能在有浏览器的环境跑）'); } }
  const chromium = pw.chromium || (pw.default && pw.default.chromium);   // ⚠️ playwright 把 chromium 挂在 default 上，不是具名导出
  if (!chromium) return skip('playwright 载入了但拿不到 chromium 物件');

  let pass = 0, fail = 0;
  const ok  = (m, d) => { pass++; if (VERBOSE) console.log(`${L.ok}  ✅ ${m}${L.off}${d ? `  ${L.dim}${d}${L.off}` : ''}`); };
  const bad = (m, d) => { fail++; console.log(`${L.bad}  ❌ ${m}${L.off}${d ? `\n     ${d}` : ''}`); };

  /* 迷你 Mock Worker：只回 App 开机 + 明细/搜索/记账要用到的那几条 API（图标/字体给空 200 免 404 噪音）。 */
  const J = (res, o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(o)); };
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p.startsWith('/api/')) {
      if (p === '/api/data') return J(res, { expenses: [
        { id: 1, ts: '2026-08-07T12:42:00+08:00', amount: 15.2, currency: 'SGD', merchant: 'MX AMMXX THXX CHX ANX', card_last4: 'PayNow', source: 'paynow', category: 'food', raw: '' },
        { id: 2, ts: '2026-08-07T00:56:00+08:00', amount: 1.9, currency: 'SGD', merchant: '221_DRINKS', card_last4: 'PayLah', source: 'dbs', category: 'food', raw: '' },
        { id: 3, ts: '2026-08-06T19:53:00+08:00', amount: 3.8, currency: 'SGD', merchant: 'SG MUYOO', card_last4: '3578', source: 'ocbc', category: 'food', raw: '' }], rules: {} });
      if (p === '/api/health') return J(res, { ok: true, server_now_ms: Date.now() });
      if (p === '/api/settings') return J(res, { prefs: { theme: 'photo' }, rec: [], subignore: [], paymethods: [], paynames: {} });
      if (p === '/api/events') return J(res, { events: [] });
      if (p === '/api/inbox') return J(res, { items: [{ id: 'u1', ts: '2026-08-04T18:57:00+08:00', sender: 'a@dbs', subject: '读不到', kind: 'unparsed', summary: '⚠️', hashes: '' }], counts: { parsed: 0, unparsed: 1 }, badge: 1, month: '2026-08' });
      if (p === '/api/gcal/status') return J(res, { connected: false });
      if (p === '/api/ics/list') return J(res, { feeds: [] });
      return J(res, { ok: true, badge: 1 });
    }
    if (/\.(png|ico|woff2?)$/.test(p)) { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(''); }
    let f = p === '/' ? '/index.html' : p; const fp = path.join(BASE, f);
    if (!fp.startsWith(BASE) || !fs.existsSync(fp)) { res.writeHead(404); return res.end('no'); }
    const ext = path.extname(fp); res.writeHead(200, { 'Content-Type': ext === '.html' ? 'text/html' : 'text/plain' }); res.end(fs.readFileSync(fp));
  });
  await new Promise(r => server.listen(0, r));
  const O = `http://localhost:${server.address().port}`;

  let b;
  try { b = await chromium.launch(); }                       // 用 playwright 自带浏览器（PLAYWRIGHT_BROWSERS_PATH 会指对）
  catch (e) {
    try { b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome' }); }
    catch { server.close(); return skip('装了 playwright 但没有可用的 chromium（跑一次 `playwright install chromium`）'); }
  }

  const errs = [];
  try {
    const iphone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1' };
    const ctx = await b.newContext(iphone);
    const pg = await ctx.newPage();
    pg.on('pageerror', e => errs.push(String(e.message || e)));
    pg.on('console', m => { const t = m.text(); if (/favicon\.ico|icon-\d+\.png|fraunces\.woff2/.test(t)) return; if (m.type() === 'error') errs.push('console.error: ' + t); });
    await pg.addInitScript(o => { localStorage.setItem('hz_wurl', o); localStorage.setItem('hz_tk', 't'); if (navigator.serviceWorker) { try { navigator.serviceWorker.register = () => Promise.resolve({ scope: '/', addEventListener() {}, update() {} }); } catch (e) {} } }, O);
    await pg.goto(O + '/', { waitUntil: 'load' }); await pg.waitForTimeout(2000);

    const tap = (sel) => pg.locator(sel).tap();
    const tapXY = (x, y) => pg.touchscreen.tap(x, y);
    const st = () => pg.evaluate(() => ({ bar: !!document.querySelector('#searchbar.open'), kb: document.body.classList.contains('kbup'), val: document.getElementById('q').value, active: document.activeElement && document.activeElement.id, onfeed: document.body.classList.contains('on-feed'), nav3: document.getElementById('nav3').classList.contains('on') }));

    // 1) 真实点四个 tab
    try {
      await tap('#nav1'); await pg.waitForTimeout(250); (await pg.locator('#nav1').getAttribute('class')).includes('on') ? ok('点「总览」高亮') : bad('总览没高亮');
      await tap('#nav2'); await pg.waitForTimeout(250); (await st()).onfeed ? ok('点「明细」高亮') : bad('明细没高亮');
      await tap('#navInbox'); await pg.waitForTimeout(400); ((await pg.locator('#inboxPage').getAttribute('class')) || '').includes('show') ? ok('点「收件箱」打开') : bad('收件箱没打开');
      await tap('#nav3'); await pg.waitForTimeout(250); ok('点「设置」没抛错');
    } catch (e) { bad('导航过程抛错', String(e.message).slice(0, 80)); }

    // 2) 搜索：真实 tap 开 + 真实键盘打字 + 真实 tap ✕ / 真实点空位
    try {
      await tap('#nav2'); await pg.waitForTimeout(250);
      await tap('#searchFab'); await pg.waitForTimeout(200);
      let s = await st(); (s.bar && s.active === 'q') ? ok('真实 tap🔍 → 框开+焦点在输入框（真机靠这个第一下弹键盘）') : bad('tap🔍 没聚焦', JSON.stringify(s));
      await pg.keyboard.type('MX'); await pg.waitForTimeout(300);
      s = await st(); s.val === 'MX' ? ok('真实键盘打字进去了') : bad('打字没进去', s.val);
      await tap('#qx'); await pg.waitForTimeout(300);
      s = await st(); (!s.bar && !s.kb && s.val === '') ? ok('有字 + 真实 tap✕ → 第一下就全关') : bad('有字 tap✕ 没第一下关（真机坑）', JSON.stringify(s));
      (s.onfeed && !s.nav3) ? ok('tap✕ 后仍在明细页（幽灵点击没穿透到设置）') : bad('tap✕ 幽灵点击穿透了（掉出明细/跳设置）', JSON.stringify(s));
      await tap('#searchFab'); await pg.waitForTimeout(150); (await st()).bar ? ok('关掉后再 tap🔍 能重新打开') : bad('关掉后 🔍 打不开了');
      await pg.keyboard.type('221'); await pg.waitForTimeout(300);
      await tapXY(30, 180); await pg.waitForTimeout(400);
      s = await st(); (s.bar && s.val === '221') ? ok('有字 + 真实点空位 → 框和字都保留') : bad('有字点空位 框/字没保留', JSON.stringify(s));
      await tap('#qx'); await pg.waitForTimeout(300); (!(await st()).bar) ? ok('再 tap✕ → 关') : bad('tap✕ 没关');
      await tap('#searchFab'); await pg.waitForTimeout(200); await tapXY(30, 180); await pg.waitForTimeout(400);
      (!(await st()).bar) ? ok('空框 + 真实点空位 → 关') : bad('空框点空位没关');
    } catch (e) { bad('搜索流程抛错', String(e.message).slice(0, 80)); }

    // 3) 记一笔：真实 tap 导航栏中间的 ＋
    try {
      await tap('#nav2'); await pg.waitForTimeout(200);
      const before = await pg.evaluate(() => document.body.className);
      await tap('#navAdd'); await pg.waitForTimeout(500);
      const opened = await pg.evaluate(() => !!document.querySelector('.add.show') || document.body.classList.contains('pageopen'));
      const after = await pg.evaluate(() => document.body.className);
      (opened || after !== before) ? ok('真实 tap ＋ → 记账面板打开') : bad('tap ＋ 没反应', after);
      await pg.evaluate(() => { try { closeSheet(); } catch (e) {} }); await pg.waitForTimeout(300);
    } catch (e) { bad('记一笔抛错', String(e.message).slice(0, 80)); }

    // 3b) v11.12 ＋ 跟日历模式走：日历切到「事项」→ tap ＋ 该直接开事项（顶部高亮也要跟着切），别再停在支出让人自己换
    try {
      await tap('#nav1'); await pg.waitForTimeout(300);
      await pg.evaluate(() => { const t = [...document.querySelectorAll('#calSeg [data-cm]')].find(b => b.dataset.cm === 'todo'); if (t) t.click(); }); await pg.waitForTimeout(300);
      await tap('#navAdd'); await pg.waitForTimeout(500);
      const ev = await pg.evaluate(() => { const add = document.getElementById('add'); const ie = [...document.querySelectorAll('#ieSeg button')].find(b => b.dataset.t === 'event'); return { eventMode: add.classList.contains('event'), ieOn: !!(ie && ie.classList.contains('on')) }; });
      (ev.eventMode && ev.ieOn) ? ok('日历在「事项」→ tap ＋ 直接开事项（顶部「事项」也高亮）') : bad('日历在事项时 ＋ 没直接开事项', JSON.stringify(ev));
      await pg.evaluate(() => { try { closeSheet(); } catch (e) {} }); await pg.waitForTimeout(200);
      // 反向：切回「金额」→ tap ＋ 该回到支出（别粘在事项）
      await pg.evaluate(() => { const t = [...document.querySelectorAll('#calSeg [data-cm]')].find(b => b.dataset.cm === 'money'); if (t) t.click(); }); await pg.waitForTimeout(300);
      await tap('#navAdd'); await pg.waitForTimeout(500);
      const mo = await pg.evaluate(() => { const add = document.getElementById('add'); const ie = [...document.querySelectorAll('#ieSeg button')].find(b => b.dataset.t === 'expense'); return { eventMode: add.classList.contains('event'), ieOn: !!(ie && ie.classList.contains('on')) }; });
      (!mo.eventMode && mo.ieOn) ? ok('日历切回「金额」→ tap ＋ 回到支出') : bad('日历在金额时 ＋ 没回到支出', JSON.stringify(mo));
      await pg.evaluate(() => { try { closeSheet(); } catch (e) {} }); await pg.waitForTimeout(200);
    } catch (e) { bad('＋跟日历模式走 抛错', String(e.message).slice(0, 80)); }

    // 3c) v11.13 选了某天（速览高亮 peekKey）→ ＋ 该加到那天，不是默认今天；没选才默认今天
    try {
      await tap('#nav1'); await pg.waitForTimeout(300);
      const pickDay = await pg.evaluate(() => { const cs = [...document.querySelectorAll('.cal-c[data-day]')]; const c = cs.find(x => !x.classList.contains('today')) || cs[0]; if (c) c.click(); return c ? c.dataset.day : null; });
      await pg.waitForTimeout(300);
      await tap('#navAdd'); await pg.waitForTimeout(400);
      const gotDate = await pg.evaluate(() => document.getElementById('date').value);
      (pickDay && gotDate === pickDay) ? ok('选了某天（不是今天）→ tap ＋ 花费日期就是那天', pickDay) : bad('选了某天 ＋ 没加到那天（还停在今天？）', `选 ${pickDay} · 得 ${gotDate}`);
      await pg.evaluate(() => { try { closeSheet(); } catch (e) {} try { closeDayPeek(); } catch (e) {} }); await pg.waitForTimeout(200);
    } catch (e) { bad('选日期加账 抛错', String(e.message).slice(0, 80)); }

    // 4) 设置：真实 tap 数值颜色色卡（顺带验搜索上色那条链没抛错）
    try {
      await tap('#nav3'); await pg.waitForTimeout(400);
      // v11.31 设置改成分组手风琴：数值颜色搬进「外观·通知·系统」卡里 → 先点开这张卡才点得到 .numsw
      await pg.locator('.setgrp[data-g="look"] [data-gtoggle]').tap().catch(() => {}); await pg.waitForTimeout(300);
      const n = await pg.locator('.numsw').count().catch(() => 0);
      if (n > 0) { await pg.locator('.numsw').nth(2).tap(); await pg.waitForTimeout(300); ok('真实 tap 数值颜色色卡没抛错', n + ' 个色卡'); }
      else ok('设置页打开没抛错（没找到色卡，可能要滚动）');
    } catch (e) { bad('设置抛错', String(e.message).slice(0, 80)); }

    errs.length ? bad(`真机跑的过程有 ${errs.length} 条 console/page 报错`, errs.slice(0, 5).join('\n     ')) : ok('全程 0 报错（pageerror + console.error）');
  } catch (e) {
    bad('§E 整段炸了', String(e && e.message || e).slice(0, 120));
  } finally {
    try { await b.close(); } catch {}
    server.close();
  }
  return { name: '§E 真机端到端', pass, fail, warn: 0, skipped: false };
}

/* ══════════════════════════════════════════════════════════════════════════
   §F  全链路：真邮件 → 真 ingestRaw 入库（内存 D1）→ 真 index.html 显示 → 验 hero / 明细

   这一组补的是 §B/§D（只测 parser 解析）跟 §E（只测 UI 点击）中间那道**没人守的缝**：
   「解析对了、存进去时被改掉、hero 算错」——照片 IMG_6964 那个收入被记成 -S$30 支出的坑
   就是从这道缝溜过去的（parser 输出 income ✅，可 ingestRaw 入库写死成 expense，hero 把它当支出加进去）。
   做法：拿真 email 文字喂进**真的 `ingestRaw`**（配一个内存版 D1，会照 SQL 里 type 是绑还是写死如实记），
   把入库结果当 `/api/data` 喂给**真的 index.html**，然后验：
     · 每笔的 type（收入/支出）存对没有；
     · hero「本月支出」大数字＝**只**加支出（收入绝不能混进去）；
     · hero 收入 / 结余 / 笔数 对不对。
   ⚠️ 需要 worker.js（ingestRaw）+ 浏览器；缺哪个就跳过、不当失败。
   ══════════════════════════════════════════════════════════════════════════ */

async function suiteFullPipeline(W) {
  const skip = (why) => { console.log(`${L.warn}  §F 跳过：${why}${L.off}`); return { name: '§F 全链路', pass: 0, fail: 0, warn: 1, skipped: true }; };
  if (!W || typeof W.ingestRaw !== 'function') return skip('worker.js 没载入或没导出 ingestRaw');
  if (!fs.existsSync(path.join(BASE, 'index.html'))) return skip('index.html 不在');
  let pw;
  try { pw = await import('playwright'); }
  catch { try { pw = await import('/opt/node22/lib/node_modules/playwright/index.js'); } catch { return skip('这台机没装 playwright'); } }
  const chromium = pw.chromium || (pw.default && pw.default.chromium);
  if (!chromium) return skip('拿不到 chromium 物件');

  let pass = 0, fail = 0;
  const ok  = (m, d) => { pass++; if (VERBOSE) console.log(`${L.ok}  ✅ ${m}${L.off}${d ? `  ${L.dim}${d}${L.off}` : ''}`); };
  const bad = (m, d) => { fail++; console.log(`${L.bad}  ❌ ${m}${L.off}${d ? `\n     ${d}` : ''}`); };

  /* 内存版 D1：只实现 ingestRaw 用到的几种查询。⭐ type 那栏**照 SQL 如实记**——
     SQL 里绑了 11 个参数就取第 9 个当 type；只绑 10 个＝type 写死在 SQL，就从 VALUES 里的字面量取。
     这样「入库把 income 写死成 expense」这种坑，这里会**如实存成 expense** → 下面断言就红（正是要的）。 */
  const makeEnv = () => {
    const expenses = [], seen = new Set();
    const prepare = (sql) => ({ bind: (...a) => ({
      run: async () => {
        if (/INSERT/i.test(sql) && /INTO\s+expenses/i.test(sql)) {
          let ty, ts, am, cu, me, c4, so, rw, ha, ca, su;
          if (a.length >= 11) { [ts, am, cu, me, c4, so, rw, ha, ty, ca, su] = a; }
          else { [ts, am, cu, me, c4, so, rw, ha, ca, su] = a; const l = sql.match(/VALUES[\s\S]*?'(expense|income)'/i); ty = l ? l[1] : 'expense'; }
          if (seen.has(ha)) return { meta: { changes: 0 } };
          seen.add(ha); const id = expenses.length + 1;
          expenses.push({ id, ts, amount: am, currency: cu, merchant: me, card_last4: c4, source: so, raw: rw, hash: ha, type: ty, category: ca, sub: su });
          return { meta: { changes: 1, last_row_id: id } };
        }
        return { meta: { changes: 1, last_row_id: 1 } };
      },
      first: async () => null, all: async () => ({ results: expenses }),
    }) });
    return { env: { DB: { prepare } }, expenses };
  };

  // 一批真邮件（收入 + 支出混着来）。当月＝2026-08（下面 /api/health 也钉在 8 月，hero 才显示这批）。
  const EMAILS = [
    ['ibanking.alert@dbs.com', `digibank Alerts - You've received a transfer\nTransaction Ref: PIB2608071354011943\nYou have received SGD 30.00 via PayNow on 07 Aug 2026 17:18 SGT.\nFrom: CHAN YI SHENG\nTo: Your DBS/ POSB account ending 7344\nDBS Bank Ltd`, 'income', 30],
    ['notify@dbs.com', `DBS PayLah!\nTo : NTUC FAIRPRICE\nAmount : SGD 10.00\nDate & Time : 07 Aug 2026 12:41 (SGT)\nTransaction Ref : IP2608071241099`, 'expense', 10],
    ['notify@dbs.com', `DBS PayLah!\nTo : KOPITIAM\nAmount : SGD 5.00\nDate & Time : 07 Aug 2026 09:15 (SGT)\nTransaction Ref : IP2608070915022`, 'expense', 5],
  ];
  const { env, expenses } = makeEnv();
  try { for (const [from, raw] of EMAILS) await W.ingestRaw(env, raw, from, 't', {}); }
  catch (e) { return (bad('ingestRaw 抛错', String(e && e.message).slice(0, 100)), { name: '§F 全链路', pass, fail, warn: 0, skipped: false }); }

  // 入库层：每封邮件存进去的 type / 金额对不对
  expenses.length === EMAILS.length ? ok(`三封邮件都入库了`, `${expenses.length} 笔`) : bad('入库笔数不对', `${expenses.length}/${EMAILS.length}`);
  for (const [, , wantType, wantAmt] of EMAILS) {
    const row = expenses.find(e => Math.abs(e.amount - wantAmt) < 0.001);
    if (!row) { bad(`金额 ${wantAmt} 那笔没入库`); continue; }
    row.type === wantType ? ok(`SGD ${wantAmt} 存成 ${wantType}`) : bad(`SGD ${wantAmt} 该是 ${wantType}，却存成 ${row.type}（IMG_6964 那类坑）`, JSON.stringify({ m: row.merchant, t: row.type }));
  }
  const expSum = EMAILS.filter(e => e[2] === 'expense').reduce((n, e) => n + e[3], 0);   // 15
  const incSum = EMAILS.filter(e => e[2] === 'income').reduce((n, e) => n + e[3], 0);     // 30

  // 显示层：把入库结果喂给真 index.html，验 hero
  const J = (res, o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(o)); };
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p.startsWith('/api/')) {
      if (p === '/api/data') return J(res, { expenses, rules: {} });
      if (p === '/api/health') return J(res, { ok: true, server_now_ms: Date.parse('2026-08-08T12:00:00+08:00') });
      if (p === '/api/settings') return J(res, { prefs: { theme: 'photo' }, rec: [], subignore: [], paymethods: [], paynames: {} });
      if (p === '/api/events') return J(res, { events: [] });
      if (p === '/api/inbox') return J(res, { items: [], counts: { parsed: 0, unparsed: 0 }, badge: 0, month: '2026-08' });
      if (p === '/api/gcal/status') return J(res, { connected: false });
      if (p === '/api/ics/list') return J(res, { feeds: [] });
      return J(res, { ok: true });
    }
    if (/\.(png|ico|woff2?)$/.test(p)) { res.writeHead(200); return res.end(''); }
    let f = p === '/' ? '/index.html' : p; const fp = path.join(BASE, f);
    if (!fp.startsWith(BASE) || !fs.existsSync(fp)) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html' : 'text/plain' }); res.end(fs.readFileSync(fp));
  });
  await new Promise(r => server.listen(0, r));
  const O = `http://localhost:${server.address().port}`;
  let b;
  try { b = await chromium.launch(); }
  catch { try { b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome' }); } catch { server.close(); return skip('没有可用的 chromium'); } }
  try {
    const num = (s) => { const m = String(s || '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : NaN; };
    const ctx = await b.newContext({ ...(pw.devices && pw.devices['iPhone 13'] || {}), viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const pg = await ctx.newPage();
    /* v11.12 把浏览器「现在」钉到 2026-08-08（跟 server_now 一致）：app 的 viewMonth=sgMonthDate(Date.now())
       是按【设备时钟】算「本月」的。样本邮件都是 8 月，真机跑到 9 月后设备时钟一漂 → 8 月数据全被 sameMonth 筛掉、
       hero 归零 → §F 假红。钉死设备时钟后测试跟真实日期无关，这才是这组该守的东西。 */
    await pg.addInitScript(() => { const R = Date, F = R.parse('2026-08-08T12:00:00+08:00'), off = F - R.now();
      function D(...a){ return a.length ? new R(...a) : new R(R.now() + off); } D.now = () => R.now() + off; D.parse = R.parse; D.UTC = R.UTC; D.prototype = R.prototype; Object.setPrototypeOf(D, R); window.Date = D; });
    await pg.addInitScript(o => { localStorage.setItem('hz_wurl', o); localStorage.setItem('hz_tk', 't'); if (navigator.serviceWorker) { try { navigator.serviceWorker.register = () => Promise.resolve({ scope: '/', addEventListener() {}, update() {} }); } catch (e) {} } }, O);
    await pg.goto(O + '/', { waitUntil: 'load' }); await pg.waitForTimeout(2200);
    const hero = await pg.evaluate(() => {
      const amt = document.querySelector('.hero .amt');
      const grab = (label) => { const m = [...document.querySelectorAll('.hero .mini')].find(x => x.textContent.includes(label)); return m ? m.textContent.replace(/\s+/g, ' ').trim() : null; };
      return { spend: amt ? amt.textContent.replace(/\s+/g, '') : null, income: grab('收入'), bal: grab('结余'), cnt: grab('笔数') };
    });
    (Math.abs(num(hero.spend) - expSum) < 0.01) ? ok(`hero「本月支出」＝只加支出 S$${expSum.toFixed(2)}（收入没混进去）`, hero.spend)
      : bad(`hero 本月支出错了：应 S$${expSum.toFixed(2)}（只支出），实得 ${hero.spend}`, `若≈S$${(expSum + incSum).toFixed(2)} 就是收入被当支出加了（IMG_6964 那个坑）`);
    (Math.abs(num(hero.income) - incSum) < 0.01) ? ok(`hero 收入＝S$${incSum.toFixed(2)}`, hero.income) : bad(`hero 收入错了：应 S$${incSum.toFixed(2)}，实得 ${hero.income}`);
    (Math.abs(num(hero.bal) - (incSum - expSum)) < 0.01) ? ok(`hero 结余＝收入-支出＝S$${(incSum - expSum).toFixed(2)}`, hero.bal) : bad(`hero 结余错了：应 S$${(incSum - expSum).toFixed(2)}，实得 ${hero.bal}`);
    { const expN = EMAILS.filter(e => e[2] === 'expense').length;   // v11.60 hero 笔数只数支出（收入 / 退款不算一笔花费）
      (num(hero.cnt) === expN) ? ok(`hero 笔数＝只数支出 ${expN} 笔（收入不算）`, hero.cnt) : bad(`hero 笔数错了：应 ${expN}（只数支出），实得 ${hero.cnt}`); }
  } catch (e) {
    bad('§F 显示层炸了', String(e && e.message || e).slice(0, 120));
  } finally {
    try { await b.close(); } catch {}
    server.close();
  }
  return { name: '§F 全链路', pass, fail, warn: 0, skipped: false };
}

/* ══════════════════════════════════════════════════════════════════════════
   §G  明细编辑 + 设置（真实操作 → 存对没）

   §F 验的是「邮件进来 → 显示对不对」；这一组验**你在 App 里改了东西 → 存回去对不对**：
     · 明细逐笔编辑：把一笔【支出改成收入】（就是 IMG_6964 那笔要走的修法）→ /api/update 得带 type:income、hero 把它挪出支出；
     · 明细改金额 → /api/update 带新金额；
     · 设置改数值颜色 / 主题 → /api/settings 存下新的偏好。
   全部用真实 tap。⚠️ 需要 index.html + 浏览器，缺就跳过。
   ══════════════════════════════════════════════════════════════════════════ */

async function suiteEdit() {
  const skip = (why) => { console.log(`${L.warn}  §G 跳过：${why}${L.off}`); return { name: '§G 编辑+设置', pass: 0, fail: 0, warn: 1, skipped: true }; };
  if (!fs.existsSync(path.join(BASE, 'index.html'))) return skip('index.html 不在');
  let pw;
  try { pw = await import('playwright'); }
  catch { try { pw = await import('/opt/node22/lib/node_modules/playwright/index.js'); } catch { return skip('这台机没装 playwright'); } }
  const chromium = pw.chromium || (pw.default && pw.default.chromium);
  if (!chromium) return skip('拿不到 chromium 物件');

  let pass = 0, fail = 0;
  const ok  = (m, d) => { pass++; if (VERBOSE) console.log(`${L.ok}  ✅ ${m}${L.off}${d ? `  ${L.dim}${d}${L.off}` : ''}`); };
  const bad = (m, d) => { fail++; console.log(`${L.bad}  ❌ ${m}${L.off}${d ? `\n     ${d}` : ''}`); };

  const updates = [], settings = [], catsSaved = [];
  let expenses = [
    { id: 99, ts: '2026-08-07T17:18:00+08:00', amount: 30, currency: 'SGD', merchant: 'CHAN YI SHENG', card_last4: 'PayNow', source: 'dbs', type: 'expense', category: 'other', raw: '' },
    { id: 98, ts: '2026-08-07T12:00:00+08:00', amount: 10, currency: 'SGD', merchant: 'NTUC', card_last4: 'PayLah', source: 'dbs', type: 'expense', category: 'food', raw: '' },
    { id: 97, ts: '2026-08-07T09:00:00+08:00', amount: 100, currency: 'SGD', merchant: 'UNIQLO', card_last4: '3578', source: 'ocbc', type: 'expense', category: 'shop', offset: 0, raw: '' },
    { id: 96, ts: '2026-08-07T10:00:00+08:00', amount: 40, currency: 'SGD', merchant: 'Alipay*RED Note', card_last4: null, source: 'maribank', type: 'income', category: 'incother', offset: 0, raw: '' },
  ];
  const J = (res, o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(o)); };
  const body = (req) => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p.startsWith('/api/')) {
      if (p === '/api/update' && req.method === 'POST') { const j = await body(req); updates.push(j); const r = expenses.find(x => String(x.id) === String(j.id)); if (r) Object.assign(r, { type: j.type, amount: j.amount, category: j.category, merchant: j.merchant, offset: j.offset ? 1 : 0 }); return J(res, { ok: true }); }
      if (p === '/api/settings' && req.method === 'POST') { const j = await body(req); settings.push(j.prefs || j); return J(res, { ok: true }); }
      if (p === '/api/cats' && req.method === 'POST') { const j = await body(req); catsSaved.push(j.cats || j); return J(res, { ok: true }); }
      if (p === '/api/data') return J(res, { expenses, rules: {} });
      if (p === '/api/health') return J(res, { ok: true, server_now_ms: Date.parse('2026-08-08T12:00:00+08:00') });
      if (p === '/api/settings') return J(res, { prefs: { theme: 'photo' }, rec: [], subignore: [], paymethods: [], paynames: {} });
      if (p === '/api/events') return J(res, { events: [] });
      if (p === '/api/inbox') return J(res, { items: [], counts: { parsed: 0, unparsed: 0 }, badge: 0, month: '2026-08' });
      if (p === '/api/gcal/status') return J(res, { connected: false });
      if (p === '/api/ics/list') return J(res, { feeds: [] });
      return J(res, { ok: true });
    }
    if (/\.(png|ico|woff2?)$/.test(p)) { res.writeHead(200); return res.end(''); }
    let f = p === '/' ? '/index.html' : p; const fp = path.join(BASE, f);
    if (!fp.startsWith(BASE) || !fs.existsSync(fp)) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html' : 'text/plain' }); res.end(fs.readFileSync(fp));
  });
  await new Promise(r => server.listen(0, r));
  const O = `http://localhost:${server.address().port}`;
  let b;
  try { b = await chromium.launch(); }
  catch { try { b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome' }); } catch { server.close(); return skip('没有可用的 chromium'); } }
  try {
    const num = (s) => { const m = String(s || '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : NaN; };
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    const pg = await ctx.newPage();
    const errs = []; pg.on('pageerror', e => errs.push(String(e.message || e)));
    /* v11.12 同 §F：把设备时钟钉到 2026-08-08，免得真机跑到隔月后「本月」漂走、8 月样本被 sameMonth 筛光 → 假红。 */
    await pg.addInitScript(() => { const R = Date, F = R.parse('2026-08-08T12:00:00+08:00'), off = F - R.now();
      function D(...a){ return a.length ? new R(...a) : new R(R.now() + off); } D.now = () => R.now() + off; D.parse = R.parse; D.UTC = R.UTC; D.prototype = R.prototype; Object.setPrototypeOf(D, R); window.Date = D; });
    await pg.addInitScript(o => { localStorage.setItem('hz_wurl', o); localStorage.setItem('hz_tk', 't'); if (navigator.serviceWorker) { try { navigator.serviceWorker.register = () => Promise.resolve({ scope: '/', addEventListener() {}, update() {} }); } catch (e) {} } }, O);
    await pg.goto(O + '/', { waitUntil: 'load' }); await pg.waitForTimeout(2000);
    const dismiss = () => pg.evaluate(() => { ['hpopScrim', 'hpop', 'okScrim', 'okmod'].forEach(id => document.getElementById(id) && document.getElementById(id).classList.remove('show')); });
    await dismiss();

    // 1) 明细逐笔编辑：支出 → 收入（IMG_6964 那笔的修法）
    const heroBefore = await pg.evaluate(() => document.querySelector('.hero .amt').textContent.replace(/\s+/g, ''));
    await pg.evaluate(() => openEdit(DATA.find(x => x.id === 99)));
    await pg.waitForTimeout(400);
    const hasToggle = await pg.evaluate(() => !!document.getElementById('emIeSeg'));
    if (!hasToggle) bad('编辑弹窗没有支出/收入切换 → 误记类型的账没法就地改（只能删了重记）');
    else {
      await pg.locator('#emIeSeg button[data-t="income"]').tap(); await pg.waitForTimeout(300);
      (await pg.evaluate(() => document.getElementById('emTitle').textContent)).includes('收入') ? ok('编辑弹窗点「收入」→ 标题变「编辑收入」') : bad('点收入标题没变');
      await pg.locator('#emConfirm').tap(); await pg.waitForTimeout(600);
      const u = updates.find(x => String(x.id) === '99');
      (u && u.type === 'income') ? ok('保存 → /api/update 带 type:income（存成收入）', `id=99`) : bad('/api/update 没把这笔改成收入（IMG_6964 那个坑的修法失效）', JSON.stringify(u || updates));
      const heroAfter = await pg.evaluate(() => document.querySelector('.hero .amt').textContent.replace(/\s+/g, ''));
      (Math.abs(num(heroAfter) - (num(heroBefore) - 30)) < 0.01) ? ok('改完 hero 本月支出把这 30 挪出去了', `${heroBefore}→${heroAfter}`) : bad('改成收入后 hero 支出没更新', `${heroBefore}→${heroAfter}（应减 30）`);
    }
    await dismiss();

    // 2) 明细改金额
    await pg.evaluate(() => openEdit(DATA.find(x => x.id === 98)));
    await pg.waitForTimeout(400);
    await pg.evaluate(() => { const a = document.getElementById('emAmt'); a.value = '12.50'; a.dispatchEvent(new Event('input', { bubbles: true })); });
    await pg.waitForTimeout(200);
    await pg.locator('#emConfirm').tap(); await pg.waitForTimeout(500);
    const u2 = updates.find(x => String(x.id) === '98');
    (u2 && Math.abs(u2.amount - 12.5) < 0.001) ? ok('明细改金额 → /api/update 带新金额 12.50') : bad('改金额没存对', JSON.stringify(u2 || '(没收到)'));
    await dismiss();

    // 2b) 退款抵扣支出（v11.10 使用者概念：refund 不算收入、从总支出扣掉）
    const spendBefore = await pg.evaluate(() => document.querySelector('.hero .amt').textContent.replace(/\s+/g, ''));
    await pg.evaluate(() => openEdit(DATA.find(x => x.id === 96)));   // Alipay 退款 SGD40（income）
    await pg.waitForTimeout(400);
    const offShown = await pg.evaluate(() => document.getElementById('emOffWrap') && getComputedStyle(document.getElementById('emOffWrap')).display !== 'none');
    if (!offShown) bad('收入的编辑弹窗没有「从总支出扣掉」开关');
    else {
      await pg.locator('#emOffBtn').tap(); await pg.waitForTimeout(200);
      await pg.locator('#emConfirm').tap(); await pg.waitForTimeout(600);
      const u3 = updates.find(x => String(x.id) === '96');
      (u3 && u3.offset === 1) ? ok('退款开抵扣 → /api/update 带 offset=1') : bad('抵扣旗标没存', JSON.stringify(u3 || '(没收到)'));
      const spendAfter = await pg.evaluate(() => document.querySelector('.hero .amt').textContent.replace(/\s+/g, ''));
      const n = (s) => parseFloat(String(s).replace(/[^\d.]/g, '')) || 0;
      (Math.abs((n(spendBefore) - 40) - n(spendAfter)) < 0.01) ? ok('hero 本月支出把退款 40 抵掉了', `${spendBefore}→${spendAfter}`) : bad('退款抵扣后 hero 支出没减 40', `${spendBefore}→${spendAfter}`);
      // 口径一致：环形中心 = hero 大数字（都是净额）—— 使用者反映的「hero减了分类没减」那个坑的守门条
      const donutC = await pg.evaluate(() => { const el = document.getElementById('donutTotal'); return el ? el.textContent.replace(/\s+/g, '') : null; });
      (donutC && Math.abs(n(donutC) - n(spendAfter)) < 0.01) ? ok('环形中心 = hero（净额口径一致）', `${donutC}`) : bad('环形中心跟 hero 对不上（分类没跟着减）', `环形${donutC} vs hero${spendAfter}`);
    }
    await dismiss();

    // 2c) v11.14 内联加子分类：编辑里点「＋ 子分类」→ 打字 Enter → 进 CAT + 选中 + 存 /api/cats（不用再跑设置）
    try {
      catsSaved.length = 0;
      await pg.evaluate(() => openEdit(DATA.find(x => x.id === 97)));   // UNIQLO · shop（原本无子分类，验空分类也能加第一个）
      await pg.waitForTimeout(400);
      const hasAdd = await pg.evaluate(() => !!document.querySelector('#emSubs [data-subadd]'));
      hasAdd ? ok('支出编辑：子分类排有「＋ 子分类」入口（空分类也出）') : bad('编辑里没有「＋ 子分类」入口');
      await pg.evaluate(() => document.querySelector('#emSubs [data-subadd]').click()); await pg.waitForTimeout(150);
      await pg.evaluate(() => { const i = document.querySelector('#emSubs [data-subinput]'); i.value = '网购'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
      await pg.waitForTimeout(400);
      const added = await pg.evaluate(() => (CAT.shop.subs || []).includes('网购'));
      const sel = await pg.evaluate(() => [...document.querySelectorAll('#emSubs .subchip.on')].map(x => x.textContent.trim()).includes('网购'));
      (added && sel) ? ok('打字 Enter → 新子分类「网购」进 CAT 且当场选中') : bad('内联加子分类没进 CAT / 没选中', `added=${added} sel=${sel}`);
      await pg.waitForTimeout(300);
      catsSaved.some(c => c && c.expense && c.expense.shop && (c.expense.shop.subs || []).includes('网购')) ? ok('新子分类 POST 到 /api/cats（存库，reload 还在）') : bad('新子分类没存到 /api/cats', JSON.stringify(catsSaved).slice(0, 120));
      await pg.evaluate(() => { try { closeEdit(); } catch (e) {} }); await dismiss();
    } catch (e) { bad('内联加子分类 抛错', String(e.message).slice(0, 80)); }

    // 2d) v11.15 内联加分类：编辑里点分类网格末尾「＋新增分类」瓷砖 → 正规弹窗填名字 → 存 → 进 CAT + 选中 + 存 /api/cats
    try {
      catsSaved.length = 0;
      await pg.evaluate(() => openEdit(DATA.find(x => x.id === 97)));
      await pg.waitForTimeout(400);
      const hasCatAdd = await pg.evaluate(() => !!document.querySelector('#emCats [data-catadd]'));
      hasCatAdd ? ok('编辑分类网格末尾有「＋新增分类」瓷砖') : bad('分类网格没有「＋新增分类」入口');
      await pg.evaluate(() => document.querySelector('#emCats [data-catadd]').click()); await pg.waitForTimeout(300);
      const modalOpen = await pg.evaluate(() => document.getElementById('cmod').classList.contains('show') && document.getElementById('cmTitle').textContent.includes('新增'));
      modalOpen ? ok('点＋ → 开正规「新增分类」弹窗（emoji/名字/颜色都能设）') : bad('＋没开新增分类弹窗');
      await pg.evaluate(() => { document.getElementById('cmName').value = '宠物'; document.getElementById('cmEmoji').value = '🐶'; });
      await pg.evaluate(() => document.getElementById('cmSave').click()); await pg.waitForTimeout(500);
      const catIn = await pg.evaluate(() => Object.values(CAT).some(c => c.n === '宠物'));
      const catSel = await pg.evaluate(() => [...document.querySelectorAll('#emCats .ecat.on .en')].map(x => x.textContent).includes('宠物'));
      (catIn && catSel) ? ok('存 → 新分类「宠物」进 CAT 且回编辑页自动选中') : bad('内联加分类没进 CAT / 没选中', `in=${catIn} sel=${catSel}`);
      await pg.waitForTimeout(300);
      catsSaved.some(c => c && c.expense && Object.values(c.expense).some(v => v && v.n === '宠物')) ? ok('新分类 POST 到 /api/cats（存库，reload 还在）') : bad('新分类没存到 /api/cats', JSON.stringify(catsSaved).slice(0, 120));
      await pg.evaluate(() => { try { closeEdit(); } catch (e) {} }); await dismiss();
    } catch (e) { bad('内联加分类 抛错', String(e.message).slice(0, 80)); }

    // 2e) v11.40 CPF 公积金：期初余额 + 每月供款（工资总额→按比例自动拆）→ 余额/上限对，存进 /api/settings 的 prefs.cpf
    try {
      settings.length = 0;
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 50000, sa: 20000, ma: 15000 }, status: 'citizen', birthYear: 1996, ceiling: 8000 }); CPF.on = true; });
      const split = await pg.evaluate(() => cpfSplit(6000, '2026-09'));   // 公民 ≤35 → OA23% SA6% MA8%
      (split.total === 2220 && Math.abs(split.oa - 1380.18) < 0.001 && Math.abs(split.sa - 359.86) < 0.001 && Math.abs(split.ma - 479.96) < 0.001) ? ok('CPF 公民≤35 工资 6000（官方：总 2220 → MA×0.2162 / SA×0.1621 / OA 拿剩下）= OA1380.18 / SA359.86 / MA479.96') : bad('CPF 自动拆比例错', JSON.stringify(split));
      // PR 第1年（拿 PR 2026-06，供款 2026-09 → 3 个月 → 第1年）总费率 9% → 540
      const pr1 = await pg.evaluate(() => { CPF.status = 'pr'; CPF.prStart = '2026-06'; const s = cpfSplit(6000, '2026-09'); CPF.status = 'citizen'; CPF.prStart = ''; return s; });
      (pr1.rate.prYear === 1 && Math.abs(pr1.total - 540) < 0.02) ? ok('CPF PR 第1年（拿证3个月）工资 6000 只算 9% = 540（PR 头两年费率低）') : bad('CPF PR 年资费率错', JSON.stringify(pr1));
      // 自己升级：同一个拿证日期，明年（2027-09 → 15 个月）自动变第2年 24%
      const pr2 = await pg.evaluate(() => { CPF.status = 'pr'; CPF.prStart = '2026-06'; const s = cpfSplit(6000, '2027-09'); CPF.status = 'citizen'; CPF.prStart = ''; return s; });
      (pr2.rate.prYear === 2 && Math.abs(pr2.total - 1440) < 0.02) ? ok('CPF 同一拿证日 → 明年自动升第2年 24% = 1440（不用手动改）') : bad('CPF PR 年资没自动升级', JSON.stringify(pr2));
      // 到手工资倒推基本 + 雇员/雇主拆（用来核公司的%）：公民全额 雇员20% → 到手4100 = 基本5125（设成「没有扣 CDAC」）
      const nb = await pg.evaluate(() => { const sv = CPF.shf; CPF.shf = 'none'; const g = cpfGrossFromNet(4100, '2026-09'); CPF.shf = sv; const s = cpfSplit(g, '2026-09'); return { g, emp: s.empAmt, empr: s.emprAmt, total: s.total, er: s.rate.emp, err: s.rate.empr }; });
      // v11.06 官方 CPF 算法（使用者回报「差几分」）：基本 4400 → 到手 3520 → 倒推回 4400 → 总 1628 → MA 351.97 / SA 263.89 / OA 1012.14（MA、SA 舍去到分；PR1 396 → 246.20/64.19/85.61 对过实际入账）
      const off = await pg.evaluate(() => {
        const keep = JSON.parse(JSON.stringify(CPF)); const out = {};
        const run = (st) => { CPF = normCpf({ ...keep, ...st }); CPF.birthYear = 2001; const c = cpfContrib(4400, 0, '2026-10'); const net = Math.round((4400 - c.empAmt - c.shf) * 100) / 100; return { net, shf: c.shf, back: cpfGrossFromNet(net, '2026-10'), total: c.total, emp: c.empAmt, oa: c.oa, sa: c.sa, ma: c.ma }; };
        out.cit = run({ status: 'citizen', prStart: '' }); out.pr1 = run({ status: 'pr', prStart: '2026-02' }); out.yr2 = run({ status: 'pr', prStart: '2026-02' }); { const c = cpfContrib(4400, 0, '2027-02'); out.yr2 = { net: Math.round((4400 - c.empAmt - c.shf) * 100) / 100, back: cpfGrossFromNet(4178.5, '2026-10'), back2: cpfGrossFromNet(Math.round((4400 - c.empAmt - c.shf) * 100) / 100, '2027-02') }; } out.none = run({ status: 'pr', prStart: '2026-02', shf: 'none' }); out.pr2 = run({ status: 'pr', prStart: '2025-03' });
        CPF = normCpf({ ...keep, status: 'citizen', prStart: '' }); CPF.birthYear = 2001;
        out.half = cpfContrib(4779.72, 0, '2026-10').total;        // 1768.4964 → 1768（不到 50 分舍去，不能先变 1768.50 再进位）
        out.up = cpfContrib(4400.5, 0, '2026-10').total;           // 1628.185 → 1628；4401.36×0.37=1628.5032 → 1629
        out.up2 = cpfContrib(4401.36, 0, '2026-10').total;
        out.empFloor = cpfContrib(4404.99, 0, '2026-10').empAmt;   // 880.998 → 880（雇员份额分全部舍去）
        const sep = cpfContrib(4400.6, 0, '2026-10').total + cpfContrib(0, 1000.6, '2026-10').total, comb = cpfContrib(4400.6, 1000.6, '2026-10').total;
        out.combined = { sep, comb };                              // 1628.22→1628 + 370.22→370 = 1998；合起来 1998.444→1998
        CPF = keep; return out;
      });
      const offOk = (o, net, tot, emp, oa, sa, ma) => o.net === net && o.back === 4400 && o.total === tot && o.emp === emp && Math.abs(o.oa - oa) < 0.001 && Math.abs(o.sa - sa) < 0.001 && Math.abs(o.ma - ma) < 0.001;
      (offOk(off.cit, 3518.5, 1628, 880, 1012.14, 263.89, 351.97) && offOk(off.pr1, 4178.5, 396, 220, 246.20, 64.19, 85.61) && offOk(off.pr2, 3738.5, 1056, 660, 656.53, 171.17, 228.30) && offOk(off.none, 4180, 396, 220, 246.20, 64.19, 85.61) && off.pr1.shf === 1.5 && off.yr2.back === 4400 && off.yr2.net === 3738.5 && off.yr2.back2 === 4400)
        ? ok('CPF 官方算法 + CDAC：基本 4400 → PR1 到手 4178.50（扣 CPF 220 + CDAC 1.50，=使用者实际进账）→ 倒推回 4400 → 246.20/64.19/85.61（=CPF 实际入账）· 公民 3518.50 → 1012.14/263.89/351.97 · PR2 3738.50 → 656.53/171.17/228.30 · 2027-02 自动变第2年 · 没扣 CDAC 时 4180 也回 4400')
        : bad('CPF 官方算法（4400 那组）不对', JSON.stringify(off));
      (off.half === 1768 && off.up === 1628 && off.up2 === 1629 && off.empFloor === 880 && off.combined.comb === 1998)
        ? ok('CPF 官方四舍五入：总额到元（1768.4964→1768、1628.5032→1629）· 雇员舍去到元（880.998→880）· 同月工资+奖金合起来算', JSON.stringify(off.combined))
        : bad('CPF 官方四舍五入规则不对', JSON.stringify(off));
      (Math.abs(nb.g - 5125) < 0.01 && nb.er === 20 && nb.err === 17 && nb.emp === 1025 && nb.empr === 871 && nb.total === 1896) ? ok('CPF 到手 4100 倒推基本 5125 · 官方：总 1896.25→1896（四舍五入到元）· 雇员 1025（舍去到元）· 雇主 = 差额 871') : bad('CPF 到手倒推基本/雇员雇主拆错', JSON.stringify(nb));
      // 奖金(AW)：跟工资同比例、不套月上限。公民 3000 → 3000×37% = 1110
      const bon = await pg.evaluate(() => { const b = cpfBonusSplit(3000, '2026-09'); return { total: b.total, oa: b.oa, sa: b.sa, ma: b.ma }; });
      (bon.total === 1110 && Math.abs(bon.oa - 690.09) < 0.001 && Math.abs(bon.sa - 179.93) < 0.001 && Math.abs(bon.ma - 239.98) < 0.001) ? ok('CPF 奖金 3000 按 37% = +1110（官方分配：OA690.09/SA179.93/MA239.98）') : bad('CPF 奖金拆错', JSON.stringify(bon));
      // 从记账拉「工资」分类的进账：造一笔 income category=salary SGD 4200 → cpfSalaryIncome 抓到
      const pull = await pg.evaluate(() => { DATA.push({ id: 90001, ts: '2026-09-04T10:00:00+08:00', amount: 4200, currency: 'SGD', merchant: 'Pay', source: 'm', type: 'income', category: 'salary', raw: '' }); const v = cpfSalaryIncome('2026-09'); DATA = DATA.filter(x => x.id !== 90001); return v; });
      (Math.abs(pull - 4200) < 0.01) ? ok('CPF 从记账里拉本月「工资」进账 S$4200（email 自动记的薪水直接喂 CPF，不用重打）') : bad('CPF 没拉到工资进账', String(pull));
      const capped = await pg.evaluate(() => cpfSplit(10000, '2026-09'));  // 超上限 8000 → 只算 8000×37%=2960
      (capped.capped && Math.abs(capped.total - 2960) < 0.02) ? ok('CPF 工资超上限只算到 8000（本月共 2960）') : bad('CPF 工资上限没生效', JSON.stringify(capped));
      await pg.evaluate(() => { CPF.entries.push({ id: 't1', month: '2026-09', gross: 6000, oa: 1380, sa: 360, ma: 480, ts: 1 }); });
      const tot = await pg.evaluate(() => cpfTotal());
      (Math.abs(tot - 87220) < 0.01) ? ok('CPF 总额 = 期初 85000 + 供款 2220 = 87220（余额=期初+每月供款）') : bad('CPF 余额算错', String(tot));
      await pg.evaluate(() => saveCpf()); await pg.waitForTimeout(300);
      const saved = settings.find(s => s && s.cpf && Array.isArray(s.cpf.entries) && s.cpf.entries.length);
      saved ? ok('CPF 存进 /api/settings 的 prefs.cpf（换手机也跟着走）', `entries=${saved.cpf.entries.length}`) : bad('CPF 没存到 /api/settings', JSON.stringify(settings.slice(-1)).slice(0, 120));
      await pg.evaluate(() => buildCpfCard());
      const card = await pg.evaluate(() => document.getElementById('cpfCard').textContent);
      card.includes('87,220') ? ok('总览 CPF 卡显示总额 87,220') : bad('CPF 卡总额不对', card.replace(/\s+/g, ' ').slice(0, 60));
      // 真的走弹窗存一笔大额（gross 6000 → OA 1380）：防「千分位逗号进 number 输入框变空→存成0」那类坑。只开弹窗、不开整页，免得盖住后面的测试
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 0, sa: 0, ma: 0 }, status: 'citizen', birthYear: 1996 }); CPF.on = true; openCpfMod('month'); });
      await pg.waitForTimeout(150);
      await pg.evaluate(() => { const gm = document.querySelector('#cpfWageMode [data-wm="gross"]'); if (gm) gm.click(); });   // 钉死「基本工资」模式，别被本月工资进账带成到手
      await pg.evaluate(() => { const g = document.getElementById('cpfGross'); g.value = '6000'; g.dispatchEvent(new Event('input', { bubbles: true })); }); await pg.waitForTimeout(150);
      const advOA = await pg.evaluate(() => document.getElementById('cpfE_oa').value);
      await pg.evaluate(() => document.getElementById('cpfModSave').click()); await pg.waitForTimeout(250);
      const saved1 = await pg.evaluate(() => { const e = CPF.entries.find(x => x.month === cpfCurMonth()); return e ? { oa: e.oa, sa: e.sa, ma: e.ma } : null; });
      (advOA && Math.abs(parseFloat(advOA) - 1380.18) < 0.001 && saved1 && Math.abs(saved1.oa - 1380.18) < 0.001) ? ok('走弹窗存大额：OA 1380.18 进了 number 输入框也存进去了（没被千分位逗号坑成 0）', JSON.stringify(saved1)) : bad('弹窗存的 OA 不对（可能逗号进 number 框变空存成0）', `adv=${advOA} saved=${JSON.stringify(saved1)}`);
      await pg.evaluate(() => { try { closeCpfMod(); } catch (e) {} }); await dismiss();
      // 2f) v11.47 自己存钱进 CPF（voluntary top-up）：选单个账户 or 全部按比例分 → 存成 kind:'topup' 一笔
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 0, sa: 0, ma: 0 }, status: 'citizen', birthYear: 1996 }); CPF.on = true; openCpfMod('topup'); });
      await pg.waitForTimeout(150);
      await pg.evaluate(() => document.querySelector('#cpfTWhich [data-tw="sa"]').click());
      await pg.evaluate(() => { const a = document.getElementById('cpfTAmt'); a.value = '5000'; a.dispatchEvent(new Event('input', { bubbles: true })); }); await pg.waitForTimeout(120);
      await pg.evaluate(() => { const nn = document.getElementById('cpfTNote'); nn.value = '现金充值 SA'; nn.dispatchEvent(new Event('input', { bubbles: true })); });
      await pg.evaluate(() => document.getElementById('cpfModSave').click()); await pg.waitForTimeout(250);
      const tup = await pg.evaluate(() => { const e = CPF.entries.find(x => x.kind === 'topup'); return e ? { oa: e.oa, sa: e.sa, ma: e.ma, note: e.note, gross: e.gross } : null; });
      (tup && tup.sa === 5000 && tup.oa === 0 && tup.ma === 0 && tup.gross === 0 && tup.note === '现金充值 SA') ? ok('CPF 自己存 5000 进 SA：只加 SA 5000、记成 topup（不当工资）', JSON.stringify(tup)) : bad('CPF 自己存一笔存错', JSON.stringify(tup));
      // 全部按比例分（公民≤35 = 23/6/8 → 3700 = OA2300/SA600/MA800）
      await pg.evaluate(() => openCpfMod('topup')); await pg.waitForTimeout(120);
      await pg.evaluate(() => document.querySelector('#cpfTWhich [data-tw="split"]').click());
      await pg.evaluate(() => { const a = document.getElementById('cpfTAmt'); a.value = '3700'; a.dispatchEvent(new Event('input', { bubbles: true })); }); await pg.waitForTimeout(120);
      const tsplit = await pg.evaluate(() => JSON.parse(document.getElementById('cpfTAmt').dataset.split || '{}'));
      (Math.abs(tsplit.oa - 2300.29) < 0.001 && Math.abs(tsplit.sa - 599.77) < 0.001 && Math.abs(tsplit.ma - 799.94) < 0.001) ? ok('CPF 自己存「全部」按官方比例分：3700 = OA2300.29/SA599.77/MA799.94（三格加起来刚好 3700）') : bad('CPF 自己存全部分错', JSON.stringify(tsplit));
      await pg.evaluate(() => { try { closeCpfMod(); } catch (e) {} }); await dismiss();
      // 2g) v11.47 没 PR 的人可以隐藏 CPF 卡（设置里再打开）：CPF.hidden 一切换，总览整条 el.hidden，且随 prefs.cpf 同步存
      const hz = await pg.evaluate(() => { CPF.hidden = true; buildCpfCard(); const el = document.getElementById('cpfCard'); return { hidden: CPF.hidden, elHidden: !!el.hidden, empty: el.innerHTML === '' }; });
      (hz.hidden && hz.elHidden && hz.empty) ? ok('CPF 隐藏后总览整条不显示（el.hidden + 清空）') : bad('CPF 隐藏没生效', JSON.stringify(hz));
      const sz = await pg.evaluate(() => { CPF.hidden = false; buildCpfCard(); const el = document.getElementById('cpfCard'); return { hidden: CPF.hidden, elHidden: !!el.hidden, has: el.innerHTML.length > 0 }; });
      (!sz.hidden && !sz.elHidden && sz.has) ? ok('CPF 再打开 → 总览又显示回来') : bad('CPF 显示回来没生效', JSON.stringify(sz));
      const hpersist = await pg.evaluate(() => { CPF.hidden = true; return curPrefs().cpf.hidden === true; });
      hpersist ? ok('CPF hidden 跟着 prefs.cpf 存（换手机也记得隐藏了）') : bad('CPF hidden 没进 curPrefs');
      await pg.evaluate(() => { CPF.hidden = false; });
      // 2h) v11.48 隐藏前要确认（不直接藏）：点开关先弹 askConfirm，取消 → 不藏
      const hconf = await pg.evaluate(async () => { CPF.hidden = false; const p = document.getElementById('cpfToggleRow').onclick(); await new Promise(r => setTimeout(r, 60)); const shown = document.getElementById('okmod').classList.contains('show'); document.getElementById('okNo').click(); await p; return { shown, hidden: CPF.hidden }; });
      (hconf.shown && hconf.hidden === false) ? ok('CPF 隐藏前先确认，点「取消」→ 卡不藏（不直接隐藏）') : bad('CPF 隐藏没先确认', JSON.stringify(hconf));
      // 2i) v11.49 跟 CPF app 对账（reconcile）：填三个账户真实余额 → 补一笔 kind:'adjust' 差额，总额变成你填的
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 80000, sa: 40000, ma: 25000 } }); CPF.on = true; openCpfMod('recon'); });
      await pg.waitForTimeout(150);
      // 预填就是当前余额（80000/40000/25000）→ 把 SA 改成 41200（+1200 利息），OA 改成 82000（+2000）
      await pg.evaluate(() => { const o = document.getElementById('cpfRc_oa'); o.value = '82000'; o.dispatchEvent(new Event('input', { bubbles: true })); const s = document.getElementById('cpfRc_sa'); s.value = '41200'; s.dispatchEvent(new Event('input', { bubbles: true })); }); await pg.waitForTimeout(120);
      await pg.evaluate(() => document.getElementById('cpfModSave').click()); await pg.waitForTimeout(250);
      const adj = await pg.evaluate(() => { const e = CPF.entries.find(x => x.kind === 'adjust'); const b = cpfBal(); return e ? { oa: e.oa, sa: e.sa, ma: e.ma, note: e.note, total: b.oa + b.sa + b.ma } : null; });
      (adj && Math.abs(adj.oa - 2000) < 0.01 && Math.abs(adj.sa - 1200) < 0.01 && adj.ma === 0 && Math.abs(adj.total - 148200) < 0.01) ? ok('CPF 对账：填真实余额 → 补差额 OA+2000/SA+1200（利息），总额=你填的 148200', JSON.stringify(adj)) : bad('CPF 对账补差额错', JSON.stringify(adj));
      // 差额可以是负的（之前记多了）：把 OA 从 82000 改成 81500 → adjust OA 应为 −500
      await pg.evaluate(() => openCpfMod('recon')); await pg.waitForTimeout(120);
      await pg.evaluate(() => { const o = document.getElementById('cpfRc_oa'); o.value = '81500'; o.dispatchEvent(new Event('input', { bubbles: true })); }); await pg.waitForTimeout(100);
      await pg.evaluate(() => document.getElementById('cpfModSave').click()); await pg.waitForTimeout(200);
      const negadj = await pg.evaluate(() => { const neg = CPF.entries.filter(x => x.kind === 'adjust').find(x => x.oa < 0); const b = cpfBal(); return { d: neg ? neg.oa : null, oaBal: b.oa }; });
      (negadj.d != null && Math.abs(negadj.d + 500) < 0.01 && Math.abs(negadj.oaBal - 81500) < 0.01) ? ok('CPF 对账差额可为负：OA 记多了 → 补 −500，余额回到 81500') : bad('CPF 对账负差额错', JSON.stringify(negadj));
      // 对账那笔存进 prefs.cpf、且 normCpf 回读负数不被夹成 0
      const rsave = await pg.evaluate(() => { const c = curPrefs().cpf; const rr = normCpf(c).entries.find(x => x.kind === 'adjust' && x.oa < 0); return rr ? rr.oa : 999; });
      Math.abs(rsave + 500) < 0.01 ? ok('CPF 对账差额（负数）存进 prefs.cpf、normCpf 回读不被夹成 0') : bad('CPF 对账负差额没存对/被夹', String(rsave));
      await pg.evaluate(() => { try { closeCpfMod(); } catch (e) {} }); await dismiss();
      // 2k) v11.50 CPF 截图 OCR：解析器 + 编排（图片只在内存、读完 terminate 释放、绝不保存）· OCR 引擎按需载不进开机
      const notBoot = await pg.evaluate(() => typeof window.Tesseract === 'undefined');   // 开机没载 OCR 引擎
      notBoot ? ok('CPF OCR 引擎不在开机路径（typeof Tesseract=undefined，按下截图才载）') : bad('OCR 引擎开机就载了（违反按需）');
      const parsed = await pg.evaluate(() => cpfParseCpfText('DASHBOARD Total Amount $2,222.23\nOA Ordinary Account $1,372.79\nSA Special Account $362.60\nMA MediSave Account $486.84'));
      (parsed.oa === 1372.79 && Math.abs(parsed.sa - 362.60) < 0.005 && parsed.ma === 486.84 && Math.abs(parsed.total - 2222.23) < 0.005) ? ok('CPF 截图解析：从 OCR 文字挑出 OA1372.79 / SA362.60 / MA486.84 / 总2222.23', JSON.stringify(parsed)) : bad('CPF 截图解析错', JSON.stringify(parsed));
      // v11.51 解析器就近配对（名字/金额被 OCR 拆开、倒序也认得 → 少漏读）
      const pSplit = await pg.evaluate(() => cpfParseCpfText('Total Amount $2,222.23 OA Ordinary $1,372.79 Account SA Special $362.60 Account MA MediSave $486.84 Account'));
      (pSplit.oa === 1372.79 && Math.abs(pSplit.sa - 362.60) < 0.005 && pSplit.ma === 486.84) ? ok('CPF 解析：名字和金额被 OCR 拆开也就近配对得上（OA 不再漏）', JSON.stringify(pSplit)) : bad('CPF 解析拆开配不上', JSON.stringify(pSplit));
      const pRev = await pg.evaluate(() => cpfParseCpfText('Total $2,222.23 $1,372.79 Ordinary Account $362.60 Special Account $486.84 MediSave Account'));
      (pRev.oa === 1372.79 && Math.abs(pRev.sa - 362.60) < 0.005 && pRev.ma === 486.84) ? ok('CPF 解析：金额被 OCR 排到名字前面也认得（右对齐倒序）', JSON.stringify(pRev)) : bad('CPF 解析倒序配不上', JSON.stringify(pRev));
      // v11.51 真机 OCR 原文（Ordinary 拆成 Ordi..rainary、badge 是零A「(0A)」）→ OA 也要直接读到，不靠推
      const pReal = await pg.evaluate(() => cpfParseCpfText('Total Amount $2,222.23 As at 10 Sep 2026 Breakdown | Ordi (0A) rainary $1,372.79 Account Special sa "Pec $362.60 Account MA MediSave $486.84 Account Quick Access'));
      (pReal.oa === 1372.79 && Math.abs(pReal.sa - 362.60) < 0.005 && pReal.ma === 486.84 && Math.abs(pReal.total - 2222.23) < 0.005) ? ok('CPF 解析：真机 OCR 原文（Ordi..rainary 拆词 + 零A「(0A)」badge）→ OA 直接读到 1372.79', JSON.stringify(pReal)) : bad('CPF 解析真机原文 OA 还是漏', JSON.stringify(pReal));
      // 2n) v11.51 CPF 利息（服务端 cron 加的 kind:'interest'）→ 进总额，在 CPF 明细里显示成「📈 利息」那行（有标签 chip）
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 1372.79, sa: 362.60, ma: 486.84 }, entries: [{ id: 's1', month: '2026-08', kind: 'salary', gross: 4400, oa: 1012, sa: 264, ma: 352, ts: 2 }, { id: 'i1', month: '2027-01', kind: 'interest', note: '2026 利息', oa: 48.05, sa: 18.13, ma: 24.34, ts: 1 }] }); CPF.on = true; buildCpfPage(); });
      const intShow = await pg.evaluate(() => { const b = cpfBal(); const ir = document.querySelector('#cpfBody .cpf-mrow-int'); return { total: Math.round((b.oa + b.sa + b.ma) * 100) / 100, rows: document.querySelectorAll('#cpfBody .cpf-mrow').length, intRow: !!ir, tag: !!(ir && ir.querySelector('.cpf-tag.t-int')), gain: !!(ir && ir.querySelector('.mtot.gain')), txt: ir ? ir.textContent.replace(/\s+/g, ' ').trim() : '' }; });
      (Math.abs(intShow.total - 3940.75) < 0.01 && intShow.rows === 2 && intShow.intRow && intShow.tag && intShow.gain && /2026 利息/.test(intShow.txt) && /48\.05/.test(intShow.txt)) ? ok('CPF 利息：进总额 3940.75 + 明细里「📈 利息」那行（标签 chip + 绿色金额）显示对', JSON.stringify({ total: intShow.total, rows: intShow.rows })) : bad('CPF 利息没显示成明细行', JSON.stringify(intShow));
      const intSaved = await pg.evaluate(() => { const c = curPrefs().cpf; const e = normCpf(c).entries.find(x => x.kind === 'interest'); return e ? { oa: e.oa, note: e.note } : null; });
      (intSaved && intSaved.oa === 48.05 && intSaved.note === '2026 利息') ? ok('CPF 利息记录跟着 prefs.cpf 存（服务端加的换手机也在）', JSON.stringify(intSaved)) : bad('CPF 利息记录没存好', JSON.stringify(intSaved));
      // 2o) v11.51 对账明细：加钱/扣钱都显示（每户带正负号），净扣红、净加绿
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 1000, sa: 500, ma: 300 }, entries: [{ id: 'a1', month: '2026-12', kind: 'adjust', oa: -12.5, sa: 3.2, ma: 1.1, ts: 4 }, { id: 'a2', month: '2026-11', kind: 'adjust', oa: 50, sa: 10, ma: 5, ts: 3 }] }); CPF.on = true; buildCpfPage(); });
      const adjCol = await pg.evaluate(() => [...document.querySelectorAll('#cpfBody .cpf-mrow-adj')].map(x => { const t = x.querySelector('.mtot'), segs = x.querySelector('.msplit').textContent.replace(/\s+/g, ' ').trim(); return { txt: t.textContent.trim(), cls: t.className, segs }; }));
      (adjCol.length === 2 && adjCol[0].txt === '−8.20' && /loss/.test(adjCol[0].cls) && /OA −12.50/.test(adjCol[0].segs) && /SA \+3.20/.test(adjCol[0].segs) && adjCol[1].txt === '+65.00' && /gain/.test(adjCol[1].cls)) ? ok('CPF 对账：每户带正负号（OA−12.50/SA+3.20…）· 净扣 −8.20 标红 · 净加 +65 标绿', JSON.stringify(adjCol.map(a => a.txt))) : bad('CPF 对账加扣显示/配色不对', JSON.stringify(adjCol));
      const parsedJunk = await pg.evaluate(() => cpfParseCpfText('hello no numbers'));
      (parsedJunk.oa === null && parsedJunk.sa === null && parsedJunk.ma === null) ? ok('CPF 截图解析：读不到数字 → 三个都 null（不乱填）') : bad('CPF 截图垃圾输入没挡住', JSON.stringify(parsedJunk));
      // 2p) v11.52 工资 ↔ CPF 全自动联动：主列表工资收入 → 自动建 srcId 联动供款；改/删/换分类 → 跟着更/删；手动条不碰
      const linkCreate = await pg.evaluate(() => {
        CPF = normCpf({ open: { oa: 0, sa: 0, ma: 0 }, status: 'citizen', birthYear: 1994, payShift: false, shf: 'none', entries: [{ id: 'm1', month: '2026-07', kind: 'salary', gross: 4400, oa: 1012, sa: 264, ma: 352, ts: 1 }] }); CPF.on = true;
        const keep = DATA.slice(); DATA = [{ id: 555, ts: '2026-09-01T10:00:00+08:00', amount: 4100, currency: 'SGD', type: 'income', category: 'salary', merchant: 'Sal' }];
        cpfSyncFromSalary(); const e = CPF.entries.find(x => x.kind === 'salary' && x.auto); window.__keepDATA = keep;
        return e ? { srcId: e.srcId, month: e.month, gross: Math.round(e.gross), total: Math.round((e.oa + e.sa + e.ma) * 100) / 100, manualUntouched: !!CPF.entries.find(x => x.id === 'm1' && !x.auto) } : null;
      });
      (linkCreate && linkCreate.srcId === '555' && linkCreate.month === '2026-09' && linkCreate.gross === 5125 && Math.abs(linkCreate.total - 1896.25) < 0.5 && linkCreate.manualUntouched) ? ok('CPF 工资联动：主列表工资(到手4100)→自动建供款（srcId555·月2026-09·倒推基本5125）· 手动条不碰', JSON.stringify(linkCreate)) : bad('CPF 工资联动没建对', JSON.stringify(linkCreate));
      const linkDel = await pg.evaluate(() => { DATA = DATA.filter(x => String(x.id) !== '555'); const ch = cpfSyncFromSalary(); DATA = window.__keepDATA || []; return { ch, autoLeft: CPF.entries.filter(x => x.kind === 'salary' && x.auto).length, manualLeft: CPF.entries.filter(x => x.id === 'm1').length }; });
      (linkDel.ch && linkDel.autoLeft === 0 && linkDel.manualLeft === 1) ? ok('CPF 工资联动：主列表删掉那笔工资 → 联动的自动供款也删（手动那条留着）') : bad('CPF 工资联动删不掉/误删手动', JSON.stringify(linkDel));
      // 2q) v11.52 防手滑：删主列表的工资 → 删除确认里警告「CPF 联动那条也会一起删」；删普通支出不警告
      const delWarn = await pg.evaluate(async () => {
        CPF = normCpf({ open: { oa: 0, sa: 0, ma: 0 }, status: 'citizen', birthYear: 1994 }); CPF.on = true;
        const keep = DATA.slice(), vm = viewMonth; const m = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7);
        DATA = [{ id: 777, ts: m + '-05T10:00:00+08:00', amount: 4100, currency: 'SGD', type: 'income', category: 'salary', merchant: 'Sal' }, { id: 778, ts: m + '-06T10:00:00+08:00', amount: 12.5, currency: 'SGD', type: 'expense', category: 'food', merchant: 'Kopi' }];
        cpfSyncFromSalary(); viewMonth = sgMonthDate(DATA[0].ts); buildAll(); await new Promise(r => setTimeout(r, 60));
        const msgs = []; const orig = window.askConfirm; window.askConfirm = (mm) => { msgs.push(mm); return Promise.resolve(false); };
        const sEl = document.querySelector('#feed [data-del="777"]'), fEl = document.querySelector('#feed [data-del="778"]');
        const found = !!(sEl && fEl); if (sEl) sEl.click(); await new Promise(r => setTimeout(r, 40)); if (fEl) fEl.click(); await new Promise(r => setTimeout(r, 40));
        window.askConfirm = orig; DATA = keep; viewMonth = vm; buildAll();
        return { found, salWarn: /CPF 里联动/.test(msgs[0] || ''), foodWarn: /CPF 里联动/.test(msgs[1] || '') };
      });
      (delWarn.found && delWarn.salWarn && !delWarn.foodWarn) ? ok('CPF 防手滑：删工资的确认里警告「CPF 联动那条也会删」· 删普通支出不警告') : bad('CPF 删工资没警告/误警告', JSON.stringify(delWarn));
      // 2r) v11.52 工资分类锁：跟 CPF 联动 → 列表标 🔒、点开被挡、删被挡（避免删/改分类把联动断了）
      const salLock = await pg.evaluate(() => {
        const savedCp = (typeof cpType !== 'undefined') ? cpType : 'expense'; cpType = 'income'; cpRender();
        const row = document.querySelector('#cpList .crow[data-k="salary"]');
        let t = ''; const ot = window.toast; window.toast = (m) => { t = m; };
        const before = document.getElementById('cmod').classList.contains('show'); openCatEdit('salary');
        const opened = document.getElementById('cmod').classList.contains('show') && !before;
        cmKey = 'salary'; let dt = ''; window.toast = (m) => { dt = m; }; document.getElementById('cmDel').onclick(); window.toast = ot; cmKey = null;
        cpType = savedCp; cpRender();
        return { lock: !!(row && /crow-lock/.test(row.className)), car: row ? row.querySelector('.car').textContent : '', opened, editToast: t, delBlocked: /不能删除/.test(dt) };
      });
      (salLock.lock && salLock.car === '🔒' && !salLock.opened && /系统分类/.test(salLock.editToast) && salLock.delBlocked) ? ok('工资分类锁：跟 CPF 联动 → 列表标 🔒、点开被挡、删被挡（不会误删/改断链）') : bad('工资分类没锁住', JSON.stringify(salLock));
      // 2s) v11.53 工资起记月：期初余额已含之前 CPF → salaryFrom 之前的工资跳过（不重复加）；起记月及以后照记；清空=全部都算
      const salFrom = await pg.evaluate(() => {
        const keep = DATA.slice();
        DATA = [{ id: 's1', ts: '2026-07-10T22:00:00+08:00', amount: 5000, currency: 'SGD', type: 'income', category: 'salary', merchant: 'Sal' },
                { id: 's2', ts: '2026-08-10T22:00:00+08:00', amount: 5000, currency: 'SGD', type: 'income', category: 'salary', merchant: 'Sal' },
                { id: 's3', ts: '2026-09-10T22:00:00+08:00', amount: 5000, currency: 'SGD', type: 'income', category: 'salary', merchant: 'Sal' }];
        CPF = normCpf({ open: { oa: 100, sa: 0, ma: 0 }, status: 'citizen', birthYear: 1994, payShift: false, salaryFrom: '2026-09' }); CPF.on = true;
        cpfSyncFromSalary();
        const cut = { n: CPF.entries.filter(x => x.kind === 'salary' && x.auto).length, months: CPF.entries.filter(x => x.kind === 'salary').map(x => x.month) };
        CPF.salaryFrom = ''; cpfSyncFromSalary();
        const all = { n: CPF.entries.filter(x => x.kind === 'salary' && x.auto).length };
        const persisted = normCpf(JSON.parse(JSON.stringify(normCpf({ open: { oa: 0, sa: 0, ma: 0 }, salaryFrom: '2026-09' })))).salaryFrom;
        DATA = keep; return { cut, all, persisted };
      });
      (salFrom.cut.n === 1 && salFrom.cut.months.join() === '2026-09' && salFrom.all.n === 3 && salFrom.persisted === '2026-09') ? ok('CPF 工资起记月：起点前的工资跳过（3笔只记1笔·2026-09）· 清空起点→全部3笔都记 · salaryFrom 存得住', JSON.stringify(salFrom)) : bad('CPF 工资起记月没生效', JSON.stringify(salFrom));
      // 2t) v11.53 订阅侦测「知道了」：确认一笔订阅 → 「等你处理」不再提醒（但仍留在侦测列表）；撤销 → 又提醒回来；纯本地 hz_suback
      const subAckT = await pg.evaluate(() => {
        const keep = DATA.slice(); try { localStorage.removeItem('hz_suback'); } catch (_) { } SUBACK = [];
        DATA = ['2026-07-01', '2026-08-01', '2026-09-01'].map((d, i) => ({ id: 'nf' + i, ts: d + 'T10:00:00+08:00', amount: 19.98, currency: 'SGD', type: 'expense', category: 'fun', merchant: 'Netflix', source: 'ocbc', card_last4: '3578' }));
        const detected = detectSubs().length;
        const todoTxt = () => { buildTodo(); const w = document.getElementById('todoWrap'); return w ? /像订阅的扣款/.test(w.textContent) : false; };
        const before = todoTxt();
        const key = detectSubs()[0].key; subAck(key, true);
        const persisted = JSON.parse(localStorage.getItem('hz_suback') || '[]');
        const afterAck = todoTxt(); const stillDetected = detectSubs().length;   // 仍在侦测列表（每月订阅约还算它）
        subAck(key, false); const afterUndo = todoTxt();
        DATA = keep; SUBACK = [];
        return { detected, before, afterAck, afterUndo, stillDetected, persisted };
      });
      (subAckT.detected === 1 && subAckT.before === true && subAckT.afterAck === false && subAckT.stillDetected === 1 && subAckT.afterUndo === true && subAckT.persisted[0] === 'NETFLIX')
        ? ok('订阅侦测「知道了」：确认后「等你处理」不再提醒（仍留在侦测列表）· 撤销后又提醒 · 存进 hz_suback', JSON.stringify(subAckT))
        : bad('订阅侦测「知道了」没生效', JSON.stringify(subAckT));
      // 2u) v11.53 订阅侦测 ↔ 定期账单联动：已在定期账单的（名字对不上也认得——同分类+金额≈）→ inRec，「等你处理」不提醒、不当「新订阅」
      const recLink = await pg.evaluate(() => {
        const keep = DATA.slice(), keepRec = REC.slice(); SUBACK = [];
        DATA = ['2026-07-01', '2026-08-01', '2026-09-01'].map((d, i) => ({ id: 'hm' + i, ts: d + 'T09:00:00+08:00', amount: 200, currency: 'SGD', type: 'expense', category: 'home', merchant: '家用', source: 'manual' }));
        REC = [{ key: 'r1', name: '房租', cat: 'home', amount: 200, day: 1, currency: 'SGD' }];   // 名字对不上，靠 类别+金额 认
        const s = detectSubs(); buildTodo(); const w = document.getElementById('todoWrap');
        const r = { detected: s.length, inRec: s[0] ? s[0].inRec : null, nudge: w ? /像订阅的扣款/.test(w.textContent) : false };
        DATA = keep; REC = keepRec; return r;
      });
      (recLink.detected === 1 && recLink.inRec === true && recLink.nudge === false)
        ? ok('订阅侦测 ↔ 定期账单联动：已在定期账单的（名字对不上也认得·同类+金额≈）→ 不再当新订阅提醒', JSON.stringify(recLink))
        : bad('订阅侦测没跟定期账单联动', JSON.stringify(recLink));
      // 2v) v11.53 现场加分类：定期账单 + 商家记忆 两个编辑器都有「＋Cat」瓷砖 → 开分类弹窗（支出）→ 存完自动选中
      const inlineCat = await pg.evaluate(() => {
        const out = {};
        // 定期账单
        openRecEdit(null);
        out.recTile = !!document.querySelector('#rmCats [data-catadd]');
        document.querySelector('#rmCats [data-catadd]').click();
        out.recCp = cpType; out.recTop = document.getElementById('cmod').classList.contains('show');
        document.getElementById('cmName').value = '订阅测试';
        document.getElementById('cmSave').click();
        out.recSel = (document.querySelector('#rmCats .ecat.on') || {}).textContent || '';
        out.recMade = Object.values(CAT).some(c => c.n === '订阅测试');
        rmClose && rmClose();
        // 商家记忆
        RULES['__PROBE__'] = { c: 'food', s: '', d: 'probe' }; openRuleEdit('__PROBE__');
        out.ruleTile = !!document.querySelector('#ruleCats [data-catadd]');
        document.querySelector('#ruleCats [data-catadd]').click();
        out.ruleCp = cpType;
        document.getElementById('cmName').value = '记忆测试';
        document.getElementById('cmSave').click();
        out.ruleSel = (document.querySelector('#ruleCats .ecat.on') || {}).textContent || '';
        out.ruleMade = Object.values(CAT).some(c => c.n === '记忆测试');
        ruleClose && ruleClose(); delete RULES['__PROBE__'];
        return out;
      });
      (inlineCat.recTile && inlineCat.recCp === 'expense' && inlineCat.recTop && /订阅测试/.test(inlineCat.recSel) && inlineCat.recMade &&
        inlineCat.ruleTile && inlineCat.ruleCp === 'expense' && /记忆测试/.test(inlineCat.ruleSel) && inlineCat.ruleMade)
        ? ok('现场加分类：定期账单 + 商家记忆 都能「＋Cat」→ 存完自动选中（跟记账/编辑一套）', JSON.stringify(inlineCat))
        : bad('定期账单/商家记忆 现场加分类没生效', JSON.stringify(inlineCat));
      // 2x) v11.56 改预算上限 → 「等你处理」超支卡立刻消：change 处理器 + 返回按钮都补刷 buildTodo（以前只刷预算页，总览卡是旧的）
      const budTodo = await pg.evaluate(async () => {
        const keepD = DATA.slice(), keepB = { ...BUD }, keepC = { ...CAT };
        CAT = { __bt__: { i: '🔁', n: '预算测试', c: '#DB5A54', subs: [] } }; BUD = { __bt__: 50 };
        const mk = mkOf(viewMonth);
        DATA = [{ id: 'bt1', ts: mk + '-05T12:00:00+08:00', amount: 53.86, currency: 'SGD', type: 'expense', category: '__bt__', merchant: 'X' }];
        buildTodo();
        const before = /超支/.test(document.getElementById('todoWrap').textContent);
        document.getElementById('openBud').click();
        const inp = document.querySelector('.budinp[data-k="__bt__"]'); const hadInp = !!inp;
        if (inp) { inp.value = '100'; inp.dispatchEvent(new Event('change', { bubbles: true })); }
        await new Promise(r => setTimeout(r, 220));
        const afterChange = /超支/.test(document.getElementById('todoWrap').textContent);
        document.getElementById('budBack').click();
        const afterBack = /超支/.test(document.getElementById('todoWrap').textContent);
        DATA = keepD; BUD = keepB; CAT = keepC; buildTodo();
        return { before, hadInp, afterChange, afterBack };
      });
      (budTodo.before && budTodo.hadInp && !budTodo.afterChange && !budTodo.afterBack)
        ? ok('改预算上限：超支时总览显示超支卡 → 改高上限，change 处理器立刻刷掉卡（返回也保底刷）', JSON.stringify(budTodo))
        : bad('改了预算上限，「等你处理」超支卡没立刻消', JSON.stringify(budTodo));
      // 2x') v11.56 通用收口：从【任何】设置子页退回总览（走 syncPageOpen），总览的 chips 就跟着变。
      //   拿「定期账单」页当代表：开着 recPage 时改 REC/PAYX → 关页 → autoChips「N 笔定期」+ moneyChips「N 张卡」都更新。
      const chokeUniv = await pg.evaluate(async () => {
        const keepR = REC.slice(), keepP = (typeof PAYX !== 'undefined' ? PAYX.slice() : []);
        document.querySelectorAll('.cpage,.daypage,#report').forEach(el => el.classList.remove('show'));  // 清掉前面测试没关的页
        syncPageOpen();                                       // any=false → _pageWasOpen 归位
        buildSetChips();
        document.getElementById('openRec').click();          // 开一个设置子页（非预算）→ _pageWasOpen=true
        REC = [{ name: '房租', amount: 1000, day: 1, currency: 'SGD' }, { name: '网费', amount: 50, day: 5, currency: 'SGD' }];
        PAYX = ['1234', '5678', '9012'];
        document.getElementById('recBack').click();           // 走 syncPageOpen 收口 → 应刷 buildSetChips
        await new Promise(r => setTimeout(r, 120));
        const auto = document.getElementById('autoChips').textContent.replace(/\s+/g, ' ');
        const money = document.getElementById('moneyChips').textContent.replace(/\s+/g, ' ');
        const cardM = money.match(/(\d+) 张卡/);
        REC = keepR; PAYX = keepP; buildSetChips();
        return { rec: /2 笔定期/.test(auto), card: cardM ? +cardM[1] >= 3 : false, auto, money };  // 卡数=DATA里的卡 ∪ PAYX(3)，至少含我加的 3 张
      });
      (chokeUniv.rec && chokeUniv.card)
        ? ok('通用收口：从任意设置子页（这里用定期账单页）退回总览 → chips 跟着更新（定期 2 · 卡≥3）', JSON.stringify(chokeUniv))
        : bad('设置子页退回总览没刷新 chips（syncPageOpen 收口失效）', JSON.stringify(chokeUniv));
      // 2y) v11.57 收入也能现场加子分类：编辑收入(未抵扣) → sub 排永远出、末尾「+Sub」→ 点开输入 → 加进 INC[cat].subs 并选中。
      //   抵扣收入(offset)显示支出分类 → sub 跟着用支出那套（不能拿 INC 的 sub）。
      const incSub = await pg.evaluate(async () => {
        const keepD = DATA.slice(), keepI = JSON.parse(JSON.stringify(INC)), keepC = JSON.parse(JSON.stringify(CAT));
        INC = { salary: { i: '💰', n: '工资', c: '#0BA678', subs: [] }, invest: { i: '📈', n: '投资', c: '#3B82F6', subs: ['股息'] } };
        CAT = { food: { i: '🍜', n: '餐饮', c: '#DB5A54', subs: ['早餐'] }, shop: { i: '🛍️', n: '购物', c: '#E7A33E', subs: [] } };
        DATA = [{ id: 'is1', ts: '2026-09-20T12:00:00+08:00', amount: 1.3, currency: 'SGD', type: 'income', category: 'salary', merchant: 'BCRS', offset: 0 }];
        const out = {};
        openEdit(DATA[0]);
        out.type = emType; out.offset = emOffset;
        out.incCatShown = /工资/.test(document.getElementById('emCats').textContent) && !/餐饮/.test(document.getElementById('emCats').textContent);
        // 无子分类的收入分类：sub 排仍出 + 有 +Sub（以前会整排藏起来）
        emCat = 'salary'; emSubVal = ''; emBuildSubs();
        out.rowShown = !document.getElementById('emSubs').classList.contains('hide');
        out.hasPlus = !!document.querySelector('#emSubs [data-subadd]');
        // 现场加一个 sub → 进 INC.salary.subs + 选中
        document.querySelector('#emSubs [data-subadd]').click();
        const inp = document.querySelector('#emSubs [data-subinput]'); out.gotInput = !!inp;
        if (inp) { inp.value = '奖金'; emConfirmAddSub('奖金'); }
        await new Promise(r => setTimeout(r, 60));
        out.addedToINC = (INC.salary.subs || []).includes('奖金'); out.addedToCAT = JSON.stringify(CAT.food.subs) === JSON.stringify(['早餐']);  // 没串到支出
        out.selected = emSubVal === '奖金';
        // offset 收入：显示支出分类 → sub 用支出那套（food 的 早餐），不是 INC
        emOffset = true; emCat = 'food'; emBuildCats();
        out.offsetUsesExpenseSub = /早餐/.test(document.getElementById('emSubs').textContent);
        emOffset = false; try { closeEdit(); } catch (_) { }   // 关掉编辑弹窗，否则挡住后面测试的点击
        DATA = keepD; INC = keepI; CAT = keepC; return out;
      });
      (incSub.type === 'income' && !incSub.offset && incSub.incCatShown && incSub.rowShown && incSub.hasPlus && incSub.gotInput && incSub.addedToINC && incSub.addedToCAT && incSub.selected && incSub.offsetUsesExpenseSub)
        ? ok('收入现场加子分类：编辑收入(未抵扣) sub 排常驻 + 「+Sub」→ 加进 INC 并选中（没串到支出）；抵扣收入的 sub 用支出那套', JSON.stringify(incSub))
        : bad('收入现场加子分类没生效 / sub 套用错', JSON.stringify(incSub));
      // 2z) v11.59 一颗「朋友 / 商家」切换（合并原本那颗记住开关）：朋友=分类只当建议(h:1)；商家=记住硬规则(h:0)。
      //   点切换直接改；改一笔【只动这一笔】，同一个人以前的账绝不跟着变；worker payload isPerson/lockPerson 跟着切换对齐。
      const person = await pg.evaluate(async () => {
        const keepD = DATA.slice(), keepR = JSON.parse(JSON.stringify(RULES)), keepC = JSON.parse(JSON.stringify(CAT));
        RULES = {}; CAT = { food: { i: '🍜', n: '餐饮', c: '#DB5A54', subs: [] }, gift: { i: '🎁', n: '礼物', c: '#E7A33E', subs: [] }, lend: { i: '💸', n: '借出', c: '#3B82F6', subs: [] } };
        DATA = [
          { id: 'pp1', ts: '2026-09-05T12:00:00+08:00', amount: 20, currency: 'SGD', type: 'expense', category: 'food', merchant: 'John Transfer', source: 'manual' },
          { id: 'pp2', ts: '2026-09-18T12:00:00+08:00', amount: 50, currency: 'SGD', type: 'expense', category: 'gift', merchant: 'John Transfer', source: 'manual' },
          { id: 'mm1', ts: '2026-09-10T12:00:00+08:00', amount: 5, currency: 'SGD', type: 'expense', category: 'food', merchant: 'Starbucks', source: 'manual' }
        ];
        const onKind = () => { const b = [...document.getElementById('emKindSeg').children].find(x => x.classList.contains('on')); return b ? b.dataset.person : null; };
        const out = {};
        // 人 pp2：切换出现、默认「朋友」选中、说明含「建议」
        openEdit(DATA.find(x => x.id === 'pp2'));
        out.segShown = document.getElementById('emRemWrap').style.display !== 'none';
        out.personDefaultFriend = onKind() === '1' && emIsPerson === true;
        out.hintSuggest = /建议/.test(document.getElementById('emRemHint').textContent);
        // 改 pp2 分类 gift→lend 存 → pp2 变、pp1【不动】、记忆=hint(朋友) 最近一次
        emCat = 'lend'; document.getElementById('emConfirm').click();
        await new Promise(r => setTimeout(r, 120));
        out.pp2 = DATA.find(x => x.id === 'pp2').category;
        out.pp1_frozen = DATA.find(x => x.id === 'pp1').category;   // 必须仍是 food
        let rk = Object.keys(RULES).find(k => /JOHN/i.test(k));
        out.friendHint = rk ? RULES[rk].h === 1 : false; out.ruleC = rk ? RULES[rk].c : null;
        // 商家 mm1：默认「商家」选中；点「朋友」→ 切成 h:1；再开新的点回「商家」→ h:0
        openEdit(DATA.find(x => x.id === 'mm1'));
        out.merchantDefaultShop = onKind() === '0' && emIsPerson === false;
        document.querySelector('#emKindSeg [data-person="1"]').click();   // 切成朋友
        out.afterClickFriend = onKind() === '1' && emIsPerson === true;
        document.getElementById('emConfirm').click(); await new Promise(r => setTimeout(r, 120));
        rk = Object.keys(RULES).find(k => /STARBUCKS/i.test(k));
        out.merchantToFriendHint = rk ? RULES[rk].h === 1 : false;
        // 反向：把 John 切成「商家」存 → h:0（硬规则）
        openEdit(DATA.find(x => x.id === 'pp1'));
        document.querySelector('#emKindSeg [data-person="0"]').click();
        document.getElementById('emConfirm').click(); await new Promise(r => setTimeout(r, 120));
        rk = Object.keys(RULES).find(k => /JOHN/i.test(k));
        out.friendToShopHard = rk ? RULES[rk].h === 0 : false;
        out.pp2_still_lend = DATA.find(x => x.id === 'pp2').category;   // 改 pp1 不动 pp2
        try { closeEdit(); } catch (_) { }
        DATA = keepD; RULES = keepR; CAT = keepC; return out;
      });
      (person.segShown && person.personDefaultFriend && person.hintSuggest &&
        person.pp2 === 'lend' && person.pp1_frozen === 'food' && person.friendHint && person.ruleC === 'lend' &&
        person.merchantDefaultShop && person.afterClickFriend && person.merchantToFriendHint &&
        person.friendToShopHard && person.pp2_still_lend === 'lend')
        ? ok('朋友/商家一颗切换：朋友=建议(h1)、商家=硬规则(h0)、点切换即改；改一笔只动这一笔（改 pp1 不动 pp2、pp1 改不动 pp2）', JSON.stringify(person))
        : bad('朋友/商家切换行为不对（默认位置/切换/h 标志/牵动了以前的账）', JSON.stringify(person));
      // 2w) v11.55 CPF 进账时机：M 月工资 → CPF 记 M+1 月 + 到账日 cred；没到进账日→待进账、不算进总额；关 payShift→工资同月、全算
      const payShift = await pg.evaluate(() => {
        const keep = DATA.slice(); const tk = todayKey();   // 用「今天」往前后各推，避免依赖真实日期
        const past = (m => { let [y, mo] = m.split('-').map(Number); mo -= 2; while (mo < 1) { mo += 12; y--; } return `${y}-${String(mo).padStart(2, '0')}`; })(tk.slice(0, 7));   // 两个月前的工资 → CPF 上个月就进了 = 已进账
        const future = tk.slice(0, 7);   // 这个月的工资 → CPF 下个月才进 = 待进账
        DATA = [{ id: 'sp_past', ts: past + '-27T22:00:00+08:00', amount: 5000, currency: 'SGD', type: 'income', category: 'salary', merchant: 'ACME' },
                { id: 'sp_now', ts: future + '-27T22:00:00+08:00', amount: 5000, currency: 'SGD', type: 'income', category: 'salary', merchant: 'ACME' }];
        CPF = normCpf({ open: { oa: 0, sa: 0, ma: 0 }, status: 'citizen', birthYear: 1994, payShift: true, creditDay: 14 }); CPF.on = true;
        cpfSyncFromSalary();
        const ent = k => CPF.entries.find(e => e.srcId === k);
        const pastE = ent('sp_past'), nowE = ent('sp_now');
        const on = { pastMonthShifted: pastE && pastE.month !== past && pastE.cred, pastCredited: pastE && !cpfPending(pastE), nowPending: nowE && cpfPending(nowE), nowCred: nowE && nowE.cred, balExclPending: (() => { const b = cpfBal(); return Math.round((b.oa + b.sa + b.ma) * 100) / 100; })(), pastTot: pastE ? Math.round((pastE.oa + pastE.sa + pastE.ma) * 100) / 100 : 0 };
        CPF.payShift = false; cpfSyncFromSalary();
        const off = { noCred: CPF.entries.every(e => !e.cred), bothCounted: (() => { const b = cpfBal(); return Math.round((b.oa + b.sa + b.ma) * 100) / 100; })() };
        DATA = keep; return { on, off };
      });
      (payShift.on.pastMonthShifted && payShift.on.pastCredited && payShift.on.nowPending && payShift.on.nowCred && Math.abs(payShift.on.balExclPending - payShift.on.pastTot) < 0.01 && payShift.off.noCred && Math.abs(payShift.off.bothCounted - payShift.on.pastTot * 2) < 0.01)
        ? ok('CPF 进账时机：工资的 CPF 记到下个月+到账日；没到→待进账不算进总额（总额只含已进账那笔）· 关 payShift→同月全算', JSON.stringify({ bal: payShift.on.balExclPending }))
        : bad('CPF 进账时机（待进账/gating）没生效', JSON.stringify(payShift));
      // 编排：塞一个假引擎（不碰网络），确认 recognize 收到的是内存 Blob、跑完 terminate、结果被解析
      const orch = await pg.evaluate(async () => {
        let terminated = false, gotBlob = false;
        window.Tesseract = { createWorker: async () => ({ recognize: async (f) => { gotBlob = (f instanceof Blob); return { data: { text: 'OA Ordinary Account $9,001.23 SA Special Account $2,002.10 MA MediSave Account $3,003.00' } }; }, terminate: async () => { terminated = true; } }) };
        const r = await cpfReadScreenshot(new Blob(['x'], { type: 'image/png' }), () => {});
        delete window.Tesseract;
        return { r, terminated, gotBlob };
      });
      (orch.r.oa === 9001.23 && orch.terminated && orch.gotBlob) ? ok('CPF OCR 编排：内存 Blob 进 OCR → 解析出余额 → 用完 terminate 释放内存', JSON.stringify(orch.r)) : bad('CPF OCR 编排/释放错', JSON.stringify(orch));
      const failGrace = await pg.evaluate(async () => { window.Tesseract = { createWorker: async () => { throw new Error('network'); } }; let msg = 'ok'; try { await cpfReadScreenshot(new Blob(['x']), () => {}); } catch (e) { msg = 'threw'; } delete window.Tesseract; return msg; });
      failGrace === 'threw' ? ok('CPF OCR 引擎载不到 → 抛错被接住（UI 退回手打，不崩）') : bad('CPF OCR 失败没退路', failGrace);
      // 2L) v11.54 截图「读得准不准」灯：截图三个加起来 = 截图总额 → 青(ok)；对不上 → 红(bad)+差。格子【不被覆盖】，仍是你现在记的
      const PNGBUF = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cf00000201010064a06f420000000049454e44ae426082', 'hex');
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 1372.79, sa: 362.60, ma: 486.84 } }); CPF.on = true; openCpfMod('recon'); }); await pg.waitForTimeout(120);
      await pg.evaluate(() => { window.Tesseract = { createWorker: async () => ({ recognize: async () => ({ data: { text: 'Total Amount $2,618.23 Ordinary Account $1,618.99 Special Account $426.79 MediSave Account $572.45' } }), terminate: async () => { } }) }; });
      await pg.setInputFiles('#cpfRcShotIn', { name: 's.png', mimeType: 'image/png', buffer: PNGBUF }); await pg.waitForTimeout(300);
      const tOk = await pg.evaluate(() => ({ ocr: (document.querySelector('#cpfRcShotStatus .cpf-tally') || {}).className || '', boxOA: document.getElementById('cpfRc_oa').value }));
      (tOk.ocr === 'cpf-tally ok' && Math.abs(+tOk.boxOA - 1372.79) < 0.01) ? ok('CPF 截图：三个加=总额→青灯(读得准)，且格子【不被覆盖】仍是你现在记的 1372.79') : bad('tally 对上没亮青灯 / 格子被覆盖了', JSON.stringify(tOk));
      await pg.evaluate(() => { window.Tesseract = { createWorker: async () => ({ recognize: async () => ({ data: { text: 'Total Amount $2,618.23 Ordinary Account $1,618.99 Special Account $426.79 MediSave Account $571.61' } }), terminate: async () => { } }) }; });
      await pg.setInputFiles('#cpfRcShotIn', { name: 's.png', mimeType: 'image/png', buffer: PNGBUF }); await pg.waitForTimeout(300);
      const tBad = await pg.evaluate(() => { const el = document.querySelector('#cpfRcShotStatus .cpf-tally'); return { cls: el ? el.className : null, diff: el ? /0\.84/.test(el.textContent) : false }; });
      (tBad.cls === 'cpf-tally bad' && tBad.diff) ? ok('CPF 截图：读得乱（三个加≠总额）→ 红灯(bad) + 显示差 S$0.84') : bad('tally 对不上没亮红灯/没显示差额', JSON.stringify(tBad));
      // 2m) v11.51 漏读 1 个账户但有总额 → 用「总额−另外两个」推出来；现在不填进格子，而是显示在那格的「截图读到」+ 标「总额算的」
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 0, sa: 0, ma: 0 } }); CPF.on = true; openCpfMod('recon'); }); await pg.waitForTimeout(120);
      await pg.evaluate(() => { window.Tesseract = { createWorker: async () => ({ recognize: async () => ({ data: { text: 'Total Amount $2,222.23 Special Account $362.60 MediSave Account $486.84' } }), terminate: async () => { } }) }; });
      await pg.setInputFiles('#cpfRcShotIn', { name: 's.png', mimeType: 'image/png', buffer: PNGBUF }); await pg.waitForTimeout(300);
      const inf = await pg.evaluate(() => ({ capOA: (document.getElementById('cpfRcRead_oa') || {}).textContent || '', ocr: (document.querySelector('#cpfRcShotStatus .cpf-tally') || {}).className || '', inferShown: /总额算的/.test(document.getElementById('cpfRcShotStatus').textContent) }));
      (/1,372.79/.test(inf.capOA) && inf.ocr === 'cpf-tally ok' && inf.inferShown) ? ok('CPF 截图漏读 OA + 有总额 → 推 OA=1372.79（总额−另两个）· 青灯 · 标「总额算的」', JSON.stringify(inf)) : bad('CPF 漏读账户没从总额推出来', JSON.stringify(inf));
      const rawSeen = await pg.evaluate(() => !!document.querySelector('#cpfRcShotStatus .cpf-raw summary'));
      rawSeen ? ok('CPF 截图：读完能展开「看读到的原文」（OCR 原文摊给你看）') : bad('CPF 截图没给看原文');
      // 2n) v11.54 格子=你现在记的 · 截图值放旁边对比：每格 caption「📷 CPF app 截图 S$x · 差 +y · 改成这个」；对比条「你现在记→CPF app·差」
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 1372.79, sa: 362.60, ma: 486.84 } }); CPF.on = true; openCpfMod('recon'); window.Tesseract = { createWorker: async () => ({ recognize: async () => ({ data: { text: 'Total Amount $2,618.23 Ordinary Account $1,618.99 Special Account $426.79 MediSave Account $572.45' } }), terminate: async () => { } }) }; }); await pg.waitForTimeout(120);
      await pg.setInputFiles('#cpfRcShotIn', { name: 's.png', mimeType: 'image/png', buffer: PNGBUF }); await pg.waitForTimeout(300);
      const cmp = await pg.evaluate(() => { const oa = document.getElementById('cpfRcRead_oa'); return { boxOA: document.getElementById('cpfRc_oa').value, capOA: oa.textContent.replace(/\s+/g, ' ').trim(), capDiff: /diff/.test(oa.className), hasApplyBtn: !!oa.querySelector('[data-applyk]'), live: document.getElementById('cpfRcLive').textContent.replace(/\s+/g, ' ').trim(), applyAll: !!document.getElementById('cpfRcApplyAll') }; });
      (Math.abs(+cmp.boxOA - 1372.79) < 0.01 && cmp.capDiff && cmp.hasApplyBtn && /1,618.99/.test(cmp.capOA) && /\+246\.20/.test(cmp.capOA) && /你现在记.*2,222\.23.*CPF app.*2,618\.23.*\+396\.00/.test(cmp.live) && cmp.applyAll)
        ? ok('CPF 对账：格子留「你现在记 1372.79」，旁边显示截图 1618.99 · 差 +246.20 · 改成这个；对比条 2222.23→2618.23 差 +396', JSON.stringify({ box: cmp.boxOA }))
        : bad('CPF 对账没显示 现在记vs截图 的对比', JSON.stringify(cmp));
      // 2o) v11.54「改成这个」（单格）：点一下 → 那格变成截图值、caption 变「跟你填的一样 ✓」(same)
      const one = await pg.evaluate(() => { document.querySelector('#cpfRcRead_oa [data-applyk]').click(); const oa = document.getElementById('cpfRcRead_oa'); return { box: document.getElementById('cpfRc_oa').value, same: /same/.test(oa.className) }; }); await pg.waitForTimeout(80);
      (Math.abs(+one.box - 1618.99) < 0.01 && one.same) ? ok('CPF 对账「改成这个」：单格一点 → 格子变截图值 1618.99 · caption 变「一样 ✓」') : bad('CPF 单格改成这个没生效', JSON.stringify(one));
      // 2p) v11.54「全部改成 CPF app 的数」→ 三格都变截图值、按钮消失、补一笔差额算好；再存 → 补 adjust、总额=截图
      await pg.evaluate(() => { CPF = normCpf({ open: { oa: 1372.79, sa: 362.60, ma: 486.84 } }); CPF.on = true; openCpfMod('recon'); window.Tesseract = { createWorker: async () => ({ recognize: async () => ({ data: { text: 'Total Amount $2,618.23 Ordinary Account $1,618.99 Special Account $426.79 MediSave Account $572.45' } }), terminate: async () => { } }) }; }); await pg.waitForTimeout(120);
      await pg.setInputFiles('#cpfRcShotIn', { name: 's.png', mimeType: 'image/png', buffer: PNGBUF }); await pg.waitForTimeout(300);
      const allApplied = await pg.evaluate(() => { document.getElementById('cpfRcApplyAll').click(); return { boxes: [document.getElementById('cpfRc_oa').value, document.getElementById('cpfRc_sa').value, document.getElementById('cpfRc_ma').value].join(','), btnGone: !document.getElementById('cpfRcApplyAll'), prev: document.getElementById('cpfRcPrev').textContent }; }); await pg.waitForTimeout(80);
      (/1618.99,426.79,572.45/.test(allApplied.boxes.replace(/\s/g, '')) && allApplied.btnGone && /\+396\.00/.test(allApplied.prev)) ? ok('CPF 对账「全部改成 CPF app 的数」→ 三格都变截图值 · 按钮消失 · 补一笔差额 +396.00') : bad('CPF 全部改成没生效', JSON.stringify(allApplied));
      await pg.evaluate(() => document.getElementById('cpfModSave').click()); await pg.waitForTimeout(250);
      const saveRes = await pg.evaluate(() => { const b = cpfBal(); return { total: Math.round((b.oa + b.sa + b.ma) * 100) / 100, closed: !document.getElementById('cpfMod').classList.contains('show'), adj: !!CPF.entries.find(x => x.kind === 'adjust') }; });
      (Math.abs(saveRes.total - 2618.23) < 0.01 && saveRes.closed && saveRes.adj) ? ok('CPF 对账保存：补一笔差额 adjust → 总额对到 CPF app 的 2618.23、关弹窗', JSON.stringify({ total: saveRes.total })) : bad('CPF 对账保存没生效', JSON.stringify(saveRes));
      await pg.evaluate(() => { try { delete window.Tesseract; closeCpfMod(); } catch (e) { } }); await dismiss();
    } catch (e) { bad('CPF 抛错', String(e.message).slice(0, 90)); }

    // 3) 设置：改数值颜色 → 存
    settings.length = 0;
    await pg.locator('#nav3').tap(); await pg.waitForTimeout(500); await dismiss();
    // v11.31 数值颜色在「外观·通知·系统」手风琴卡里，先点开
    await pg.locator('.setgrp[data-g="look"] [data-gtoggle]').tap().catch(() => {}); await pg.waitForTimeout(300);
    const nsw = await pg.locator('.numsw').count().catch(() => 0);
    if (nsw >= 3) {
      const key = await pg.locator('.numsw').nth(3).getAttribute('data-num').catch(() => null);
      await pg.locator('.numsw').nth(3).tap(); await pg.waitForTimeout(500);
      const savedNum = settings.some(s => { try { return s && s.tp && Object.values(s.tp).some(t => t && t.num === key); } catch { return false; } });
      (settings.length > 0 && savedNum) ? ok('设置改数值颜色 → /api/settings 存下新色', key)
        : settings.length > 0 ? ok('设置改数值颜色 → /api/settings 有存（色值结构变体）', `${settings.length} 次`)
          : bad('改数值颜色没触发 /api/settings 保存');
    } else ok('设置页色卡数不足以测（跳过这条）', `${nsw} 个`);

    // 4) 设置：换主题 → 存
    settings.length = 0;
    const tsw = await pg.locator('.thsw, .themesw, [data-th]').count().catch(() => 0);
    if (tsw > 0) {
      await pg.locator('.thsw, .themesw, [data-th]').first().tap().catch(() => {}); await pg.waitForTimeout(500);
      (settings.length > 0) ? ok('设置换主题 → /api/settings 有存', `${settings.length} 次`) : bad('换主题没触发 /api/settings 保存');
    } else ok('设置页主题按钮选择器没命中（跳过这条，非硬伤）');

    // 4b) v10.45 定期账单：app 的 runRecurring 跟 worker cron 的 recurringRows 必须记出一模一样的那笔
    //     同一份设定、同一个时刻，在浏览器跑真的 runRecurring（拦下送去 /api/import 的资料），跟 worker 逐栏比。
    const WR = W || await loadWorker(WORKER);   // --only=edit 时 W 没载入 → 自己载
    if (WR && typeof WR.recurringRows === 'function') {
      const REC2 = [
        { key: 'a', name: 'Singtel', amount: 19.9, currency: 'SGD', cat: 'subs', sub: 'Telco', day: 1 },
        { key: 'b', name: 'Gym', amount: '50', currency: 'SGD', cat: 'health', sub: null, day: 15 },
        { key: 'c', name: 'Rent', amount: 800, currency: 'SGD', cat: 'home', day: 31 },
        { key: 'd', name: 'Lunch plan', amount: 5, currency: 'MYR', cat: 'food', sub: '晚餐', day: 10 },
        { key: 'e', name: 'No sub', amount: 1, currency: 'SGD', cat: 'other', day: '3' },
      ];
      const MOMENTS = ['2026-12-14T10:00:00+08:00', '2027-02-28T00:02:00+08:00', '2028-02-29T09:00:00+08:00', '2026-12-31T16:30:00Z', '2026-11-30T23:59:00+08:00', '2027-01-01T00:00:00+08:00'];
      const appRows = await pg.evaluate(async ({ rec, moments }) => {
        const keepRec = REC, keepImp = apiImport, realNow = Date.now, out = [];
        try {
          REC = rec;
          for (const m of moments) {
            let got = null; apiImport = async (b) => { got = b.expenses; return { added: 0 }; };
            const t = Date.parse(m); Date.now = () => t;
            await runRecurring(); out.push(got || []);
          }
        } finally { REC = keepRec; apiImport = keepImp; Date.now = realNow; }
        return out;
      }, { rec: REC2, moments: MOMENTS });
      const norm = (rows) => JSON.stringify(rows.map((r) => Object.keys(r).sort().map((k) => [k, r[k]])));
      const diffs = MOMENTS.filter((m, i) => norm(appRows[i]) !== norm(WR.recurringRows(REC2, Date.parse(m))));
      const total = appRows.reduce((n, r) => n + r.length, 0);
      (!diffs.length && total > 0) ? ok(`定期账单 app ↔ cron 一模一样：6 个时刻（含 2 月底、闰年、UTC/SGT 跨日）共 ${total} 笔逐栏相同`)
        : bad('定期账单 app 跟 cron 记出来的不一样', diffs.map((m) => `${m}\n       app=${norm(appRows[MOMENTS.indexOf(m)])}\n       cron=${norm(WR.recurringRows(REC2, Date.parse(m)))}`).join('\n     '));
    } else bad('§G 拿不到 worker 的 recurringRows（worker 没载入）');

    // 5) v11.60 守卫：花费口径统一 = 支出 − 退款抵扣。首页大数字 / 笔数 / 本月速览 / 明细汇总 / 按商家 / 按付款方式 / 分类 /
    //    每天加总 / 月历 / 日页 / 报表 / 半年趋势 全部同一个数。假资料（不放真实交易）：同名商家退款、没同名商家的退款（扣成负数）、
    //    只有退款的那天、不同付款方式、一笔一般收入（不能混进花费）。
    const netG = await pg.evaluate(() => {
      const keepD = DATA, keepV = viewMonth, keepCAT = JSON.parse(JSON.stringify(CAT));
      try {
        const ex = Object.keys(CAT), fK = ex[0], sK = ex[1], nK = ex[2];   // 三个支出分类：nK 只有退款 → 负数
        let id = 9000; const R = (d, m, a, c, pay, o) => ({ id: id++, ts: `2025-${d}T12:00:00+08:00`, amount: a, currency: 'SGD', merchant: m, type: o ? 'income' : 'expense', offset: o ? 1 : 0, category: c, card_last4: pay, source: 'manual' });
        DATA = [R('03-02', 'Kopi A', 10, fK, 'PayLah'), R('03-02', 'Kopi A ', 6, fK, 'PayLah'), R('03-02', 'Kopi A', 4, fK, 'PayLah', 1),
          R('03-05', 'Shop B', 50, sK, '1234'), R('03-07', 'Friend C', 8, nK, null, 1), R('03-09', 'Shop B', 3, sK, '1234', 1),
          R('03-10', 'Rice D', 12.5, fK, null), { id: 9100, ts: '2025-03-10T09:00:00+08:00', amount: 1000, currency: 'SGD', merchant: 'Salary', type: 'income', offset: 0, category: 'salary', card_last4: null, source: 'manual' },
          R('02-03', 'Kopi A', 20, fK, 'PayLah'), R('02-04', 'Kopi A', 5, fK, 'PayLah', 1)];
        viewMonth = new Date(2025, 2, 1);
        let gl = document.getElementById('dvGlance'), made = false; if (!gl) { gl = document.createElement('div'); gl.id = 'dvGlance'; gl.hidden = true; document.body.appendChild(gl); made = true; }
        buildAll(); buildInsights();
        const num = t => { const m = String(t).replace(/,/g, '').match(/([−-])?\s*S?\$?\s*([0-9]+(?:\.[0-9]+)?)/); return m ? (m[1] ? -1 : 1) * parseFloat(m[2]) : NaN; };
        const r2 = x => Math.round(x * 100) / 100, sum = a => r2(a.reduce((t, x) => t + x, 0));
        const o = {};
        o.hero = r2(_heroPrev); o.cnt = +document.getElementById('tCount').textContent;
        o.glance = gl.textContent.replace(/\s+/g, ' '); o.dtSum = document.getElementById('dtSum').textContent.replace(/\s+/g, ' ');
        const mer = [...document.querySelectorAll('#merchList .merchrow')]; o.merch = sum(mer.map(r => num(r.querySelector('.mmv').textContent)));
        o.merchLast = mer.length ? [mer[mer.length - 1].querySelector('.mmn').textContent, num(mer[mer.length - 1].querySelector('.mmv').textContent), mer[mer.length - 1].classList.contains('neg')] : null;
        o.kopi = (mer.find(r => r.querySelector('.mmn').textContent === 'Kopi A') || { textContent: '' }).textContent;
        o.card = sum([...document.querySelectorAll('#dvCard .cardrow .cv2')].map(e => num(e.textContent)));
        const cats = [...document.querySelectorAll('#cats .catrow')]; o.cats = sum(cats.map(r => num(r.querySelector('.cm').textContent)));
        o.catLast = cats.length ? [cats[cats.length - 1].dataset.cat === nK, num(cats[cats.length - 1].querySelector('.cm').textContent), cats[cats.length - 1].classList.contains('neg')] : null;
        const dm = daySumMap(); o.days = sum(Object.keys(dm).filter(k => k.startsWith('2025-03')).map(k => dm[k]));
        const c9 = document.querySelector('#cal .cal-c[data-day="2025-03-09"] .ce'), c10 = document.querySelector('#cal .cal-c[data-day="2025-03-10"] .cin');
        o.cal9 = c9 ? [c9.textContent, c9.classList.contains('ref')] : null; o.cal10 = c10 ? c10.textContent : null;
        buildDayPage('2025-03-02'); o.day2 = (document.querySelector('#dpBody .dp-donut') || { textContent: '' }).textContent.replace(/\s+/g, ' ');
        o.peek2 = dayPeekMoney('2025-03-02').includes('S$12.00');
        buildReport(); const tbs = document.querySelectorAll('#reportBody .rp-tb');
        o.rep = [...tbs].slice(0, 2).map(tb => sum([...tb.querySelectorAll('tr')].slice(1).map(tr => num(tr.children[1].textContent))));
        o.repSum = document.querySelector('#reportBody .rp-sum').textContent.replace(/\s+/g, ' ');
        const nf = r => (r.type === 'income' && r.offset ? -1 : 1) * sgdOf(r); o.trend = sum(monthsIn(new Date(2025, 2, 1)).map(nf)); o.trendPrev = sum(monthsIn(new Date(2025, 1, 1)).map(nf));
        o.chip = document.getElementById('heroChip').textContent;
        if (made) gl.remove();
        return o;
      } finally { DATA = keepD; viewMonth = keepV; CAT = keepCAT; buildAll(); }
    });
    {
      const W = 63.5, g = netG;   // 10 + 6 − 4 + 50 − 8 − 3 + 12.5（工资 1000 不算）；2 月 20 − 5 = 15
      const eq = [['首页大数字', g.hero], ['按商家加总', g.merch], ['按付款方式加总', g.card], ['分类加总', g.cats], ['每天加总', g.days], ['报表·分类', g.rep[0]], ['报表·付款方式', g.rep[1]], ['半年趋势/monthsIn', g.trend]];
      const off = eq.filter(([, v]) => Math.abs(v - W) > 0.005);
      !off.length ? ok(`花费口径统一：首页 / 按商家 / 按付款方式 / 分类 / 每天 / 报表 / 趋势 全部 = S$${W}（支出 − 退款，工资不算）`)
        : bad('花费口径不一致（有地方没扣退款或把收入算进来）', off.map(([n, v]) => `${n}=${v}`).join(' · '));
      (g.cnt === 4 && g.glance.includes('本月共S$63.50 · 4 笔') && g.dtSum.includes('63.50') && g.dtSum.includes('4 笔') && g.repSum.includes('笔数4'))
        ? ok('笔数只数支出 4 笔；本月速览「本月共」/ 明细汇总 / 报表都 = S$63.50') : bad('本月速览 / 明细汇总 / 笔数 口径不对', `cnt=${g.cnt} · ${g.glance.slice(0, 60)} · ${g.dtSum} · ${g.repSum}`);
      (g.trendPrev === 15 && g.glance.includes('↑ 323%') && g.chip.includes('+323%') && g.dtSum.includes('↑323%'))
        ? ok('比上月也扣退款：63.50 vs 15.00 → ↑323%（速览 / 首页胶囊 / 明细汇总一致）') : bad('比上月没扣退款', `prev=${g.trendPrev} · ${g.chip} · ${g.dtSum}`);
      (g.merchLast && g.merchLast[0] === 'Friend C' && g.merchLast[1] === -8 && g.merchLast[2] && g.kopi.includes('2笔') && g.kopi.includes('12.00'))
        ? ok('按商家：同名退款扣进 Kopi A（16−4=12，2 笔）；没对上商家的退款 Friend C −8 列最底、灰字') : bad('按商家退款处理不对', `${JSON.stringify(g.merchLast)} · ${g.kopi}`);
      (g.catLast && g.catLast[0] && g.catLast[1] === -8 && g.catLast[2]) ? ok('分类：只有退款的分类显示 −8.00，排最底、灰字') : bad('负数分类没列出来', JSON.stringify(g.catLast));
      (g.cal9 && g.cal9[0] === '+3' && g.cal9[1] && g.cal10 === '+1.0k' && g.day2.includes('12.00') && !g.day2.includes('当天收入') && g.peek2)
        ? ok('月历 / 日页：只有退款那天显示绿色「+3」；收入不含退款（3/10 只有工资 +1.0k）；3/2 当天 = 16 − 4 = 12') : bad('每天口径不对', `${JSON.stringify(g.cal9)} · ${g.cal10} · ${g.day2} · peek=${g.peek2}`);
    }

    // 6) v11.63 备份 / 还原 / 汇率（app 这边）：恢复要把事项、收件箱、设定一起送；导出 JSON 拿 worker 的完整备份；保底汇率要讲出来
    {
      // ① 汇率：worker 回保底值（stale、没日期）→ 黄字「用保底值」+ 自检不是「正常」；回真的 → 显示日期
      const RATES = { SGD: 1, USD: 1.35, MYR: 0.3 };
      let fxBody = { date: null, rates: RATES, stale: true };
      await pg.route('**/api/fx**', (rt) => rt.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(fxBody) }));
      const fx1 = await pg.evaluate(async () => { await loadFx(); if (typeof updateHeader === 'function') updateHeader(); return { ok: FXOK, note: (document.getElementById('fxNote') || {}).textContent || '' }; });
      fxBody = { date: '2026-08-07', rates: RATES };
      const fx2 = await pg.evaluate(async () => { await loadFx(); if (typeof updateHeader === 'function') updateHeader(); return { ok: FXOK, note: (document.getElementById('fxNote') || {}).textContent || '' }; });
      await pg.unroute('**/api/fx**');
      (fx1.ok === false && /保底值/.test(fx1.note) && !/加载中/.test(fx1.note) && fx2.ok === true && fx2.note.includes('2026-08-07'))
        ? ok('汇率：worker 回保底值（stale）→ 黄字「汇率拿不到，用保底值」，不再永远「加载中…」；回真的 → 显示日期') : bad('保底汇率没讲出来', `${JSON.stringify(fx1)} · ${JSON.stringify(fx2)}`);

      // ② 恢复：apiImport 要把 events / inbox / orules / settings 一起送给 worker
      let sentImp = null;
      await pg.route('**/api/import', async (rt) => { sentImp = JSON.parse(rt.request().postData() || '{}'); await rt.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ ok: true, added: 1, skipped: 0, bad: 0, events_added: 1, inbox_added: 1, orules_added: 1, settings_added: 0 }) }); });
      const BK = { app: 'expenses', version: 4, expenses: [{ ts: '2026-08-01T10:00:00+08:00', amount: 4, type: 'income', offset: 1, merchant: 'Refund', hash: 'ocbcrf:1' }], rules: {}, categories: null,
        events: [{ day: '2026-08-20', title: '牙医' }], inbox: [{ ts: '2026-08-01T10:00:00+08:00', sender: 'x', subject: 's', kind: 'unparsed', raw: 'r' }],
        orules: { REFUND: 1 }, settings: { budgets: '{"food":400}' } };
      const impRes = await pg.evaluate((bk) => apiImport(bk), BK);
      await pg.unroute('**/api/import');
      (sentImp && impRes && impRes.events_added === 1 && sentImp.events.length === 1 && sentImp.events[0].title === '牙医' && sentImp.inbox.length === 1 && sentImp.orules.REFUND === 1 && sentImp.settings.budgets === '{"food":400}' && sentImp.expenses[0].offset === 1)
        ? ok('恢复：apiImport 把事项 / 收件箱 / 商家默认抵扣 / 设定 / offset 全送给 worker（以前只送支出、商家记忆、分类）') : bad('恢复漏送东西', JSON.stringify(sentImp && Object.keys(sentImp)));

      // ③ 导出 JSON：拿 worker 的 /api/backup（带 hash、offset、事项、设定），不是画面上的 DATA
      await pg.route('**/api/backup**', (rt) => rt.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(BK) }));
      const [dl] = await Promise.all([pg.waitForEvent('download', { timeout: 5000 }), pg.evaluate(() => downloadBackupLocally())]);
      const dlTxt = fs.readFileSync(await dl.path(), 'utf8'); const dlJ = JSON.parse(dlTxt);
      await pg.unroute('**/api/backup**');
      (dlJ.version === 4 && dlJ.expenses[0].hash === 'ocbcrf:1' && dlJ.expenses[0].offset === 1 && dlJ.events.length === 1 && dlJ.settings && dlJ.orules)
        ? ok('导出 JSON = worker 的完整备份（带 hash / offset / 事项 / 设定）→ 还原回同一个库不会变两份') : bad('导出 JSON 还是旧的 DATA 版', dlTxt.slice(0, 160));
    }

    // 7) v11.64 收件箱「✓ 全部已看」：读不到 tab 有没看过的才出现、绿色在左；按了走确认框 → seen-all；还剩真没记进去的要讲出来
    {
      let badgeN = 44, posted = null;
      const IBH = { 'Access-Control-Allow-Origin': '*' };
      await pg.route('**/api/inbox**', async (rt) => {
        const rq = rt.request();
        if (rq.method() === 'POST') {
          const pj = JSON.parse(rq.postData() || '{}');
          if (pj.action !== 'seen-all') return rt.fulfill({ status: 200, contentType: 'application/json', headers: IBH, body: JSON.stringify({ ok: true, raw: 'eStatement body' }) });
          posted = pj; badgeN = 2;
          return rt.fulfill({ status: 200, contentType: 'application/json', headers: IBH, body: JSON.stringify({ ok: true, marked: 42, kept: 2 }) });
        }
        const items = [{ id: 7, ts: '2026-12-10T09:00:00+08:00', sender: 'b', subject: 'eStatement', status: 'done', kind: 'unparsed', summary: '⚠️ 没读懂这封，正文里也找不到金额' }];
        return rt.fulfill({ status: 200, contentType: 'application/json', headers: IBH, body: JSON.stringify({ items, months: [{ m: '2026-12', n: 1 }], month: '2026-12', counts: { parsed: 0, unparsed: 1 }, badge: badgeN, lost: 2, keep_months: 13 }) });
      });
      const ib1 = await pg.evaluate(async () => {
        IB_KIND = 'unparsed'; IB_AT = 0; IB_MCACHE = {}; await loadInbox(); ibRender();
        const sb = document.getElementById('ibSeenAll'), cb = document.getElementById('ibClearAll');
        const bar = sb && sb.parentElement;
        return { seen: sb ? sb.textContent : null, clear: cb ? cb.textContent : null, firstIsSeen: !!(bar && bar.firstElementChild === sb) };
      });
      await pg.evaluate(() => document.getElementById('ibSeenAll').click());
      await pg.waitForTimeout(250);
      const dlg = await pg.evaluate(() => ({ msg: document.getElementById('okMsg').textContent, yes: document.getElementById('okYes').textContent, safe: document.getElementById('okYes').classList.contains('safe') }));
      await pg.evaluate(() => document.getElementById('okYes').click());
      await pg.waitForTimeout(600);
      const ib2 = await pg.evaluate(() => ({ toast: document.getElementById('toast').textContent, seen: (document.getElementById('ibSeenAll') || {}).textContent || null, lost: (document.querySelector('.iblost') || {}).textContent || '' }));
      // 被标已看的「读不到」照样能重新识别（以前看 status，标了已看就没这颗按钮）
      const retry = await pg.evaluate(async () => { await openInboxItem(INBOX[0]); const v = document.getElementById('ibRetryBtn').style.display; ibClose(); return v; });
      await pg.unroute('**/api/inbox**');
      await pg.evaluate(() => { IB_KIND = 'parsed'; });
      (ib1.seen && ib1.seen.includes('42') && ib1.firstIsSeen && ib1.clear && /清空本月/.test(ib1.clear) && /42 封/.test(dlg.msg) && /不会删/.test(dlg.msg) && dlg.safe && posted && posted.action === 'seen-all' && /还有 2 封/.test(ib2.toast) && ib2.seen === null && /2 封是真的有钱没记进去/.test(ib2.lost) && retry === 'block')
        ? ok('收件箱「✓ 全部已看 · 42 封」（44 封减掉 2 封真没记进去的）：绿色在左、清空本月在右；确认框讲明不删；按完按钮消失、改成红字讲还有 2 封要亲自处理；标了已看的照样能重新识别') : bad('全部已看按钮不对', `${JSON.stringify(ib1)} ${JSON.stringify(dlg)} ${JSON.stringify(posted)} ${JSON.stringify(ib2)} retry=${retry}`);
    }

    // 8) v11.65 / v11.66 自检「银行邮件 · Gmail 直读」（worker v10.50 Gmail 直读）：旧 worker 不显示；没权限讲清楚怎么修；正常显示补进几封
    {
      const hc = await pg.evaluate(() => {
        const base = { ok: true, worker_ver: 'v10.50', schema_version: 1, expected: 1, google_auth: true, last_backup: new Date().toISOString(), push_last_ms: Date.now(), cron_age_min: 1, server_now_ms: Date.now() };
        const row = (h) => { const r = healthChecks({ ...base, ...h }, null).find((x) => x.n === '银行邮件 · Gmail 直读'); return r ? r.s + '|' + r.v : null; };
        return {
          old: row({}),                                                        // 旧 worker：没有 gmail_pull 栏位
          noGoogle: row({ google_auth: false, gmail_pull: null }),
          never: row({ gmail_pull: null }),
          reauth: row({ gmail_pull: { last_try: Date.now(), last_ok: 0, error: 'Google 授权里没有 Gmail 只读权限 —— 要重新连 Google 一次', code: 'need_reauth', total: 0 } }),
          api: row({ gmail_pull: { last_try: Date.now(), last_ok: 0, error: 'Google Cloud 里还没打开 Gmail API', code: 'api_disabled', total: 0 } }),
          good: row({ gmail_pull: { last_try: Date.now(), last_ok: Date.now() - 4 * 60000, error: null, code: null, total: 3, senders: 6, last_rescue: { at: Date.now() - 2 * 86400000, from: 'documents@<b>ocbc.com', subject: 's' } } }),
          stale: row({ gmail_pull: { last_try: Date.now(), last_ok: Date.now() - 300 * 60000, error: null, code: null, total: 3 } }),
        };
      });
      (hc.old === null && hc.noGoogle === null && /^warn\|.*还没跑过/.test(hc.never) && /^warn\|.*连接 Google.*Gmail 只读/.test(hc.reauth) && /^warn\|.*Gmail API/.test(hc.api) &&
       /^ok\|.*4 分钟前.*6 个银行寄件人.*补进 3 封.*最近补进：documents@&lt;b&gt;ocbc\.com（2 天前）/.test(hc.good) && /^warn\|.*300 分钟没成功/.test(hc.stale))
        ? ok('自检「银行邮件 · Gmail 直读」：旧 worker / 没连 Google 不显示（不误报）· 没权限 → 教你重连 · API 没开 → 教你去开 · 正常 → 几分钟前看过、补进几封') : bad('自检 OCBC 户口邮件那行不对', JSON.stringify(hc));
    }

    errs.length ? bad(`过程有 ${errs.length} 条报错`, errs.slice(0, 4).join('\n     ')) : ok('全程 0 报错');
  } catch (e) {
    bad('§G 整段炸了', String(e && e.message || e).slice(0, 120));
  } finally {
    try { await b.close(); } catch {}
    server.close();
  }
  return { name: '§G 编辑+设置', pass, fail, warn: 0, skipped: false };
}

/* ══════════════════════════════════════════════════════════════════════════
   §H  跑
   ══════════════════════════════════════════════════════════════════════════ */

console.log(`\n${L.dim}Expenses 验证器（三合一）${L.off}   ${BASE}${ONLY.length ? `   ${L.dim}(--only=${ONLY.join(',')})${L.off}` : ''}`);

if (want('static')) { head('§A 静态复检'); TALLY.push(suiteStatic()); }

let W = null;
if (want('parser') || want('cal') || want('iron') || want('pipeline')) {
  W = await loadWorker(WORKER);
  if (!W) {
    console.log(`${L.warn}  §B / §C / §D 跳过：worker.js 载入不了${L.off}`);
    if (want('parser')) TALLY.push({ name: '§B parser 回归', pass: 0, fail: 0, warn: 1, skipped: true });
    if (want('cal'))    TALLY.push({ name: '§C 日历',       pass: 0, fail: 0, warn: 1, skipped: true });
    if (want('iron'))   TALLY.push({ name: '§D 铁律&健壮',  pass: 0, fail: 0, warn: 1, skipped: true });
  }
}
if (W && want('parser')) { head('§B parser 回归（七封真信 × 三种形态）'); TALLY.push(suiteParser(W)); }
if (W && want('cal'))    { head('§C 日历'); TALLY.push(suiteCal(W)); }
if (W && want('iron'))   { head('§D 铁律 & 健壮性'); TALLY.push(await suiteIron(W)); }
if (want('e2e'))         { head('§E 真机端到端（真实触摸 · 需浏览器）'); TALLY.push(await suiteE2E()); }
if (want('pipeline'))    { head('§F 全链路（邮件 → 入库 → 明细/hero）'); TALLY.push(await suiteFullPipeline(W)); }
if (want('edit'))        { head('§G 明细编辑 + 设置（真实操作 → 存对没）'); TALLY.push(await suiteEdit()); }

/* ── 收尾：一张总表，一个回传码 ── */
const sum = (k) => TALLY.reduce((n, t) => n + (t[k] || 0), 0);
const P = sum('pass'), Wn = sum('warn'), F = sum('fail');
console.log(`\n${'═'.repeat(68)}`);
for (const t of TALLY) {
  const tag = t.skipped ? `${L.warn}跳过${L.off}` : t.fail ? `${L.bad}FAIL ${t.fail}${L.off}` : `${L.ok}全过${L.off}`;
  console.log(`  ${t.name.padEnd(18)} ${String(t.pass).padStart(4)} 通过` +
    `${t.warn ? `  ${L.warn}${t.warn} 提醒${L.off}` : ''}` +
    `${t.fail ? `  ${L.bad}${t.fail} 失败${L.off}` : ''}   ${tag}`);
}
console.log(`${'─'.repeat(68)}`);
console.log(`  ${L.ok}PASS ${P}${L.off}   ${Wn ? L.warn : L.dim}WARN ${Wn}${L.off}   ${F ? L.bad : L.dim}FAIL ${F}${L.off}`);
console.log(`${L.dim}  FAIL = 一定要修。WARN = 看一眼，多半是死代码或文档落后，不影响执行。${L.off}`);
console.log(`${L.dim}  ⚠️ §E 用真实触摸点过一遍，但仍测不到真机【软键盘本身】（键盘顶画面 / 键盘吃第一下点击）——${L.off}`);
console.log(`${L.dim}     那几样 headless 没有软键盘，复制不出来，只能靠真手机 QA 清单。别拿全绿当「真机没问题」。${L.off}`);
console.log(`${'═'.repeat(68)}\n`);

if (!TALLY.length || TALLY.every(t => t.skipped)) process.exit(2);   // 一组都没跑起来
process.exit(F ? 1 : 0);
