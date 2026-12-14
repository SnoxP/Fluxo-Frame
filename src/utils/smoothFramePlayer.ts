import { clampPlaybackSpeed } from './interpolation';

export interface SmoothModeActivationParams {
  durationSec: number;
  videoFps: number;
  playbackSpeed: number;
  isGif?: boolean;
  stalledDetected?: boolean;
}

export interface SmoothCachePlan {
  targetFrameCount: number;
  resizeWidth: number;
  resizeHeight: number;
}

export interface ParsedMp4Sample {
  index: number;
  offset: number;
  size: number;
  dtsSec: number;
  ptsSec: number;
  durationSec: number;
  isKey: boolean;
}

export interface ParsedMp4VideoTrack {
  width: number;
  height: number;
  codec: string;
  description: Uint8Array;
  timescale: number;
  durationSec: number;
  fps: number;
  hasAudio: boolean;
  samples: ParsedMp4Sample[];
}

export interface CachedVideoFrame {
  ptsSec: number;
  bitmap: ImageBitmap;
}

export interface SmoothFrameCache {
  frames: CachedVideoFrame[];
  width: number;
  height: number;
  durationSec: number;
  sourceFps: number;
  hasAudio: boolean;
  totalSourceFrames: number;
  dispose: () => void;
}

const SMOOTH_HIGH_EFF_FPS_THRESHOLD = 96;
const SMOOTH_HIGH_BASE_FPS_THRESHOLD = 90;
const SMOOTH_MAX_PROACTIVE_DURATION_SEC = 10.5;
const SMOOTH_MAX_STALL_FALLBACK_DURATION_SEC = 15;
const SMOOTH_PIXEL_BUDGET = 24_000_000; // ~96 MB peak RGBA GPU memory across all bitmaps

export function shouldUseSmoothFramePlayer(params: SmoothModeActivationParams): boolean {
  if (params.isGif) return false;
  const dur = Number.isFinite(params.durationSec) ? params.durationSec : 0;
  if (params.stalledDetected && (dur <= 0 || dur <= SMOOTH_MAX_STALL_FALLBACK_DURATION_SEC)) {
    return true;
  }
  if (dur <= 0 || dur > SMOOTH_MAX_PROACTIVE_DURATION_SEC) {
    return false;
  }
  const speed = clampPlaybackSpeed(params.playbackSpeed);
  const fps = Number.isFinite(params.videoFps) && params.videoFps > 0 ? params.videoFps : 60;
  return fps * speed > SMOOTH_HIGH_EFF_FPS_THRESHOLD || fps > SMOOTH_HIGH_BASE_FPS_THRESHOLD;
}

export function selectSampledFrameIndices(
  totalFrames: number,
  durationSec: number,
  maxFrames?: number
): number[] {
  if (!Number.isFinite(totalFrames) || totalFrames <= 0) return [];
  const total = Math.floor(totalFrames);
  const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1;
  const defaultLimit = safeDur <= 2.5 ? 120 : safeDur <= 5 ? 144 : 150;
  const effectiveMax = Math.max(
    1,
    Math.min(total, Math.floor(maxFrames && maxFrames > 0 ? maxFrames : defaultLimit))
  );

  if (total <= effectiveMax) {
    const all: number[] = [];
    for (let i = 0; i < total; i += 1) {
      all.push(i);
    }
    return all;
  }

  if (effectiveMax === 1) return [0];

  const picked: number[] = [];
  let prev = -1;
  for (let i = 0; i < effectiveMax; i += 1) {
    let idx = Math.round((i * (total - 1)) / (effectiveMax - 1));
    if (idx <= prev) idx = prev + 1;
    if (idx >= total) break;
    picked.push(idx);
    prev = idx;
  }
  return picked;
}

