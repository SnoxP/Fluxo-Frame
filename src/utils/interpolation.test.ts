import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CODEC_DESCRIPTIONS,
  ENGINE_DESCRIPTIONS,
  PLAYBACK_SPEED_OPTIONS,
  buildColabNotebook,
  buildColabSnippet,
  buildColabWorkerNotebook,
  buildColabWorkerSnippet,
  buildOutputFileNameWithFps,
  buildVideoTitleWithFps,
  calculateChunkPlan,
  calculateInterpolationSteps,
  calculateTargetSpecs,
  canCompareJobMedia,
  clampPlaybackSpeed,
  cleanVideoTitleBase,
  computeRifeExpForMultiplier,
  computeVideoSyncAction,
  describeFormatConversion,
  detectMp4FpsFromBuffer,
  evaluateComparePlaybackSync,
  formatBytes,
  formatDuration,
  formatEta,
  formatFpsLabel,
  formatMultiplierLabel,
  formatPlaybackSpeedLabel,
  formatTrimTag,
  formatTrimTimestamp,
  getCodecLabel,
  getDefaultCodecForFileName,
  getOutputExtensionForCodec,
  getQualityAssuranceRecommendation,
  getStageLabel,
  inferVideoMimeType,
  inspectGifFromBuffer,
  isAutoVideoTitleForFile,
  isGenericOrAutoVideoTitle,
  isGifFileName,
  isInterpolationInProgress,
  normalizeInterpolationMultiplier,
  normalizePickedVideoFileName,
  normalizeTrimRange,
  normalizeWorkerBaseUrls,
  parseInterpolationTargetInput,
  resolveCompareEndAction,
  resolveCompareLayoutMode,
} from './interpolation';
import {
  buildDriveDuplicateLookupQuery,
  buildDriveStemLookupQuery,
  escapeDriveQueryString,
  extractStemAndFpsFromFileName,
  parseInterpolatedOutputFileName,
  pickBestDriveDuplicateMatch,
  pickBestInterpolatedDriveMatch,
} from './googleDrive';
import {
  normalizeCanonicalLibraryStemKey,
  normalizeLibraryStemKey,
} from './libraryCatalog';
import { buildAutoDriveReconcileKey } from './driveReconcile';
import { formatCompletionSummary } from './notifications';
import {
  computeSmoothCachePlan,
  findFrameIndexAtTime,
  parseMp4VideoSamples,
  selectSampledFrameIndices,
  shouldUseSmoothFramePlayer,
} from './smoothFramePlayer';
import {
  formatGoogleAuthErrorMessage,
  isGoogleAuthCancellationError,
} from './googleAuthHelpers';
import type { VideoJob } from '../types/interpolation';

const sampleJob: VideoJob = {
  id: 'job_test_1',
  token: 'tok_secret_123',
  title: 'Teste Drone Serra',
  fileName: 'drone_serra.mp4',
  fileSizeBytes: 24_500_000,
  hasUploadedSource: true,
  hasUploadedResult: false,
  width: 1920,
  height: 1080,
  durationSec: 40,
  sourceFps: 30,
  multiplier: 4,
  targetFps: 120,
  engine: 'rife-v4.25',
  uhdMode: false,
  sceneDetection: true,
  sceneThreshold: 0.3,
  codec: 'h264',
  crf: 16,
  audioMode: 'copy',
  chunkDurationSec: 15,
  status: 'waiting_colab',
  stage: 'idle',
  progressPercent: 0,
  currentFrame: 0,
  totalTargetFrames: 4800,
  processingFps: 0,
  etaSeconds: null,
  gpuName: null,
  vramUsedMb: null,
  vramTotalMb: null,
  logs: [],
  createdAt: '2026-11-18T19:00:00.000Z',
  updatedAt: '2026-11-18T19:00:00.000Z',
};

