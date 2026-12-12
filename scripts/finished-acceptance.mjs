/**
 * 成品下载与独立模拟屏读回验收（800×640 Chromium，新会话冷开）。
 *
 * 题面三份成品：
 *   F1 A 版·东厅(0)·正装        -> panel-A-0-upright.ep
 *   F2 B 版·弧廊(1)·倒装        -> panel-B-1-inverted.ep（文件像素须整体旋转 180°）
 *   F3 B 版·弧廊(1)·正装        -> panel-B-1-upright.ep
 *
 * 每份都真实点击「下载展牌成品」触发浏览器下载并落盘，再用页面的独立模拟屏
 * 文件输入读回；Node 侧另按随题 .raw 与 .ep 格式说明独立解析下载文件，逐份判定：
 *   1. 身份：五字节头 45 50 + 编码 + 版次(0=A/1=B) + 展牌(0/1/2) 与选中项一致；
 *   2. 原生画面：解码出的 192×96 色槽与权威 .raw 切片逐像素一致；
 *   3. 方向：正装文件为原生方向，倒装文件读回后实测为整体 180° 旋转；
 *   4. 文件上限：字节数 <= 6144（6 KiB）。
 * 同时记录点击到下载事件的等待毫秒（以及页面 #download-meta 自记等待）与成品字节。
 *
 * 附加：用 Node 合成编码 0/1/2 的 .ep（含倒装），经同一文件输入读回，
 * 验证模拟屏读回对三种编码都可用。
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:4173 node scripts/finished-acceptance.mjs
 *   不带 BASE_URL 时脚本自起 vite preview。
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const W = 192;
const H = 96;
const AREA = W * H;
const EP_HEADER = 5;
const EP_MAX_BYTES = 6 * 1024;
const PORT = process.env.ACCEPT_PORT || '4173';
const BASE_URL = process.env.BASE_URL || `http://127.0.0.1:${PORT}/`;
const SHOT_DIR = join(ROOT, 'scripts', 'shots');
const DOWNLOAD_DIR = join(ROOT, 'scripts', 'finished-downloads');
const REPORT_PATH = join(ROOT, 'scripts', 'finished-acceptance-report.json');

const PALETTE = [
  [247, 244, 231, 255],
  [23, 29, 26, 255],
  [164, 36, 46, 255],
];

const failures = [];
const checks = [];
function assert(cond, message, details) {
  checks.push({ ok: Boolean(cond), message, details: details ?? null });
  if (!cond) failures.push(`${message}${details ? ` :: ${JSON.stringify(details)}` : ''}`);
}

const rawCache = new Map();
function rawSlice(file, position) {
  if (!rawCache.has(file)) {
    rawCache.set(file, readFileSync(join(ROOT, 'public', 'panels', `${file}.raw`)));
  }
  const buf = rawCache.get(file);
  return Uint8Array.from(buf.subarray(position * AREA, (position + 1) * AREA));
}
function rot180(slots) {
  const out = new Uint8Array(AREA);
  for (let i = 0; i < AREA; i += 1) out[i] = slots[AREA - 1 - i];
  return out;
}
function slotsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}
function rgbaOf(slots) {
  const out = Buffer.alloc(AREA * 4);
  for (let i = 0; i < AREA; i += 1) {
    const [r, g, b, a] = PALETTE[slots[i]] ?? PALETTE[0];
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return out;
}

/** 独立参考解码器：按题面格式说明解析 .ep，返回头部身份与最终显示方向色槽。 */
function decodeEp(bytes) {
  if (bytes[0] !== 0x45 || bytes[1] !== 0x50) throw new Error('缺少 45 50 头');
  const encoding = bytes[2];
  const edition = bytes[3] === 0 ? 'A' : bytes[3] === 1 ? 'B' : null;
  const position = bytes[4];
  const payload = bytes.subarray(EP_HEADER);
  let display;
  if (encoding === 0) {
    if (bytes.length !== AREA + EP_HEADER) throw new Error('编码 0 长度不符');
    display = payload.slice();
  } else if (encoding === 1) {
    if (bytes.length !== Math.ceil(AREA / 4) + EP_HEADER) throw new Error('编码 1 长度不符');
    display = new Uint8Array(AREA);
    for (let i = 0; i < AREA; i += 1) {
      display[i] = (payload[Math.floor(i / 4)] >> (2 * (i % 4))) & 0b11;
    }
  } else if (encoding === 2) {
    if (payload.length % 2 !== 0) throw new Error('编码 2 长度不符');
    display = new Uint8Array(AREA);
    let offset = 0;
    for (let i = 0; i < payload.length; i += 2) {
      const length = payload[i];
      const color = payload[i + 1];
      if (!length || color > 2 || offset + length > AREA) throw new Error('编码 2 段非法');
      display.fill(color, offset, offset + length);
      offset += length;
    }
    if (offset !== AREA) throw new Error('编码 2 未铺满');
  } else {
    throw new Error(`未知编码 ${encoding}`);
  }
  return { encoding, edition, position, display: Uint8Array.from(display) };
}