export function computeSmoothCachePlan(
  srcWidth: number,
  srcHeight: number,
  totalFrames: number,
  durationSec: number,
  maxFramesOverride?: number
): SmoothCachePlan {
  const safeW = Number.isFinite(srcWidth) && srcWidth > 0 ? Math.round(srcWidth) : 640;
  const safeH = Number.isFinite(srcHeight) && srcHeight > 0 ? Math.round(srcHeight) : 360;
  const sampled = selectSampledFrameIndices(totalFrames, durationSec, maxFramesOverride);
  const targetFrameCount = Math.max(1, sampled.length || Math.min(120, Math.max(1, Math.round(totalFrames))));

  const maxPixelsPerFrame = Math.max(64 * 64, Math.floor(SMOOTH_PIXEL_BUDGET / targetFrameCount));
  const maxWidthCap = 1280;
  const areaScale = Math.sqrt(maxPixelsPerFrame / (safeW * safeH));
  const widthScale = maxWidthCap / safeW;
  const scale = Math.min(1, areaScale, widthScale);

  const resizeWidth = Math.max(64, Math.round((safeW * scale) / 2) * 2);
  const resizeHeight = Math.max(64, Math.round((safeH * scale) / 2) * 2);

  return {
    targetFrameCount,
    resizeWidth,
    resizeHeight,
  };
}

export function findFrameIndexAtTime(
  frames: readonly { ptsSec: number }[],
  targetTimeSec: number
): number {
  const count = frames.length;
  if (count <= 1) return 0;
  if (!Number.isFinite(targetTimeSec) || targetTimeSec <= frames[0].ptsSec) {
    return 0;
  }
  const eps = 0.0005;
  if (targetTimeSec + eps >= frames[count - 1].ptsSec) {
    return count - 1;
  }

  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid].ptsSec <= targetTimeSec + eps) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

interface Mp4Box {
  type: string;
  start: number;
  headerSize: number;
  end: number;
}

function readFourCc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0
  );
}

function readUint64AsNumber(view: DataView, offset: number): number {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 4294967296 + lo;
}

function iterBoxes(
  view: DataView,
  bytes: Uint8Array,
  start: number,
  end: number
): Mp4Box[] {
  const out: Mp4Box[] = [];
  let cursor = start;
  while (cursor + 8 <= end) {
    const rawSize = view.getUint32(cursor, false);
    const type = readFourCc(bytes, cursor + 4);
    let headerSize = 8;
    let boxSize = rawSize;
    if (rawSize === 1) {
      if (cursor + 16 > end) break;
      boxSize = readUint64AsNumber(view, cursor + 8);
      headerSize = 16;
    } else if (rawSize === 0) {
      boxSize = end - cursor;
    }
    if (boxSize < headerSize) break;
    const boxEnd = Math.min(end, cursor + boxSize);
    out.push({ type, start: cursor, headerSize, end: boxEnd });
    if (boxEnd <= cursor) break;
    cursor = boxEnd;
  }
  return out;
}

function findChildBox(
  view: DataView,
  bytes: Uint8Array,
  parent: Mp4Box,
  targetType: string
): Mp4Box | null {
  const children = iterBoxes(view, bytes, parent.start + parent.headerSize, parent.end);
  return children.find((b) => b.type === targetType) ?? null;
}

function reverseBits32(val: number): number {
  let v = val >>> 0;
  let r = 0;
  for (let i = 0; i < 32; i += 1) {
    r = (r << 1) | (v & 1);
    v >>>= 1;
  }
  return r >>> 0;
}

function toHex2(n: number): string {
  return (n & 0xff).toString(16).padStart(2, '0');
}

function buildHevcCodecString(entryType: string, hvcc: Uint8Array): string {
  const prefix = entryType === 'hev1' ? 'hev1' : 'hvc1';
  if (hvcc.length < 13) return `${prefix}.1.6.L93.B0`;
  const b1 = hvcc[1];
  const profileSpaceIdx = (b1 >> 6) & 0x03;
  const profileSpace = ['', 'A', 'B', 'C'][profileSpaceIdx] ?? '';
  const tier = (b1 & 0x20) !== 0 ? 'H' : 'L';
  const profileIdc = b1 & 0x1f;
  const compatRaw =
    ((hvcc[2] << 24) | (hvcc[3] << 16) | (hvcc[4] << 8) | hvcc[5]) >>> 0;
  const compatHex = reverseBits32(compatRaw).toString(16);
  const levelIdc = hvcc[12];
  const constraintParts: string[] = [];
  for (let i = 6; i < 12; i += 1) {
    constraintParts.push(hvcc[i].toString(16).toUpperCase());
  }
  while (constraintParts.length > 1 && constraintParts[constraintParts.length - 1] === '0') {
    constraintParts.pop();
  }
  return `${prefix}.${profileSpace}${profileIdc}.${compatHex}.${tier}${levelIdc}.${constraintParts.join('.')}`;
}

