import type {
  ColabGpuHardwareDetails,
  ColabRuntimeInfo,
  ColabRuntimeSpec,
} from '../types/interpolation.ts';

function generateHexSuffix(byteCount = 6): string {
  const bytes = new Uint8Array(byteCount);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `${generateHexSuffix(4)}-${generateHexSuffix(2)}-${generateHexSuffix(2)}-${generateHexSuffix(2)}-${generateHexSuffix(6)}`;
}

export const COLAB_MCP_ENDPOINT = 'https://colaboratory.googleapis.com/mcp';
export const COLAB_OAUTH_SCOPE = 'https://www.googleapis.com/auth/colaboratory';

const GPU_PRIORITY = ['T4', 'L4', 'V100', 'P100', 'A100', 'H100', 'G2'];

export interface McpToolCallResult {
  content?: Array<{ type?: string; text?: string }>;
  structured_content?: Record<string, unknown>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export class ColabMcpError extends Error {
  code?: number;
  status?: number;

  constructor(message: string, opts?: { code?: number; status?: number }) {
    super(message);
    this.name = 'ColabMcpError';
    this.code = opts?.code;
    this.status = opts?.status;
  }
}

export function isAiStudioOrPrivateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return true;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^ais-(?:dev|pre)-/.test(host)
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function isReusableDeadlineOrTransientError(message: string): boolean {
  const upper = message.toUpperCase();
  return (
    upper.includes('DEADLINE_EXCEEDED') ||
    upper.includes('UNAVAILABLE') ||
    upper.includes('TIMEOUT') ||
    upper.includes('TIMED OUT') ||
    upper.includes('TERMINATED') ||
    upper.includes('ABORTED') ||
    upper.includes('FETCH FAILED') ||
    upper.includes('ECONNRESET') ||
    upper.includes('ECONNABORTED') ||
    upper.includes('ETIMEDOUT') ||
    upper.includes('EPIPE') ||
    upper.includes('UND_ERR') ||
    upper.includes('SOCKET') ||
    upper.includes('OTHER SIDE CLOSED') ||
    upper.includes('CONNECTION CLOSED') ||
    upper.includes('502') ||
    upper.includes('503') ||
    upper.includes('504')
  );
}

export const COLAB_KEEPALIVE_INTERVAL_MS = 45_000;
export const COLAB_SILENT_TIMEOUT_MS = 600_000;
export const COLAB_KEEPALIVE_PYTHON = 'import time; print("ff_keepalive", int(time.time()))';

function sanitizeColabJobSlug(jobId: string): string {
  return jobId.replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
}

export function buildDetachedColabLauncher(pythonCode: string, jobId: string): string {
  const safeJob = sanitizeColabJobSlug(jobId);
  const b64 = Buffer.from(pythonCode, 'utf8').toString('base64');
  return [
    'import base64, glob, os, subprocess, sys, time',
    '_base_dir = "/content" if os.path.isdir("/content") else "."',
    `for _old in glob.glob(os.path.join(_base_dir, "_fluxo_*")):`,
    '    try:',
    '        if time.time() - os.path.getmtime(_old) > 86400:',
    '            os.remove(_old)',
    '    except Exception:',
    '        pass',
    `_script_path = os.path.join(_base_dir, "_fluxo_${safeJob}.py")`,
    `_log_path = os.path.join(_base_dir, "_fluxo_${safeJob}.log")`,
    `with open(_script_path, "wb") as _sf:`,
    `    _sf.write(base64.b64decode("${b64}"))`,
    '_log_fh = open(_log_path, "wb")',
    '_proc = subprocess.Popen(',
    '    [sys.executable, "-u", _script_path],',
    '    stdin=subprocess.DEVNULL,',
    '    stdout=_log_fh,',
    '    stderr=subprocess.STDOUT,',
    '    cwd=_base_dir,',
    '    start_new_session=True,',
    '    close_fds=True,',
    ')',
    '_log_fh.close()',
    'time.sleep(1.5)',
    '_rc = _proc.poll()',
    'if _rc is not None:',
    '    try:',
    '        with open(_log_path, "r", encoding="utf-8", errors="ignore") as _lf:',
    '            _tail = _lf.read()[-800:].strip()',
    '    except Exception:',
    '        _tail = ""',
    '    raise RuntimeError(f"Pipeline Colab encerrou na inicializacao (codigo {_rc}): {_tail}")',
    'print(f"FLUXO_LAUNCHED:{_proc.pid}")',
  ].join('\n');
}

export interface ColabRemoteLogEntry {
  seq: number;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export interface ColabRemoteStatePayload {
  seq: number;
  status?: 'running' | 'completed' | 'error';
  stage?: string;
  progressPercent?: number;
  currentFrame?: number;
  totalTargetFrames?: number;
  processingFps?: number;
  etaSeconds?: number | null;
  gpuName?: string | null;
  vramUsedMb?: number | null;
  vramTotalMb?: number | null;
  sourceFps?: number | null;
  currentPart?: number | null;
  totalParts?: number | null;
  errorMessage?: string | null;
  resultDriveFileId?: string | null;
  resultFileName?: string | null;
  resultSizeBytes?: number | null;
  logs?: ColabRemoteLogEntry[];
  updatedAtMs?: number;
}

export interface ColabProcessCheckResult {
  alive: boolean;
  pid?: string;
  deadTail?: string;
  state: ColabRemoteStatePayload | null;
}

export function buildColabProcessCheckPython(jobId: string): string {
  const safeJob = sanitizeColabJobSlug(jobId);
  return [
    'import json, os',
    '_base_dir = "/content" if os.path.isdir("/content") else "."',
    `_target = "_fluxo_${safeJob}.py"`,
    `_log_path = os.path.join(_base_dir, "_fluxo_${safeJob}.log")`,
    `_state_path = os.path.join(_base_dir, "_fluxo_state_${safeJob}.json")`,
    'try:',
    '    if os.path.exists(_state_path):',
    '        with open(_state_path, "r", encoding="utf-8", errors="ignore") as _sf:',
    '            _state_obj = json.load(_sf)',
    '        print("FLUXO_STATE_JSON:" + json.dumps(_state_obj, ensure_ascii=False))',
    'except Exception:',
    '    pass',
    '_alive_pid = None',
    'for _entry in os.listdir("/proc"):',
    '    if not _entry.isdigit():',
    '        continue',
    '    try:',
    '        with open(f"/proc/{_entry}/cmdline", "rb") as _cf:',
    '            _cmd = _cf.read().decode("utf-8", errors="ignore")',
    '        if _target in _cmd:',
    '            with open(f"/proc/{_entry}/status", "r", encoding="utf-8", errors="ignore") as _stf:',
    '                _st = _stf.read()',
    '            if "State:\\tZ" not in _st and "State:\\tX" not in _st:',
    '                _alive_pid = _entry',
    '                break',
    '    except Exception:',
    '        continue',
    'if _alive_pid:',
    '    print(f"FLUXO_PROC_ALIVE:{_alive_pid}")',
    'else:',
    '    _tail = ""',
    '    try:',
    '        with open(_log_path, "r", encoding="utf-8", errors="ignore") as _lf:',
    '            _tail = _lf.read()[-500:].strip()',
    '    except Exception:',
    '        pass',
    '    print("FLUXO_PROC_DEAD:" + _tail)',
  ].join('\n');
}

export function parseColabProcessCheckOutput(stdout: string): ColabProcessCheckResult {
  let state: ColabRemoteStatePayload | null = null;
  let alive = false;
  let pid: string | undefined;
  let deadTail: string | undefined;

  const lines = stdout.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('FLUXO_STATE_JSON:')) {
      const jsonPart = trimmed.slice('FLUXO_STATE_JSON:'.length).trim();
      try {
        const raw = JSON.parse(jsonPart) as Record<string, unknown>;
        if (raw && typeof raw === 'object' && typeof raw.seq === 'number' && Number.isFinite(raw.seq)) {
          const validLogs: ColabRemoteLogEntry[] = Array.isArray(raw.logs)
            ? raw.logs
                .filter(
                  (item): item is Record<string, unknown> =>
                    Boolean(item) && typeof item === 'object' && typeof (item as Record<string, unknown>).message === 'string'
                )
                .map((item) => {
                  const lvl = String(item.level || 'info');
                  const level: ColabRemoteLogEntry['level'] =
                    lvl === 'warn' || lvl === 'error' || lvl === 'success' ? lvl : 'info';
                  return {
                    seq: typeof item.seq === 'number' && Number.isFinite(item.seq) ? item.seq : 0,
                    level,
                    message: String(item.message).trim(),
                  };
                })
                .filter((item) => item.message.length > 0)
            : [];

          const rawStatus = typeof raw.status === 'string' ? raw.status : undefined;
          const status: ColabRemoteStatePayload['status'] =
            rawStatus === 'running' || rawStatus === 'completed' || rawStatus === 'error' ? rawStatus : undefined;

          state = {
            seq: raw.seq,
            status,
            stage: typeof raw.stage === 'string' ? raw.stage : undefined,
            progressPercent: typeof raw.progressPercent === 'number' && Number.isFinite(raw.progressPercent) ? raw.progressPercent : undefined,
            currentFrame: typeof raw.currentFrame === 'number' && Number.isFinite(raw.currentFrame) ? raw.currentFrame : undefined,
            totalTargetFrames: typeof raw.totalTargetFrames === 'number' && Number.isFinite(raw.totalTargetFrames) ? raw.totalTargetFrames : undefined,
            processingFps: typeof raw.processingFps === 'number' && Number.isFinite(raw.processingFps) ? raw.processingFps : undefined,
            etaSeconds: raw.etaSeconds === null ? null : (typeof raw.etaSeconds === 'number' && Number.isFinite(raw.etaSeconds) ? raw.etaSeconds : undefined),
            gpuName: typeof raw.gpuName === 'string' ? raw.gpuName : raw.gpuName === null ? null : undefined,
            vramUsedMb: typeof raw.vramUsedMb === 'number' && Number.isFinite(raw.vramUsedMb) ? raw.vramUsedMb : raw.vramUsedMb === null ? null : undefined,
            vramTotalMb: typeof raw.vramTotalMb === 'number' && Number.isFinite(raw.vramTotalMb) ? raw.vramTotalMb : raw.vramTotalMb === null ? null : undefined,
            sourceFps: typeof raw.sourceFps === 'number' && Number.isFinite(raw.sourceFps) ? raw.sourceFps : raw.sourceFps === null ? null : undefined,
            currentPart: typeof raw.currentPart === 'number' && Number.isFinite(raw.currentPart) ? raw.currentPart : raw.currentPart === null ? null : undefined,
            totalParts: typeof raw.totalParts === 'number' && Number.isFinite(raw.totalParts) ? raw.totalParts : raw.totalParts === null ? null : undefined,
            errorMessage: typeof raw.errorMessage === 'string' ? raw.errorMessage : raw.errorMessage === null ? null : undefined,
            resultDriveFileId: typeof raw.resultDriveFileId === 'string' ? raw.resultDriveFileId : raw.resultDriveFileId === null ? null : undefined,
            resultFileName: typeof raw.resultFileName === 'string' ? raw.resultFileName : raw.resultFileName === null ? null : undefined,
            resultSizeBytes: typeof raw.resultSizeBytes === 'number' && Number.isFinite(raw.resultSizeBytes) ? raw.resultSizeBytes : raw.resultSizeBytes === null ? null : undefined,
            logs: validLogs,
            updatedAtMs: typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : undefined,
          };
        }
      } catch {
        // Ignore malformed JSON snapshot line
      }
    } else if (trimmed.startsWith('FLUXO_PROC_ALIVE:')) {
      alive = true;
      pid = trimmed.slice('FLUXO_PROC_ALIVE:'.length).trim() || undefined;
    }
  }