/** Node 侧合成 .ep（附加编码兼容性用）。 */
function encodeEp(native, editionByte, position, inverted, encoding) {
  const slots = inverted ? rot180(native) : native;
  let payload;
  if (encoding === 0) {
    payload = slots.slice();
  } else if (encoding === 1) {
    payload = new Uint8Array(Math.ceil(AREA / 4));
    for (let i = 0; i < AREA; i += 1) payload[Math.floor(i / 4)] |= slots[i] << (2 * (i % 4));
  } else {
    const parts = [];
    let start = 0;
    while (start < AREA) {
      const color = slots[start];
      let end = start + 1;
      while (end < AREA && slots[end] === color && end - start < 255) end += 1;
      parts.push(end - start, color);
      start = end;
    }
    payload = Uint8Array.from(parts);
  }
  const file = new Uint8Array(EP_HEADER + payload.length);
  file.set([0x45, 0x50, encoding, editionByte, position], 0);
  file.set(payload, EP_HEADER);
  return file;
}

async function waitForServer() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(BASE_URL, { signal: AbortSignal.timeout(1500) });
      if (res.ok || res.status === 404) return;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error(`预览服务未在 ${BASE_URL} 就绪`);
}

async function compareFinishedCanvas(page, expectedBuffer) {
  const b64 = expectedBuffer.toString('base64');
  return page.evaluate(async (b64) => {
    const bin = atob(b64);
    const expected = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) expected[i] = bin.charCodeAt(i);
    const canvas = document.getElementById('finished-view');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const got = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let mismatchedBytes = 0;
    for (let i = 0; i < expected.length; i += 1) if (got[i] !== expected[i]) mismatchedBytes += 1;
    return { ok: mismatchedBytes === 0 && got.length === expected.length, mismatchedBytes };
  }, b64);
}

const CASES = [
  { id: 'F1', title: 'A版东厅·正装', edition: 'A', panel: '0', inverted: false, file: 'A', pos: 0 },
  { id: 'F2', title: 'B版弧廊·倒装', edition: 'B', panel: '1', inverted: true, file: 'B', pos: 1 },
  { id: 'F3', title: 'B版弧廊·正装', edition: 'B', panel: '1', inverted: false, file: 'B', pos: 1 },
];