export function parseMp4VideoSamples(buffer: ArrayBuffer): ParsedMp4VideoTrack | null {
  if (!buffer || buffer.byteLength < 16) return null;
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const rootBoxes = iterBoxes(view, bytes, 0, bytes.byteLength);
  const moov = rootBoxes.find((b) => b.type === 'moov');
  if (!moov) return null;

  const moovChildren = iterBoxes(view, bytes, moov.start + moov.headerSize, moov.end);
  const traks = moovChildren.filter((b) => b.type === 'trak');

  let hasAudio = false;
  let videoTrack: {
    mdhd: Mp4Box | null;
    stbl: Mp4Box;
  } | null = null;

  for (const trak of traks) {
    const mdia = findChildBox(view, bytes, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = findChildBox(view, bytes, mdia, 'hdlr');
    if (!hdlr || hdlr.start + hdlr.headerSize + 12 > hdlr.end) continue;
    const handlerType = readFourCc(bytes, hdlr.start + hdlr.headerSize + 8);
    if (handlerType === 'soun') {
      hasAudio = true;
      continue;
    }
    if (handlerType === 'vide' && !videoTrack) {
      const minf = findChildBox(view, bytes, mdia, 'minf');
      if (!minf) continue;
      const stbl = findChildBox(view, bytes, minf, 'stbl');
      if (!stbl) continue;
      const mdhd = findChildBox(view, bytes, mdia, 'mdhd');
      videoTrack = { mdhd, stbl };
    }
  }

  if (!videoTrack) return null;

  // Parse mdhd timescale & duration
  let timescale = 1000;
  let mdhdDuration = 0;
  if (videoTrack.mdhd && videoTrack.mdhd.start + videoTrack.mdhd.headerSize + 20 <= videoTrack.mdhd.end) {
    const p = videoTrack.mdhd.start + videoTrack.mdhd.headerSize;
    const version = bytes[p];
    if (version === 0 && p + 20 <= videoTrack.mdhd.end) {
      timescale = view.getUint32(p + 12, false) || 1000;
      mdhdDuration = view.getUint32(p + 16, false);
    } else if (version === 1 && p + 32 <= videoTrack.mdhd.end) {
      timescale = view.getUint32(p + 20, false) || 1000;
      mdhdDuration = readUint64AsNumber(view, p + 24);
    }
  }

  const stblChildren = iterBoxes(
    view,
    bytes,
    videoTrack.stbl.start + videoTrack.stbl.headerSize,
    videoTrack.stbl.end
  );
  const boxMap = new Map<string, Mp4Box>();
  for (const child of stblChildren) {
    if (!boxMap.has(child.type)) {
      boxMap.set(child.type, child);
    }
  }

  const stsd = boxMap.get('stsd');
  const stts = boxMap.get('stts');
  const ctts = boxMap.get('ctts');
  const stsc = boxMap.get('stsc');
  const stsz = boxMap.get('stsz') ?? boxMap.get('stz2');
  const stco = boxMap.get('stco');
  const co64 = boxMap.get('co64');
  const stss = boxMap.get('stss');

  if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) {
    return null;
  }

  // Parse stsd visual sample entry & codec config
  const stsdPayloadStart = stsd.start + stsd.headerSize;
  if (stsdPayloadStart + 16 > stsd.end) return null;
  const entryBoxes = iterBoxes(view, bytes, stsdPayloadStart + 8, stsd.end);
  const sampleEntry = entryBoxes[0];
  if (!sampleEntry || sampleEntry.start + 86 > sampleEntry.end) return null;

  const width = view.getUint16(sampleEntry.start + 32, false);
  const height = view.getUint16(sampleEntry.start + 34, false);
  const entryChildBoxes = iterBoxes(view, bytes, sampleEntry.start + 86, sampleEntry.end);
  const avccBox = entryChildBoxes.find((b) => b.type === 'avcC');
  const hvccBox = entryChildBoxes.find((b) => b.type === 'hvcC');

  let codec = '';
  let description = new Uint8Array(0);
  if (avccBox) {
    description = bytes.slice(avccBox.start + avccBox.headerSize, avccBox.end);
    if (description.length < 4) return null;
    codec = `avc1.${toHex2(description[1])}${toHex2(description[2])}${toHex2(description[3])}`;
  } else if (hvccBox) {
    description = bytes.slice(hvccBox.start + hvccBox.headerSize, hvccBox.end);
    codec = buildHevcCodecString(sampleEntry.type, description);
  } else {
    return null;
  }

  // Parse stsz / stz2 sample sizes
  const sizes: number[] = [];
  const szStart = stsz.start + stsz.headerSize;
  if (stsz.type === 'stsz') {
    if (szStart + 12 > stsz.end) return null;
    const uniformSize = view.getUint32(szStart + 4, false);
    const sampleCount = view.getUint32(szStart + 8, false);
    if (sampleCount <= 0) return null;
    if (uniformSize > 0) {
      for (let i = 0; i < sampleCount; i += 1) sizes.push(uniformSize);
    } else {
      if (szStart + 12 + sampleCount * 4 > stsz.end) return null;
      for (let i = 0; i < sampleCount; i += 1) {
        sizes.push(view.getUint32(szStart + 12 + i * 4, false));
      }
    }
  } else {
    if (szStart + 12 > stsz.end) return null;
    const fieldSize = bytes[szStart + 7];
    const sampleCount = view.getUint32(szStart + 8, false);
    let p = szStart + 12;
    for (let i = 0; i < sampleCount; i += 1) {
      if (fieldSize === 16) {
        sizes.push(view.getUint16(p, false));
        p += 2;
      } else if (fieldSize === 8) {
        sizes.push(bytes[p]);
        p += 1;
      } else if (fieldSize === 4) {
        const b = bytes[szStart + 12 + (i >> 1)];
        sizes.push((i & 1) === 0 ? (b >> 4) & 0x0f : b & 0x0f);
      }
    }
  }

  const totalSamples = sizes.length;
  if (totalSamples <= 0) return null;

  // Parse stco / co64 chunk offsets
  const chunkOffsets: number[] = [];
  if (co64) {
    const p = co64.start + co64.headerSize;
    if (p + 8 > co64.end) return null;
    const chunkCount = view.getUint32(p + 4, false);
    if (p + 8 + chunkCount * 8 > co64.end) return null;
    for (let i = 0; i < chunkCount; i += 1) {
      chunkOffsets.push(readUint64AsNumber(view, p + 8 + i * 8));
    }
  } else if (stco) {
    const p = stco.start + stco.headerSize;
    if (p + 8 > stco.end) return null;
    const chunkCount = view.getUint32(p + 4, false);
    if (p + 8 + chunkCount * 4 > stco.end) return null;
    for (let i = 0; i < chunkCount; i += 1) {
      chunkOffsets.push(view.getUint32(p + 8 + i * 4, false));
    }
  }
  if (chunkOffsets.length <= 0) return null;

  // Parse stsc sample-to-chunk runs
  const scP = stsc.start + stsc.headerSize;
  if (scP + 8 > stsc.end) return null;
  const scCount = view.getUint32(scP + 4, false);
  const stscRuns: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let i = 0; i < scCount && scP + 8 + (i + 1) * 12 <= stsc.end; i += 1) {
    stscRuns.push({
      firstChunk: view.getUint32(scP + 8 + i * 12, false),
      samplesPerChunk: view.getUint32(scP + 8 + i * 12 + 4, false),
    });
  }
  if (stscRuns.length === 0) return null;

  // Compute file offset for each sample
  const offsets = new Array<number>(totalSamples);
  let sampleIdx = 0;
  let runIdx = 0;
  for (let chunkIdx = 0; chunkIdx < chunkOffsets.length && sampleIdx < totalSamples; chunkIdx += 1) {
    const oneBasedChunk = chunkIdx + 1;
    while (runIdx + 1 < stscRuns.length && oneBasedChunk >= stscRuns[runIdx + 1].firstChunk) {
      runIdx += 1;
    }
    const countInChunk = stscRuns[runIdx].samplesPerChunk;
    let cursor = chunkOffsets[chunkIdx];
    for (let j = 0; j < countInChunk && sampleIdx < totalSamples; j += 1) {
      offsets[sampleIdx] = cursor;
      cursor += sizes[sampleIdx];
      sampleIdx += 1;
    }
  }
  if (sampleIdx < totalSamples) {
    return null;
  }

  // Parse stts decoding durations
  const sampleDurations = new Array<number>(totalSamples).fill(Math.max(1, Math.round(timescale / 30)));
  const sttsP = stts.start + stts.headerSize;
  if (sttsP + 8 <= stts.end) {
    const entryCount = view.getUint32(sttsP + 4, false);
    let idx = 0;
    for (let i = 0; i < entryCount && sttsP + 8 + (i + 1) * 8 <= stts.end && idx < totalSamples; i += 1) {
      const cnt = view.getUint32(sttsP + 8 + i * 8, false);
      const delta = view.getUint32(sttsP + 8 + i * 8 + 4, false);
      for (let k = 0; k < cnt && idx < totalSamples; k += 1) {
        sampleDurations[idx] = Math.max(1, delta);
        idx += 1;
      }
    }
  }

  // Parse optional ctts composition offsets (v0 unsigned, v1 signed)
  const ctsOffsets = new Array<number>(totalSamples).fill(0);
  if (ctts) {
    const cttsP = ctts.start + ctts.headerSize;
    if (cttsP + 8 <= ctts.end) {
      const version = bytes[cttsP];
      const entryCount = view.getUint32(cttsP + 4, false);
      let idx = 0;
      for (
        let i = 0;
        i < entryCount && cttsP + 8 + (i + 1) * 8 <= ctts.end && idx < totalSamples;
        i += 1
      ) {
        const cnt = view.getUint32(cttsP + 8 + i * 8, false);
        const rawOff =
          version === 1
            ? view.getInt32(cttsP + 8 + i * 8 + 4, false)
            : view.getUint32(cttsP + 8 + i * 8 + 4, false);
        for (let k = 0; k < cnt && idx < totalSamples; k += 1) {
          ctsOffsets[idx] = rawOff;
          idx += 1;
        }
      }
    }
  }

  // Parse optional stss keyframe indices (if absent, all samples are sync samples)
  let syncSet: Set<number> | null = null;
  if (stss) {
    syncSet = new Set<number>();
    const stssP = stss.start + stss.headerSize;
    if (stssP + 8 <= stss.end) {
      const entryCount = view.getUint32(stssP + 4, false);
      for (let i = 0; i < entryCount && stssP + 8 + (i + 1) * 4 <= stss.end; i += 1) {
        syncSet.add(view.getUint32(stssP + 8 + i * 4, false) - 1);
      }
    }
  }

  // Build decode-order samples + compute minPts so presentation starts at 0
  const rawSamples: Array<{
    index: number;
    offset: number;
    size: number;
    dtsTicks: number;
    ptsTicks: number;
    durationTicks: number;
    isKey: boolean;
  }> = [];

  let dtsCursor = 0;
  let minPtsTicks = Infinity;
  let maxEndPtsTicks = -Infinity;
  for (let i = 0; i < totalSamples; i += 1) {
    const durTicks = sampleDurations[i];
    const ptsTicks = dtsCursor + ctsOffsets[i];
    if (ptsTicks < minPtsTicks) minPtsTicks = ptsTicks;
    if (ptsTicks + durTicks > maxEndPtsTicks) maxEndPtsTicks = ptsTicks + durTicks;
    rawSamples.push({
      index: i,
      offset: offsets[i],
      size: sizes[i],
      dtsTicks: dtsCursor,
      ptsTicks,
      durationTicks: durTicks,
      isKey: syncSet ? syncSet.has(i) || i === 0 : true,
    });
    dtsCursor += durTicks;
  }

  if (!Number.isFinite(minPtsTicks)) minPtsTicks = 0;
  const samplesDurationSec = Math.max(0.01, (maxEndPtsTicks - minPtsTicks) / timescale);
  const mdhdDurSec = mdhdDuration > 0 ? mdhdDuration / timescale : 0;
  const durationSec = mdhdDurSec > 0 ? Math.min(samplesDurationSec, mdhdDurSec) || samplesDurationSec : samplesDurationSec;
  const fps = durationSec > 0 ? totalSamples / durationSec : 30;

  const samples: ParsedMp4Sample[] = rawSamples.map((s) => ({
    index: s.index,
    offset: s.offset,
    size: s.size,
    dtsSec: s.dtsTicks / timescale,
    ptsSec: Math.max(0, (s.ptsTicks - minPtsTicks) / timescale),
    durationSec: s.durationTicks / timescale,
    isKey: s.isKey,
  }));

  return {
    width,
    height,
    codec,
    description,
    timescale,
    durationSec,
    fps,
    hasAudio,
    samples,
  };
}