function makeBox(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

test('calculateTargetSpecs computes frames, fps, and T4 time accurately', () => {
  const specs = calculateTargetSpecs({
    sourceFps: 24,
    multiplier: 2,
    durationSec: 10,
    width: 1920,
    height: 1080,
    engine: 'rife-v4.25',
    codec: 'h264',
    crf: 16,
  });

  assert.equal(specs.targetFps, 48);
  assert.equal(specs.inputFrames, 240);
  assert.equal(specs.outputFrames, 480);
  assert.ok(specs.estimatedT4Seconds >= 15);
  assert.ok(specs.estimatedOutputBytes > 1_000_000);
});

test('calculateTargetSpecs scales duration estimate for FILM vs RIFE and 4K vs 1080p', () => {
  const rife1080 = calculateTargetSpecs({
    sourceFps: 30,
    multiplier: 4,
    durationSec: 10,
    width: 1920,
    height: 1080,
    engine: 'rife-v4.25',
    codec: 'h264',
    crf: 18,
  });

  const film4k = calculateTargetSpecs({
    sourceFps: 30,
    multiplier: 4,
    durationSec: 10,
    width: 3840,
    height: 2160,
    engine: 'film-net',
    codec: 'hevc',
    crf: 18,
  });

  assert.ok(film4k.estimatedT4Seconds > rife1080.estimatedT4Seconds * 3);
  assert.ok(film4k.estimatedOutputBytes > rife1080.estimatedOutputBytes);
});

test('calculateChunkPlan splits duration into segment parts and 15MB upload chunks', () => {
  const plan = calculateChunkPlan(40, 15, 45 * 1024 * 1024);
  assert.equal(plan.totalParts, 3);
  assert.equal(plan.uploadChunks, 3);

  const whole = calculateChunkPlan(40, 0, 10 * 1024 * 1024);
  assert.equal(whole.totalParts, 1);
  assert.equal(whole.uploadChunks, 1);
});

test('formatters format durations, ETAs, and byte sizes cleanly', () => {
  assert.equal(formatDuration(45), '45s');
  assert.equal(formatDuration(125), '2m 05s');
  assert.equal(formatEta(null), '—');
  assert.equal(formatEta(0), '0s');
  assert.equal(formatBytes(1024 * 1024 * 12.5), '12,5 MB');
  assert.equal(getStageLabel('interpolating'), 'Interpolando quadros na GPU');
});

test('detectMp4FpsFromBuffer extracts exact FPS and frame count from MP4 video track atoms', () => {
  // hdlr body with 'vide' at offset +8
  const hdlrBody = new Uint8Array(16);
  hdlrBody[8] = 'v'.charCodeAt(0);
  hdlrBody[9] = 'i'.charCodeAt(0);
  hdlrBody[10] = 'd'.charCodeAt(0);
  hdlrBody[11] = 'e'.charCodeAt(0);

  // mdhd v0 body with timescale=60000 at offset +12
  const mdhdBody = new Uint8Array(20);
  new DataView(mdhdBody.buffer).setUint32(12, 60000, false);

  // stts body: 1 entry, 480 frames, delta=1000 => 60000 / 1000 = 60 fps
  const sttsBody = new Uint8Array(16);
  const sttsView = new DataView(sttsBody.buffer);
  sttsView.setUint32(4, 1, false);
  sttsView.setUint32(8, 480, false);
  sttsView.setUint32(12, 1000, false);

  const stbl = makeBox('stbl', makeBox('stts', sttsBody));
  const minf = makeBox('minf', stbl);
  const mdia = makeBox('mdia', concatBytes([makeBox('hdlr', hdlrBody), makeBox('mdhd', mdhdBody), minf]));
  const trak = makeBox('trak', mdia);
  const moov = makeBox('moov', trak);

  const detected = detectMp4FpsFromBuffer(moov.slice().buffer);
  assert.equal(detected.fps, 60);
  assert.equal(detected.totalFrames, 480);
});

test('computeVideoSyncAction returns none, nudge, and seek thresholds accurately', () => {
  assert.deepEqual(computeVideoSyncAction(4.0, 4.01), { action: 'none', playbackRate: 1 });
  assert.deepEqual(computeVideoSyncAction(4.0, 4.06), { action: 'nudge', playbackRate: 0.95 });
  assert.deepEqual(computeVideoSyncAction(4.0, 3.94), { action: 'nudge', playbackRate: 1.05 });
  assert.deepEqual(computeVideoSyncAction(4.0, 4.25), {
    action: 'seek',
    targetTime: 4.0,
    playbackRate: 1,
  });
});

test('evaluateComparePlaybackSync respects seeking state, seek cooldown, and tight proportional sync', () => {
  // Within 25ms deadband: no-op
  assert.deepEqual(
    evaluateComparePlaybackSync({
      masterTime: 5.0,
      slaveTime: 5.02,
      nowMs: 3000,
      lastSeekAtMs: 0,
    }),
    { action: 'none', playbackRate: 1 }
  );

  // Small drift (80ms): proportional slow-down (0.08 * 1.6 = 0.128 -> 0.872)
  assert.deepEqual(
    evaluateComparePlaybackSync({
      masterTime: 5.0,
      slaveTime: 5.08,
      nowMs: 3000,
      lastSeekAtMs: 0,
    }),
    { action: 'nudge', playbackRate: 0.872 }
  );

  // Within cooldown (450ms): nudges at max proportional cap (±25%) instead of thrashing seeks
  assert.deepEqual(
    evaluateComparePlaybackSync({
      masterTime: 5.0,
      slaveTime: 5.3,
      nowMs: 1400,
      lastSeekAtMs: 1200,
    }),
    { action: 'nudge', playbackRate: 0.75 }
  );

  // Past cooldown (> 160ms drift): issues single hard seek
  assert.deepEqual(
    evaluateComparePlaybackSync({
      masterTime: 5.0,
      slaveTime: 5.3,
      nowMs: 1800,
      lastSeekAtMs: 1200,
    }),
    { action: 'seek', targetTime: 5.0, playbackRate: 1 }
  );

  // While either decoder is already seeking or unbuffered: no-op
  assert.deepEqual(
    evaluateComparePlaybackSync({
      masterTime: 5.0,
      slaveTime: 6.2,
      slaveSeeking: true,
      nowMs: 5000,
      lastSeekAtMs: 0,
    }),
    { action: 'none', playbackRate: 1 }
  );
});

test('resolveCompareEndAction coordinates looping when master or near-end slave finishes', () => {
  assert.equal(
    resolveCompareEndAction({
      loopEnabled: true,
      masterTime: 15,
      masterDuration: 15,
      masterEnded: true,
      slaveEnded: false,
    }),
    'restart'
  );
  assert.equal(
    resolveCompareEndAction({
      loopEnabled: false,
      masterTime: 15,
      masterDuration: 15,
      masterEnded: true,
      slaveEnded: true,
    }),
    'stop'
  );
  assert.equal(
    resolveCompareEndAction({
      loopEnabled: true,
      masterTime: 14.92,
      masterDuration: 15,
      masterEnded: false,
      slaveEnded: true,
    }),
    'restart'
  );
  assert.equal(
    resolveCompareEndAction({
      loopEnabled: true,
      masterTime: 6.5,
      masterDuration: 15,
      masterEnded: false,
      slaveEnded: false,
    }),
    'continue'
  );
});

test('ENGINE_DESCRIPTIONS and CODEC_DESCRIPTIONS cover all options', () => {
  assert.ok(ENGINE_DESCRIPTIONS['rife-v4.25'].length > 15);
  assert.ok(ENGINE_DESCRIPTIONS['rife-v4.6'].length > 15);
  assert.ok(ENGINE_DESCRIPTIONS['film-net'].length > 15);
  assert.ok(CODEC_DESCRIPTIONS.h264.length > 15);
  assert.ok(CODEC_DESCRIPTIONS.hevc.length > 15);
  assert.ok(CODEC_DESCRIPTIONS.mov.length > 15);
  assert.ok(CODEC_DESCRIPTIONS.prores.length > 15);
  assert.ok(CODEC_DESCRIPTIONS.gif.length > 15);
  assert.match(getCodecLabel('gif'), /GIF/i);
  assert.match(getCodecLabel('mov'), /MOV/i);
});

test('buildColabSnippet embeds job credentials, linked title, visual UI dashboard, and chunked upload', () => {
  const script = buildColabSnippet(sampleJob, 'https://example.run.app/');
  assert.match(script, /API_BASE = "https:\/\/example\.run\.app"/);
  assert.match(script, /JOB_ID = "job_test_1"/);
  assert.match(script, /JOB_TOKEN = "tok_secret_123"/);
  assert.match(script, /JOB_TITLE = "Teste Drone Serra"/);
  assert.match(script, /ORIG_FILENAME = "drone_serra\.mp4"/);
  assert.match(script, /def render_colab_ui/);
  assert.match(script, /clear_output\(wait=True\)/);
  assert.match(script, /EXP_FACTOR = 2/);
  assert.match(script, /CHUNK_SECONDS = 15/);
  assert.match(script, /scikit-video/);
  assert.match(script, /moviepy<2\.0/);
  assert.match(script, /--model=\{abs_model_dir\}/);
  assert.match(script, /cwd="Practical-RIFE"/);
  assert.match(script, /RIFE_v4\.25\.zip/);
  assert.match(script, /"-f", "segment"/);
  assert.match(script, /"-f", "concat"/);
  assert.match(script, /\/result\/chunk\?token=/);
  assert.match(script, /api\/jobs\/\{JOB_ID\}\/source\?token=\{JOB_TOKEN\}/);
});

test('buildColabNotebook produces valid nbformat 4 JSON with GPU accelerator', () => {
  const raw = buildColabNotebook(sampleJob, 'https://example.run.app');
  const parsed = JSON.parse(raw) as {
    nbformat: number;
    metadata: { accelerator: string; colab: { gpuType: string } };
    cells: Array<{ cell_type: string; source: string[] }>;
  };

  assert.equal(parsed.nbformat, 4);
  assert.equal(parsed.metadata.accelerator, 'GPU');
  assert.equal(parsed.metadata.colab.gpuType, 'T4');
  assert.equal(parsed.cells.length, 3);
  assert.equal(parsed.cells[0].cell_type, 'markdown');
  assert.ok(parsed.cells[2].source.join('').includes('job_test_1'));
});

test('buildColabWorkerSnippet and buildColabWorkerNotebook create valid continuous worker with WORKER_TOKEN and visual UI', () => {
  const workerPy = buildColabWorkerSnippet('https://example.run.app/', 'w_tok_abc');
  assert.match(workerPy, /API_BASE = "https:\/\/example\.run\.app"/);
  assert.match(workerPy, /WORKER_TOKEN = "w_tok_abc"/);
  assert.match(workerPy, /def render_colab_ui/);
  assert.match(workerPy, /clear_output\(wait=True\)/);
  assert.match(workerPy, /\/api\/worker\/claim/);
  assert.match(workerPy, /scikit-video/);
  assert.match(workerPy, /cwd="Practical-RIFE"/);
  assert.match(workerPy, /def probe_media/);
  assert.match(workerPy, /def build_audio_args/);
  assert.match(workerPy, /scale=trunc\(iw\/2\)\*2:trunc\(ih\/2\)\*2,format=yuv420p/);
  assert.match(workerPy, /"-vsync", "cfr"/);
  assert.match(workerPy, /error_message=str\(e\)/);

  const nbRaw = buildColabWorkerNotebook('https://example.run.app', 'w_tok_abc');
  const parsed = JSON.parse(nbRaw) as {
    nbformat: number;
    metadata: { accelerator: string };
    cells: Array<{ cell_type: string; source: string[] }>;
  };
  assert.equal(parsed.nbformat, 4);
  assert.equal(parsed.metadata.accelerator, 'GPU');
  assert.ok(parsed.cells[1].source.join('').includes('/api/worker/claim'));
  assert.ok(parsed.cells[1].source.join('').includes('w_tok_abc'));
});

test('Colab snippets preserve .mov extension, use AUDIO_COPY cleanly, merge <4-frame chunks, and fallback on audio errors', () => {
  const movJob: VideoJob = {
    ...sampleJob,
    fileName: 'iphone_clip.MOV',
    codec: 'hevc',
  };
  const snippet = buildColabSnippet(movJob, 'https://example.run.app/');
  assert.doesNotMatch(snippet, /\bif audio_copy\b/);
  assert.match(snippet, /AUDIO_COPY = True/);
  assert.match(snippet, /def probe_media/);
  assert.match(snippet, /def build_audio_args/);
  assert.match(snippet, /"-c:a", "aac"/);
  assert.match(snippet, /"-tag:v", "hvc1"/);
  assert.match(snippet, /if fc < 4 and len\(parts\) > 0:/);
  assert.match(snippet, /error_message=str\(e\)/);
});

test('normalizeWorkerBaseUrls, buildColabSnippet, and buildColabWorkerSnippet exclude Google AI Studio URLs and keep Render/custom URLs', () => {
  const urls = normalizeWorkerBaseUrls('https://ais-dev-abc.us-west1.run.app/', [
    'https://ais-pre-abc.us-west1.run.app/',
    'https://fluxo-frame.onrender.com/',
  ]);
  assert.deepEqual(urls, ['https://fluxo-frame.onrender.com']);

  const withCustom = normalizeWorkerBaseUrls('https://ais-dev-abc.us-west1.run.app/', [
    'https://meu-dominio.example.com/',
    'https://fluxo-frame.onrender.com/',
  ]);
  assert.deepEqual(withCustom, [
    'https://meu-dominio.example.com',
    'https://fluxo-frame.onrender.com',
  ]);

  const workerPy = buildColabWorkerSnippet('https://ais-dev-abc.us-west1.run.app/', 'w_tok', [
    'https://ais-pre-abc.us-west1.run.app',
    'https://fluxo-frame.onrender.com',
  ]);
  assert.doesNotMatch(workerPy, /ais-dev-/);
  assert.doesNotMatch(workerPy, /ais-pre-/);
  assert.match(workerPy, /API_BASE = "https:\/\/fluxo-frame\.onrender\.com"/);
  assert.match(workerPy, /https:\/\/fluxo-frame\.onrender\.com/);
  assert.match(workerPy, /allow_redirects=False/);

  const singlePy = buildColabSnippet(sampleJob, 'https://ais-dev-abc.us-west1.run.app/');
  assert.doesNotMatch(singlePy, /ais-dev-/);
  assert.match(singlePy, /API_BASE = "https:\/\/fluxo-frame\.onrender\.com"/);
});

test('Colab snippets use --UHD (detect_uhd_flag), -nostdin, live FFmpeg progress, and NVENC-with-fallback', () => {
  const uhdJob: VideoJob = { ...sampleJob, uhdMode: true, fileName: 'clip.mov' };
  const singlePy = buildColabSnippet(uhdJob, 'https://example.run.app');
  const workerPy = buildColabWorkerSnippet('https://example.run.app', 'w_tok');

  for (const py of [singlePy, workerPy]) {
    assert.match(py, /def detect_uhd_flag/);
    assert.match(py, /"--UHD"/);
    assert.match(py, /def run_ffmpeg_with_progress/);
    assert.match(py, /"-nostdin", "-progress", "pipe:1", "-nostats"/);
    assert.match(py, /h264_nvenc/);
    assert.match(py, /libx264/);
    assert.doesNotMatch(py, /UHD_FLAG\s*=\s*"--uhd"/);
    assert.doesNotMatch(py, /uhd_flag\s*=\s*"--uhd"/);
  }
  assert.doesNotMatch(workerPy, /ORIG_FILENAME/);
});

test('Colab snippets allow .mov fast_copy_ok remux and use NVENC/veryfast final encoding instead of CPU slow preset', () => {
  const movHevcJob: VideoJob = { ...sampleJob, fileName: 'iphone.mov', codec: 'hevc' };
  const singlePy = buildColabSnippet(movHevcJob, 'https://example.run.app');
  const workerPy = buildColabWorkerSnippet('https://example.run.app', 'w_tok');

  for (const py of [singlePy, workerPy]) {
    assert.match(py, /\("\.mp4",\s*"\.m4v",\s*"\.mov"\)/);
    assert.match(py, /def build_final_video_candidates/);
    assert.match(py, /hevc_nvenc/);
    assert.match(py, /"-preset",\s*"veryfast"/);
    assert.doesNotMatch(py, /"-preset",\s*"slow"/);
  }
});

test('getQualityAssuranceRecommendation computes codec, bitrate Mbps, and WhatsApp HD guidance dynamically', () => {
  const hd60 = getQualityAssuranceRecommendation({
    width: 1920,
    height: 1080,
    targetFps: 60,
    codec: 'h264',
    crf: 16,
    hasUploadedResult: false,
  });
  assert.equal(hd60.label, 'Quality Assurance');
  assert.match(hd60.recommendedCodec, /H\.264 \/ MP4/);
  assert.equal(hd60.idealBitrateRange, '14–22 Mbps');
  assert.match(hd60.downloadAdvice, /14–22 Mbps/);
  assert.match(hd60.sharingNote, /WhatsApp/i);

  const uhd120Hevc = getQualityAssuranceRecommendation({
    width: 3840,
    height: 2160,
    targetFps: 120,
    codec: 'hevc',
    crf: 16,
    hasUploadedResult: true,
  });
  assert.equal(uhd120Hevc.statusLabel, 'Pronto para download verificado');
  assert.match(uhd120Hevc.recommendedCodec, /H\.265 \/ HEVC/);
  assert.equal(uhd120Hevc.idealBitrateRange, '80–128 Mbps');
  assert.match(uhd120Hevc.downloadAdvice, /Ao baixar \(3840×2160 @ 120 fps\)/);

  const prores = getQualityAssuranceRecommendation({
    width: 1920,
    height: 1080,
    targetFps: 60,
    codec: 'prores',
    crf: 16,
    hasUploadedResult: true,
  });
  assert.match(prores.recommendedCodec, /ProRes 422/);
  assert.equal(prores.idealBitrateRange, '120–165 Mbps');

  const gifQa = getQualityAssuranceRecommendation({
    width: 640,
    height: 480,
    targetFps: 60,
    codec: 'gif',
    crf: 16,
    hasUploadedResult: true,
  });
  assert.match(gifQa.recommendedCodec, /GIF Animado/i);
  assert.match(gifQa.crfGuidance, /50 fps/);
  assert.match(gifQa.downloadAdvice, /paleta adaptativa/i);
});

test('inspectGifFromBuffer and isGifFileName accurately parse GIF89a dimensions, frames, duration, and FPS', () => {
  assert.equal(isGifFileName('meme.GIF'), true);
  assert.equal(isGifFileName('video.mov'), false);

  // Minimal valid 2-frame GIF89a (320x240, no GCT, 2 frames with 5cs=50ms delay => 20 fps)
  const gifBytes = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x40, 0x01, 0xf0, 0x00, 0x00, 0x00, 0x00, // 320x240, packed=0
    // Frame 1 GCE (delay=5cs)
    0x21, 0xf9, 0x04, 0x04, 0x05, 0x00, 0x00, 0x00,
    // Frame 1 Image Descriptor (0x2C) + LZW min + 1 subblock + terminator
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x40, 0x01, 0xf0, 0x00, 0x00, 0x02, 0x01, 0x00, 0x00,
    // Frame 2 GCE (delay=5cs)
    0x21, 0xf9, 0x04, 0x04, 0x05, 0x00, 0x00, 0x00,
    // Frame 2 Image Descriptor
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x40, 0x01, 0xf0, 0x00, 0x00, 0x02, 0x01, 0x00, 0x00,
    0x3b, // Trailer
  ]);
  const info = inspectGifFromBuffer(gifBytes.buffer);
  assert.ok(info);
  assert.equal(info.width, 320);
  assert.equal(info.height, 240);
  assert.equal(info.totalFrames, 2);
  assert.equal(info.durationSec, 0.1);
  assert.equal(info.fps, 20);
});