async function main() {
  mkdirSync(SHOT_DIR, { recursive: true });
  rmSync(DOWNLOAD_DIR, { recursive: true, force: true });
  mkdirSync(DOWNLOAD_DIR, { recursive: true });

  let server = null;
  if (!process.env.BASE_URL) {
    const viteBin = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    server = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', PORT], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    server.stdout.on('data', () => {});
    server.stderr.on('data', () => {});
    await waitForServer();
    await new Promise((r) => setTimeout(r, 400));
    console.log(`[finished] preview server up at ${BASE_URL}`);
  } else {
    await waitForServer();
    console.log(`[finished] using external BASE_URL=${BASE_URL}`);
  }

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  // 冷开新会话：无 localStorage / 无缓存身份的全新上下文。
  const context = await browser.newContext({
    viewport: { width: 800, height: 640 },
    deviceScaleFactor: 1,
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const reports = [];

  try {
    await page.goto(BASE_URL, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(window.__proofReadback), { timeout: 10_000 });

    for (const c of CASES) {
      console.log(`\n=== ${c.id} ${c.title} ===`);
      const expectedName = `panel-${c.edition}-${c.panel}-${c.inverted ? 'inverted' : 'upright'}.ep`;

      // 1) 选中版次 / 展位 / 装向，等待目标校样就绪
      await page.selectOption('#edition', c.edition);
      await page.selectOption('#panel', c.panel);
      await page.locator('#invert').setChecked(c.inverted);
      await page.waitForFunction(
        (key) => document.querySelector('main')?.getAttribute('data-ready')?.startsWith(key),
        `${c.edition}-${c.panel}/`,
        { timeout: 8000 },
      );

      // 2) 真实点击下载，捕获浏览器下载事件并落盘
      const clickAt = performance.now();
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 8000 }),
        page.click('#download-finished'),
      ]);
      const eventWaitMs = Math.round((performance.now() - clickAt) * 1000) / 1000;
      const suggested = download.suggestedFilename();
      const savePath = join(DOWNLOAD_DIR, expectedName);
      await download.saveAs(savePath);

      // 3) 页面自记的点击到下载等待与成品字节
      const meta = await page.locator('#download-meta').evaluate((el) => ({
        file: el.getAttribute('data-file'),
        bytes: Number(el.getAttribute('data-bytes')),
        waitMs: Number(el.getAttribute('data-wait-ms')),
        edition: el.getAttribute('data-edition'),
        position: el.getAttribute('data-position'),
        inverted: el.getAttribute('data-inverted'),
      }));

      // 4) Node 独立解析真实落盘文件
      const disk = Uint8Array.from(readFileSync(savePath));
      const decoded = decodeEp(disk);
      const native = rawSlice(c.file, c.pos);
      const expectedDisplay = c.inverted ? rot180(native) : native;
      const nativeMatch = slotsEqual(decoded.display, expectedDisplay);
      const orientationRotated = c.inverted
        ? slotsEqual(decoded.display, rot180(native)) && !slotsEqual(decoded.display, native)
        : slotsEqual(decoded.display, native);
      const identityMatch =
        suggested === expectedName &&
        meta.file === expectedName &&
        decoded.edition === c.edition &&
        decoded.position === c.pos &&
        meta.edition === c.edition &&
        Number(meta.position) === c.pos &&
        Number(meta.inverted) === (c.inverted ? 1 : 0);
      const withinBudget = disk.length <= EP_MAX_BYTES;

      // 5) 经页面的独立模拟屏输入读回同一份文件
      await page.locator('#finished-file').setInputFiles(savePath);
      await page.waitForFunction(
        (name) => document.querySelector('#finished-verdict')?.getAttribute('data-file') === name,
        expectedName,
        { timeout: 8000 },
      );
      const verdict = await page.locator('#finished-verdict').evaluate((el) => ({
        report: el.textContent.trim(),
        bytes: Number(el.getAttribute('data-bytes')),
        headEdition: el.getAttribute('data-head-edition'),
        headPosition: el.getAttribute('data-head-position'),
        encoding: Number(el.getAttribute('data-encoding')),
        identityMatch: el.getAttribute('data-identity-match') === 'true',
        nativeMatch: el.getAttribute('data-native-match') === 'true',
        orientationMatch: el.getAttribute('data-orientation-match') === 'true',
        withinBudget: el.getAttribute('data-within-budget') === 'true',
        pass: el.getAttribute('data-pass') === 'true',
      }));
      const canvasCmp = await compareFinishedCanvas(page, rgbaOf(expectedDisplay));

      assert(suggested === expectedName, `${c.id} 下载文件名为 ${expectedName}`, { suggested });
      assert(meta.bytes === disk.length, `${c.id} 页面记录字节与落盘字节一致`, { meta: meta.bytes, disk: disk.length });
      assert(meta.waitMs >= 0 && Number.isFinite(meta.waitMs), `${c.id} 点击到下载等待已记录`, meta);
      assert(identityMatch, `${c.id} 头部身份与选中版次/位置一致`, { decoded, meta });
      assert(nativeMatch, `${c.id} 解码色槽与权威 .raw 逐像素一致（原生画面）`, { length: decoded.display.length });
      assert(orientationRotated, `${c.id} 方向判定：${c.inverted ? '倒装实测旋转 180°' : '正装为原生方向'}`);
      assert(withinBudget, `${c.id} ${disk.length} 字节不超过 6 KiB（${EP_MAX_BYTES}）`, { bytes: disk.length });
      assert(verdict.pass, `${c.id} 页面读回四项判定全部通过`, verdict);
      assert(verdict.headEdition === c.edition && Number(verdict.headPosition) === c.pos, `${c.id} 页面读回身份一致`, verdict);
      assert(canvasCmp.ok, `${c.id} #finished-view 实际画布 RGBA 与期望逐字节一致`, canvasCmp);

      await page.screenshot({ path: join(SHOT_DIR, `${c.id}.png`) });
      reports.push({
        id: c.id,
        title: c.title,
        selected: { edition: c.edition, panel: Number(c.panel), inverted: c.inverted },
        download: {
          fileName: expectedName,
          savedPath: join('scripts', 'finished-downloads', expectedName),
          bytes: disk.length,
          eventWaitMs,
          appRecordedWaitMs: meta.waitMs,
        },
        header: { magic: [disk[0], disk[1]], encoding: decoded.encoding, edition: decoded.edition, position: decoded.position },
        verdicts: { identityMatch, nativeMatch, orientationRotated, withinBudget, appVerdict: verdict, canvasRgbaMatch: canvasCmp.ok },
      });
      console.log(
        `  ${expectedName} | ${disk.length} B (<= ${EP_MAX_BYTES}) | 点击→下载 ${eventWaitMs} ms（页面自记 ${meta.waitMs} ms）` +
          ` | 身份${identityMatch ? '✓' : '✗'} 原生${nativeMatch ? '✓' : '✗'} 方向${orientationRotated ? '✓' : '✗'} 上限${withinBudget ? '✓' : '✗'} 画布${canvasCmp.ok ? '✓' : '✗'}`,
      );
    }

    // —— 附加：三种编码（含倒装）经同一模拟屏输入读回，全部应合格 ——
    console.log('\n=== 附加：编码 0/1/2 读回兼容性 ===');
    const synthNative = rawSlice('B', 1);
    // 编码 0 单字节色号天然 18437 B > 6 KiB：验证可解码（画面/方向仍判定）但上限门禁拦截。
    const synthCases = [
      { name: 'synth-B1-upright-enc0.ep', encoding: 0, inverted: false, expectPass: false },
      { name: 'synth-B1-upright-enc1.ep', encoding: 1, inverted: false, expectPass: true },
      { name: 'synth-B1-upright-enc2.ep', encoding: 2, inverted: false, expectPass: true },
      { name: 'synth-B1-inverted-enc2.ep', encoding: 2, inverted: true, expectPass: true },
    ];
    const synthReports = [];
    for (const s of synthCases) {
      const bytes = encodeEp(synthNative, 1, 1, s.inverted, s.encoding);
      const path = join(DOWNLOAD_DIR, s.name);
      writeFileSync(path, bytes);
      await page.locator('#finished-file').setInputFiles(path);
      await page.waitForFunction(
        (name) => document.querySelector('#finished-verdict')?.getAttribute('data-file') === name,
        s.name,
        { timeout: 8000 },
      );
      const attrs = await page.locator('#finished-verdict').evaluate((el) => ({
        pass: el.getAttribute('data-pass'),
        orientation: el.getAttribute('data-orientation-match'),
        native: el.getAttribute('data-native-match'),
        withinBudget: el.getAttribute('data-within-budget'),
        report: el.textContent.trim(),
      }));
      assert(attrs.pass === String(s.expectPass), `附加 ${s.name} 总判定 pass=${s.expectPass}`, attrs);
      assert(attrs.orientation === 'true' && attrs.native === 'true', `附加 ${s.name} 编码 ${s.encoding} 解码画面与方向正确`, attrs);
      if (!s.expectPass) {
        assert(attrs.withinBudget === 'false', `附加 ${s.name} ${bytes.length} B 触发 6 KiB 上限门禁`, attrs);
      }
      synthReports.push({ name: s.name, encoding: s.encoding, inverted: s.inverted, bytes: bytes.length, ...attrs });
      console.log(`  ${s.name}: ${bytes.length} B, pass=${attrs.pass}, report=${attrs.report}`);
    }

    const report = {
      generatedAt: new Date().toISOString(),
      viewport: { width: 800, height: 640 },
      epMaxBytes: EP_MAX_BYTES,
      assertionCount: checks.length,
      failureCount: failures.length,
      allPassed: failures.length === 0,
      failures,
      files: reports,
      syntheticEncodingChecks: synthReports,
    };
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');

    console.log(`\n[finished] 断言 ${checks.length} 项，失败 ${failures.length} 项`);
    if (failures.length) {
      console.error('[finished] FAILURES:\n - ' + failures.join('\n - '));
      process.exitCode = 1;
    } else {
      console.log('[finished] ALL FINISHED-PANEL DOWNLOAD + READBACK CHECKS PASSED');
    }
  } finally {
    await browser.close();
    if (server) {
      server.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      try {
        process.kill(server.pid, 'SIGKILL');
      } catch {
        /* already exited */
      }
    }
  }
}

main().catch((err) => {
  console.error('[finished] 运行异常：', err);
  process.exit(2);
});
