import { AREA, WIDTH, HEIGHT, type Edition } from './imaging';
import { rotate180Slots } from './orientation';

/**
 * 成品模拟屏文件（`.ep`）编解码。
 *
 * 文件头固定五字节：
 *   [0] 0x45（'E'）、[1] 0x50（'P'）、[2] 编码、[3] 版次（0=A，1=B）、
 *   [4] 展牌位置（0=东厅、1=弧廊、2=北门）
 * 其后为 192×96 像素数据，且像素一律按「模拟屏最终显示方向」逐行排列：
 * 正装文件即校样原生坐标；倒装安装表示整块旋转 180°，文件写入前先把色槽
 * 旋转 180°——模拟屏按文件逐行刷色槽后，倒装屏上看到的画面方向即正确。
 *
 * 编码：
 *   0 每像素一字节色号（0 纸白 / 1 黑墨 / 2 红墨）；
 *   1 每字节装四个两位色号，低位先写（像素 i 位于字节 i/4 的 2*(i%4) 位起）；
 *   2 连续段编码，每段两字节「长度 1–255、色号」，逐段铺满 192×96。
 *
 * 旧下载的缺陷是无视装向、永远按原方向写色槽，倒装屏读入后整块牌转错；
 * 本模块在打包入口统一处理装向，保证交付的是该装向下的全部原生像素。
 */

export const EP_MAGIC_0 = 0x45;
export const EP_MAGIC_1 = 0x50;
export const EP_HEADER_SIZE = 5;
/** 成品文件硬上限：6 KiB。 */
export const EP_MAX_BYTES = 6 * 1024;

export type EpEncoding = 0 | 1 | 2;

/** 默认采用四位打包：固定 4608 像素字节 + 5 头 = 4613 字节，必然低于 6 KiB。 */
export const DEFAULT_EP_ENCODING: EpEncoding = 1;

export const EP_ENCODING_LABEL: Readonly<Record<EpEncoding, string>> = {
  0: '逐像素色号',
  1: '四位打包（低位先）',
  2: '连续段（长度、色号）',
};

export function editionToByte(edition: Edition): 0 | 1 {
  return edition === 'A' ? 0 : 1;
}

export function editionFromByte(value: number): Edition {
  if (value !== 0 && value !== 1) throw new Error(`成品版次字段不可读：${value}`);
  return value === 0 ? 'A' : 'B';
}

export function positionLabelOf(position: number): string {
  return ['东厅', '弧廊', '北门'][position] ?? `位置${position}`;
}

function assertSlots(slots: Uint8Array): void {
  if (slots.length !== AREA) throw new Error(`成品色槽长度必须为 ${AREA}（192×96）`);
  for (let i = 0; i < slots.length; i += 1) {
    const v = slots[i];
    if (v !== 0 && v !== 1 && v !== 2) throw new Error(`色槽第 ${i} 像素不是合法色号：${v}`);
  }
}

/** 编码 1：每字节四个两位色号，先写低位。 */
export function packQuarter(slots: Uint8Array): Uint8Array {
  assertSlots(slots);
  const packed = new Uint8Array(Math.ceil(AREA / 4));
  for (let i = 0; i < AREA; i += 1) {
    packed[Math.floor(i / 4)] |= slots[i] << (2 * (i % 4));
  }
  return packed;
}

/** 编码 1 解码：末字节未使用的高位不参与显示。 */
export function unpackQuarter(packed: Uint8Array, count: number): Uint8Array {
  const pixels = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    pixels[i] = (packed[Math.floor(i / 4)] >> (2 * (i % 4))) & 0b11;
  }
  return pixels;
}

/**
 * 编码 2：连续段。每段两字节「长度（1–255）、色号」；
 * 长度超过 255 的同色运行拆成多段。
 */
export function encodeRuns(slots: Uint8Array): Uint8Array {
  assertSlots(slots);
  const segments: number[] = [];
  let runStart = 0;
  while (runStart < AREA) {
    const color = slots[runStart];
    let runEnd = runStart + 1;
    while (runEnd < AREA && slots[runEnd] === color && runEnd - runStart < 255) {
      runEnd += 1;
    }
    segments.push(runEnd - runStart, color);
    runStart = runEnd;
  }
  return Uint8Array.from(segments);
}