test('Colab snippets support .gif input normalization and .gif palettegen/paletteuse output', () => {
  const gifJob: VideoJob = {
    ...sampleJob,
    fileName: 'animacao.gif',
    codec: 'gif',
    sourceFps: 15,
    multiplier: 4,
    targetFps: 60,
  };
  const singlePy = buildColabSnippet(gifJob, 'https://example.run.app');
  const workerPy = buildColabWorkerSnippet('https://example.run.app', 'w_tok');

  assert.match(singlePy, /OUTPUT_EXT = "gif"/);
  assert.match(singlePy, /ORIG_FILENAME = "animacao\.gif"/);
  for (const py of [singlePy, workerPy]) {
    assert.match(py, /palettegen=stats_mode=diff/);
    assert.match(py, /paletteuse=dither=bayer:bayer_scale=3/);
    assert.match(py, /if out_ext == "gif" or not use_audio or not a_codec:/);
    assert.match(py, /r_fps_safe/);
    assert.match(py, /max_attempts = 3 if status in \("completed", "error"\) else 1/);
  }
});

test('getDefaultCodecForFileName, getOutputExtensionForCodec, and describeFormatConversion handle same-format vs conversion', () => {
  assert.equal(getDefaultCodecForFileName('anim.gif'), 'gif');
  assert.equal(getDefaultCodecForFileName('iphone.MOV'), 'mov');
  assert.equal(getDefaultCodecForFileName('clip.mp4'), 'h264');

  assert.equal(getOutputExtensionForCodec('gif'), 'gif');
  assert.equal(getOutputExtensionForCodec('mov'), 'mov');
  assert.equal(getOutputExtensionForCodec('prores'), 'mov');
  assert.equal(getOutputExtensionForCodec('h264'), 'mp4');
  assert.equal(getOutputExtensionForCodec('hevc'), 'mp4');

  const gifKeep = describeFormatConversion('meme.gif', 'gif');
  assert.equal(gifKeep.isSameFormat, true);
  assert.equal(gifKeep.inputExt, 'GIF');
  assert.equal(gifKeep.outputExt, 'GIF');
  assert.match(gifKeep.summary, /sem conversão/i);

  const gifToMp4 = describeFormatConversion('meme.gif', 'h264');
  assert.equal(gifToMp4.isSameFormat, false);
  assert.match(gifToMp4.summary, /\.GIF → \.MP4/);

  const movKeep = describeFormatConversion('iphone.mov', 'mov');
  assert.equal(movKeep.isSameFormat, true);
  assert.match(movKeep.summary, /sem conversão/i);

  const movPy = buildColabSnippet({ ...sampleJob, fileName: 'iphone.mov', codec: 'mov' }, 'https://example.run.app');
  assert.match(movPy, /OUTPUT_EXT = "mov"/);
  assert.match(movPy, /OUTPUT_CODEC = "mov"/);
});

test('Colab snippets support remote cancellation (JobCanceledError) and handle 401 worker token errors', () => {
  const singlePy = buildColabSnippet(sampleJob, 'https://example.run.app');
  const workerPy = buildColabWorkerSnippet('https://example.run.app', 'w_tok');

  for (const py of [singlePy, workerPy]) {
    assert.match(py, /class JobCanceledError\(Exception\):/);
    assert.match(py, /r\.json\(\)\.get\("canceled"\)/);
    assert.match(py, /except JobCanceledError\b/);
  }
  assert.match(workerPy, /if res\.status_code == 401:/);
});

test('calculateInterpolationSteps computes numbered 1-4 stages and individual 0-100% progress', () => {
  const uploading = calculateInterpolationSteps({
    hasUploadedSource: false,
    uploading: true,
    uploadPercent: 64,
    status: 'waiting_colab',
    stage: 'idle',
    progressPercent: 0,
  });
  assert.deepEqual(
    uploading.map((s) => [s.stepNumber, s.percent, s.state]),
    [
      [1, 64, 'active'],
      [2, 0, 'pending'],
      [3, 0, 'pending'],
      [4, 0, 'pending'],
    ]
  );

  const prep = calculateInterpolationSteps({
    hasUploadedSource: true,
    status: 'running',
    stage: 'downloading_source',
    progressPercent: 14,
  });
  assert.deepEqual(
    prep.map((s) => [s.stepNumber, s.percent, s.state]),
    [
      [1, 100, 'completed'],
      [2, 50, 'active'],
      [3, 0, 'pending'],
      [4, 0, 'pending'],
    ]
  );

  const interpolating = calculateInterpolationSteps({
    hasUploadedSource: true,
    status: 'running',
    stage: 'interpolating',
    progressPercent: 57,
  });
  assert.deepEqual(
    interpolating.map((s) => [s.stepNumber, s.percent, s.state]),
    [
      [1, 100, 'completed'],
      [2, 100, 'completed'],
      [3, 50, 'active'],
      [4, 0, 'pending'],
    ]
  );

  const encoding = calculateInterpolationSteps({
    hasUploadedSource: true,
    status: 'running',
    stage: 'uploading_result',
    progressPercent: 93,
  });
  assert.deepEqual(
    encoding.map((s) => [s.stepNumber, s.percent, s.state]),
    [
      [1, 100, 'completed'],
      [2, 100, 'completed'],
      [3, 100, 'completed'],
      [4, 50, 'active'],
    ]
  );

  const done = calculateInterpolationSteps({
    hasUploadedSource: true,
    status: 'completed',
    stage: 'completed',
    progressPercent: 100,
  });
  assert.deepEqual(
    done.map((s) => [s.stepNumber, s.percent, s.state]),
    [
      [1, 100, 'completed'],
      [2, 100, 'completed'],
      [3, 100, 'completed'],
      [4, 100, 'completed'],
    ]
  );

  const errored = calculateInterpolationSteps({
    hasUploadedSource: true,
    status: 'error',
    stage: 'error',
    progressPercent: 42,
  });
  assert.equal(errored[0].state, 'completed');
  assert.equal(errored[1].state, 'completed');
  assert.equal(errored[2].state, 'error');
  assert.equal(errored[3].state, 'pending');
});