  if (!alive) {
    const markerIdx = stdout.indexOf('FLUXO_PROC_DEAD:');
    if (markerIdx !== -1) {
      deadTail = stdout
        .slice(markerIdx + 'FLUXO_PROC_DEAD:'.length)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(-260);
    }
  }

  return { alive, pid, deadTail, state };
}

export type ColabMonitorDecision = 'ok' | 'runtime_dead' | 'silent_timeout';

export function evaluateColabSilentWatchdog(params: {
  silentMs: number;
  runtimeState?: string | null;
  timeoutMs?: number;
}): ColabMonitorDecision {
  const stateUpper = (params.runtimeState || '').toUpperCase();
  if (stateUpper === 'ERROR' || stateUpper === 'DELETING' || stateUpper === 'TERMINATED') {
    return 'runtime_dead';
  }
  const threshold = params.timeoutMs ?? COLAB_SILENT_TIMEOUT_MS;
  if (params.silentMs > threshold) {
    return 'silent_timeout';
  }
  return 'ok';
}

export function shouldMonitorActiveColabAfterError(params: {
  errorMessage: string;
  execStartedAtMs: number;
  lastWebhookAtMs: number;
  currentStage: string;
}): boolean {
  if (!isReusableDeadlineOrTransientError(params.errorMessage)) {
    return false;
  }
  if (params.lastWebhookAtMs >= params.execStartedAtMs) {
    return true;
  }
  return params.currentStage !== 'idle' && params.currentStage !== 'connecting_gpu';
}