export function decodeRuns(payload: Uint8Array): Uint8Array {
  const pixels = new Uint8Array(AREA);
  let offset = 0;
  for (let i = 0; i < payload.length; i += 2) {
    const length = payload[i];
    const color = payload[i + 1];
    if (!length || color > 2 || offset + length > AREA) {
      throw new Error('成品连续段数据不完整');
    }
    pixels.fill(color, offset, offset + length);
    offset += length;
  }
  if (offset !== AREA) throw new Error('成品连续段未铺满 192×96');
  return pixels;
}

/**
 * 打包成品文件。
 *
 * @param native 校样原生坐标（192×96）色槽
 * @param edition 点击下载时选中的版次
 * @param position 点击下载时选中的展牌位置
 * @param inverted 点击下载时选中的装向；true 时像素先整体旋转 180°
 * @param encoding 像素编码，默认四位打包
 */
export function packageFinishedPanel(
  native: Uint8Array,
  edition: Edition,
  position: number,
  inverted: boolean,
  encoding: EpEncoding = DEFAULT_EP_ENCODING,
): Uint8Array {
  assertSlots(native);
  if (position < 0 || position > 2) throw new Error(`展牌位置字段非法：${position}`);
  // 文件像素 = 模拟屏最终显示方向。倒装安装旋转 180°。
  const displaySlots = inverted ? rotate180Slots(native) : native.slice();
  let payload: Uint8Array;
  switch (encoding) {
    case 0:
      payload = displaySlots.slice();
      break;
    case 1:
      payload = packQuarter(displaySlots);
      break;
    case 2:
      payload = encodeRuns(displaySlots);
      break;
    default:
      throw new Error(`不支持的成品编码：${String(encoding)}`);
  }
  const file = new Uint8Array(EP_HEADER_SIZE + payload.length);
  file[0] = EP_MAGIC_0;
  file[1] = EP_MAGIC_1;
  file[2] = encoding;
  file[3] = editionToByte(edition);
  file[4] = position;
  file.set(payload, EP_HEADER_SIZE);
  return file;
}

export interface FinishedPanelFile {
  /** 头字节解析出的版次 */
  readonly edition: Edition;
  /** 头字节解析出的展牌位置（0/1/2） */
  readonly position: number;
  readonly encoding: EpEncoding;
  /**
   * 模拟屏最终显示方向的逐行色槽——直接绘制即为该屏实际画面。
   * 倒装成品在此已是旋转 180° 后的像素。
   */
  readonly displaySlots: Uint8Array;
  readonly byteLength: number;
  readonly withinBudget: boolean;
}

/** 读回成品文件：校验头与长度，按编码还原「最终显示方向」色槽。 */
export function readFinishedPanel(bytes: Uint8Array): FinishedPanelFile {
  if (bytes.length < EP_HEADER_SIZE || bytes[0] !== EP_MAGIC_0 || bytes[1] !== EP_MAGIC_1) {
    throw new Error('不是电子纸成品（缺少 0x45 0x50 头）');
  }
  const encoding = bytes[2];
  if (encoding !== 0 && encoding !== 1 && encoding !== 2) {
    throw new Error(`成品编码字段不可读：${encoding}`);
  }
  const edition = editionFromByte(bytes[3]);
  const position = bytes[4];
  if (position > 2) throw new Error(`成品展牌字段非法：${position}`);
  const payload = bytes.subarray(EP_HEADER_SIZE);
  let displaySlots: Uint8Array;
  if (encoding === 0) {
    if (bytes.length !== AREA + EP_HEADER_SIZE) throw new Error('逐像素成品长度不符');
    displaySlots = payload.slice();
  } else if (encoding === 1) {
    if (bytes.length !== Math.ceil(AREA / 4) + EP_HEADER_SIZE) {
      throw new Error('四位打包成品长度不符');
    }
    displaySlots = unpackQuarter(payload, AREA);
  } else {
    if (payload.length % 2 !== 0) throw new Error('连续段成品长度不符');
    displaySlots = decodeRuns(payload);
  }
  assertSlots(displaySlots);
  return {
    edition,
    position,
    encoding,
    displaySlots,
    byteLength: bytes.length,
    withinBudget: bytes.length <= EP_MAX_BYTES,
  };
}

/** 下载文件名：版次-位置-装向，便于逐份归档核对。 */
export function finishedFileName(edition: Edition, position: number, inverted: boolean): string {
  return `panel-${edition}-${position}-${inverted ? 'inverted' : 'upright'}.ep`;
}

/** 成品像素几何导出，供界面与验收共用。 */
export const EP_GEOMETRY = { width: WIDTH, height: HEIGHT, area: AREA } as const;