test('buildColabSnippet and buildColabWorkerSnippet support zero-bandwidth Google Drive transfer', () => {
  const driveJob: VideoJob = {
    ...sampleJob,
    storageMode: 'google_drive',
    driveFolderId: '1AbCdEfGhIjKlMnOpQr',
    sourceDriveFileId: '1XyZaBcDeFgHiJkLmNo',
    sourceUrl: undefined,
  };

  const snippetNoToken = buildColabSnippet(driveJob, 'https://fluxo-frame.onrender.com');
  assert.match(snippetNoToken, /SOURCE_DRIVE_FILE_ID = "1XyZaBcDeFgHiJkLmNo"/);
  assert.match(snippetNoToken, /DRIVE_FOLDER_ID = "1AbCdEfGhIjKlMnOpQr"/);
  assert.match(snippetNoToken, /DRIVE_ACCESS_TOKEN = ""/);
  assert.match(snippetNoToken, /download_drive_file\(SOURCE_DRIVE_FILE_ID, RAW_INPUT, get_drive_token\(\)\)/);
  assert.match(snippetNoToken, /upload_drive_file\(OUTPUT_VIDEO, drive_out_name, DRIVE_FOLDER_ID, get_drive_token\(\)/);
  assert.match(snippetNoToken, /\/api\/jobs\/\{JOB_ID\}\/result\/drive/);
  assert.match(snippetNoToken, /chunk_sz = 16 \* 1024 \* 1024/);
  assert.doesNotMatch(snippetNoToken, /requests\.get\(SOURCE_URL/);

  const snippetWithToken = buildColabSnippet(driveJob, 'https://fluxo-frame.onrender.com', {
    driveAccessToken: 'ya29.test-token-123',
  });
  assert.match(snippetWithToken, /DRIVE_ACCESS_TOKEN = "ya29\.test-token-123"/);

  const workerPy = buildColabWorkerSnippet('https://fluxo-frame.onrender.com', 'w_tok_drive');
  assert.match(workerPy, /def download_drive_file/);
  assert.match(workerPy, /def upload_drive_file/);
  assert.match(workerPy, /\/api\/jobs\/\{job_id\}\/result\/drive/);
  assert.doesNotMatch(workerPy, /DRIVE_ACCESS_TOKEN/);
});

test('Colab snippets mirror identical real-time logs between Colab UI and FluxoFrame API', () => {
  const singlePy = buildColabSnippet(sampleJob, 'https://fluxo-frame.onrender.com');
  const workerPy = buildColabWorkerSnippet('https://fluxo-frame.onrender.com', 'w_tok_sync');

  for (const py of [singlePy, workerPy]) {
    assert.match(py, /_colab_log_history/);
    assert.match(py, /_last_progress_log_ts/);
    assert.match(py, /_last_sent_log_line/);
    assert.match(py, /payload\["logMessage"\] = effective_log/);
    assert.match(py, /_colab_log_history\.append\(/);
  }
});

test('Colab snippets parallelize preparation, use shallow git clone, skip installed deps with uv fast-path, and avoid slow --help subprocess', () => {
  const driveJob: VideoJob = {
    ...sampleJob,
    sourceDriveFileId: '1XyZaBcDeFgHiJkLmNo',
    uhdMode: true,
  };
  const singlePy = buildColabSnippet(driveJob, 'https://fluxo-frame.onrender.com');
  const workerPy = buildColabWorkerSnippet('https://fluxo-frame.onrender.com', 'w_tok_fast');

  for (const py of [singlePy, workerPy]) {
    assert.match(py, /concurrent\.futures\.ThreadPoolExecutor/);
    assert.match(py, /"--depth",\s*"1",\s*"--single-branch"/);
    assert.match(py, /shutil\.which\("uv"\)/);
    assert.match(py, /\.fluxo_np_patched/);
    assert.match(py, /inference_video\.py/);
    assert.doesNotMatch(py, /"--help"/);
  }
  assert.match(singlePy, /_report_lock = threading\.Lock\(\)/);
  assert.match(singlePy, /if True:\n\s+fut_src = prep_pool\.submit\(_download_source_task\)/);
});

test('buildVideoTitleWithFps and buildOutputFileNameWithFps format video name + fps cleanly', () => {
  assert.equal(cleanVideoTitleBase('cena_anime-01.mp4'), 'cena anime 01');
  assert.equal(cleanVideoTitleBase('gameplay_30fps.mp4'), 'gameplay');
  assert.equal(buildVideoTitleWithFps('cena_anime.mp4', 60), 'cena anime 60fps');
  assert.equal(
    buildVideoTitleWithFps('a33743721f0b53478c72ae4ad04267f0.mp4', 95.92),
    'a33743721f0b53478c72ae4ad04267f0 95.92fps'
  );
  assert.equal(buildVideoTitleWithFps('gameplay_30fps.mp4', 120), 'gameplay 120fps');

  assert.equal(buildOutputFileNameWithFps('gameplay_30fps.mp4', 120, 'h264'), 'gameplay_120fps.mp4');
  assert.equal(buildOutputFileNameWithFps('meme.gif', 48, 'gif'), 'meme_48fps.gif');
  assert.equal(buildOutputFileNameWithFps('iphone.MOV', 60, 'mov'), 'iphone_60fps.mov');
});

test('isAutoVideoTitleForFile and isGenericOrAutoVideoTitle track auto titles without overwriting custom user titles', () => {
  assert.equal(isAutoVideoTitleForFile('Nova Interpolação', 'video_entrada.mp4', 60), false);
  assert.equal(isGenericOrAutoVideoTitle('Nova Interpolação', 'video_entrada.mp4', 60), true);

  assert.equal(isAutoVideoTitleForFile('cena anime 60fps', 'cena_anime.mp4', 60), true);
  assert.equal(isAutoVideoTitleForFile('cena anime 120fps', 'cena_anime.mp4', 60), true);
  assert.equal(isAutoVideoTitleForFile('cena anime', 'cena_anime.mp4', 60), true);

  assert.equal(isAutoVideoTitleForFile('Minha Edição Final', 'cena_anime.mp4', 60), false);
  assert.equal(isGenericOrAutoVideoTitle('Minha Edição Final', 'cena_anime.mp4', 60), false);
});

test('Colab snippets enable GPU turbo pipeline (FP16 Tensor Cores, TF32, NVENC pipe, deadlock-safe writer, heartbeat watchdog)', () => {
  const wholeJob: VideoJob = {
    ...sampleJob,
    chunkDurationSec: 0,
    uhdMode: false,
  };
  const singlePy = buildColabSnippet(wholeJob, 'https://fluxo-frame.onrender.com');
  const workerPy = buildColabWorkerSnippet('https://fluxo-frame.onrender.com', 'w_tok_turbo');

  for (const py of [singlePy, workerPy]) {
    assert.match(py, /def detect_rife_fp16_flag/);
    assert.match(py, /"--fp16"/);
    assert.match(py, /def probe_torch_cuda/);
    assert.match(py, /def has_nvenc_encoder/);
    assert.match(py, /def compute_gpu_workers/);
    assert.match(py, /def ensure_rife_turbo_runner/);
    assert.match(py, /_fluxo_rife_runner\.py/);
    assert.match(py, /torch\.backends\.cudnn\.benchmark = True/);
    assert.match(py, /allow_tf32 = True/);
    assert.match(py, /class _FastPipeVideoWriter:/);
    assert.match(py, /tempfile\.TemporaryFile\(mode="w\+b"\)/);
    assert.match(py, /"h264_nvenc", "-preset", "p1", "-bf", "0"/);
    assert.match(py, /"libx264", "-preset", "ultrafast", "-tune", "zerolatency"/);
    assert.match(py, /self\._proc\.wait\(timeout=180\)/);
    assert.match(py, /class _BoundedMemoryQueue\(_ORIG_QUEUE\):/);
    assert.match(py, /if isinstance\(maxsize, int\) and maxsize >= 100:\s+maxsize = 24/);
    assert.match(py, /queue\.Queue = _BoundedMemoryQueue/);
    assert.match(py, /line_q = queue\.Queue\(maxsize=256\)/);
    assert.match(py, /\(now_loop - last_activity_ts\) > 180\.0/);
    assert.match(py, /\(now_loop - last_hb_ts\) >= 20\.0/);
    assert.match(py, /heartbeat_only=True/);
    assert.match(py, /proc\.wait\(timeout=30\)/);
    assert.match(py, /sys\.executable, "_fluxo_rife_runner\.py"/);
    assert.match(py, /_http_session = requests\.Session\(\)/);
    assert.match(py, /_gpu_stats_cache/);
    assert.match(py, /_last_http_report_ts/);
    assert.match(py, /"-c:v", "h264_nvenc", "-preset", "p2"/);
    assert.match(py, /"-threads", "0"/);
    assert.match(py, /can_parallel_gpu/);
    assert.match(py, /ThreadPoolExecutor\(max_workers=gpu_workers\)/);
    assert.match(py, /Modo Turbo ativado:/);
  }
  assert.match(singlePy, /def _heartbeat_loop\(\):/);
  assert.match(workerPy, /def _heartbeat_loop_w\(\):/);
});

test('Generated Colab Python scripts and embedded runner parse cleanly and enforce RAM queue clamp + GPU worker scaling', () => {
  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (pyCheck.status !== 0) return;

  const singlePy = buildColabSnippet({ ...sampleJob, chunkDurationSec: 0 }, 'https://fluxo-frame.onrender.com');
  const workerPy = buildColabWorkerSnippet('https://fluxo-frame.onrender.com', 'w_tok_ast');
  const astScript = [
    'import ast, json, queue, re, sys',
    'data = json.load(sys.stdin)',
    'for key in ("single", "worker"):',
    '    src = data[key]',
    '    tree = ast.parse(src)',
    '    m = re.search(r\'runner_code = """(.*?)"""\', src, re.S)',
    '    assert m, f"runner_code missing in {key}"',
    '    runner_src = m.group(1)',
    '    runner_tree = ast.parse(runner_src)',
    '    q_cls = next(n for n in runner_tree.body if isinstance(n, ast.ClassDef) and n.name == "_BoundedMemoryQueue")',
    '    q_ns = {"_ORIG_QUEUE": queue.Queue}',
    '    exec(compile(ast.Module(body=[q_cls], type_ignores=[]), "<q_test>", "exec"), q_ns)',
    '    BoundedQ = q_ns["_BoundedMemoryQueue"]',
    '    assert BoundedQ(500).maxsize == 24',
    '    assert BoundedQ(16).maxsize == 16',
    '    fn_node = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "compute_gpu_workers")',
    '    ns = {"os": __import__("os")}',
    '    exec(compile(ast.Module(body=[fn_node], type_ignores=[]), "<test>", "exec"), ns)',
    '    fn = ns["compute_gpu_workers"]',
    '    assert fn(False, 15360, 1920, 1080, 4, 4) == 1',
    '    assert fn(True, 15360, 1920, 1080, 1, 4) == 1',
    '    assert fn(True, 15360, 3840, 2160, 4, 4) == 1',
    '    assert fn(True, 15360, 1920, 1080, 4, 2) == 1',
    '    assert fn(True, 15360, 1920, 1080, 4, 4) == 2',
    '    assert fn(True, 22528, 1920, 1080, 4, 2) == 2',
    '    assert fn(True, 22528, 1920, 1080, 4, 4) == 3',
    '    assert fn(True, 8192, 1920, 1080, 4, 4) == 1',
  ].join('\n');

  const res = spawnSync('python3', ['-c', astScript], {
    input: JSON.stringify({ single: singlePy, worker: workerPy }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr || res.stdout || 'python3 validation failed');
});

test('Colab snippets cleanly separate Step 2/3/4 progress, enable Direct Stream Copy for H.264/MOV, and catch BaseException', () => {
  const singlePy = buildColabSnippet(sampleJob, 'https://fluxo-frame.onrender.com');
  const workerPy = buildColabWorkerSnippet('https://fluxo-frame.onrender.com', 'w_tok_steps');

  for (const py of [singlePy, workerPy]) {
    assert.match(py, /256x256:d=0\.05,format=yuv420p/);
    assert.match(py, /FLUXO_TARGET_CODEC/);
    assert.match(py, /FLUXO_TARGET_CRF/);
    assert.match(py, /Normalizando vídeo de entrada antes da GPU:/);
    assert.doesNotMatch(py, /"extracting_frames",\s*pct_now,\s*shown_frames,\s*est_norm_frames/);
    assert.match(py, /pct = 28\.0 \+ overall_frac \* 58\.0/);
    assert.match(py, /Interpolação GPU 100% concluída/);
    assert.match(py, /\("Direct Stream Copy",\s*\["-c:v",\s*"copy"\]\)/);
    assert.match(py, /except BaseException as e:/);
    assert.match(py, /"-g", gop_str/);
    assert.match(py, /"-bf", "0", "-maxrate", "45M", "-bufsize", "90M"/);
  }
});

test('Colab snippets patch Practical-RIFE frame-skip/FP16 bugs, sanitize zips, enforce target FPS, and verify output FPS', () => {
  const singlePy = buildColabSnippet(sampleJob, 'https://fluxo-frame.onrender.com');
  const workerPy = buildColabWorkerSnippet('https://fluxo-frame.onrender.com', 'w_tok_rife');

  for (const py of [singlePy, workerPy]) {
    assert.match(py, /FLUXO_TARGET_FPS/);
    assert.match(py, /FLUXO_PIPE_IN_FPS/);
    assert.match(py, /FLUXO_SCENE_CUT_SSIM/);
    assert.match(py, /f"--fps=\{max\(1, int\(round\(rife_in_fps\)\)\)\}"/);
    assert.match(py, /"__MACOSX\/"/);
    assert.match(py, /fname\.startswith\("\._"\)/);
    assert.match(py, /"-avoid_negative_ts", "make_zero"/);
    assert.match(py, /count_video_frames\(parts\[0\]\) < 4/);
    assert.match(py, /"-vf", f"fps=\{target_fps_str\}"/);
    assert.doesNotMatch(py, /shutil\.copy\(part_path, part_out\)/);
    assert.match(py, /\(m\["avg_fps"\] or 0\.0\) >= target_fps_calc \* 0\.90/);
    assert.match(py, /min_expected_fps = max\(1\.0, target_fps_calc \* 0\.85\)/);
    assert.match(py, /"-vsync", "cfr", "-r", fps_arg/);
  }

  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (pyCheck.status !== 0) return;

  const sampleRifeSrc = [
    'if ssim > 0.996:',
    '    break',
    'ssim = ssim_matlab(I0_small[:, :3], I1_small[:, :3])',
    'if ssim < 0.2:',
    '    pass',
    'if args.png == False and fpsNotAssigned == True and not args.video is None:',
    '    transferAudio()',
  ].join('\n');

  const pyVerifyScript = [
    'import ast, json, os, re, sys',
    'data = json.load(sys.stdin)',
    'for key in ("single", "worker"):',
    '    src = data[key]',
    '    tree = ast.parse(src)',
    '    pr_fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "parse_rate")',
    '    pr_ns = {}',
    '    exec(compile(ast.Module(body=[pr_fn], type_ignores=[]), "<pr>", "exec"), pr_ns)',
    '    assert pr_ns["parse_rate"]("480/1") == 480.0',
    '    assert pr_ns["parse_rate"]("960") == 960.0',
    '    m = re.search(r\'runner_code = """(.*?)"""\', src, re.S)',
    '    assert m, f"runner_code missing in {key}"',
    '    rtree = ast.parse(m.group(1))',
    '    patch_fn = next(n for n in rtree.body if isinstance(n, ast.FunctionDef) and n.name == "_patch_rife_source")',
    '    p_ns = {"re": re, "os": os}',
    '    exec(compile(ast.Module(body=[patch_fn], type_ignores=[]), "<patch>", "exec"), p_ns)',
    '    patched = p_ns["_patch_rife_source"](data["sample"])',
    '    ast.parse(patched)',
    '    assert "if ssim > 0.996:" not in patched',
    '    assert "if False:" in patched',
    '    assert "float(ssim_matlab((I0_small[:, :3]).float(), (I1_small[:, :3]).float()))" in patched',
    '    assert "FLUXO_SCENE_CUT_SSIM" in patched',
    '    assert "if False and args.png == False" in patched',
  ].join('\n');

  const res = spawnSync('python3', ['-c', pyVerifyScript], {
    input: JSON.stringify({ single: singlePy, worker: workerPy, sample: sampleRifeSrc }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr || res.stdout || 'python3 patch verification failed');
});

test('inferVideoMimeType and normalizePickedVideoFileName handle iPhone .mov variations', () => {
  assert.equal(inferVideoMimeType('IMG_1234.MOV', ''), 'video/quicktime');
  assert.equal(
    inferVideoMimeType('IMG_1234.mov', 'application/octet-stream'),
    'video/quicktime'
  );
  assert.equal(inferVideoMimeType('clip.mp4', 'video/mp4'), 'video/mp4');
  assert.equal(normalizePickedVideoFileName('IMG_9999', 'video/quicktime'), 'IMG_9999.mov');
  assert.equal(normalizePickedVideoFileName('IMG_9999.MOV', 'video/quicktime'), 'IMG_9999.MOV');
  assert.equal(normalizePickedVideoFileName('', 'video/mp4'), 'video_entrada.mp4');
});

test('isInterpolationInProgress locks output monitor to source video while running or queued', () => {
  assert.equal(isInterpolationInProgress('running', false), true);
  assert.equal(isInterpolationInProgress('waiting_colab', true), true);
  assert.equal(isInterpolationInProgress('waiting_colab', false), false);
  assert.equal(isInterpolationInProgress('completed', false), false);
  assert.equal(isInterpolationInProgress('error', false), false);
});

test('Drive duplicate lookup query escaping and candidate selection work reliably', () => {
  assert.equal(escapeDriveQueryString("cena's\\clip.mov"), "cena\\'s\\\\clip.mov");
  const q = buildDriveDuplicateLookupQuery("IMG_123's.MOV", 'folder_abc');
  assert.match(q, /name='IMG_123\\'s\.MOV'/);
  assert.match(q, /'folder_abc' in parents/);
  assert.match(q, /trashed=false/);

  const match = pickBestDriveDuplicateMatch(
    [
      { id: 'empty_id', name: 'IMG_1001.MOV', size: '0', mimeType: 'video/quicktime' },
      { id: 'other_id', name: 'IMG_1001 (60 fps).mp4', size: '50000', mimeType: 'video/mp4' },
      {
        id: 'real_id',
        name: 'IMG_1001.MOV',
        size: '1234567',
        mimeType: 'video/quicktime',
        parents: ['folder_abc'],
      },
    ],
    'IMG_1001.MOV'
  );
  assert.deepEqual(match, {
    id: 'real_id',
    name: 'IMG_1001.MOV',
    sizeBytes: 1234567,
    mimeType: 'video/quicktime',
    folderId: 'folder_abc',
  });
  assert.equal(pickBestDriveDuplicateMatch([{ id: 'x', name: 'other.mov', size: '100' }], 'IMG_1001.MOV'), null);

  // Case-insensitive source duplicate detection (iPhone IMG_1001.mov vs IMG_1001.MOV)
  const caseVariant = pickBestDriveDuplicateMatch(
    [{ id: 'ci_1', name: 'img_1001.mov', size: '9876', mimeType: 'video/quicktime' }],
    'IMG_1001.MOV'
  );
  assert.equal(caseVariant?.id, 'ci_1');
});

test('extractStemAndFpsFromFileName and buildDriveStemLookupQuery parse interpolated output names', () => {
  assert.deepEqual(extractStemAndFpsFromFileName('IMG_1234.MOV'), {
    stem: 'IMG_1234',
    fps: null,
    ext: 'mov',
  });
  assert.deepEqual(extractStemAndFpsFromFileName('IMG_1234_60fps.mov'), {
    stem: 'IMG_1234',
    fps: 60,
    ext: 'mov',
  });
  assert.deepEqual(extractStemAndFpsFromFileName('cena_anime_59.94fps.mp4'), {
    stem: 'cena_anime',
    fps: 59.94,
    ext: 'mp4',
  });
  assert.deepEqual(extractStemAndFpsFromFileName('gameplay_30fps_120fps.mp4'), {
    stem: 'gameplay_30fps',
    fps: 120,
    ext: 'mp4',
  });
  assert.match(
    buildDriveStemLookupQuery("IMG_123's", 'folder_1'),
    /name contains 'IMG_123\\'s' and 'folder_1' in parents/
  );
});

test('pickBestInterpolatedDriveMatch finds existing interpolated videos across exact, NTSC, fallback, and alternate cases', () => {
  const exact = pickBestInterpolatedDriveMatch({
    files: [
      { id: 'src_1', name: 'IMG_1234.MOV', size: '1000000', parents: ['fld'] },
      { id: 'out_60', name: 'IMG_1234_60fps.mov', size: '2400000', parents: ['fld'] },
    ],
    sourceFileName: 'IMG_1234.MOV',
    targetFps: 60,
    codec: 'mov',
    multiplier: 2,
    sourceFpsKnown: true,
  });
  assert.equal(exact.bestMatch?.id, 'out_60');
  assert.equal(exact.bestMatch?.parsedFps, 60);
  assert.equal(exact.alternateMatch, null);

  // NTSC 59.94fps output matches requested 60fps target within tolerance
  const ntsc = pickBestInterpolatedDriveMatch({
    files: [
      { id: 'out_ntsc', name: 'gameplay_59.94fps.mp4', size: '5000000' },
    ],
    sourceFileName: 'gameplay_30fps.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    sourceFpsKnown: true,
  });
  assert.equal(ntsc.bestMatch?.id, 'out_ntsc');

  // Unknown source FPS fallback (.mov where browser guessed 30->60fps but Colab saved 120fps)
  const fallbackMov = pickBestInterpolatedDriveMatch({
    files: [
      { id: 'src_mov', name: 'IMG_5555.MOV', size: '2000000' },
      { id: 'out_120', name: 'IMG_5555_120fps.mov', size: '4500000' },
    ],
    sourceFileName: 'IMG_5555.MOV',
    targetFps: 60,
    codec: 'mov',
    multiplier: 2,
    sourceFpsKnown: false,
  });
  assert.equal(fallbackMov.bestMatch?.id, 'out_120');

  // Known source FPS with different target returns alternateMatch so user gets 1-click choice
  const differentFps = pickBestInterpolatedDriveMatch({
    files: [
      { id: 'src_mp4', name: 'clip.mp4', size: '1000000' },
      { id: 'out_60_mp4', name: 'clip_60fps.mp4', size: '1800000' },
    ],
    sourceFileName: 'clip.mp4',
    targetFps: 120,
    codec: 'h264',
    multiplier: 4,
    sourceFpsKnown: true,
  });
  assert.equal(differentFps.bestMatch, null);
  assert.equal(differentFps.alternateMatch?.id, 'out_60_mp4');
  assert.equal(differentFps.alternateMatch?.parsedFps, 60);

  // Initial draft upload defaults to 2x (59.94 fps) while Drive already has 4x (119.88 fps)
  const inferred4x = pickBestInterpolatedDriveMatch({
    files: [
      { id: 'src_hash', name: '50ec98b1ecd4624d487cc0e263532bb6.mp4', size: '3000000' },
      { id: 'out_hash_119', name: '50ec98b1ecd4624d487cc0e263532bb6_119.88fps.mp4', size: '6500000' },
    ],
    sourceFileName: '50ec98b1ecd4624d487cc0e263532bb6.mp4',
    targetFps: 59.94,
    codec: 'h264',
    multiplier: 2,
    sourceFps: 29.97,
    sourceFpsKnown: true,
    allowInferBestMultiplier: true,
  });
  assert.equal(inferred4x.bestMatch?.id, 'out_hash_119');
  assert.equal(inferred4x.bestMatch?.parsedFps, 119.88);
  assert.equal(inferred4x.inferredMultiplier, 4);
  assert.equal(inferred4x.alternateMatch, null);

  // Extension mismatch is never auto-inferred as exact match
  const wrongExt = pickBestInterpolatedDriveMatch({
    files: [
      { id: 'out_gif', name: 'clip_120fps.gif', size: '900000' },
    ],
    sourceFileName: 'clip.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    sourceFps: 30,
    sourceFpsKnown: true,
    allowInferBestMultiplier: true,
  });
  assert.equal(wrongExt.bestMatch, null);
  assert.equal(wrongExt.alternateMatch?.id, 'out_gif');
});

test('isGoogleAuthCancellationError and formatGoogleAuthErrorMessage classify user cancellations and errors cleanly', () => {
  assert.equal(isGoogleAuthCancellationError({ code: 'auth/popup-closed-by-user' }), true);
  assert.equal(isGoogleAuthCancellationError({ code: 'auth/cancelled-popup-request' }), true);
  assert.equal(isGoogleAuthCancellationError({ code: 'auth/user-cancelled' }), true);
  assert.equal(
    isGoogleAuthCancellationError({ name: 'GoogleSignInCancelledError', isCancelled: true }),
    true
  );
  assert.equal(isGoogleAuthCancellationError(new Error('Login com o Google cancelado.')), true);
  assert.equal(isGoogleAuthCancellationError({ code: 'auth/popup-blocked' }), false);
  assert.equal(isGoogleAuthCancellationError({ code: 'auth/unauthorized-domain' }), false);

  assert.match(formatGoogleAuthErrorMessage({ code: 'auth/popup-blocked' }), /bloqueou o popup/i);
  assert.match(formatGoogleAuthErrorMessage({ code: 'auth/unauthorized-domain' }), /domínio/i);
  assert.match(formatGoogleAuthErrorMessage({ code: 'auth/network-request-failed' }), /rede/i);
  assert.equal(
    formatGoogleAuthErrorMessage({ code: 'auth/popup-closed-by-user' }),
    'Login com o Google cancelado.'
  );
});

test('playback speed helpers clamp to 0.25x-4x and evaluateComparePlaybackSync scales drift thresholds', () => {
  assert.equal(PLAYBACK_SPEED_OPTIONS[0], 0.25);
  assert.equal(PLAYBACK_SPEED_OPTIONS[PLAYBACK_SPEED_OPTIONS.length - 1], 4);
  assert.equal(clampPlaybackSpeed(0.1), 0.25);
  assert.equal(clampPlaybackSpeed(8), 4);
  assert.equal(clampPlaybackSpeed(Number.NaN), 1);
  assert.equal(clampPlaybackSpeed(1.5), 1.5);
  assert.equal(formatPlaybackSpeedLabel(0.25), '0.25x');
  assert.equal(formatPlaybackSpeedLabel(1), '1x');
  assert.equal(formatPlaybackSpeedLabel(4), '4x');

  // At 0.25x within tight 25ms drift tolerance, playbackRate stays locked at 0.25
  const slowInSync = evaluateComparePlaybackSync({
    masterTime: 2.0,
    slaveTime: 2.02,
    nowMs: 5000,
    lastSeekAtMs: 0,
    basePlaybackRate: 0.25,
  });
  assert.deepEqual(slowInSync, { action: 'none', playbackRate: 0.25 });

  // At 2x with 0.1s drift, nudges proportionally around 2x (0.1 * 1.6 = 0.16 -> 2 * 0.84 = 1.68)
  const fastNudge = evaluateComparePlaybackSync({
    masterTime: 2.0,
    slaveTime: 2.1,
    nowMs: 5000,
    lastSeekAtMs: 0,
    basePlaybackRate: 2,
  });
  assert.equal(fastNudge.action, 'nudge');
  assert.equal(fastNudge.playbackRate, 1.68);

  // At 4x, effectiveHardDrift scales up (0.16 * 2 = 0.32s) so 0.25s drift nudges rather than thrashing seeks
  const superFastNudge = evaluateComparePlaybackSync({
    masterTime: 5.0,
    slaveTime: 5.25,
    nowMs: 5000,
    lastSeekAtMs: 0,
    basePlaybackRate: 4,
  });
  assert.equal(superFastNudge.action, 'nudge');
  assert.equal(superFastNudge.playbackRate, 3);

  // Above 0.32s at 4x triggers seek back to masterTime at basePlaybackRate=4
  const superFastSeek = evaluateComparePlaybackSync({
    masterTime: 5.0,
    slaveTime: 5.4,
    nowMs: 5000,
    lastSeekAtMs: 0,
    basePlaybackRate: 4,
  });
  assert.deepEqual(superFastSeek, { action: 'seek', targetTime: 5.0, playbackRate: 4 });
});

test('seamless loop filenames, Drive matching, and library stem normalization isolate loop outputs', () => {
  assert.equal(buildOutputFileNameWithFps('drone_serra.mp4', 60, 'h264', false), 'drone_serra_60fps.mp4');
  assert.equal(buildOutputFileNameWithFps('drone_serra.mp4', 60, 'h264', true), 'drone_serra_loop_60fps.mp4');
  assert.equal(buildOutputFileNameWithFps('drone_serra_60fps.mp4', 120, 'h264', true), 'drone_serra_loop_120fps.mp4');
  assert.equal(
    buildOutputFileNameWithFps('drone_serra_loop_60fps.mp4', 120, 'h264', false),
    'drone_serra_120fps.mp4'
  );

  assert.deepEqual(parseInterpolatedOutputFileName('drone_serra_loop_60fps.mp4'), {
    stem: 'drone_serra',
    fps: 60,
    ext: 'mp4',
    seamlessLoop: true,
    trimTag: null,
  });
  assert.deepEqual(parseInterpolatedOutputFileName('drone_serra_60fps.mp4'), {
    stem: 'drone_serra',
    fps: 60,
    ext: 'mp4',
    seamlessLoop: false,
    trimTag: null,
  });
  assert.equal(normalizeLibraryStemKey('drone_serra_loop_60fps.mp4'), 'drone_serra');
  assert.equal(normalizeCanonicalLibraryStemKey('drone_serra_loop_60fps (1).mp4'), 'drone_serra');

  // Non-loop request ignores _loop_60fps.mp4, while seamlessLoop=true matches _loop_60fps.mp4 exclusively
  const files = [
    { id: 'src', name: 'clip.mp4', size: '1000000' },
    { id: 'std_60', name: 'clip_60fps.mp4', size: '2000000' },
    { id: 'loop_60', name: 'clip_loop_60fps.mp4', size: '2100000' },
  ];
  const stdPick = pickBestInterpolatedDriveMatch({
    files,
    sourceFileName: 'clip.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    seamlessLoop: false,
  });
  assert.equal(stdPick.bestMatch?.id, 'std_60');
  assert.equal(stdPick.bestMatch?.seamlessLoop, false);

  const loopPick = pickBestInterpolatedDriveMatch({
    files,
    sourceFileName: 'clip.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    seamlessLoop: true,
  });
  assert.equal(loopPick.bestMatch?.id, 'loop_60');
  assert.equal(loopPick.bestMatch?.seamlessLoop, true);

  // When seamlessLoop=true and only non-loop exists, do not treat std_60 as exact loop match
  const onlyStd = pickBestInterpolatedDriveMatch({
    files: [files[0], files[1]],
    sourceFileName: 'clip.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    seamlessLoop: true,
  });
  assert.equal(onlyStd.bestMatch, null);
  assert.equal(onlyStd.alternateMatch, null);
});

test('Colab single & worker snippets support seamlessLoop and pass Python ast.parse', () => {
  const loopJob: VideoJob = {
    ...sampleJob,
    seamlessLoop: true,
    targetFps: 60,
    multiplier: 2,
  };
  const singlePy = buildColabSnippet(loopJob, 'https://fluxo.example.com');
  assert.match(singlePy, /SEAMLESS_LOOP = True/);
  assert.match(singlePy, /create_seamless_loop_bridge_part/);
  assert.match(singlePy, /if OUTPUT_CODEC in \("h264", "mov"\):/);
  assert.match(singlePy, /-video_track_timescale/);
  assert.match(singlePy, /_enqueue_async_http/);
  assert.match(singlePy, /m\["time_base"\] == first_m\["time_base"\]/);
  assert.match(singlePy, /_loop_tag = "_loop" if SEAMLESS_LOOP else ""/);
  assert.match(singlePy, /\{_stem\}\{_trim_tag\}\{_loop_tag\}_\{_fps_lbl\}fps/);

  const workerPy = buildColabWorkerSnippet('https://fluxo.example.com');
  assert.match(workerPy, /create_seamless_loop_bridge_part_w/);
  assert.match(workerPy, /seamless_loop = bool\(job\.get\("seamlessLoop", False\)\)/);
  assert.match(workerPy, /if codec in \("h264", "mov"\):/);
  assert.match(workerPy, /-video_track_timescale/);
  assert.match(workerPy, /_enqueue_async_http_w/);
  assert.match(workerPy, /m\["time_base"\] == first_m\["time_base"\]/);

  const pyCheck = spawnSync(
    'python3',
    [
      '-c',
      'import ast, sys; ast.parse(sys.stdin.read())',
    ],
    { input: singlePy, encoding: 'utf8' }
  );
  assert.equal(pyCheck.status, 0, pyCheck.stderr);

  const pyWorkerCheck = spawnSync(
    'python3',
    [
      '-c',
      'import ast, sys; ast.parse(sys.stdin.read())',
    ],
    { input: workerPy, encoding: 'utf8' }
  );
  assert.equal(pyWorkerCheck.status, 0, pyWorkerCheck.stderr);
});

test('trim helpers normalize ranges, scale frame specs, format cut filenames, and isolate Drive matches', () => {
  const full = normalizeTrimRange(12, 0, 12);
  assert.equal(full.enabled, false);
  assert.equal(full.effectiveDurationSec, 12);

  const cut = normalizeTrimRange(12, 2.5, 8.0);
  assert.equal(cut.enabled, true);
  assert.equal(cut.startSec, 2.5);
  assert.equal(cut.endSec, 8);
  assert.equal(cut.effectiveDurationSec, 5.5);
  assert.equal(formatTrimTimestamp(2.5), '0:02.5');
  assert.equal(formatTrimTag(cut), '2.5s-8s');

  const specs = calculateTargetSpecs({
    sourceFps: 30,
    multiplier: 2,
    durationSec: 12,
    width: 1920,
    height: 1080,
    engine: 'rife-v4.25',
    codec: 'h264',
    crf: 16,
    trimStartSec: 2.5,
    trimEndSec: 8,
  });
  assert.equal(specs.inputFrames, 165);
  assert.equal(specs.outputFrames, 330);

  assert.equal(
    buildOutputFileNameWithFps('drone_serra.mp4', 60, 'h264', false, {
      durationSec: 12,
      trimStartSec: 2.5,
      trimEndSec: 8,
    }),
    'drone_serra_cut_2.5s-8s_60fps.mp4'
  );
  assert.equal(
    buildOutputFileNameWithFps('drone_serra_cut_1s-3s_loop_60fps.mp4', 120, 'h264', true, {
      durationSec: 12,
      trimStartSec: 2.5,
      trimEndSec: 8,
    }),
    'drone_serra_cut_2.5s-8s_loop_120fps.mp4'
  );

  assert.deepEqual(parseInterpolatedOutputFileName('drone_serra_cut_2.5s-8s_loop_60fps.mp4'), {
    stem: 'drone_serra',
    fps: 60,
    ext: 'mp4',
    seamlessLoop: true,
    trimTag: '2.5s-8s',
  });
  assert.equal(normalizeLibraryStemKey('drone_serra_cut_2.5s-8s_loop_60fps.mp4'), 'drone_serra');

  const driveFiles = [
    { id: 'full_60', name: 'clip_60fps.mp4', size: '3000000' },
    { id: 'cut_60', name: 'clip_cut_2.5s-8s_60fps.mp4', size: '1400000' },
    { id: 'cut_loop_60', name: 'clip_cut_2.5s-8s_loop_60fps.mp4', size: '1500000' },
  ];

  const matchedCut = pickBestInterpolatedDriveMatch({
    files: driveFiles,
    sourceFileName: 'clip.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    seamlessLoop: false,
    durationSec: 12,
    trimStartSec: 2.5,
    trimEndSec: 8,
  });
  assert.equal(matchedCut.bestMatch?.id, 'cut_60');
  assert.equal(matchedCut.bestMatch?.trimTag, '2.5s-8s');

  const matchedCutLoop = pickBestInterpolatedDriveMatch({
    files: driveFiles,
    sourceFileName: 'clip.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    seamlessLoop: true,
    durationSec: 12,
    trimStartSec: 2.5,
    trimEndSec: 8,
  });
  assert.equal(matchedCutLoop.bestMatch?.id, 'cut_loop_60');

  // Requesting a different trim range must never match full_60 or cut_60
  const missedCut = pickBestInterpolatedDriveMatch({
    files: driveFiles,
    sourceFileName: 'clip.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    seamlessLoop: false,
    durationSec: 12,
    trimStartSec: 1,
    trimEndSec: 5,
  });
  assert.equal(missedCut.bestMatch, null);
  assert.equal(missedCut.alternateMatch, null);

  assert.notEqual(
    buildAutoDriveReconcileKey(sampleJob),
    buildAutoDriveReconcileKey({ ...sampleJob, trimStartSec: 2.5, trimEndSec: 8 })
  );
  assert.match(
    formatCompletionSummary({ ...sampleJob, trimStartSec: 2.5, trimEndSec: 8 }),
    /120 fps · H264 · corte 0:02\.5–0:08\.0/
  );
});

test('Colab single & worker snippets support trimStartSec/trimEndSec and pass Python ast.parse', () => {
  const trimmedJob: VideoJob = {
    ...sampleJob,
    durationSec: 20,
    trimStartSec: 2.5,
    trimEndSec: 8.25,
    seamlessLoop: true,
    targetFps: 60,
    multiplier: 2,
  };
  const singlePy = buildColabSnippet(trimmedJob, 'https://fluxo.example.com');
  assert.match(singlePy, /TRIM_START_SEC = 2\.5/);
  assert.match(singlePy, /TRIM_END_SEC = 8\.25/);
  assert.match(singlePy, /if is_trimmed:/);
  assert.match(singlePy, /fast_copy_ok =/);
  assert.match(singlePy, /and not is_trimmed/);

  const workerPy = buildColabWorkerSnippet('https://fluxo.example.com');
  assert.match(workerPy, /job\.get\("trimStartSec"\)/);
  assert.match(workerPy, /job\.get\("trimEndSec"\)/);
  assert.match(workerPy, /_trim_tag = f"_cut_/);

  const pyCheck = spawnSync(
    'python3',
    ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'],
    { input: singlePy, encoding: 'utf8' }
  );
  assert.equal(pyCheck.status, 0, pyCheck.stderr);

  const pyWorkerCheck = spawnSync(
    'python3',
    ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'],
    { input: workerPy, encoding: 'utf8' }
  );
  assert.equal(pyWorkerCheck.status, 0, pyWorkerCheck.stderr);
});

test('shouldUseSmoothFramePlayer, selectSampledFrameIndices, computeSmoothCachePlan, and findFrameIndexAtTime handle high-FPS short clips', () => {
  // 1s @ 48fps: native at 1x/2x, smooth frame buffer at 3x (144fps) & 4x (192fps)
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 1, videoFps: 48, playbackSpeed: 1 }), false);
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 1, videoFps: 48, playbackSpeed: 2 }), false);
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 1, videoFps: 48, playbackSpeed: 3 }), true);
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 1, videoFps: 48, playbackSpeed: 4 }), true);

  // 1s @ 266fps: proactive smooth frame buffer across all playback speeds (0.25x–4x)
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 1, videoFps: 266, playbackSpeed: 0.25 }), true);
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 1, videoFps: 266, playbackSpeed: 0.5 }), true);
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 1, videoFps: 266, playbackSpeed: 1 }), true);

  // GIFs stay native <img>; long videos stay native unless stall fallback activates <= 15s
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 1, videoFps: 266, playbackSpeed: 1, isGif: true }), false);
  assert.equal(shouldUseSmoothFramePlayer({ durationSec: 30, videoFps: 266, playbackSpeed: 4 }), false);
  assert.equal(
    shouldUseSmoothFramePlayer({ durationSec: 12, videoFps: 60, playbackSpeed: 1, stalledDetected: true }),
    true
  );

  // Frame sampling keeps all 48 frames for 1s @ 48fps, samples 120 evenly from 266 frames within pixel budget
  const sampled48 = selectSampledFrameIndices(48, 1);
  assert.equal(sampled48.length, 48);
  assert.equal(sampled48[0], 0);
  assert.equal(sampled48[47], 47);

  const sampled266 = selectSampledFrameIndices(266, 1);
  assert.equal(sampled266.length, 120);
  assert.equal(sampled266[0], 0);
  assert.equal(sampled266[119], 265);
  for (let i = 1; i < sampled266.length; i += 1) {
    assert.ok(sampled266[i] > sampled266[i - 1]);
  }

  const plan720p266 = computeSmoothCachePlan(1280, 720, 266, 1);
  assert.equal(plan720p266.targetFrameCount, 120);
  assert.ok(plan720p266.resizeWidth % 2 === 0 && plan720p266.resizeHeight % 2 === 0);
  assert.ok(plan720p266.resizeWidth * plan720p266.resizeHeight * plan720p266.targetFrameCount <= 25_000_000);

  const ptsList = [{ ptsSec: 0 }, { ptsSec: 0.25 }, { ptsSec: 0.5 }, { ptsSec: 0.75 }];
  assert.equal(findFrameIndexAtTime(ptsList, 0), 0);
  assert.equal(findFrameIndexAtTime(ptsList, 0.24), 0);
  assert.equal(findFrameIndexAtTime(ptsList, 0.25), 1);
  assert.equal(findFrameIndexAtTime(ptsList, 0.6), 2);
  assert.equal(findFrameIndexAtTime(ptsList, 5), 3);
});