export function parseMcpRpcResponse(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new ColabMcpError('Resposta vazia do servidor Google Colab MCP.');
  }

  let parsed: Record<string, unknown> | null = null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const jsonVal = JSON.parse(trimmed) as Record<string, unknown> | Array<Record<string, unknown>>;
    parsed = Array.isArray(jsonVal) ? jsonVal[jsonVal.length - 1] ?? null : jsonVal;
  } else {
    // Parse Streamable HTTP SSE ("event: message\ndata: {...}")
    const dataPayloads: Array<Record<string, unknown>> = [];
    let currentDataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        currentDataLines.push(line.slice(5).trimStart());
      } else if (line.trim() === '' && currentDataLines.length > 0) {
        const chunk = currentDataLines.join('\n').trim();
        currentDataLines = [];
        if (chunk && chunk !== '[DONE]') {
          try {
            dataPayloads.push(JSON.parse(chunk) as Record<string, unknown>);
          } catch {
            // Ignore non-JSON heartbeat lines
          }
        }
      }
    }
    if (currentDataLines.length > 0) {
      const chunk = currentDataLines.join('\n').trim();
      if (chunk && chunk !== '[DONE]') {
        try {
          dataPayloads.push(JSON.parse(chunk) as Record<string, unknown>);
        } catch {
          // Ignore non-JSON trailing chunk
        }
      }
    }
    parsed = dataPayloads[dataPayloads.length - 1] ?? null;
  }

  if (!parsed) {
    throw new ColabMcpError('Não foi possível interpretar a resposta JSON-RPC do Colab MCP.');
  }

  if (parsed.error && typeof parsed.error === 'object') {
    const errObj = parsed.error as { code?: number; message?: string };
    throw new ColabMcpError(errObj.message || 'Erro JSON-RPC no Google Colab MCP.', {
      code: typeof errObj.code === 'number' ? errObj.code : undefined,
    });
  }

  return parsed;
}

