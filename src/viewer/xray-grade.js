// 力学透视 X-Ray 分级：validate 的 code → 0..3 级的唯一映射与归集实现。
//
// 从 `src/viewer/main.js` 抽出（原先夹在 6262 行的查看器入口里）。抽出的前提是这段代码
// 本来就**自包含**——不引用 canvas / renderer / modelScene 等任何模块级单例，
// 只对 validate 报告的 errors/warnings 做纯函数归集，因此可以零风险外移。
//
// 分级语义：
//   Level 3 洋红 —— 真穿模/悬空/机构互撞/过约束/凸点被埋：模型在这个位置装不出来；
//   Level 2 亮红 —— seam-disconnected：面贴面但局部没有跨缝件扣住，实物上那块会塌；
//   Level 1 琥珀 —— 竖直通缝 / 单凸点悬臂：能装上，但抗弯抗剪很弱；
//   Level 0 灰蓝 —— collision-incomplete：只是保守包围盒近似，不是真缺陷，仅提示。
// 未列出的 code（门接口、子组件、步骤顺序等）不进入 X-Ray，避免把「装配步骤提示」涂成结构缺陷。
//
// test/viewer-xray.test.mjs 直接 import 本模块验证分级结果——分级实现只有这一份，测试不复制。

export const XRAY_LEVEL_COLOR = { 3: 0xff0055, 2: 0xff2d20, 1: 0xff9500, 0: 0x7a8aa0 };

export const XRAY_CODE_LEVEL = new Map([
  ['overlap', 3], ['floating', 3], ['mech-collision', 3], ['hinge-overconstrained', 3], ['stud-intrusion', 3],
  ['seam-disconnected', 2],
  ['vertical-through-seam', 1], ['cantilever-single-stud', 1],
  ['collision-incomplete', 0],
]);

export function xrayLevelOf(code) { return XRAY_CODE_LEVEL.has(code) ? XRAY_CODE_LEVEL.get(code) : null; }

// 详情卡里的中文短名（与 validate 的中文 msg 并列展示，便于一眼分辨问题类型）
export const XRAY_CODE_ZH = {
  overlap: '穿模', floating: '悬空', 'mech-collision': '机构互撞', 'hinge-overconstrained': '铰链过约束', 'stud-intrusion': '凸点被埋',
  'seam-disconnected': '接缝断连', 'vertical-through-seam': '竖直通缝', 'cantilever-single-stud': '单点悬臂',
  'collision-incomplete': '碰撞近似（未验收）',
};

/**
 * 把 validate 报告归集成分级结果。
 * @returns {{byPart: Map<string, {level:number, codes:Set<string>, messages:object[]}>, entries: object[],
 *            counts: {0:number,1:number,2:number,3:number}, total: number, maxLevel: number}}
 */
export function xrayGradeReport(report) {
  const byPart = new Map(), entries = [], counts = { 0: 0, 1: 0, 2: 0, 3: 0 };
  let total = 0, maxLevel = -1;
  if (!report) return { byPart, entries, counts, total, maxLevel };
  for (const [severity, list] of [['error', report.errors], ['warning', report.warnings]]) {
    for (const f of Array.isArray(list) ? list : []) {
      const level = xrayLevelOf(f && f.code);
      if (level == null) continue;
      const entry = { code: f.code, level, severity, msg: f.msg || '', parts: Array.isArray(f.parts) ? f.parts.slice() : [] };
      entries.push(entry); counts[level]++; total++;
      if (level > maxLevel) maxLevel = level;
      for (const id of entry.parts) {
        const cur = byPart.get(id);
        if (!cur) byPart.set(id, { level, codes: new Set([entry.code]), messages: [entry] });
        else { cur.codes.add(entry.code); cur.messages.push(entry); if (level > cur.level) cur.level = level; }
      }
    }
  }
  return { byPart, entries, counts, total, maxLevel };
}