async function resolveSupportedDecoderConfig(
  track: ParsedMp4VideoTrack
): Promise<VideoDecoderConfig | null> {
  if (typeof VideoDecoder === 'undefined') return null;

  const baseConfig: VideoDecoderConfig = {
    codec: track.codec,
    description: track.description,
    codedWidth: track.width > 0 ? track.width : undefined,
    codedHeight: track.height > 0 ? track.height : undefined,
  };

  const candidates: VideoDecoderConfig[] = [
    { ...baseConfig, hardwareAcceleration: 'no-preference' },
    { ...baseConfig, hardwareAcceleration: 'prefer-software' },
    { codec: track.codec, description: track.description, hardwareAcceleration: 'prefer-software' },
  ];

  for (const cfg of candidates) {
    try {
      const support = await VideoDecoder.isConfigSupported(cfg);
      if (support.supported) {
        return cfg;
      }
    } catch {
      // Try next fallback configuration
    }
  }
  return null;
}

export async function decodeMp4ToFrameCache(
  buffer: ArrayBuffer,
  options?: { signal?: AbortSignal; maxFrames?: number }
): Promise<SmoothFrameCache | null> {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined' || typeof createImageBitmap === 'undefined') {
    return null;
  }

  const signal = options?.signal;
  if (signal?.aborted) return null;

  const track = parseMp4VideoSamples(buffer);
  if (!track || track.samples.length === 0) return null;

  const config = await resolveSupportedDecoderConfig(track);
  if (!config || signal?.aborted) return null;

  const plan = computeSmoothCachePlan(
    track.width,
    track.height,
    track.samples.length,
    track.durationSec,
    options?.maxFrames
  );

  // Build sorted target presentation timestamps in microseconds
  const sortedPtsSec = track.samples.map((s) => s.ptsSec).sort((a, b) => a - b);
  const pickedIdx = selectSampledFrameIndices(sortedPtsSec.length, track.durationSec, plan.targetFrameCount);
  const targetPtsUs = pickedIdx.map((idx) => Math.round(sortedPtsSec[idx] * 1_000_000));
  if (targetPtsUs.length === 0) return null;

  const capturedFrames: CachedVideoFrame[] = [];
  const pendingBitmaps: Promise<void>[] = [];
  let targetCursor = 0;
  let decodeError: unknown = null;

  const decoder = new VideoDecoder({
    output(frame: VideoFrame) {
      if (signal?.aborted || targetCursor >= targetPtsUs.length) {
        frame.close();
        return;
      }

      const tsUs = Number.isFinite(frame.timestamp) ? frame.timestamp : 0;
      const wantedUs = targetPtsUs[targetCursor];
      const toleranceUs = 1500;

      if (tsUs + toleranceUs < wantedUs) {
        frame.close();
        return;
      }

      while (targetCursor + 1 < targetPtsUs.length && tsUs + toleranceUs >= targetPtsUs[targetCursor + 1]) {
        targetCursor += 1;
      }
      const capturedSec = Math.max(0, tsUs / 1_000_000);
      targetCursor += 1;

      const job = createImageBitmap(frame, {
        resizeWidth: plan.resizeWidth,
        resizeHeight: plan.resizeHeight,
        resizeQuality: 'medium',
      })
        .then((bitmap) => {
          if (signal?.aborted) {
            bitmap.close();
            return;
          }
          capturedFrames.push({ ptsSec: capturedSec, bitmap });
        })
        .catch(() => {
          // Ignore individual frame resize error
        })
        .finally(() => {
          try {
            frame.close();
          } catch {
            // Already closed
          }
        });

      pendingBitmaps.push(job);
    },
    error(err) {
      decodeError = err;
    },
  });

  const disposeCaptured = () => {
    for (const f of capturedFrames) {
      try {
        f.bitmap.close();
      } catch {
        // Ignore already closed
      }
    }
    capturedFrames.length = 0;
  };

  try {
    decoder.configure(config);
    const bytes = new Uint8Array(buffer);

    for (let i = 0; i < track.samples.length; i += 1) {
      if (signal?.aborted || decodeError) break;
      const sample = track.samples[i];
      if (sample.offset + sample.size > bytes.byteLength) break;

      const chunkData = bytes.subarray(sample.offset, sample.offset + sample.size);
      decoder.decode(
        new EncodedVideoChunk({
          type: sample.isKey ? 'key' : 'delta',
          timestamp: Math.round(sample.ptsSec * 1_000_000),
          duration: Math.max(1, Math.round(sample.durationSec * 1_000_000)),
          data: chunkData,
        })
      );

      if (decoder.decodeQueueSize >= 18) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    }

    if (!signal?.aborted && !decodeError) {
      await decoder.flush();
    }
    await Promise.allSettled(pendingBitmaps);
  } catch (err) {
    decodeError = err;
  } finally {
    try {
      decoder.close();
    } catch {
      // Ignore already closed
    }
  }

  if (signal?.aborted || decodeError || capturedFrames.length === 0) {
    disposeCaptured();
    return null;
  }

  capturedFrames.sort((a, b) => a.ptsSec - b.ptsSec);

  return {
    frames: capturedFrames,
    width: track.width > 0 ? track.width : plan.resizeWidth,
    height: track.height > 0 ? track.height : plan.resizeHeight,
    durationSec: track.durationSec,
    sourceFps: track.fps,
    hasAudio: track.hasAudio,
    totalSourceFrames: track.samples.length,
    dispose: disposeCaptured,
  };
}