export function extractStructuredContent(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== 'object') return {};
  const res = result as McpToolCallResult & Record<string, unknown>;
  if (res.structured_content && typeof res.structured_content === 'object') {
    return res.structured_content;
  }
  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  if (Array.isArray(res.content)) {
    for (const item of res.content) {
      if (typeof item?.text === 'string' && item.text.trim().startsWith('{')) {
        try {
          return JSON.parse(item.text) as Record<string, unknown>;
        } catch {
          // Ignore non-JSON text
        }
      }
    }
  }
  return res;
}

export function extractTextContent(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const res = result as McpToolCallResult;
  if (!Array.isArray(res.content)) return '';
  return res.content
    .map((item) => (typeof item?.text === 'string' ? item.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function normalizeRuntimeSpecs(rawSpecs: unknown): ColabRuntimeSpec[] {
  if (!Array.isArray(rawSpecs)) return [];
  const specs: ColabRuntimeSpec[] = [];
  for (const item of rawSpecs) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const key = (obj.key && typeof obj.key === 'object' ? obj.key : obj) as Record<string, unknown>;
    const variant = String(key.variant || '');
    const accelerator = String(key.accelerator || 'NONE');
    const shape = String(key.shape || 'SHAPE_STANDARD');
    const eligible = obj.eligible !== false;
    if (!variant) continue;
    specs.push({ variant, accelerator, shape, eligible });
  }
  return specs;
}

export function normalizeRuntimes(rawRuntimes: unknown): ColabRuntimeInfo[] {
  if (!Array.isArray(rawRuntimes)) return [];
  const list: ColabRuntimeInfo[] = [];
  for (const item of rawRuntimes) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const spec = (obj.runtimeSpec && typeof obj.runtimeSpec === 'object'
      ? obj.runtimeSpec
      : obj) as Record<string, unknown>;
    const conn = (obj.connectionInfo && typeof obj.connectionInfo === 'object'
      ? obj.connectionInfo
      : null) as Record<string, unknown> | null;
    const name = String(obj.name || '');
    if (!name) continue;
    list.push({
      name,
      variant: String(spec.variant || ''),
      accelerator: String(spec.accelerator || 'NONE'),
      shape: String(spec.shape || 'SHAPE_STANDARD'),
      state: typeof obj.state === 'string' ? obj.state : undefined,
      expireTime: typeof conn?.expireTime === 'string' ? conn.expireTime : undefined,
    });
  }
  return list;
}

export function selectGpuSpecs(specs: ColabRuntimeSpec[]): ColabRuntimeSpec[] {
  const gpuSpecs = specs.filter(
    (s) =>
      s.eligible &&
      (s.variant.toUpperCase().includes('GPU') ||
        (s.accelerator && s.accelerator.toUpperCase() !== 'NONE'))
  );
  return gpuSpecs.sort((a, b) => {
    const ia = GPU_PRIORITY.indexOf(a.accelerator.toUpperCase());
    const ib = GPU_PRIORITY.indexOf(b.accelerator.toUpperCase());
    const pa = ia === -1 ? 99 : ia;
    const pb = ib === -1 ? 99 : ib;
    if (pa !== pb) return pa - pb;
    const shapeA = a.shape.includes('STANDARD') ? 0 : 1;
    const shapeB = b.shape.includes('STANDARD') ? 0 : 1;
    return shapeA - shapeB;
  });
}

export function buildColabSiteUrl(email?: string | null): string {
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return 'https://colab.research.google.com/';
  }
  return `https://colab.research.google.com/?authuser=${encodeURIComponent(cleanEmail)}`;
}

