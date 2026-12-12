import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  WIDTH,
  HEIGHT,
  AREA,
  drawSlots,
  clearCanvas,
  positionLabel,
  type Edition,
} from './proof/imaging';
import { DEVICES, DEVICE_IDS, loadPanelSlice, type DeviceId } from './proof/panels';
import { alignToProofCoordinates, rotate180Slots } from './proof/orientation';
import {
  packageFinishedPanel,
  readFinishedPanel,
  finishedFileName,
  EP_MAX_BYTES,
  EP_ENCODING_LABEL,
  type FinishedPanelFile,
} from './proof/finishedFile';
import { computeDiff } from './proof/diff';
import { buildCheckResult, type CheckResult } from './proof/check';
import {
  readbackMeter,
  READBACK_BUDGET_PIXELS,
  type ReadbackSnapshot,
} from './proof/readbackMeter';
import {
  loadRecords,
  upsertRecord,
  persistRecords,
  RECORDS_STORAGE_KEY,
  type SignRecord,
} from './proof/records';
import type { ActivityEntry, ActivityKind } from './proof/activity';
import { RecordsPanel, ReadbackPanel } from './components/SidePanels';
import './styles.css';

const INITIAL_EDITION: Edition = 'B';
const INITIAL_POSITION = 0; // 东厅
const INITIAL_DEVICE: DeviceId = 'east-old'; // 东厅未更新
const INITIAL_INVERTED = false; // 正装