test('parseMp4VideoSamples demuxes real 48fps and 266fps H.264 MP4 containers accurately', () => {
  const ffCheck = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (ffCheck.status !== 0) return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxo-mp4-test-'));
  try {
    const out48 = path.join(tmpDir, 'clip_48.mp4');
    const out266 = path.join(tmpDir, 'clip_266.mp4');

    const r1 = spawnSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x180:rate=48', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '12', out48],
      { encoding: 'utf8' }
    );
    assert.equal(r1.status, 0, r1.stderr);

    const r2 = spawnSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=266', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '48', '-bf', '0', out266],
      { encoding: 'utf8' }
    );
    assert.equal(r2.status, 0, r2.stderr);

    const buf48 = fs.readFileSync(out48);
    const ab48 = buf48.buffer.slice(buf48.byteOffset, buf48.byteOffset + buf48.byteLength);
    const parsed48 = parseMp4VideoSamples(ab48);
    assert.ok(parsed48, 'expected parsed 48fps MP4 track');
    assert.equal(parsed48.width, 320);
    assert.equal(parsed48.height, 180);
    assert.match(parsed48.codec, /^avc1\.[0-9a-f]{6}$/);
    assert.equal(parsed48.samples.length, 48);
    assert.ok(parsed48.durationSec >= 0.95 && parsed48.durationSec <= 1.05);
    assert.equal(parsed48.samples[0].isKey, true);
    for (const s of parsed48.samples) {
      assert.ok(s.offset > 0 && s.size > 0 && s.offset + s.size <= buf48.byteLength);
      assert.ok(s.ptsSec >= 0 && Number.isFinite(s.ptsSec));
    }

    const buf266 = fs.readFileSync(out266);
    const ab266 = buf266.buffer.slice(buf266.byteOffset, buf266.byteOffset + buf266.byteLength);
    const parsed266 = parseMp4VideoSamples(ab266);
    assert.ok(parsed266, 'expected parsed 266fps MP4 track');
    assert.equal(parsed266.width, 320);
    assert.equal(parsed266.height, 240);
    assert.match(parsed266.codec, /^avc1\.[0-9a-f]{6}$/);
    assert.equal(parsed266.samples.length, 266);
    assert.ok(parsed266.fps >= 250 && parsed266.fps <= 275);
    assert.ok(parsed266.description.length > 8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseInterpolationTargetInput distinguishes "x" multipliers from exact target FPS inputs', () => {
  const prefixMult = parseInterpolationTargetInput('x3', 24);
  assert.equal(prefixMult.valid, true);
  if (prefixMult.valid) {
    assert.equal(prefixMult.mode, 'multiplier');
    assert.equal(prefixMult.multiplier, 3);
    assert.equal(prefixMult.targetFps, 72);
  }

  const decimalCommaMult = parseInterpolationTargetInput('x2,5', 24);
  assert.equal(decimalCommaMult.valid, true);
  if (decimalCommaMult.valid) {
    assert.equal(decimalCommaMult.mode, 'multiplier');
    assert.equal(decimalCommaMult.multiplier, 2.5);
    assert.equal(decimalCommaMult.targetFps, 60);
  }

  const suffixMult = parseInterpolationTargetInput('3.5x', 20);
  assert.equal(suffixMult.valid, true);
  if (suffixMult.valid) {
    assert.equal(suffixMult.mode, 'multiplier');
    assert.equal(suffixMult.multiplier, 3.5);
    assert.equal(suffixMult.targetFps, 70);
  }

  const exactFps = parseInterpolationTargetInput('60', 24);
  assert.equal(exactFps.valid, true);
  if (exactFps.valid) {
    assert.equal(exactFps.mode, 'fps');
    assert.equal(exactFps.targetFps, 60);
    assert.equal(exactFps.multiplier, 2.5);
  }

  const exactFpsWithUnit = parseInterpolationTargetInput('144 fps', 30);
  assert.equal(exactFpsWithUnit.valid, true);
  if (exactFpsWithUnit.valid) {
    assert.equal(exactFpsWithUnit.mode, 'fps');
    assert.equal(exactFpsWithUnit.targetFps, 144);
    assert.equal(exactFpsWithUnit.multiplier, 4.8);
  }

  const invalidOutOfRange = parseInterpolationTargetInput('900', 30);
  assert.equal(invalidOutOfRange.valid, false);

  const invalidEmpty = parseInterpolationTargetInput('   ', 30);
  assert.equal(invalidEmpty.valid, false);

  const invalidX = parseInterpolationTargetInput('x', 30);
  assert.equal(invalidX.valid, false);
});