export const COLAB_GPU_INSPECT_PYTHON = `
import json, os, re, shutil, subprocess

payload = {
    "gpuName": None,
    "vramTotalMb": None,
    "vramUsedMb": None,
    "vramFreeMb": None,
    "gpuUtilPercent": None,
    "temperatureC": None,
    "driverVersion": None,
    "cudaVersion": None,
    "ramTotalMb": None,
    "ramUsedMb": None,
    "diskFreeGb": None,
    "nvencSupported": None,
    "activeProcesses": [],
}

def to_int(val):
    try:
        return int(round(float(str(val).strip())))
    except Exception:
        return None

try:
    out = subprocess.check_output(
        [
            "nvidia-smi",
            "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu,driver_version",
            "--format=csv,noheader,nounits",
        ],
        text=True,
        timeout=8,
    ).strip()
    if out:
        line = out.splitlines()[0]
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 7:
            payload["gpuName"] = parts[0] or None
            payload["vramTotalMb"] = to_int(parts[1])
            payload["vramUsedMb"] = to_int(parts[2])
            payload["vramFreeMb"] = to_int(parts[3])
            payload["gpuUtilPercent"] = to_int(parts[4])
            payload["temperatureC"] = to_int(parts[5])
            payload["driverVersion"] = parts[6] or None
except Exception:
    pass

try:
    smi_full = subprocess.check_output(["nvidia-smi"], text=True, timeout=6)
    m = re.search(r"CUDA Version:\\s*([0-9.]+)", smi_full)
    if m:
        payload["cudaVersion"] = m.group(1)
except Exception:
    pass

if not payload["cudaVersion"]:
    try:
        import torch
        if getattr(torch.version, "cuda", None):
            payload["cudaVersion"] = str(torch.version.cuda)
    except Exception:
        pass

try:
    procs_out = subprocess.check_output(
        [
            "nvidia-smi",
            "--query-compute-apps=pid,process_name,used_memory",
            "--format=csv,noheader,nounits",
        ],
        text=True,
        timeout=6,
    ).strip()
    if procs_out:
        procs = []
        for row in procs_out.splitlines():
            cols = [c.strip() for c in row.split(",")]
            if len(cols) >= 3 and cols[0]:
                pname = os.path.basename(cols[1]) or cols[1]
                procs.append(f"{pname} (PID {cols[0]} · {cols[2]} MB)")
        payload["activeProcesses"] = procs[:8]
except Exception:
    pass

try:
    meminfo = {}
    with open("/proc/meminfo", "r", encoding="utf-8") as fh:
        for ln in fh:
            if ":" in ln:
                k, v = ln.split(":", 1)
                num = v.strip().split()[0]
                if num.isdigit():
                    meminfo[k.strip()] = int(num)
    if "MemTotal" in meminfo:
        total_mb = round(meminfo["MemTotal"] / 1024)
        avail_kb = meminfo.get("MemAvailable", meminfo.get("MemFree", 0))
        used_mb = max(0, round((meminfo["MemTotal"] - avail_kb) / 1024))
        payload["ramTotalMb"] = total_mb
        payload["ramUsedMb"] = used_mb
except Exception:
    pass

try:
    du = shutil.disk_usage("/")
    payload["diskFreeGb"] = round(du.free / (1024 ** 3), 1)
except Exception:
    pass

try:
    enc = subprocess.check_output(
        ["ffmpeg", "-hide_banner", "-encoders"],
        stderr=subprocess.STDOUT,
        text=True,
        timeout=6,
    )
    payload["nvencSupported"] = "h264_nvenc" in enc
except Exception:
    pass

print("FLUXOFRAME_GPU_JSON:" + json.dumps(payload))
`.trim();

function toNullableInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Math.round(val);
}

function toNullableFloat(val: unknown, digits = 1): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Number(val.toFixed(digits));
}

function toNullableStr(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

export function parseColabGpuInspectOutput(
  stdout: string,
  runtime: ColabRuntimeInfo,
  email?: string | null
): ColabGpuHardwareDetails {
  let raw: Record<string, unknown> = {};
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i].trim();
    if (ln.startsWith('FLUXOFRAME_GPU_JSON:')) {
      const jsonPart = ln.slice('FLUXOFRAME_GPU_JSON:'.length).trim();
      try {
        const parsed = JSON.parse(jsonPart);
        if (parsed && typeof parsed === 'object') {
          raw = parsed as Record<string, unknown>;
        }
      } catch {
        // Keep empty raw fallback
      }
      break;
    }
  }

  return {
    runtimeName: runtime.name,
    accelerator: runtime.accelerator || runtime.variant || 'GPU',
    state: runtime.state,
    expireTime: runtime.expireTime,
    colabSiteUrl: buildColabSiteUrl(email),
    gpuName: toNullableStr(raw.gpuName) || (runtime.accelerator !== 'NONE' ? runtime.accelerator : null),
    vramTotalMb: toNullableInt(raw.vramTotalMb),
    vramUsedMb: toNullableInt(raw.vramUsedMb),
    vramFreeMb: toNullableInt(raw.vramFreeMb),
    gpuUtilPercent: toNullableInt(raw.gpuUtilPercent),
    temperatureC: toNullableInt(raw.temperatureC),
    driverVersion: toNullableStr(raw.driverVersion),
    cudaVersion: toNullableStr(raw.cudaVersion),
    ramTotalMb: toNullableInt(raw.ramTotalMb),
    ramUsedMb: toNullableInt(raw.ramUsedMb),
    diskFreeGb: toNullableFloat(raw.diskFreeGb, 1),
    nvencSupported: typeof raw.nvencSupported === 'boolean' ? raw.nvencSupported : null,
    activeProcesses: Array.isArray(raw.activeProcesses)
      ? raw.activeProcesses.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [],
    inspectedAt: new Date().toISOString(),
  };
}