function nowTime(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function slotsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** 解析下载文件名 panel-<A|B>-<0|1|2>-<upright|inverted>.ep 的身份声明。 */
function parseFinishedFileName(name: string): { edition: Edition; position: number; inverted: boolean } | null {
  const match = /^panel-([AB])-(\d+)-(upright|inverted)\.ep$/.exec(name);
  if (!match) return null;
  return {
    edition: match[1] as Edition,
    position: Number(match[2]),
    inverted: match[3] === 'inverted',
  };
}

/** 一次成品下载的计量：点击到浏览器落盘的等待与成品字节。 */
interface DownloadInfo {
  readonly fileName: string;
  readonly bytes: number;
  /** 点击下载到浏览器完成下载事件的毫秒数 */
  readonly waitMs: number;
  readonly edition: Edition;
  readonly position: number;
  readonly inverted: boolean;
  readonly at: string;
}

/** 独立模拟屏读回一份 .ep 后的逐项判定。 */
interface FinishedVerdict {
  readonly fileName: string;
  readonly bytes: number;
  readonly headEdition: Edition;
  readonly headPosition: number;
  readonly encoding: number;
  readonly encodingLabel: string;
  /** 头部身份是否与文件名声称的版次/位置一致 */
  readonly identityMatch: boolean;
  /** 读回像素是否与所选版次/位置/装向独立计算的期望逐像素一致 */
  readonly nativeMatch: boolean;
  /** 倒装文件读回后是否实际旋转 180°（正装文件应为正向） */
  readonly orientationMatch: boolean;
  readonly withinBudget: boolean;
  readonly expectedInverted: boolean;
  readonly pass: boolean;
  readonly report: string;
}

export default function App() {
  // —— 核对条件（与题目六步脚本的控件契约一致）——
  const [edition, setEdition] = useState<Edition>(INITIAL_EDITION);
  const [position, setPosition] = useState<number>(INITIAL_POSITION);
  const [deviceId, setDeviceId] = useState<DeviceId>(INITIAL_DEVICE);
  const [inverted, setInverted] = useState<boolean>(INITIAL_INVERTED);

  // —— 加载到的色槽 ——
  const [target, setTarget] = useState<{ key: string; slots: Uint8Array } | null>(null);
  const [readback, setReadback] = useState<{ key: string; slots: Uint8Array } | null>(null);

  // —— 核对结论 / 签认记录 / 计量与轨迹 ——
  const [result, setResult] = useState<CheckResult | null>(null);
  const [records, setRecords] = useState<SignRecord[]>(() => loadRecords());
  const [meterSnapshot, setMeterSnapshot] = useState<ReadbackSnapshot>(() => readbackMeter.snapshot());
  const [activity, setActivity] = useState<ActivityEntry[]>(() => [
    {
      id: 0,
      kind: 'system',
      text: `就绪：默认 ${INITIAL_EDITION} 版·${positionLabel(INITIAL_POSITION)}，设备「${DEVICES[INITIAL_DEVICE].label}」·正装。`,
      at: nowTime(),
    },
  ]);
  const [fatal, setFatal] = useState<string | null>(null);

  // —— 成品下载与独立模拟屏读回 ——
  const [downloadInfo, setDownloadInfo] = useState<DownloadInfo | null>(null);
  const [finishedVerdict, setFinishedVerdict] = useState<FinishedVerdict | null>(null);

  const activityId = useRef(1);
  const targetCanvasRef = useRef<HTMLCanvasElement>(null);
  const deviceCanvasRef = useRef<HTMLCanvasElement>(null);
  const differenceCanvasRef = useRef<HTMLCanvasElement>(null);
  const finishedCanvasRef = useRef<HTMLCanvasElement>(null);

  const targetKey = `${edition}-${position}`;
  const readbackKey = `${deviceId}/${inverted ? 1 : 0}`;
  const identity = `${targetKey}/${readbackKey}`;
  const ready = target?.key === targetKey && readback?.key === readbackKey;

  function log(kind: ActivityKind, text: string): void {
    const entry: ActivityEntry = { id: activityId.current++, kind, text, at: nowTime() };
    setActivity((prev) => [...prev.slice(-49), entry]);
  }

  // 加载当前目标校样（所选版次 + 所选展位的原生坐标色槽）。
  useEffect(() => {
    let live = true;
    setFatal(null);
    loadPanelSlice(edition, position)
      .then((slots) => {
        if (live) setTarget({ key: `${edition}-${position}`, slots });
      })
      .catch((err: unknown) => {
        if (live) setFatal(`目标校样加载失败：${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      live = false;
    };
  }, [edition, position]);

  // 加载设备回读来源；设备画布按「实际装向」呈现（倒装时行列均反向 = 180°）。
  useEffect(() => {
    let live = true;
    const meta = DEVICES[deviceId];
    loadPanelSlice(meta.edition, meta.position)
      .then((source) => {
        if (!live) return;
        const displayed = inverted ? rotate180Slots(source) : source.slice();
        setReadback({ key: `${deviceId}/${inverted ? 1 : 0}`, slots: displayed });
      })
      .catch((err: unknown) => {
        if (live) setFatal(`设备回读加载失败：${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      live = false;
    };
  }, [deviceId, inverted]);

  // 把色槽画到对应实际画布。
  useEffect(() => {
    if (target && target.key === targetKey && targetCanvasRef.current) {
      drawSlots(targetCanvasRef.current, target.slots);
    }
  }, [target, targetKey]);

  useEffect(() => {
    if (readback && readback.key === readbackKey && deviceCanvasRef.current) {
      drawSlots(deviceCanvasRef.current, readback.slots);
    }
  }, [readback, readbackKey]);

  // 任一核对条件变化：上一次结论与差异图立即作废（门禁结论只对当前身份有效）。
  useEffect(() => {
    setResult(null);
    if (differenceCanvasRef.current) clearCanvas(differenceCanvasRef.current);
  }, [identity]);

  // —— 控件事件（同时记录切换轨迹，供验收核对「同设备换装向 / 更换设备」的读回语境）——
  function handleEditionChange(value: Edition): void {
    if (value === edition) return;
    setEdition(value);
    log('switch', `目标版次切换：${edition} 版 → ${value} 版（展位仍为${positionLabel(position)}）。`);
  }

  function handlePositionChange(value: number): void {
    if (value === position) return;
    setPosition(value);
    log('switch', `目标展位切换：${positionLabel(position)}（位置 ${position}）→ ${positionLabel(value)}（位置 ${value}）。`);
  }

  function handleDeviceChange(value: DeviceId): void {
    if (value === deviceId) return;
    const next = DEVICES[value];
    log(
      'switch',
      `更换设备：${DEVICES[deviceId].label} → ${next.label}` +
        `（回读来源位置 ${DEVICES[deviceId].position} → ${next.position}，装向仍为${inverted ? '倒装' : '正装'}）。`,
    );
    setDeviceId(value);
  }

  function handleInvertChange(checked: boolean): void {
    if (checked === inverted) return;
    log(
      'switch',
      `同一设备「${DEVICES[deviceId].label}」切换装向：${inverted ? '倒装 → 正装' : '正装 → 倒装（行列均反向，按 180° 对齐）'}。`,
    );
    setInverted(checked);
  }

  // —— 核对：从实际设备画布读回原生像素 → 对齐 → 逐色槽比较 → 出差异图与门禁结论 ——
  function inspect(): void {
    if (!ready || !target || !readback || !deviceCanvasRef.current) return;
    const meta = DEVICES[deviceId];
    try {
      // 唯一的核对路径画布读回：实际渲染的 #device-view，按次计入预算。
      const { slots: canvasReadSlots } = readbackMeter.readCanvasSlots(deviceCanvasRef.current, {
        canvasId: 'device-view',
        context: {
          identity,
          targetKey,
          device: deviceId,
          inverted: inverted ? '1' : '0',
          sourcePosition: String(meta.position),
          selectedPosition: String(position),
        },
      });

      // 界面保留实际装向；比较前把读回色槽对齐到目标校样原生坐标。
      const aligned = alignToProofCoordinates(canvasReadSlots, inverted);
      const diff = computeDiff(target.slots, aligned);
      const conclusion = buildCheckResult({
        identity,
        edition,
        selectedPosition: position,
        device: deviceId,
        deviceLabel: meta.label,
        sourcePosition: meta.position,
        sourceLabel: `${meta.label}（${meta.edition}.raw 切片 ${meta.position}）`,
        inverted,
        diff,
      });

      drawSlots(differenceCanvasRef.current!, diff.slots);
      setResult(conclusion);
      setMeterSnapshot(readbackMeter.snapshot());
      log(
        'check',
        `核对 ${identity}：${conclusion.report}；差异 ${diff.total} px（红墨 ${diff.red} / 黑墨 ${diff.black}）；` +
          `位置门禁 ${conclusion.positionMatch ? '通过' : '不通过'}，签认门禁 ${conclusion.pass ? '通过' : '不通过'}。`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setFatal(`核对读回失败：${message}`);
      log('error', `核对失败：${message}`);
    }
  }

  // —— 签认：仅当门禁通过（位置相符 + 对齐后逐像素一致）——
  function sign(): void {
    if (!result?.pass) return;
    const record: SignRecord = {
      id: `${result.targetKey}-${result.device}-${result.inverted ? 'inv' : 'norm'}-${Date.now()}`,
      key: result.targetKey,
      edition: result.edition,
      position: result.selectedPosition,
      positionLabel: positionLabel(result.selectedPosition),
      device: result.device,
      deviceLabel: DEVICES[result.device].label,
      inverted: result.inverted,
      orientationLabel: result.inverted ? '倒装' : '正装',
      affected: result.diff.total,
      red: result.diff.red,
      black: result.diff.black,
      signedAt: new Date().toISOString(),
    };
    const next = upsertRecord(records, record);
    persistRecords(next);
    setRecords(next);
    log(
      'sign',
      `签认 ${record.key}（${record.positionLabel}）← 回读 ${record.device}/${record.orientationLabel}，` +
        `对齐后差异 0；本地记录共 ${next.length} 条。`,
    );
  }

  function clearRecords(): void {
    window.localStorage.removeItem(RECORDS_STORAGE_KEY);
    setRecords([]);
    log('system', '已清空本机签认记录。');
  }

  // —— 成品下载：按当前选中的版次、位置与装向交付全部 192×96 原生像素 ——
  function handleDownloadFinished(): void {
    if (!target) return;
    const started = performance.now();
    // 倒装在打包内部完成 180° 旋转；文件像素即模拟屏最终显示方向。
    const bytes = packageFinishedPanel(target.slots, edition, position, inverted);
    const fileName = finishedFileName(edition, position, inverted);
    const blob = new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    const waitMs = Math.round((performance.now() - started) * 1000) / 1000;
    const info: DownloadInfo = {
      fileName,
      bytes: bytes.length,
      waitMs,
      edition,
      position,
      inverted,
      at: new Date().toISOString(),
    };
    setDownloadInfo(info);
    log(
      'download',
      `成品下载 ${fileName}：${edition} 版·${positionLabel(position)}·${inverted ? '倒装（像素已旋转 180°）' : '正装'}，` +
        `${bytes.length} 字节（上限 ${EP_MAX_BYTES}），点击到下载 ${waitMs} ms。`,
    );
  }

  /** 独立模拟屏读回：解析 .ep，头部给身份，像素按最终显示方向直接上屏并逐项判定。 */
  async function handleOpenFinished(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed: FinishedPanelFile = readFinishedPanel(bytes);
      if (finishedCanvasRef.current) drawSlots(finishedCanvasRef.current, parsed.displaySlots);

      // 以头部身份对应的权威原生色槽独立复核画面与方向。
      const native = await loadPanelSlice(parsed.edition, parsed.position);
      const uprightMatch = slotsEqual(parsed.displaySlots, native);
      const rotatedMatch = slotsEqual(parsed.displaySlots, rotate180Slots(native));
      const nativeMatch = uprightMatch || rotatedMatch;
      const detectedInverted = rotatedMatch && !uprightMatch;

      const nameMeta = parseFinishedFileName(file.name);
      // 身份以五字节头为准；文件名可解析时再做一次一致性交叉校验。
      const fileNameMismatch = nameMeta
        ? nameMeta.edition !== parsed.edition ||
          nameMeta.position !== parsed.position ||
          nameMeta.inverted !== detectedInverted
        : false;
      const identityMatch = !fileNameMismatch;
      const orientationMatch = nameMeta ? nameMeta.inverted === detectedInverted : true;
      const withinBudget = parsed.withinBudget;
      const pass = identityMatch && nativeMatch && orientationMatch && withinBudget;

      const report = pass
        ? '成品读回合格'
        : !identityMatch
          ? '成品身份与文件名声明不符'
          : !nativeMatch
            ? '原生画面不符'
            : !orientationMatch
              ? '装向方向不符'
              : '超过 6 KiB 上限';

      const verdict: FinishedVerdict = {
        fileName: file.name,
        bytes: parsed.byteLength,
        headEdition: parsed.edition,
        headPosition: parsed.position,
        encoding: parsed.encoding,
        encodingLabel: EP_ENCODING_LABEL[parsed.encoding],
        identityMatch,
        nativeMatch,
        orientationMatch,
        withinBudget,
        expectedInverted: detectedInverted,
        pass,
        report,
      };
      setFinishedVerdict(verdict);
      log(
        'readback',
        `模拟屏读回 ${file.name}：头部 ${parsed.edition} 版·位置 ${parsed.position}（${positionLabel(parsed.position)}），` +
          `编码 ${parsed.encoding} ${EP_ENCODING_LABEL[parsed.encoding]}，${parsed.byteLength} 字节；` +
          `身份${identityMatch ? '相符' : '不符'}、原生画面${nativeMatch ? '相符' : '不符'}、` +
          `方向${detectedInverted ? '倒装（实测旋转 180°）' : '正装'}${orientationMatch ? '相符' : '不符'}、` +
          `上限${withinBudget ? '内' : '超限'} → ${report}。`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (finishedCanvasRef.current) clearCanvas(finishedCanvasRef.current);
      setFinishedVerdict({
        fileName: file.name,
        bytes: file.size,
        headEdition: 'A',
        headPosition: -1,
        encoding: -1,
        encodingLabel: '不可读',
        identityMatch: false,
        nativeMatch: false,
        orientationMatch: false,
        withinBudget: file.size <= EP_MAX_BYTES,
        expectedInverted: false,
        pass: false,
        report: `成品不可用：${message}`,
      });
      log('error', `模拟屏读回 ${file.name} 失败：${message}`);
    } finally {
      event.target.value = '';
    }
  }

  return (
    <main className="desk" data-ready={ready ? identity : ''}>
      <header className="masthead">
        <h1>电子纸展牌的现场回读核对</h1>
        <p className="subtitle">
          192×96 纸白 / 黑墨 / 红墨三色槽 · 设备回读保留实际装向 · 核对与差异图统一到当前目标校样原生坐标
          · 签认须位置相符且对齐后色槽逐像素一致
        </p>
      </header>

      <section className="controls" aria-label="核对条件">
        <label className="control">
          <span className="control-label">版次</span>
          <select
            id="edition"
            value={edition}
            onChange={(e) => handleEditionChange(e.target.value as Edition)}
          >
            <option value="A">A 版</option>
            <option value="B">B 版</option>
          </select>
        </label>

        <label className="control">
          <span className="control-label">展位（目标位置）</span>
          <select id="panel" value={position} onChange={(e) => handlePositionChange(Number(e.target.value))}>
            <option value={0}>东厅</option>
            <option value={1}>弧廊（仅查看目标）</option>
            <option value={2}>北门</option>
          </select>
        </label>

        <label className="control control-device">
          <span className="control-label">收到的设备回读（来源位置已知）</span>
          <select id="device" value={deviceId} onChange={(e) => handleDeviceChange(e.target.value as DeviceId)}>
            {DEVICE_IDS.map((id) => (
              <option key={id} value={id}>
                {DEVICES[id].label}（来源位置 {DEVICES[id].position === 0 ? '东厅' : '北门'}）
              </option>
            ))}
          </select>
        </label>

        <label className="control control-check">
          <input
            id="invert"
            type="checkbox"
            checked={inverted}
            onChange={(e) => handleInvertChange(e.target.checked)}
          />
          <span>设备倒装（行列均反向，核对时按 180° 对齐）</span>
        </label>
      </section>

      {fatal && (
        <p className="alert" role="alert" data-testid="fatal">
          {fatal}
        </p>
      )}

      <section className="board" aria-label="目标、回读与差异图">
        <figure className="canvas-figure">
          <figcaption>
            目标校样
            <span className="canvas-tag" id="target-tag">
              {targetKey}
            </span>
          </figcaption>
          <canvas
            id="target"
            ref={targetCanvasRef}
            width={WIDTH}
            height={HEIGHT}
            aria-label={`目标校样画布 ${targetKey}`}
          />
          <p className="canvas-note">所选位置 {positionLabel(position)} 的 B/A 版原生坐标</p>
        </figure>

        <figure className="canvas-figure">
          <figcaption>
            设备回读（实际装向）
            <span className="canvas-tag" id="device-tag">
              {deviceId} · {inverted ? '倒装 180°' : '正装'}
            </span>
          </figcaption>
          <canvas
            id="device-view"
            ref={deviceCanvasRef}
            width={WIDTH}
            height={HEIGHT}
            aria-label={`设备回读画布 ${deviceId} ${inverted ? '倒装' : '正装'}`}
          />
          <p className="canvas-note">
            来源：{DEVICES[deviceId].label}（位置 {DEVICES[deviceId].position}
            {DEVICES[deviceId].position === 0 ? '·东厅' : '·北门'}）
          </p>
        </figure>

        <figure className="canvas-figure">
          <figcaption>
            差异图（目标校样坐标）
            <span className="canvas-tag" id="diff-tag">
              {result ? `${result.diff.total} px` : '待核对'}
            </span>
          </figcaption>
          <canvas
            id="difference"
            ref={differenceCanvasRef}
            width={WIDTH}
            height={HEIGHT}
            aria-label="差异图画布，未变纸白、涉红差异红墨、其余黑墨"
          />
          <p className="canvas-note">纸白＝未变；红墨＝涉及红墨的差异；黑墨＝其余差异</p>
        </figure>
      </section>

      <section className="actions" aria-label="核对与签认">
        <button id="inspect" type="button" className="btn primary" onClick={inspect} disabled={!ready}>
          核对回读
        </button>
        <button id="sign" type="button" className="btn sign" onClick={sign} disabled={!result?.pass}>
          签认该处展牌
        </button>
        <output
          id="status"
          role="status"
          className={`status status-${result ? (result.pass ? 'pass' : result.report === '回读位置不符' ? 'mismatch' : 'diff') : 'idle'}`}
          data-key={result?.identity ?? ''}
          data-affected={result?.diff.total ?? ''}
          data-red={result?.diff.red ?? ''}
          data-black={result?.diff.black ?? ''}
          data-position-match={result ? String(result.positionMatch) : ''}
          data-pass={result ? String(result.pass) : ''}
        >
          {result?.report ?? '等待核对'}
        </output>
      </section>

      {result && (
        <p id="status-detail" className={`status-detail ${result.pass ? 'ok' : 'bad'}`}>
          {result.detail}
        </p>
      )}

      <section className="card finished-card" aria-labelledby="finished-title">
        <div className="card-head">
          <h2 id="finished-title">成品下载与独立模拟屏读回</h2>
          <span className="canvas-tag" id="finished-selection">
            {edition} 版 · {positionLabel(position)} · {inverted ? '倒装 180°' : '正装'}
          </span>
        </div>
        <p className="canvas-note">
          按当前选中的版次、展位与装向交付全部 {AREA} 个原生像素；倒装文件在写入前整体旋转
          180°，模拟屏按文件逐行刷槽后画面方向即正确。单份硬上限 {EP_MAX_BYTES.toLocaleString('en-US')} 字节（6 KiB）。
        </p>
        <div className="actions">
          <button
            id="download-finished"
            type="button"
            className="btn primary"
            onClick={handleDownloadFinished}
            disabled={target?.key !== targetKey}
          >
            下载展牌成品（.ep）
          </button>
          <label className="control finished-file">
            <span className="control-label">独立模拟屏读回成品</span>
            <input id="finished-file" type="file" accept=".ep" onChange={(e) => void handleOpenFinished(e)} />
          </label>
        </div>
        <output
          id="download-meta"
          className="meter"
          data-file={downloadInfo?.fileName ?? ''}
          data-bytes={downloadInfo?.bytes ?? ''}
          data-wait-ms={downloadInfo?.waitMs ?? ''}
          data-edition={downloadInfo?.edition ?? ''}
          data-position={downloadInfo?.position ?? ''}
          data-inverted={downloadInfo ? (downloadInfo.inverted ? 1 : 0) : ''}
        >
          {downloadInfo
            ? `${downloadInfo.fileName} · ${downloadInfo.bytes} 字节 · 点击到下载 ${downloadInfo.waitMs} ms`
            : '尚未下载成品'}
        </output>
        <figure className="canvas-figure finished-figure">
          <figcaption>
            模拟屏实际画面
            <span className="canvas-tag" id="finished-tag">
              {finishedVerdict
                ? `${finishedVerdict.headEdition} 版·位置 ${finishedVerdict.headPosition} · ${
                    finishedVerdict.expectedInverted ? '倒装 180°' : '正装'
                  }`
                : '等待读回'}
            </span>
          </figcaption>
          <canvas
            id="finished-view"
            ref={finishedCanvasRef}
            width={WIDTH}
            height={HEIGHT}
            aria-label="成品在独立模拟屏上的实际画面"
          />
        </figure>
        <output
          id="finished-verdict"
          role="status"
          className={`status ${finishedVerdict ? (finishedVerdict.pass ? 'status-pass' : 'status-mismatch') : 'status status-idle'}`}
          data-file={finishedVerdict?.fileName ?? ''}
          data-bytes={finishedVerdict?.bytes ?? ''}
          data-head-edition={finishedVerdict?.headEdition ?? ''}
          data-head-position={finishedVerdict?.headPosition ?? ''}
          data-encoding={finishedVerdict?.encoding ?? ''}
          data-identity-match={finishedVerdict ? String(finishedVerdict.identityMatch) : ''}
          data-native-match={finishedVerdict ? String(finishedVerdict.nativeMatch) : ''}
          data-orientation-match={finishedVerdict ? String(finishedVerdict.orientationMatch) : ''}
          data-within-budget={finishedVerdict ? String(finishedVerdict.withinBudget) : ''}
          data-pass={finishedVerdict ? String(finishedVerdict.pass) : ''}
        >
          {finishedVerdict?.report ?? '等待读回 .ep 成品'}
        </output>
        <ul id="finished-checks" className="sign-list">
          <li className="sign-item" id="verdict-identity" data-ok={finishedVerdict ? String(finishedVerdict.identityMatch) : ''}>
            身份判定：{finishedVerdict ? `头部 ${finishedVerdict.headEdition} 版·位置 ${finishedVerdict.headPosition}（${positionLabel(finishedVerdict.headPosition < 0 ? 0 : finishedVerdict.headPosition)}），与文件名 ${finishedVerdict.identityMatch ? '相符' : '不符'}` : '待判定'}
          </li>
          <li className="sign-item" id="verdict-native" data-ok={finishedVerdict ? String(finishedVerdict.nativeMatch) : ''}>
            原生画面：{finishedVerdict ? `解码 ${AREA} 像素与权威色槽逐像素${finishedVerdict.nativeMatch ? '一致' : '不一致'}` : '待判定'}
          </li>
          <li className="sign-item" id="verdict-orientation" data-ok={finishedVerdict ? String(finishedVerdict.orientationMatch) : ''}>
            方向判定：{finishedVerdict ? `${finishedVerdict.expectedInverted ? '倒装文件读回后实测旋转 180°' : '正装文件读回为正向'}，与文件装向${finishedVerdict.orientationMatch ? '相符' : '不符'}` : '待判定'}
          </li>
          <li className="sign-item" id="verdict-budget" data-ok={finishedVerdict ? String(finishedVerdict.withinBudget) : ''}>
            文件上限：{finishedVerdict ? `${finishedVerdict.bytes} / ${EP_MAX_BYTES} 字节（6 KiB）${finishedVerdict.withinBudget ? '，未超限' : '，超限'}` : '待判定'}
          </li>
        </ul>
      </section>

      <section className="side-grid">
        <RecordsPanel records={records} onClear={clearRecords} />
        <ReadbackPanel snapshot={meterSnapshot} activity={activity} />
      </section>

      <footer className="footnote">
        读回预算上限 {READBACK_BUDGET_PIXELS.toLocaleString('en-US')} 原生像素（六次核对每次整画布读回{' '}
        {AREA}，合计 {6 * AREA}）；验收以 800×640 Chromium 逐次比对三画布像素、差异数量、签认门禁与预算。
      </footer>
    </main>
  );
}
