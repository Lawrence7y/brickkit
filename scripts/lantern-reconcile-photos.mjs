// 为 6 张实拍照片生成「主体框 + 真实机位」的对账清单。
//
// 两个必须做的事（否则 diff 分数没有意义）：
//  ① 主体框：这批照片是手机随手拍的桌面，背景有键盘/桌布/M 记餐垫，extractPhotoMask 的 flood-fill
//     会吞掉整幅（proposeSubject 在 a045/a135 上也失效），必须显式给 subject；
//     这里用「粉/紫/蓝/绿/红 饱和色类」的最大连通域 + 8% 外扩估框，再人工核对。
//  ② 机位：这 6 张里只有 a045 是立姿；其余是同一件模型**躺倒**拍的。躺倒 = 模型绕水平轴转了 90°，
//     对内置正向模型而言等价于「视轴不变 + 画面内滚转 90°（roll）」或端面视角（el ±90）。
//     原始清单里的 azimuth/elevation 是按相机站位随手写的，不能直接喂 diff。
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const ROOT = 'D:/Project/brickkit';
const DIR = path.join(ROOT, 'work/lantern-bench/photos');
const SRC = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/lantern.photos.json'), 'utf8'));
const OUT = path.join(ROOT, 'out/lantern-recon/lantern.photos.reconciled.json');

// 真实机位（人工判读 + 与 examples/lantern.photos.gt.json 的 GT 注释交叉核对）
const POSE = {
  lantern_a045:        { azimuth: 45,  elevation: 8,   roll: 0,  pose: 'standing', note: '立姿 3/4 略俯：唯一可直接与立姿模型比较的整机机位' },
  lantern_a090_e00:    { azimuth: 90,  elevation: 0,   roll: 90, pose: 'lying',    note: '躺倒正侧平视：等价立姿 el=0，画面内滚转 90°' },
  lantern_a090_e05:    { azimuth: 90,  elevation: 5,   roll: 90, pose: 'lying',    note: '躺倒侧视（略俯）：等价立姿 el=5 + roll 90' },
  lantern_a135_e10:    { azimuth: 135, elevation: 10,  roll: 90, pose: 'lying',    note: '躺倒 3/4：等价立姿 el=10 + roll 90' },
  lantern_base_detail: { azimuth: 0,   elevation: -88, roll: 0,  pose: 'lying',    note: '躺倒时正对底座端面：等价立姿仰视 el=-88' },
  lantern_top_detail:  { azimuth: 0,   elevation: 88,  roll: 0,  pose: 'lying',    note: '躺倒时正对棚顶端面：等价立姿俯视 el=88' },
};

// 色类：0 背景 / 1 粉紫 / 2 红 / 3 蓝紫 / 4 绿
function classify(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0;
  if (mx > 140 && g > 105 && b < 135 && r - b > 45 && g > b + 15) return 0;   // 黄色 M 记餐垫
  if (mx < 45) return 0;                                                       // 暗背景
  if (sat < 0.16) return 0;                                                    // 灰白桌面
  if (b > r + 18 && b > 85) return 3;                                          // 深蓝 / 淡紫
  if (g > r + 6 && g > b + 6) return 4;                                        // 绿
  if (r > g + 55 && b < g + 35) return 2;                                      // 红
  if (r > b - 8 && b > g + 4) return 1;                                        // 粉 / 品红
  return 0;
}

// 8 邻域最大连通域（按面积），返回 bbox
function largestComponent(mask, w, h) {
  const seen = new Uint8Array(w * h);
  let best = null;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || seen[i]) continue;
    const stack = [i]; seen[i] = 1;
    let n = 0, minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
    while (stack.length) {
      const p = stack.pop(), x = p % w, y = (p / w) | 0;
      n++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (!mask[q] || seen[q]) continue;
        seen[q] = 1; stack.push(q);
      }
    }
    if (!best || n > best.n) best = { n, minX, maxX, minY, maxY };
  }
  return best;
}

const photos = [];
for (const p of SRC.photos) {
  const buf = fs.readFileSync(path.join(DIR, p.file));
  const { data, info } = await sharp(buf).resize({ width: 512 }).raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, ch = info.channels;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    mask[i] = classify(data[i * ch], data[i * ch + 1], data[i * ch + 2]) ? 1 : 0;
  }
  const c = largestComponent(mask, w, h);
  const PAD = 0.06;
  const x0 = Math.max(0, c.minX / w - PAD), y0 = Math.max(0, c.minY / h - PAD);
  const x1 = Math.min(1, (c.maxX + 1) / w + PAD), y1 = Math.min(1, (c.maxY + 1) / h + PAD);
  const subject = [x0, y0, x1 - x0, y1 - y0].map((v) => Math.round(v * 1000) / 1000);
  const pose = POSE[p.id];
  photos.push({
    id: p.id, file: p.file, kind: p.kind === 'detail' ? 'detail' : 'exterior',
    azimuth: pose.azimuth, elevation: pose.elevation, roll: pose.roll,
    subject,
    poseClass: pose.pose,
    note: `${p.note}｜机位校正：${pose.note}`,
  });
  console.log(p.id.padEnd(20), 'subject', JSON.stringify(subject), 'px', `${c.n}/${w * h}`);
}

const manifest = {
  format: 'brickbuild-photos',
  version: '0.3',
  note: '由 examples/lantern.photos.json 派生的对账清单：补主体框（背景有键盘/餐垫，flood-fill 会吞掉整幅）+ 校正真实机位'
    + '（6 张里 1 张立姿、5 张躺姿；躺姿等价于立姿模型 + 画面内 roll 90 或端面 el ±90）。原始清单与原始分数一并保留在报告里。',
  capture: {
    device: SRC.capture.device,
    reference: SRC.capture.reference,
    frontMarker: SRC.capture.frontMarker,
    lighting: SRC.capture.lighting,
    poseUncertainty: '机位为人工判读（无三脚架/标定板），azimuth 误差约 ±15°；躺姿组的 azimuth 仅表示相对朝向，模型具 C4 对称所以 ±90° 等价。',
    derivedFrom: 'examples/lantern.photos.json',
  },
  photos,
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(manifest, null, 1) + '\n');
console.log('wrote', OUT);