test('calculateTargetSpecs honors exact FPS mode and non-power-of-2 multipliers cleanly', () => {
  const exactSpecs = calculateTargetSpecs({
    sourceFps: 24,
    multiplier: 2,
    targetFps: 60,
    targetMode: 'fps',
    durationSec: 10,
    width: 1920,
    height: 1080,
    engine: 'rife-v4.25',
    codec: 'h264',
    crf: 16,
  });

  assert.equal(exactSpecs.resolvedMode, 'fps');
  assert.equal(exactSpecs.targetFps, 60);
  assert.equal(exactSpecs.resolvedMultiplier, 2.5);
  assert.equal(exactSpecs.outputFrames, 600);

  const multSpecs = calculateTargetSpecs({
    sourceFps: 30,
    multiplier: 3,
    targetMode: 'multiplier',
    durationSec: 10,
    width: 1920,
    height: 1080,
    engine: 'rife-v4.25',
    codec: 'h264',
    crf: 16,
  });

  assert.equal(multSpecs.resolvedMode, 'multiplier');
  assert.equal(multSpecs.resolvedMultiplier, 3);
  assert.equal(multSpecs.targetFps, 90);
  assert.equal(multSpecs.outputFrames, 900);

  assert.equal(computeRifeExpForMultiplier(0.5), 0);
  assert.equal(computeRifeExpForMultiplier(1), 0);
  assert.equal(computeRifeExpForMultiplier(2.5), 2);
  assert.equal(computeRifeExpForMultiplier(3), 2);
  assert.equal(computeRifeExpForMultiplier(5), 3);
  assert.equal(formatMultiplierLabel(2), '2x');
  assert.equal(formatMultiplierLabel(2.5), '2.5x');
  assert.equal(formatFpsLabel(60), '60');
  assert.equal(normalizeInterpolationMultiplier(99, 2), 16);
});