export function translateColabErrorToPortuguese(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();
  const compactDetail = rawMessage.replace(/\s+/g, ' ').trim().slice(0, 220);

  if (lower.includes('401') || lower.includes('unauthenticated') || lower.includes('invalid authentication')) {
    return 'Token Google expirado ou inválido. Reconecte sua conta Google em "Conectar Google Colab".';
  }
  if (
    lower.includes('has not been used in project') ||
    lower.includes('service_disabled') ||
    lower.includes('api_disabled') ||
    lower.includes('is disabled')
  ) {
    return `A API do Google Colab (colaboratory.googleapis.com) ainda não está ativada neste projeto Google Cloud. Ative-a no Console do Google Cloud e tente novamente. (${compactDetail})`;
  }
  if (
    lower.includes('serviceusage.services.use') ||
    lower.includes('quota project') ||
    lower.includes('x-goog-user-project') ||
    lower.includes('permission to use project')
  ) {
    return `A conta Google conectada não tem permissão de uso do projeto de cota do app no Google Cloud (ou o projeto não está liberado). Use a conta dona do projeto, conceda o papel "Consumidor de Uso de Serviço" no IAM ou utilize o Worker Manual no Colab. (${compactDetail})`;
  }
  if (lower.includes('insufficient') || lower.includes('scope')) {
    return 'Faltou marcar a permissão do Google Colab na tela de login do Google. Desconecte e conecte novamente marcando todas as caixas de permissão.';
  }
  if (lower.includes('failed_precondition') || lower.includes('capacity') || lower.includes('resource_exhausted')) {
    return 'O Google Colab está sem GPU T4 livre nesta conta/região no momento. Tente novamente em instantes ou use o Worker Manual.';
  }
  if (lower.includes('permission_denied') || lower.includes('403')) {
    return `Acesso ao Google Colab recusado pelo Google (${compactDetail}). Verifique se a API Colaboratory está ativada no projeto e se todas as permissões foram marcadas no login.`;
  }
  if (
    lower === 'terminated' ||
    lower.includes('terminated') ||
    lower.includes('econnreset') ||
    lower.includes('other side closed') ||
    lower.includes('socket') ||
    lower.includes('fetch failed') ||
    lower.includes('deadline_exceeded') ||
    lower.includes('timed out') ||
    lower.includes('timeout')
  ) {
    return `A conexão de monitoramento com o Google Colab caiu ou atingiu o tempo limite (${compactDetail}).`;
  }
  return rawMessage;
}

export async function verifyGoogleOAuthToken(
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<{ email?: string; sub?: string; scopes: string[]; hasDriveScope: boolean }> {
  const token = accessToken.trim();
  if (!token) {
    throw new ColabMcpError('Token OAuth do Google ausente.', { status: 401 });
  }

  const res = await fetchFn('https://oauth2.googleapis.com/tokeninfo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ access_token: token }),
  });

  if (!res.ok) {
    throw new ColabMcpError('Sessão Google expirada ou inválida. Conecte sua conta Google novamente.', {
      status: 401,
    });
  }

  const info = (await res.json()) as {
    email?: string;
    sub?: string;
    scope?: string;
    expires_in?: string;
  };
  const scopes = typeof info.scope === 'string' ? info.scope.split(/\s+/).filter(Boolean) : [];
  if (scopes.length > 0 && !scopes.some((s) => s.includes('colaboratory'))) {
    throw new ColabMcpError(
      'Permissão do Google Colab não concedida. Reconecte com o Google e marque a permissão do Colab.',
      { status: 403 }
    );
  }
  const hasDriveScope = scopes.some((s) => s.includes('drive'));
  return { email: info.email, sub: info.sub, scopes, hasDriveScope };
}

export class ColabMcpClient {
  private readonly accessToken: string;
  private readonly projectId: string;
  private readonly fetchFn: typeof fetch;
  private sessionId: string | null = null;
  private omitQuotaProject = false;
  private rpcId = 0;

  constructor(opts: { accessToken: string; projectId: string; fetchFn?: typeof fetch }) {
    this.accessToken = opts.accessToken.trim();
    this.projectId = opts.projectId.trim();
    this.fetchFn = opts.fetchFn || fetch;
    if (!this.accessToken) {
      throw new ColabMcpError('Token OAuth do Google ausente.', { status: 401 });
    }
    if (!this.projectId) {
      throw new ColabMcpError('ID do projeto Google Cloud ausente.', { status: 500 });
    }
  }