async function captureVideoElementFallbackCache(
  mediaUrl: string,
  options?: { signal?: AbortSignal; maxFrames?: number }
): Promise<SmoothFrameCache | null> {
  if (typeof document === 'undefined' || typeof createImageBitmap === 'undefined') {
    return null;
  }
  const signal = options?.signal;
  if (signal?.aborted) return null;

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  if (!mediaUrl.startsWith('blob:') && !mediaUrl.startsWith('data:')) {
    video.crossOrigin = 'anonymous';
  }

  const cleanupVideo = () => {
    video.pause();
    video.removeAttribute('src');
    try {
      video.load();
    } catch {
      // Ignore cleanup error
    }
  };

  try {
    const loaded = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      video.onloadeddata = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(true);
      };
      video.onerror = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(false);
      };
      video.src = mediaUrl;
    });

    if (!loaded || signal?.aborted || !Number.isFinite(video.duration) || video.duration <= 0) {
      return null;
    }

    const dur = video.duration;
    const estFrames = Math.max(24, Math.min(72, Math.round(dur * 48)));
    const plan = computeSmoothCachePlan(
      video.videoWidth || 640,
      video.videoHeight || 360,
      estFrames,
      dur,
      options?.maxFrames ? Math.min(72, options.maxFrames) : 72
    );
    const count = plan.targetFrameCount;
    const captured: CachedVideoFrame[] = [];

    for (let i = 0; i < count; i += 1) {
      if (signal?.aborted) break;
      const t = count === 1 ? 0 : Math.min(dur - 0.001, (i * dur) / count);
      await new Promise<void>((resolve) => {
        if (Math.abs(video.currentTime - t) < 0.004 && video.readyState >= 2) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 450);
        video.onseeked = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          video.currentTime = t;
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });

      if (signal?.aborted || video.readyState < 2) continue;
      try {
        const bitmap = await createImageBitmap(video, {
          resizeWidth: plan.resizeWidth,
          resizeHeight: plan.resizeHeight,
          resizeQuality: 'medium',
        });
        captured.push({ ptsSec: t, bitmap });
      } catch {
        // Ignore single frame failure
      }
    }

    if (signal?.aborted || captured.length === 0) {
      for (const f of captured) f.bitmap.close();
      return null;
    }

    return {
      frames: captured,
      width: video.videoWidth || plan.resizeWidth,
      height: video.videoHeight || plan.resizeHeight,
      durationSec: dur,
      sourceFps: Math.round(captured.length / Math.max(0.1, dur)),
      hasAudio: false,
      totalSourceFrames: captured.length,
      dispose: () => {
        for (const f of captured) {
          try {
            f.bitmap.close();
          } catch {
            // Ignore
          }
        }
        captured.length = 0;
      },
    };
  } finally {
    cleanupVideo();
  }
}

export async function loadSmoothFrameCache(
  mediaUrl: string,
  options?: { signal?: AbortSignal; maxFrames?: number }
): Promise<SmoothFrameCache | null> {
  if (!mediaUrl || options?.signal?.aborted) return null;
  try {
    const res = await fetch(mediaUrl, { signal: options?.signal });
    if (!res.ok) return null;
    const buffer = await res.arrayBuffer();
    if (options?.signal?.aborted) return null;

    const webCodecsCache = await decodeMp4ToFrameCache(buffer, options);
    if (webCodecsCache) {
      return webCodecsCache;
    }
  } catch {
    if (options?.signal?.aborted) return null;
  }

  return captureVideoElementFallbackCache(mediaUrl, options);
}