test('buildColabSnippet and buildColabWorkerSnippet emit valid Python with FLUXO_PIPE_IN_FPS and exact FPS support', () => {
  const customJob: VideoJob = {
    ...sampleJob,
    sourceFps: 24,
    multiplier: 2.5,
    targetFps: 60,
    targetMode: 'fps',
    seamlessLoop: true,
  };

  const singlePy = buildColabSnippet(customJob, 'https://example.com');
  const workerPy = buildColabWorkerSnippet('https://example.com', 'tok_user_123');

  assert.match(singlePy, /TARGET_MODE = "fps"/);
  assert.match(singlePy, /TARGET_FPS = 60/);
  assert.match(singlePy, /FLUXO_PIPE_IN_FPS/);
  assert.match(singlePy, /log_cb=_loop_log/);

  assert.match(workerPy, /FLUXO_PIPE_IN_FPS/);
  assert.match(workerPy, /target_mode == "fps"/);
  assert.match(workerPy, /log_cb=_loop_log_w/);
  assert.doesNotMatch(workerPy, /log_cb=_loop_log[,)]/);

  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (pyCheck.status === 0) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxo-pycheck-'));
    try {
      const fSingle = path.join(tmpDir, 'single.py');
      const fWorker = path.join(tmpDir, 'worker.py');
      fs.writeFileSync(fSingle, singlePy, 'utf8');
      fs.writeFileSync(fWorker, workerPy, 'utf8');
      const res = spawnSync('python3', ['-m', 'py_compile', fSingle, fWorker], {
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('canCompareJobMedia and resolveCompareLayoutMode enable side-by-side comparison for GIF-derived media', () => {
  assert.equal(
    canCompareJobMedia({
      hasRealResult: true,
      hasUploadedSource: true,
      hasAvailableSource: true,
    }),
    true
  );
  assert.equal(
    canCompareJobMedia({
      hasRealResult: false,
      hasUploadedSource: true,
      hasAvailableSource: true,
    }),
    false
  );
  assert.equal(
    canCompareJobMedia({
      hasRealResult: true,
      hasUploadedSource: false,
      hasAvailableSource: true,
    }),
    false
  );
  assert.equal(
    canCompareJobMedia({
      hasRealResult: true,
      hasUploadedSource: true,
      hasAvailableSource: false,
    }),
    false
  );

  assert.equal(resolveCompareLayoutMode(true, false), 'side_by_side');
  assert.equal(resolveCompareLayoutMode(true, true), 'side_by_side');
  assert.equal(resolveCompareLayoutMode(false, true), 'side_by_side');
  assert.equal(resolveCompareLayoutMode(false, false), 'split');
});