  private async postRpc(
    method: string,
    params?: Record<string, unknown>,
    isNotification = false,
    allowQuotaHeaderFallback = true
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.accessToken}`,
    };
    if (!this.omitQuotaProject && this.projectId) {
      headers['X-Goog-User-Project'] = this.projectId;
    }
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    const body: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
    };
    if (params !== undefined) {
      body.params = params;
    }
    if (!isNotification) {
      this.rpcId += 1;
      body.id = this.rpcId;
    }

    const res = await this.fetchFn(COLAB_MCP_ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    const respSessionId = res.headers.get('mcp-session-id') || res.headers.get('Mcp-Session-Id');
    if (respSessionId) {
      this.sessionId = respSessionId;
    }

    if (isNotification && (res.status === 202 || res.status === 204 || res.ok)) {
      return {};
    }

    const rawText = await res.text();
    if (!res.ok) {
      let detail = rawText.slice(0, 400);
      try {
        const errJson = parseMcpRpcResponse(rawText);
        detail = String(errJson.message || detail);
      } catch (e) {
        if (e instanceof ColabMcpError) detail = e.message;
      }

      const lowerDetail = detail.toLowerCase();
      if (
        res.status === 403 &&
        allowQuotaHeaderFallback &&
        !this.omitQuotaProject &&
        (lowerDetail.includes('serviceusage.services.use') ||
          lowerDetail.includes('permission to use project') ||
          lowerDetail.includes('caller does not have'))
      ) {
        this.omitQuotaProject = true;
        return this.postRpc(method, params, isNotification, false);
      }

      throw new ColabMcpError(
        translateColabErrorToPortuguese(`HTTP ${res.status}: ${detail}`),
        { status: res.status }
      );
    }

    const parsed = parseMcpRpcResponse(rawText);
    const result = (parsed.result as Record<string, unknown> | undefined) ?? parsed;
    if (result && typeof result === 'object' && (result as McpToolCallResult).isError) {
      const msg = extractTextContent(result) || 'Erro retornado pela ferramenta do Google Colab.';
      throw new ColabMcpError(translateColabErrorToPortuguese(msg));
    }
    return result;
  }

  async initialize(): Promise<void> {
    await this.postRpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: {
        name: 'FluxoFrame',
        version: '1.0.0',
      },
    });
    await this.postRpc('notifications/initialized', {}, true).catch(() => ({}));
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const result = await this.postRpc('tools/call', {
      name,
      arguments: args,
    });
    return extractStructuredContent(result);
  }

  async listRuntimeSpecs(): Promise<ColabRuntimeSpec[]> {
    const data = await this.callTool('list_runtime_specs', {});
    return normalizeRuntimeSpecs(data.runtimeSpecs ?? data.specs ?? []);
  }

  async listRuntimes(): Promise<ColabRuntimeInfo[]> {
    const data = await this.callTool('list_runtimes', {});
    return normalizeRuntimes(data.runtimes ?? []);
  }

  async getRuntime(name: string): Promise<ColabRuntimeInfo | null> {
    const data = await this.callTool('get_runtime', { name });
    const list = normalizeRuntimes([data]);
    return list[0] ?? null;
  }

  async createRuntime(spec: Pick<ColabRuntimeSpec, 'variant' | 'accelerator' | 'shape'>): Promise<ColabRuntimeInfo> {
    const requestId = generateUuid();
    const runtimeId = `fluxo-${generateHexSuffix(6)}`;
    const data = await this.callTool('create_runtime', {
      requestId,
      runtimeId,
      runtime: {
        runtimeSpec: {
          variant: spec.variant,
          accelerator: spec.accelerator,
          shape: spec.shape,
        },
      },
    });
    const normalized = normalizeRuntimes([data])[0];
    if (!normalized) {
      throw new ColabMcpError('O Colab criou o runtime mas não retornou identificador válido.');
    }
    return normalized;
  }

  async createSession(runtimeName: string): Promise<string> {
    const sessionId = `sess-${generateHexSuffix(6)}`;
    const data = await this.callTool('create_session', {
      parent: runtimeName,
      sessionId,
    });
    const sessionName = typeof data.name === 'string' ? data.name : `${runtimeName}/sessions/${sessionId}`;
    return sessionName;
  }

  async executeCode(opts: {
    session: string;
    code: string;
    executionId: string;
  }): Promise<{
    stdout: string;
    stderr: string;
    executionError: string | null;
  }> {
    const data = await this.callTool('execute_code', {
      session: opts.session,
      code: opts.code,
      executionId: opts.executionId,
    });
    const stdout = typeof data.stdout === 'string' ? data.stdout : '';
    const stderr = typeof data.stderr === 'string' ? data.stderr : '';
    const rawErr = data.executionError;
    let executionError: string | null = null;
    if (typeof rawErr === 'string' && rawErr.trim()) {
      executionError = rawErr;
    } else if (rawErr && typeof rawErr === 'object') {
      const eObj = rawErr as { ename?: string; evalue?: string; message?: string };
      executionError =
        eObj.message ||
        [eObj.ename, eObj.evalue].filter(Boolean).join(': ') ||
        JSON.stringify(rawErr);
    }
    return { stdout, stderr, executionError };
  }

  async deleteRuntime(name: string): Promise<void> {
    await this.callTool('delete_runtime', { name });
  }
}
