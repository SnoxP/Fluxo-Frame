import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Readable } from 'stream';
import type { ReadableStream as NodeWebReadableStream } from 'stream/web';
import {
  buildContentDispositionAttachment,
  isValidDriveFileId,
  resolveSafeMediaContentType,
  sanitizeDownloadFilename,
  sanitizeHttpRangeHeader,
} from './src/utils/driveStreamHelpers.ts';
import type {
  ColabInspectResult,
  ColabRuntimeInfo,
  CreateJobPayload,
  InterpolationTargetMode,
  LogEntry,
  OutputCodec,
  PipelineStage,
  ProgressWebhookPayload,
  UserAccount,
  VideoJob,
  WorkerStatus,
} from './src/types/interpolation.ts';
import {
  DEFAULT_PRODUCTION_URL,
  buildColabNotebook,
  buildColabSnippet,
  buildColabWorkerNotebook,
  buildOutputFileNameWithFps,
  buildVideoTitleWithFps,
  calculateTargetSpecs,
  formatMultiplierLabel,
  isAutoVideoTitleForFile,
  normalizeInterpolationMultiplier,
  normalizeTrimRange,
  normalizeWorkerBaseUrls,
  roundRateValue,
} from './src/utils/interpolation.ts';
import {
  COLAB_GPU_INSPECT_PYTHON,
  COLAB_KEEPALIVE_INTERVAL_MS,
  COLAB_KEEPALIVE_PYTHON,
  COLAB_SILENT_TIMEOUT_MS,
  ColabMcpClient,
  ColabMcpError,
  buildColabProcessCheckPython,
  buildDetachedColabLauncher,
  evaluateColabSilentWatchdog,
  isPrivateOrPreviewUrl,
  isReusableDeadlineOrTransientError,
  parseColabGpuInspectOutput,
  parseColabProcessCheckOutput,
  selectGpuSpecs,
  translateColabErrorToPortuguese,
  verifyGoogleOAuthToken,
} from './src/utils/colabMcp.ts';
import {
  deriveGoogleOwnerId,
  verifyFirebaseIdToken,
} from './src/utils/firebaseIdToken.ts';

function loadGoogleCloudProjectId(): string {
  const envProject =
    process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
    process.env.VITE_FIREBASE_PROJECT_ID?.trim();
  if (envProject) return envProject;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as { projectId?: string };
      if (parsed.projectId) return parsed.projectId;
    }
  } catch {
    // Ignore read errors
  }
  return '';
}

const GOOGLE_CLOUD_PROJECT_ID = loadGoogleCloudProjectId();
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.cwd(), '.data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
const TWO_WEEKS_SEC = 14 * 24 * 60 * 60;
const OAUTH_COOKIE_TTL_MS = 55 * 60 * 1000;
const OAUTH_COOKIE_TTL_SEC = 55 * 60;
const DRIVE_STREAM_TICKET_TTL_MS = 50 * 60 * 1000;
const SESSION_COOKIE_NAME = 'ff_session';
const OAUTH_COOKIE_NAME = 'ff_oauth';

const AUTH_SECRET_FILE = path.join(DATA_DIR, '.auth_secret');

function loadAuthSecret(): string {
  const fromEnv = process.env.AUTH_SECRET?.trim();
  if (fromEnv && fromEnv.length >= 32) {
    return fromEnv;
  }
  try {
    if (fs.existsSync(AUTH_SECRET_FILE)) {
      const existing = fs.readFileSync(AUTH_SECRET_FILE, 'utf-8').trim();
      if (existing.length >= 32) {
        return existing;
      }
    }
  } catch {
    // Fall through to generate a new secret
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(AUTH_SECRET_FILE, generated, { encoding: 'utf-8', mode: 0o600 });
  } catch {
    // Ignore read-only filesystem errors
  }
  return generated;
}

const AUTH_SECRET = loadAuthSecret();
const AUTH_ENC_KEY = crypto.createHash('sha256').update(AUTH_SECRET).digest();

function parseCookies(req: Request): Record<string, string> {
  const rawHeader = req.headers.cookie;
  if (!rawHeader) return {};
  const out: Record<string, string> = {};
  for (const part of rawHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function setAuthCookie(res: Response, name: string, value: string, maxAgeSeconds: number): void {
  res.append(
    'Set-Cookie',
    `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=None; Secure; Partitioned`
  );
}

function clearAuthCookie(res: Response, name: string): void {
  res.append(
    'Set-Cookie',
    `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=None; Secure; Partitioned`
  );
}

function encryptJsonCookie(payload: unknown): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', AUTH_ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

function decryptJsonCookie<T>(token: string): T | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [ivB64, tagB64, encB64] = parts;
  if (!ivB64 || !tagB64 || !encB64) return null;
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      AUTH_ENC_KEY,
      Buffer.from(ivB64, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(encB64, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(dec) as T;
  } catch {
    return null;
  }
}

function verifyCookieRequestCsrf(req: Request): boolean {
  const customHeader = req.header('x-requested-with');
  if (customHeader === 'FluxoFrame') return true;
  const origin = req.header('origin');
  const expectedHost = (req.header('x-forwarded-host') || req.header('host') || '').split(',')[0].trim();
  if (!origin || !expectedHost) return false;
  try {
    return new URL(origin).host === expectedHost;
  } catch {
    return false;
  }
}

// Short-lived Google OAuth access tokens cached in memory keyed by ownerId
const googleOAuthMemoryCache = new Map<string, { accessToken: string; expiresAtMs: number }>();

function resolveGoogleOAuthTokenForOwner(req: Request, ownerId: string): string | null {
  const nowMs = Date.now();
  const memEntry = googleOAuthMemoryCache.get(ownerId);
  if (memEntry && memEntry.expiresAtMs > nowMs && memEntry.accessToken) {
    return memEntry.accessToken;
  }
  const oauthCookie = parseCookies(req)[OAUTH_COOKIE_NAME];
  const decrypted = oauthCookie
    ? decryptJsonCookie<{ ownerId?: string; accessToken?: string; exp?: number }>(oauthCookie)
    : null;
  if (
    decrypted &&
    decrypted.ownerId === ownerId &&
    typeof decrypted.accessToken === 'string' &&
    decrypted.accessToken.length > 20 &&
    typeof decrypted.exp === 'number' &&
    decrypted.exp > nowMs
  ) {
    googleOAuthMemoryCache.set(ownerId, {
      accessToken: decrypted.accessToken,
      expiresAtMs: decrypted.exp,
    });
    return decrypted.accessToken;
  }
  return null;
}

interface StoredUser {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  createdAt: string;
}

interface SignedTokenPayload {
  type: 'session' | 'worker' | 'drive_stream';
  sub: string;
  name?: string;
  email?: string;
  exp: number;
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function signToken(payload: SignedTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyToken(
  token: string,
  expectedType: 'session' | 'worker' | 'drive_stream',
): SignedTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  try {
    const expectedSig = crypto.createHmac('sha256', AUTH_SECRET).update(encoded).digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedTokenPayload;
    if (parsed.type !== expectedType || !parsed.sub || typeof parsed.exp !== 'number') return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function safeTokenEquals(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function loadUsers(): StoredUser[] {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const raw = fs.readFileSync(USERS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.error('Erro ao ler users.json:', err);
  }
  return [];
}

function saveUsers(usersList: StoredUser[]): void {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(usersList, null, 2), 'utf-8');
  } catch (err) {
    console.error('Erro ao salvar users.json:', err);
  }
}

function toPublicUser(u: StoredUser): UserAccount {
  return { id: u.id, name: u.name, email: u.email };
}

let users: StoredUser[] = loadUsers();

// Single-use SSE tickets (60s TTL) so session tokens never sit in EventSource URLs
const sseTickets = new Map<string, { ownerId: string; expiresAt: number }>();

function issueSseTicket(ownerId: string): string {
  const now = Date.now();
  for (const [k, v] of sseTickets.entries()) {
    if (v.expiresAt < now) sseTickets.delete(k);
  }
  const ticket = crypto.randomBytes(24).toString('hex');
  sseTickets.set(ticket, { ownerId, expiresAt: now + 60_000 });
  return ticket;
}

function consumeSseTicket(ticket: string): string | null {
  const entry = sseTickets.get(ticket);
  if (!entry) return null;
  sseTickets.delete(ticket);
  if (Date.now() > entry.expiresAt) return null;
  return entry.ownerId;
}

// Active simulation intervals keyed by job ID
const activeSimulations = new Map<string, NodeJS.Timeout>();

// Connected SSE clients scoped by ownerId
const sseClients = new Set<{ res: Response; ownerId: string }>();

interface WorkerStateEntry {
  lastSeenMs: number;
  gpuName: string | null;
  vramTotalMb: number | null;
  lastSeenAt: string | null;
}

// Connected Colab persistent worker states keyed by ownerId
const workerStates = new Map<string, WorkerStateEntry>();

interface GoogleColabRuntimeEntry {
  runtimeName: string;
  gpuName: string | null;
  sessionName?: string;
  keepaliveSessionName?: string;
  runningJobId?: string;
  updatedAtMs: number;
}

// Active automated Google Colab MCP runtimes keyed by ownerId (held strictly in memory)
const googleColabRuntimes = new Map<string, GoogleColabRuntimeEntry>();

// Recently canceled job IDs so in-flight Colab workers abort and cannot resurrect canceled runs
const canceledJobIds = new Set<string>();

// Last timestamp (ms) a real Colab webhook arrived per jobId, used to detect live progress when HTTP control streams drop
const lastColabWebhookMs = new Map<string, number>();

function isGuestOwner(ownerId?: string | null): boolean {
  return !ownerId || ownerId === 'guest' || ownerId.startsWith('guest_');
}

function getWorkerStatus(ownerId: string): WorkerStatus {
  const entry = workerStates.get(ownerId);
  if (!entry) {
    return { connected: false, gpuName: null, vramTotalMb: null, lastSeenAt: null };
  }
  const connected = entry.lastSeenMs > 0 && Date.now() - entry.lastSeenMs < 20000;
  return {
    connected,
    gpuName: connected ? entry.gpuName : null,
    vramTotalMb: connected ? entry.vramTotalMb : null,
    lastSeenAt: entry.lastSeenAt,
  };
}

function isValidJobId(id: string): boolean {
  return /^job_[a-zA-Z0-9_-]{3,48}$/.test(id);
}

function isValidDriveId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{8,140}$/.test(id.trim());
}

function resolveUploadPath(fileName: string): string {
  if (!fileName || /[/\\]/.test(fileName) || fileName.includes('..')) {
    throw new Error('Nome de arquivo inválido.');
  }
  const resolved = path.resolve(UPLOADS_DIR, fileName);
  if (!resolved.startsWith(UPLOADS_DIR + path.sep)) {
    throw new Error('Caminho fora do diretório permitido.');
  }
  return resolved;
}

interface SessionIdentity {
  ownerId: string;
  user: UserAccount | null;
  isGuest: boolean;
}

function extractGoogleBearerToken(req: Request): string {
  const authHeader = req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) return '';
  return authHeader.slice(7).trim();
}

function getSessionIdentity(req: Request): SessionIdentity | null {
  const appSessionHeader = req.header('x-app-session');
  const authHeader = req.header('authorization');
  const candidates: string[] = [];
  if (appSessionHeader && appSessionHeader.trim()) {
    candidates.push(
      appSessionHeader.startsWith('Bearer ')
        ? appSessionHeader.slice(7).trim()
        : appSessionHeader.trim(),
    );
  }
  if (authHeader && authHeader.startsWith('Bearer ')) {
    candidates.push(authHeader.slice(7).trim());
  }
  const cookieToken = parseCookies(req)[SESSION_COOKIE_NAME];
  if (cookieToken) {
    candidates.push(cookieToken);
  }
  let payload: SignedTokenPayload | null = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const verified = verifyToken(candidate, 'session');
    if (verified) {
      payload = verified;
      break;
    }
  }
  if (!payload) return null;
  if (payload.sub.startsWith('guest_')) {
    return { ownerId: payload.sub, user: null, isGuest: true };
  }
  if (payload.sub.startsWith('google_')) {
    return {
      ownerId: payload.sub,
      user: {
        id: payload.sub,
        name: payload.name || 'Usuário Google',
        email: payload.email || '',
      },
      isGuest: false,
    };
  }
  const user = users.find((u) => u.id === payload.sub);
  return user ? { ownerId: user.id, user: toPublicUser(user), isGuest: false } : null;
}

function getAuthenticatedUser(req: Request): UserAccount | null {
  const identity = getSessionIdentity(req);
  return identity && !identity.isGuest ? identity.user : null;
}

function resolveOwnerId(req: Request): string | null {
  return getSessionIdentity(req)?.ownerId ?? null;
}

function canAccessJob(req: Request, job: VideoJob): boolean {
  const qToken = typeof req.query.token === 'string' ? req.query.token : undefined;
  const hToken = req.header('x-job-token');
  if (safeTokenEquals(qToken, job.token) || safeTokenEquals(hToken, job.token)) {
    return true;
  }
  const ownerId = resolveOwnerId(req);
  return Boolean(ownerId && job.ownerId && ownerId === job.ownerId);
}

function createLog(
  level: LogEntry['level'],
  message: string,
  timestamp = new Date().toISOString()
): LogEntry {
  return {
    id: `log_${crypto.randomBytes(4).toString('hex')}`,
    timestamp,
    level,
    message,
  };
}

function isHistoryPersistableJob(job: Partial<VideoJob> | null | undefined): boolean {
  if (!job || job.isDemo || isGuestOwner(job.ownerId)) return false;
  return (
    job.status === 'running' ||
    job.status === 'completed' ||
    job.status === 'error' ||
    Boolean(job.queuedForWorker) ||
    Boolean(job.hasUploadedResult) ||
    Boolean(job.resultDriveFileId) ||
    Boolean(job.resultUrl) ||
    Boolean(job.importedToHistory)
  );
}

function normalizeServerJobCompletion(job: VideoJob): VideoJob {
  const hasResult =
    job.status === 'completed' ||
    job.stage === 'completed' ||
    Boolean(job.hasUploadedResult) ||
    Boolean(job.resultDriveFileId) ||
    Boolean(job.resultUrl);
  if (!hasResult) return job;
  const totalFrames = Math.max(1, job.totalTargetFrames || 1);
  return {
    ...job,
    hasUploadedResult: true,
    status: 'completed',
    stage: 'completed',
    queuedForWorker: false,
    progressPercent: 100,
    etaSeconds: 0,
    currentFrame: Math.max(job.currentFrame || 0, totalFrames),
    errorMessage: undefined,
    completedAt: job.completedAt || job.updatedAt || new Date().toISOString(),
  };
}

function loadJobs(): VideoJob[] {
  try {
    if (fs.existsSync(JOBS_FILE)) {
      const raw = fs.readFileSync(JOBS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const persistentOnly = parsed
          .filter((j) => isHistoryPersistableJob(j))
          .map((j) =>
            normalizeServerJobCompletion({
              ...j,
              ownerId: String(j.ownerId),
              chunkDurationSec: typeof j.chunkDurationSec === 'number' ? j.chunkDurationSec : 0,
              seamlessLoop: Boolean(j.seamlessLoop),
            })
          );
        if (persistentOnly.length !== parsed.length) {
          saveJobs(persistentOnly);
        }
        return persistentOnly;
      }
    }
  } catch (err) {
    console.error('Erro ao ler jobs.json, iniciando histórico vazio:', err);
  }
  saveJobs([]);
  return [];
}

function saveJobs(jobsList: VideoJob[]): void {
  try {
    // Only processed/active authenticated jobs persist on disk; un-interpolated drafts stay only in session memory
    const persistentOnly = jobsList.filter((j) => isHistoryPersistableJob(j));
    fs.writeFileSync(JOBS_FILE, JSON.stringify(persistentOnly, null, 2), 'utf-8');
  } catch (err) {
    console.error('Erro ao salvar jobs.json:', err);
  }
}

let jobs: VideoJob[] = loadJobs();

function broadcastSse(ownerId: string, event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    if (client.ownerId !== ownerId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function resolvePublicBaseUrl(req: Request): string {
  const envUrl = process.env.APP_URL?.trim();
  if (envUrl && envUrl !== 'MY_APP_URL' && /^https?:\/\//.test(envUrl)) {
    return envUrl.replace(/\/+$/, '');
  }
  const proto = req.header('x-forwarded-proto') || req.protocol || 'http';
  const host = req.header('x-forwarded-host') || req.header('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function resolveKnownBaseUrls(req: Request): string[] {
  const primary = resolvePublicBaseUrl(req);
  const shared = process.env.SHARED_APP_URL?.trim();
  return normalizeWorkerBaseUrls(primary, [
    ...(shared ? [shared] : []),
    'https://fluxo-frame.onrender.com',
  ]);
}

function applyProgressUpdate(job: VideoJob, body: ProgressWebhookPayload): VideoJob {
  const alreadyFinalized =
    (job.status === 'completed' ||
      job.hasUploadedResult ||
      Boolean(job.resultDriveFileId) ||
      Boolean(job.resultUrl)) &&
    body.status === 'running';
  if (alreadyFinalized) {
    return job;
  }

  const now = new Date().toISOString();
  const updated: VideoJob = {
    ...job,
    updatedAt: now,
  };

  if (body.status) updated.status = body.status;
  if (body.stage) updated.stage = body.stage;
  if (typeof body.progressPercent === 'number' && Number.isFinite(body.progressPercent)) {
    const incomingPct = Math.max(0, Math.min(100, Number(body.progressPercent.toFixed(1))));
    updated.progressPercent =
      job.status === 'running' && updated.status === 'running'
        ? Math.max(job.progressPercent || 0, incomingPct)
        : incomingPct;
  }
  if (typeof body.currentFrame === 'number' && Number.isFinite(body.currentFrame)) {
    updated.currentFrame = Math.max(0, Math.round(body.currentFrame));
  }
  if (typeof body.totalTargetFrames === 'number' && Number.isFinite(body.totalTargetFrames)) {
    updated.totalTargetFrames = Math.max(1, Math.round(body.totalTargetFrames));
  }
  if (typeof body.currentPart === 'number' && Number.isFinite(body.currentPart)) {
    updated.currentPart = Math.max(1, Math.round(body.currentPart));
  }
  if (typeof body.totalParts === 'number' && Number.isFinite(body.totalParts)) {
    updated.totalParts = Math.max(1, Math.round(body.totalParts));
  }
  if (typeof body.sourceFps === 'number' && Number.isFinite(body.sourceFps) && body.sourceFps >= 1 && body.sourceFps <= 240) {
    const prevTargetFps = updated.targetFps;
    updated.sourceFps = roundRateValue(body.sourceFps);
    if (updated.targetMode === 'fps') {
      updated.multiplier = normalizeInterpolationMultiplier(
        updated.targetFps / Math.max(1, updated.sourceFps),
        updated.multiplier
      );
    } else {
      updated.targetFps = roundRateValue(updated.sourceFps * updated.multiplier);
    }
    if (isAutoVideoTitleForFile(job.title, job.fileName, prevTargetFps)) {
      updated.title = buildVideoTitleWithFps(job.fileName, updated.targetFps);
    }
  }
  if (typeof body.processingFps === 'number' && Number.isFinite(body.processingFps)) {
    updated.processingFps = Math.max(0, Number(body.processingFps.toFixed(1)));
  }
  if (body.etaSeconds !== undefined) {
    updated.etaSeconds = body.etaSeconds === null ? null : Math.max(0, Math.round(body.etaSeconds));
  }
  if (body.gpuName !== undefined) updated.gpuName = body.gpuName;
  if (body.vramUsedMb !== undefined) updated.vramUsedMb = body.vramUsedMb;
  if (body.vramTotalMb !== undefined) updated.vramTotalMb = body.vramTotalMb;
  if (body.errorMessage !== undefined) updated.errorMessage = body.errorMessage;

  if (updated.status === 'completed' || updated.stage === 'completed') {
    updated.status = 'completed';
    updated.stage = 'completed';
    updated.queuedForWorker = false;
    updated.progressPercent = 100;
    updated.etaSeconds = 0;
    updated.currentFrame = updated.totalTargetFrames;
    updated.completedAt = job.completedAt || now;
  }

  if (body.logMessage && body.logMessage.trim()) {
    const newEntry = createLog(body.logLevel || 'info', body.logMessage.trim(), now);
    updated.logs = [...updated.logs.slice(-299), newEntry];
  }

  return updated;
}

function safeDecodeHeaderFilename(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return decodeURIComponent(trimmed).trim() || null;
  } catch {
    return trimmed;
  }
}

function streamRequestToFile(req: Request, destPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const ws = fs.createWriteStream(destPath);
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
    });
    req.on('error', (err) => {
      ws.destroy();
      reject(err);
    });
    ws.on('error', reject);
    ws.on('finish', () => resolve(bytes));
    req.pipe(ws);
  });
}

async function assembleChunks(chunkPaths: string[], destPath: string): Promise<number> {
  const ws = fs.createWriteStream(destPath);
  let totalBytes = 0;
  try {
    for (const partPath of chunkPaths) {
      await new Promise<void>((resolve, reject) => {
        const rs = fs.createReadStream(partPath);
        rs.on('data', (chunk: string | Buffer) => {
          totalBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        });
        rs.on('error', reject);
        rs.on('end', resolve);
        rs.pipe(ws, { end: false });
      });
    }
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('finish', resolve);
      ws.end();
    });
  } finally {
    for (const partPath of chunkPaths) {
      if (fs.existsSync(partPath)) {
        fs.unlinkSync(partPath);
      }
    }
  }
  return totalBytes;
}

function stopSimulation(jobId: string): void {
  const timer = activeSimulations.get(jobId);
  if (timer) {
    clearInterval(timer);
    activeSimulations.delete(jobId);
  }
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  // Low-memory streaming upload endpoints (single or chunked) BEFORE express.json()
  app.post('/api/jobs/:id/source/chunk', async (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Tarefa não encontrada.' });
    if (!canAccessJob(req, jobs[idx])) return res.status(403).json({ error: 'Acesso negado.' });

    const chunkIndex = Math.max(0, Math.floor(Number(req.query.index) || 0));
    const totalChunks = Math.max(1, Math.min(2000, Math.floor(Number(req.query.total) || 1)));
    let partPath: string;
    try {
      partPath = resolveUploadPath(`${req.params.id}_source.part.${chunkIndex}`);
    } catch {
      return res.status(400).json({ error: 'Caminho inválido.' });
    }

    try {
      const chunkBytes = await streamRequestToFile(req, partPath);
      if (chunkBytes === 0) {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        return res.status(400).json({ error: 'Parte vazia.' });
      }

      if (chunkIndex < totalChunks - 1) {
        return res.json({ receivedChunk: chunkIndex, totalChunks, bytes: chunkBytes });
      }

      const partPaths = Array.from({ length: totalChunks }, (_, i) =>
        resolveUploadPath(`${req.params.id}_source.part.${i}`)
      );
      if (partPaths.some((p) => !fs.existsSync(p))) {
        return res.status(400).json({ error: 'Partes intermediárias ausentes.' });
      }

      const finalPath = resolveUploadPath(`${req.params.id}_source.mp4`);
      const totalBytes = await assembleChunks(partPaths, finalPath);

      try {
        const oldResultPath = resolveUploadPath(`${req.params.id}_result.mp4`);
        if (fs.existsSync(oldResultPath)) fs.unlinkSync(oldResultPath);
      } catch {
        // Ignore cleanup errors
      }

      const decodedName = safeDecodeHeaderFilename(req.header('x-filename'));
      const now = new Date().toISOString();
      const job = jobs[idx];
      const nextFileName = decodedName || job.fileName;
      stopSimulation(job.id);
      canceledJobIds.delete(job.id);
      const updated: VideoJob = {
        ...job,
        fileName: nextFileName,
        fileSizeBytes: totalBytes,
        storageMode: 'server',
        driveFolderId: undefined,
        sourceDriveFileId: undefined,
        resultDriveFileId: undefined,
        resultFileName: undefined,
        resultSizeBytes: undefined,
        hasUploadedSource: true,
        hasUploadedResult: false,
        resultUrl: undefined,
        trimStartSec: undefined,
        trimEndSec: undefined,
        isDemo: false,
        queuedForWorker: false,
        status: 'waiting_colab',
        stage: 'idle',
        progressPercent: 0,
        currentFrame: 0,
        processingFps: 0,
        etaSeconds: null,
        currentPart: undefined,
        totalParts: undefined,
        errorMessage: undefined,
        completedAt: undefined,
        sourceUrl: `/api/jobs/${job.id}/source`,
        updatedAt: now,
        logs: [
          ...job.logs.slice(-299),
          createLog(
            'info',
            `[${job.title} · ${nextFileName}] Vídeo recebido em ${totalChunks} parte(s) (${(totalBytes / (1024 * 1024)).toFixed(1)} MB). Pronto para o Colab.`,
            now
          ),
        ],
      };

      jobs[idx] = updated;
      saveJobs(jobs);
      broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
      return res.json(updated);
    } catch (err) {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Falha no streaming.' });
    }
  });

  app.post('/api/jobs/:id/source', async (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Tarefa não encontrada.' });
    if (!canAccessJob(req, jobs[idx])) return res.status(403).json({ error: 'Acesso negado.' });

    let filePath: string;
    try {
      filePath = resolveUploadPath(`${req.params.id}_source.mp4`);
    } catch {
      return res.status(400).json({ error: 'Caminho inválido.' });
    }

    try {
      const bytes = await streamRequestToFile(req, filePath);
      if (bytes === 0) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        return res.status(400).json({ error: 'Arquivo vazio.' });
      }

      try {
        const oldResultPath = resolveUploadPath(`${req.params.id}_result.mp4`);
        if (fs.existsSync(oldResultPath)) fs.unlinkSync(oldResultPath);
      } catch {
        // Ignore cleanup errors
      }

      const decodedName = safeDecodeHeaderFilename(req.header('x-filename'));
      const now = new Date().toISOString();
      const job = jobs[idx];
      const nextFileName = decodedName || job.fileName;
      stopSimulation(job.id);
      canceledJobIds.delete(job.id);
      const updated: VideoJob = {
        ...job,
        fileName: nextFileName,
        fileSizeBytes: bytes,
        storageMode: 'server',
        driveFolderId: undefined,
        sourceDriveFileId: undefined,
        resultDriveFileId: undefined,
        resultFileName: undefined,
        resultSizeBytes: undefined,
        hasUploadedSource: true,
        hasUploadedResult: false,
        resultUrl: undefined,
        trimStartSec: undefined,
        trimEndSec: undefined,
        isDemo: false,
        queuedForWorker: false,
        status: 'waiting_colab',
        stage: 'idle',
        progressPercent: 0,
        currentFrame: 0,
        processingFps: 0,
        etaSeconds: null,
        currentPart: undefined,
        totalParts: undefined,
        errorMessage: undefined,
        completedAt: undefined,
        sourceUrl: `/api/jobs/${job.id}/source`,
        updatedAt: now,
        logs: [
          ...job.logs.slice(-299),
          createLog(
            'info',
            `[${job.title} · ${nextFileName}] Vídeo recebido pelo servidor (${(bytes / (1024 * 1024)).toFixed(1)} MB). Pronto para o Colab.`,
            now
          ),
        ],
      };

      jobs[idx] = updated;
      saveJobs(jobs);
      broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
      return res.json(updated);
    } catch (err) {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Falha ao salvar.' });
    }
  });

  app.post('/api/jobs/:id/result/chunk', async (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Tarefa não encontrada.' });

    const job = jobs[idx];
    const token = (req.query.token as string | undefined) || req.header('x-job-token');
    if (!safeTokenEquals(token, job.token)) {
      return res.status(401).json({ error: 'Token inválido para esta tarefa.' });
    }
    if (canceledJobIds.has(job.id)) {
      return res.status(409).json({ error: 'Tarefa cancelada pelo usuário.', canceled: true });
    }
    lastColabWebhookMs.set(job.id, Date.now());

    const chunkIndex = Math.max(0, Math.floor(Number(req.query.index) || 0));
    const totalChunks = Math.max(1, Math.min(2000, Math.floor(Number(req.query.total) || 1)));
    let partPath: string;
    try {
      partPath = resolveUploadPath(`${req.params.id}_result.part.${chunkIndex}`);
    } catch {
      return res.status(400).json({ error: 'Caminho inválido.' });
    }

    try {
      const chunkBytes = await streamRequestToFile(req, partPath);
      if (chunkBytes === 0) {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        return res.status(400).json({ error: 'Parte de resultado vazia.' });
      }

      if (chunkIndex < totalChunks - 1) {
        return res.json({ receivedChunk: chunkIndex, totalChunks, bytes: chunkBytes });
      }

      const partPaths = Array.from({ length: totalChunks }, (_, i) =>
        resolveUploadPath(`${req.params.id}_result.part.${i}`)
      );
      if (partPaths.some((p) => !fs.existsSync(p))) {
        return res.status(400).json({ error: 'Partes intermediárias ausentes.' });
      }

      const finalPath = resolveUploadPath(`${req.params.id}_result.mp4`);
      const totalBytes = await assembleChunks(partPaths, finalPath);

      stopSimulation(job.id);
      const now = new Date().toISOString();
      const updated: VideoJob = {
        ...job,
        hasUploadedResult: true,
        resultUrl: `/api/jobs/${job.id}/result`,
        queuedForWorker: false,
        status: 'completed',
        stage: 'completed',
        progressPercent: 100,
        currentFrame: job.totalTargetFrames,
        processingFps: 0,
        etaSeconds: 0,
        completedAt: now,
        updatedAt: now,
        logs: [
          ...job.logs.slice(-299),
          createLog(
            'success',
            `[${job.title} · ${job.fileName}] Arquivo interpolado recebido em ${totalChunks} parte(s) do Google Colab (${(totalBytes / (1024 * 1024)).toFixed(1)} MB) e finalizado.`,
            now
          ),
        ],
      };

      jobs[idx] = updated;
      saveJobs(jobs);
      broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
      return res.json(updated);
    } catch (err) {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Falha no streaming.' });
    }
  });

  app.post('/api/jobs/:id/result', async (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Tarefa não encontrada.' });

    const job = jobs[idx];
    const token = (req.query.token as string | undefined) || req.header('x-job-token');
    if (!safeTokenEquals(token, job.token)) {
      return res.status(401).json({ error: 'Token inválido para esta tarefa.' });
    }
    if (canceledJobIds.has(job.id)) {
      return res.status(409).json({ error: 'Tarefa cancelada pelo usuário.', canceled: true });
    }
    lastColabWebhookMs.set(job.id, Date.now());

    let filePath: string;
    try {
      filePath = resolveUploadPath(`${req.params.id}_result.mp4`);
    } catch {
      return res.status(400).json({ error: 'Caminho inválido.' });
    }

    try {
      const bytes = await streamRequestToFile(req, filePath);
      if (bytes === 0) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        return res.status(400).json({ error: 'Arquivo de resultado vazio.' });
      }

      stopSimulation(job.id);
      const now = new Date().toISOString();
      const updated: VideoJob = {
        ...job,
        hasUploadedResult: true,
        resultUrl: `/api/jobs/${job.id}/result`,
        queuedForWorker: false,
        status: 'completed',
        stage: 'completed',
        progressPercent: 100,
        currentFrame: job.totalTargetFrames,
        processingFps: 0,
        etaSeconds: 0,
        completedAt: now,
        updatedAt: now,
        logs: [
          ...job.logs.slice(-299),
          createLog(
            'success',
            `[${job.title} · ${job.fileName}] Arquivo interpolado recebido do Google Colab (${(bytes / (1024 * 1024)).toFixed(1)} MB) e finalizado.`,
            now
          ),
        ],
      };

      jobs[idx] = updated;
      saveJobs(jobs);
      broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
      return res.json(updated);
    } catch (err) {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Falha ao salvar.' });
    }
  });

  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, jobsCount: jobs.length });
  });

  // Zero-bandwidth Google Drive source/result registration (metadata JSON only; video bytes stay in Google Drive)
  app.post('/api/jobs/:id/drive-source', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Tarefa não encontrada.' });
    const job = jobs[idx];
    if (!canAccessJob(req, job)) return res.status(403).json({ error: 'Acesso negado.' });

    const body = (req.body || {}) as {
      driveFileId?: string;
      driveFolderId?: string;
      fileName?: string;
      fileSizeBytes?: number;
      reusedExistingDrive?: boolean;
      onlyIfMissingSource?: boolean;
      importedToHistory?: boolean;
    };

    if (!isValidDriveId(body.driveFileId)) {
      return res.status(400).json({ error: 'ID do arquivo no Google Drive inválido.' });
    }

    if (
      body.onlyIfMissingSource &&
      (job.status === 'completed' ||
        job.hasUploadedResult ||
        Boolean(job.resultDriveFileId) ||
        Boolean(job.resultUrl) ||
        Boolean(job.sourceDriveFileId) ||
        Boolean(job.sourceUrl))
    ) {
      return res.json(job);
    }

    const driveFileId = body.driveFileId.trim();
    const driveFolderId =
      typeof body.driveFolderId === 'string' && body.driveFolderId.trim()
        ? isValidDriveId(body.driveFolderId)
          ? body.driveFolderId.trim()
          : null
        : undefined;
    if (driveFolderId === null) {
      return res.status(400).json({ error: 'ID da pasta no Google Drive inválido.' });
    }

    for (const suffix of ['source.mp4', 'result.mp4']) {
      try {
        const oldPath = resolveUploadPath(`${job.id}_${suffix}`);
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      } catch {
        // Ignore cleanup errors
      }
    }

    const now = new Date().toISOString();
    const nextFileName =
      typeof body.fileName === 'string' && body.fileName.trim() ? body.fileName.trim() : job.fileName;
    const nextSize =
      typeof body.fileSizeBytes === 'number' && Number.isFinite(body.fileSizeBytes) && body.fileSizeBytes >= 0
        ? Math.round(body.fileSizeBytes)
        : job.fileSizeBytes;
    const reusedExistingDrive = Boolean(body.reusedExistingDrive);

    stopSimulation(job.id);
    canceledJobIds.delete(job.id);
    const updated: VideoJob = {
      ...job,
      fileName: nextFileName,
      fileSizeBytes: nextSize,
      storageMode: 'google_drive',
      driveFolderId,
      sourceDriveFileId: driveFileId,
      resultDriveFileId: undefined,
      resultFileName: undefined,
      resultSizeBytes: undefined,
      hasUploadedSource: true,
      hasUploadedResult: false,
      sourceUrl: undefined,
      resultUrl: undefined,
      trimStartSec: undefined,
      trimEndSec: undefined,
      isDemo: false,
      importedToHistory:
        typeof body.importedToHistory === 'boolean'
          ? body.importedToHistory
            ? true
            : undefined
          : job.importedToHistory,
      queuedForWorker: false,
      status: 'waiting_colab',
      stage: 'idle',
      progressPercent: 0,
      currentFrame: 0,
      processingFps: 0,
      etaSeconds: null,
      currentPart: undefined,
      totalParts: undefined,
      errorMessage: undefined,
      completedAt: undefined,
      updatedAt: now,
      logs: [
        ...job.logs.slice(-299),
        createLog(
          reusedExistingDrive ? 'warn' : 'info',
          reusedExistingDrive
            ? `[${job.title} · ${nextFileName}] Arquivo com o mesmo nome encontrado no Google Drive e vinculado diretamente (sem reenviar). Pronto para o Colab.`
            : `[${job.title} · ${nextFileName}] Vídeo enviado direto para o seu Google Drive (0 MB usados no servidor). Pronto para o Colab.`,
          now
        ),
      ],
    };

    jobs[idx] = updated;
    saveJobs(jobs);
    broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
    return res.json(updated);
  });

  app.post('/api/jobs/:id/result/drive', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Tarefa não encontrada.' });
    const job = jobs[idx];

    const body = (req.body || {}) as {
      token?: string;
      driveFileId?: string;
      fileName?: string;
      fileSizeBytes?: number;
    };
    const token =
      (typeof body.token === 'string' && body.token) ||
      (req.query.token as string | undefined) ||
      req.header('x-job-token');
    if (!safeTokenEquals(token, job.token)) {
      return res.status(401).json({ error: 'Token inválido para esta tarefa.' });
    }
    if (canceledJobIds.has(job.id)) {
      return res.status(409).json({ error: 'Tarefa cancelada pelo usuário.', canceled: true });
    }
    if (!isValidDriveId(body.driveFileId)) {
      return res.status(400).json({ error: 'ID do vídeo final no Google Drive inválido.' });
    }
    lastColabWebhookMs.set(job.id, Date.now());

    stopSimulation(job.id);
    const now = new Date().toISOString();
    const resultDriveFileId = body.driveFileId.trim();
    const resultFileName =
      typeof body.fileName === 'string' && body.fileName.trim() ? body.fileName.trim() : undefined;
    const resultSizeBytes =
      typeof body.fileSizeBytes === 'number' && Number.isFinite(body.fileSizeBytes) && body.fileSizeBytes >= 0
        ? Math.round(body.fileSizeBytes)
        : undefined;

    const sizeLabel =
      typeof resultSizeBytes === 'number' && resultSizeBytes > 0
        ? ` (${(resultSizeBytes / (1024 * 1024)).toFixed(1)} MB)`
        : '';

    const updated: VideoJob = {
      ...job,
      storageMode: 'google_drive',
      hasUploadedResult: true,
      resultDriveFileId,
      resultFileName,
      resultSizeBytes,
      resultUrl: undefined,
      queuedForWorker: false,
      status: 'completed',
      stage: 'completed',
      progressPercent: 100,
      currentFrame: job.totalTargetFrames,
      processingFps: 0,
      etaSeconds: 0,
      completedAt: now,
      updatedAt: now,
      logs: [
        ...job.logs.slice(-299),
        createLog(
          'success',
          `[${job.title} · ${job.fileName}] Salvo diretamente no seu Google Drive${sizeLabel} (0 MB usados no servidor).`,
          now
        ),
      ],
    };

    jobs[idx] = updated;
    saveJobs(jobs);
    broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
    return res.json(updated);
  });

  app.post('/api/jobs/:id/drive-reuse-result', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Tarefa não encontrada.' });
    const job = jobs[idx];
    if (!canAccessJob(req, job)) return res.status(403).json({ error: 'Acesso negado.' });

    const body = (req.body || {}) as {
      driveFileId?: string;
      driveFolderId?: string;
      fileName?: string;
      fileSizeBytes?: number;
      sourceDriveFileId?: string;
      sourceFileName?: string;
      sourceSizeBytes?: number;
      detectedTargetFps?: number;
      multiplier?: number;
      codec?: OutputCodec;
      seamlessLoop?: boolean;
      trimStartSec?: number | null;
      trimEndSec?: number | null;
      title?: string;
      importedToHistory?: boolean;
    };

    if (!isValidDriveId(body.driveFileId)) {
      return res.status(400).json({ error: 'ID do vídeo interpolado no Google Drive inválido.' });
    }

    const driveFolderId =
      typeof body.driveFolderId === 'string' && body.driveFolderId.trim()
        ? isValidDriveId(body.driveFolderId)
          ? body.driveFolderId.trim()
          : null
        : job.driveFolderId;
    if (driveFolderId === null) {
      return res.status(400).json({ error: 'ID da pasta no Google Drive inválido.' });
    }

    const sourceDriveFileId =
      typeof body.sourceDriveFileId === 'string' && body.sourceDriveFileId.trim()
        ? isValidDriveId(body.sourceDriveFileId)
          ? body.sourceDriveFileId.trim()
          : null
        : job.sourceDriveFileId;
    if (sourceDriveFileId === null) {
      return res.status(400).json({ error: 'ID do vídeo original no Google Drive inválido.' });
    }

    for (const suffix of ['source.mp4', 'result.mp4']) {
      try {
        const oldPath = resolveUploadPath(`${job.id}_${suffix}`);
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      } catch {
        // Ignore cleanup errors
      }
    }

    stopSimulation(job.id);
    canceledJobIds.delete(job.id);

    const now = new Date().toISOString();
    const resultDriveFileId = body.driveFileId.trim();
    const resultFileName =
      typeof body.fileName === 'string' && body.fileName.trim()
        ? body.fileName.trim()
        : job.resultFileName;
    const resultSizeBytes =
      typeof body.fileSizeBytes === 'number' && Number.isFinite(body.fileSizeBytes) && body.fileSizeBytes >= 0
        ? Math.round(body.fileSizeBytes)
        : job.resultSizeBytes;
    const nextFileName =
      typeof body.sourceFileName === 'string' && body.sourceFileName.trim()
        ? body.sourceFileName.trim()
        : job.fileName;
    const nextFileSizeBytes =
      typeof body.sourceSizeBytes === 'number' && Number.isFinite(body.sourceSizeBytes) && body.sourceSizeBytes >= 0
        ? Math.round(body.sourceSizeBytes)
        : job.fileSizeBytes;
    const nextTitle =
      typeof body.title === 'string' && body.title.trim() ? body.title.trim() : job.title;

    const allowedCodecs: OutputCodec[] = ['h264', 'hevc', 'mov', 'prores', 'gif'];
    const nextCodec =
      body.codec && allowedCodecs.includes(body.codec) ? body.codec : job.codec;

    const nextMultiplier =
      typeof body.multiplier === 'number' &&
      Number.isFinite(body.multiplier) &&
      body.multiplier >= 0.25 &&
      body.multiplier <= 16
        ? normalizeInterpolationMultiplier(body.multiplier, job.multiplier)
        : job.multiplier;

    const nextTargetFps =
      typeof body.detectedTargetFps === 'number' &&
      Number.isFinite(body.detectedTargetFps) &&
      body.detectedTargetFps >= 1 &&
      body.detectedTargetFps <= 2000
        ? Math.round(body.detectedTargetFps * 100) / 100
        : job.targetFps;

    const nextTrimInfo = normalizeTrimRange(
      job.durationSec,
      body.trimStartSec !== undefined ? body.trimStartSec : job.trimStartSec,
      body.trimEndSec !== undefined ? body.trimEndSec : job.trimEndSec
    );
    const effectiveDur = nextTrimInfo.enabled
      ? nextTrimInfo.effectiveDurationSec
      : Math.max(0.5, job.durationSec);
    const nextTotalTargetFrames =
      nextTargetFps !== job.targetFps ||
      nextTrimInfo.startSec !== (job.trimStartSec ?? 0) ||
      nextTrimInfo.endSec !== (job.trimEndSec ?? job.durationSec)
        ? Math.max(1, Math.round(nextTargetFps * effectiveDur))
        : job.totalTargetFrames;

    const displayOutputName = resultFileName || nextFileName;

    const updated: VideoJob = {
      ...job,
      title: nextTitle,
      fileName: nextFileName,
      fileSizeBytes: nextFileSizeBytes,
      codec: nextCodec,
      multiplier: nextMultiplier,
      targetFps: nextTargetFps,
      totalTargetFrames: nextTotalTargetFrames,
      seamlessLoop:
        typeof body.seamlessLoop === 'boolean' ? body.seamlessLoop : Boolean(job.seamlessLoop),
      trimStartSec: nextTrimInfo.enabled ? nextTrimInfo.startSec : undefined,
      trimEndSec: nextTrimInfo.enabled ? nextTrimInfo.endSec : undefined,
      storageMode: 'google_drive',
      driveFolderId,
      sourceDriveFileId,
      resultDriveFileId,
      resultFileName,
      resultSizeBytes,
      hasUploadedSource: true,
      hasUploadedResult: true,
      sourceUrl: sourceDriveFileId ? undefined : job.sourceUrl,
      resultUrl: undefined,
      isDemo: false,
      importedToHistory:
        typeof body.importedToHistory === 'boolean'
          ? body.importedToHistory
            ? true
            : undefined
          : job.importedToHistory,
      queuedForWorker: false,
      status: 'completed',
      stage: 'completed',
      progressPercent: 100,
      currentFrame: nextTotalTargetFrames,
      processingFps: 0,
      etaSeconds: 0,
      errorMessage: undefined,
      completedAt: now,
      updatedAt: now,
      logs: [
        ...job.logs.slice(-299),
        createLog(
          'warn',
          `[${nextTitle} · ${displayOutputName}] Vídeo já interpolado encontrado no Google Drive (${nextTargetFps} fps) e carregado diretamente no site sem reprocessar no Colab.`,
          now
        ),
      ],
    };

    jobs[idx] = updated;
    saveJobs(jobs);
    broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
    return res.json(updated);
  });

  // Authentication routes (scrypt password hashing + HMAC-signed Bearer tokens)
  app.post('/api/auth/register', (req: Request, res: Response) => {
    const body = (req.body || {}) as { name?: string; email?: string; password?: string };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (name.length < 2) {
      return res.status(400).json({ error: 'Informe um nome com pelo menos 2 caracteres.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Informe um e-mail válido.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
    }
    if (users.some((u) => u.email === email)) {
      return res.status(409).json({ error: 'Já existe uma conta cadastrada com este e-mail.' });
    }

    const newUser: StoredUser = {
      id: `usr_${crypto.randomBytes(6).toString('hex')}`,
      name,
      email,
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString(),
    };
    users = [...users, newUser];
    saveUsers(users);

    const token = signToken({
      type: 'session',
      sub: newUser.id,
      name: newUser.name,
      email: newUser.email,
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    });
    const workerToken = signToken({
      type: 'worker',
      sub: newUser.id,
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });

    return res.status(201).json({ token, workerToken, user: toPublicUser(newUser) });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const body = (req.body || {}) as { email?: string; password?: string };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    const found = users.find((u) => u.email === email);
    if (!found || !verifyPassword(password, found.passwordHash)) {
      return res.status(401).json({ error: 'E-mail ou senha inválidos.' });
    }

    const token = signToken({
      type: 'session',
      sub: found.id,
      name: found.name,
      email: found.email,
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    });
    const workerToken = signToken({
      type: 'worker',
      sub: found.id,
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });

    return res.json({ token, workerToken, user: toPublicUser(found) });
  });

  app.get('/api/auth/me', (req: Request, res: Response) => {
    const user = getAuthenticatedUser(req);
    if (!user) return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
    const workerToken = signToken({
      type: 'worker',
      sub: user.id,
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    return res.json({ user, workerToken });
  });

  app.post('/api/auth/guest', (req: Request, res: Response) => {
    if (!verifyCookieRequestCsrf(req)) {
      return res.status(403).json({ error: 'Origem da solicitação inválida.' });
    }
    const existingCookie = parseCookies(req)[SESSION_COOKIE_NAME];
    const existingPayload = existingCookie ? verifyToken(existingCookie, 'session') : null;
    const ownerId =
      existingPayload && existingPayload.sub.startsWith('guest_')
        ? existingPayload.sub
        : `guest_${crypto.randomBytes(8).toString('hex')}`;
    const exp = Date.now() + TWO_WEEKS_MS;
    const token = signToken({
      type: 'session',
      sub: ownerId,
      name: existingPayload?.name,
      email: existingPayload?.email,
      exp,
    });
    const workerToken = signToken({ type: 'worker', sub: ownerId, exp });
    setAuthCookie(res, SESSION_COOKIE_NAME, token, TWO_WEEKS_SEC);
    return res.status(200).json({ token, workerToken, guestId: ownerId, expiresAt: exp });
  });

  app.post('/api/auth/google-session', async (req: Request, res: Response) => {
    if (!verifyCookieRequestCsrf(req)) {
      return res.status(403).json({ error: 'Origem da solicitação inválida.' });
    }
    const body = (req.body || {}) as { idToken?: string; accessToken?: string };
    const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
    if (!idToken) {
      return res.status(400).json({ error: 'Token de identidade Google ausente.' });
    }
    if (!GOOGLE_CLOUD_PROJECT_ID) {
      return res.status(500).json({ error: 'Projeto Firebase não configurado no servidor.' });
    }

    try {
      const claims = await verifyFirebaseIdToken(idToken, GOOGLE_CLOUD_PROJECT_ID);
      const googleOwnerId = deriveGoogleOwnerId(claims.uid);

      // Migrate any jobs created in the current guest session before sign-in
      const prevOwner = resolveOwnerId(req);
      if (prevOwner && prevOwner.startsWith('guest_') && prevOwner !== googleOwnerId) {
        let migrated = false;
        jobs = jobs.map((j) => {
          if (j.ownerId === prevOwner) {
            migrated = true;
            return { ...j, ownerId: googleOwnerId };
          }
          return j;
        });
        if (migrated) saveJobs(jobs);
      }

      const incomingAccessToken =
        typeof body.accessToken === 'string' && body.accessToken.trim().length > 20
          ? body.accessToken.trim()
          : null;

      let activeGoogleAccessToken: string | null = null;
      let activeOauthExpiresAt: number | null = null;
      const nowMs = Date.now();
      if (incomingAccessToken) {
        activeGoogleAccessToken = incomingAccessToken;
        const oauthExpMs = nowMs + OAUTH_COOKIE_TTL_MS;
        activeOauthExpiresAt = oauthExpMs;
        googleOAuthMemoryCache.set(googleOwnerId, {
          accessToken: incomingAccessToken,
          expiresAtMs: oauthExpMs,
        });
        const sealed = encryptJsonCookie({
          ownerId: googleOwnerId,
          accessToken: incomingAccessToken,
          exp: oauthExpMs,
        });
        setAuthCookie(res, OAUTH_COOKIE_NAME, sealed, OAUTH_COOKIE_TTL_SEC);
      } else {
        const memEntry = googleOAuthMemoryCache.get(googleOwnerId);
        if (memEntry && memEntry.expiresAtMs > nowMs) {
          activeGoogleAccessToken = memEntry.accessToken;
          activeOauthExpiresAt = memEntry.expiresAtMs;
        } else {
          const oauthCookie = parseCookies(req)[OAUTH_COOKIE_NAME];
          const decrypted = oauthCookie
            ? decryptJsonCookie<{ ownerId?: string; accessToken?: string; exp?: number }>(oauthCookie)
            : null;
          if (
            decrypted &&
            decrypted.ownerId === googleOwnerId &&
            typeof decrypted.accessToken === 'string' &&
            typeof decrypted.exp === 'number' &&
            decrypted.exp > nowMs
          ) {
            activeGoogleAccessToken = decrypted.accessToken;
            activeOauthExpiresAt = decrypted.exp;
            googleOAuthMemoryCache.set(googleOwnerId, {
              accessToken: decrypted.accessToken,
              expiresAtMs: decrypted.exp,
            });
          }
        }
      }

      const exp = nowMs + TWO_WEEKS_MS;
      const token = signToken({
        type: 'session',
        sub: googleOwnerId,
        name: claims.name,
        email: claims.email,
        exp,
      });
      const workerToken = signToken({ type: 'worker', sub: googleOwnerId, exp });
      setAuthCookie(res, SESSION_COOKIE_NAME, token, TWO_WEEKS_SEC);

      const streamTicketExp = Math.min(
        activeOauthExpiresAt ?? nowMs + DRIVE_STREAM_TICKET_TTL_MS,
        nowMs + DRIVE_STREAM_TICKET_TTL_MS,
      );
      const driveStreamTicket = activeGoogleAccessToken
        ? signToken({ type: 'drive_stream', sub: googleOwnerId, exp: streamTicketExp })
        : null;

      return res.json({
        token,
        workerToken,
        ownerId: googleOwnerId,
        expiresAt: exp,
        oauthExpiresAt: activeOauthExpiresAt,
        googleAccessToken: activeGoogleAccessToken,
        driveStreamTicket,
        driveStreamTicketExpiresAt: driveStreamTicket ? streamTicketExp : null,
      });
    } catch (err) {
      return res.status(401).json({
        error: err instanceof Error ? err.message : 'Sessão Google inválida ou expirada.',
      });
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    if (!verifyCookieRequestCsrf(req)) {
      return res.status(403).json({ error: 'Origem da solicitação inválida.' });
    }
    const ownerId = resolveOwnerId(req);
    if (ownerId) {
      googleOAuthMemoryCache.delete(ownerId);
    }
    clearAuthCookie(res, SESSION_COOKIE_NAME);
    clearAuthCookie(res, OAUTH_COOKIE_NAME);
    return res.json({ ok: true });
  });

  app.post('/api/auth/sse-ticket', (req: Request, res: Response) => {
    const ownerId = resolveOwnerId(req) || 'unauth';
    return res.json({ ticket: issueSseTicket(ownerId) });
  });

  // Issues a short-lived HMAC-signed streaming ticket (never embeds the Google OAuth token)
  // so <video src> and native <a download> can stream Google Drive bytes via HTTP Range (206).
  app.post('/api/drive/stream-ticket', (req: Request, res: Response) => {
    if (!verifyCookieRequestCsrf(req)) {
      return res.status(403).json({ error: 'Origem da solicitação inválida.' });
    }
    const ownerId = resolveOwnerId(req);
    if (!ownerId) {
      return res.status(401).json({ error: 'Sessão do aplicativo não autenticada.' });
    }

    const nowMs = Date.now();
    const bearer = extractGoogleBearerToken(req);
    const incomingGoogleToken =
      bearer && bearer.length > 20 && !verifyToken(bearer, 'session') ? bearer : null;

    let activeGoogleToken: string | null = null;
    if (incomingGoogleToken) {
      activeGoogleToken = incomingGoogleToken;
      const oauthExpMs = nowMs + OAUTH_COOKIE_TTL_MS;
      googleOAuthMemoryCache.set(ownerId, {
        accessToken: incomingGoogleToken,
        expiresAtMs: oauthExpMs,
      });
      const sealed = encryptJsonCookie({
        ownerId,
        accessToken: incomingGoogleToken,
        exp: oauthExpMs,
      });
      setAuthCookie(res, OAUTH_COOKIE_NAME, sealed, OAUTH_COOKIE_TTL_SEC);
    } else {
      activeGoogleToken = resolveGoogleOAuthTokenForOwner(req, ownerId);
    }

    if (!activeGoogleToken) {
      return res.status(401).json({
        error: 'Token do Google Drive ausente ou expirado. Reconecte sua conta Google.',
      });
    }

    const exp = nowMs + DRIVE_STREAM_TICKET_TTL_MS;
    const ticket = signToken({ type: 'drive_stream', sub: ownerId, exp });
    return res.json({ ticket, expiresAt: exp });
  });

  const handleDriveStream = async (req: Request, res: Response, isHead: boolean) => {
    const rawFileId = req.params.fileId;
    if (!isValidDriveFileId(rawFileId)) {
      return res.status(400).json({ error: 'ID de arquivo do Google Drive inválido.' });
    }

    const ticketParam = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
    const ticketPayload = ticketParam ? verifyToken(ticketParam, 'drive_stream') : null;
    const sessionOwnerId = resolveOwnerId(req);

    if (ticketParam && !ticketPayload) {
      return res.status(401).json({ error: 'Ticket de streaming expirado ou inválido.' });
    }
    if (ticketPayload && sessionOwnerId && ticketPayload.sub !== sessionOwnerId) {
      return res.status(403).json({ error: 'Ticket de streaming não pertence à sessão atual.' });
    }

    const ownerId = ticketPayload?.sub || sessionOwnerId;
    if (!ownerId) {
      return res.status(401).json({ error: 'Autenticação necessária para reproduzir este vídeo.' });
    }

    const googleToken = resolveGoogleOAuthTokenForOwner(req, ownerId);
    if (!googleToken) {
      return res.status(401).json({
        error: 'Sessão do Google Drive expirada. Reconecte sua conta Google.',
      });
    }

    const rawRange = req.header('range');
    const safeRange = rawRange ? sanitizeHttpRangeHeader(rawRange) : null;
    if (rawRange && !safeRange) {
      return res.status(400).json({ error: 'Cabeçalho Range inválido.' });
    }

    const upstreamUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rawFileId)}?alt=media`;
    const upstreamHeaders: Record<string, string> = {
      Authorization: `Bearer ${googleToken}`,
    };
    if (safeRange) {
      upstreamHeaders.Range = safeRange;
    }

    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onClientClose);

    try {
      const upstream = await fetch(upstreamUrl, {
        method: isHead ? 'HEAD' : 'GET',
        headers: upstreamHeaders,
        signal: abortController.signal,
      });

      if (!upstream.ok && upstream.status !== 206) {
        upstream.body?.cancel().catch(() => {});
        if (upstream.status === 416) {
          const contentRange = upstream.headers.get('content-range');
          if (contentRange) res.setHeader('Content-Range', contentRange);
          res.setHeader('Accept-Ranges', 'bytes');
          return res.status(416).end();
        }
        if (upstream.status === 401) {
          googleOAuthMemoryCache.delete(ownerId);
          return res.status(401).json({
            error: 'Sessão do Google Drive expirada. Reconecte sua conta Google.',
          });
        }
        if (upstream.status === 403) {
          return res.status(403).json({
            error: 'Sem permissão para acessar este vídeo no Google Drive.',
          });
        }
        if (upstream.status === 404) {
          return res.status(404).json({
            error: 'Vídeo não encontrado no Google Drive.',
          });
        }
        return res.status(502).json({
          error: `Falha ao transmitir vídeo do Google Drive (HTTP ${upstream.status}).`,
        });
      }

      const mimeHint = typeof req.query.mime === 'string' ? req.query.mime : null;
      const safeContentType = resolveSafeMediaContentType(
        upstream.headers.get('content-type'),
        mimeHint,
      );

      res.status(upstream.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', safeContentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('Vary', 'Range, Cookie');

      const forwardHeaders = ['content-length', 'content-range', 'etag', 'last-modified'] as const;
      for (const headerName of forwardHeaders) {
        const val = upstream.headers.get(headerName);
        if (val) {
          res.setHeader(headerName, val);
        }
      }

      if (req.query.download === '1') {
        const rawFileName =
          typeof req.query.filename === 'string' ? req.query.filename : 'video.mp4';
        res.setHeader(
          'Content-Disposition',
          buildContentDispositionAttachment(sanitizeDownloadFilename(rawFileName)),
        );
      }

      if (isHead || !upstream.body) {
        upstream.body?.cancel().catch(() => {});
        return res.end();
      }

      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as NodeWebReadableStream,
      );
      nodeStream.on('error', (streamErr) => {
        if (!abortController.signal.aborted && !res.writableEnded) {
          console.warn(
            '[drive-stream] erro ao transmitir stream:',
            streamErr instanceof Error ? streamErr.message : String(streamErr),
          );
          res.destroy();
        }
      });
      res.on('close', () => {
        if (!nodeStream.destroyed) {
          nodeStream.destroy();
        }
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (abortController.signal.aborted) {
        return;
      }
      if (!res.headersSent) {
        return res.status(502).json({
          error:
            err instanceof Error
              ? `Erro de conexão ao transmitir vídeo: ${err.message}`
              : 'Erro de conexão ao transmitir vídeo do Google Drive.',
        });
      }
      res.destroy();
    }
  };

  app.get('/api/drive/stream/:fileId', (req: Request, res: Response) => {
    void handleDriveStream(req, res, false);
  });

  app.head('/api/drive/stream/:fileId', (req: Request, res: Response) => {
    void handleDriveStream(req, res, true);
  });

  app.get('/api/config', (req: Request, res: Response) => {
    const identity = getSessionIdentity(req);
    const ownerId = identity?.ownerId || 'unauth';
    res.json({
      publicBaseUrl: resolvePublicBaseUrl(req),
      knownBaseUrls: resolveKnownBaseUrls(req),
      workerStatus: getWorkerStatus(ownerId),
      user: identity && !identity.isGuest ? identity.user : null,
    });
  });

  app.get('/api/worker/status', (req: Request, res: Response) => {
    const ownerId = resolveOwnerId(req) || 'unauth';
    res.json(getWorkerStatus(ownerId));
  });

  app.get('/api/worker/notebook.ipynb', (req: Request, res: Response) => {
    const baseUrl = resolvePublicBaseUrl(req);
    const extraParam = typeof req.query.urls === 'string' ? req.query.urls.split(',') : [];
    const extraUrls = [...resolveKnownBaseUrls(req), ...extraParam];
    const ownerId = resolveOwnerId(req);
    const workerToken = ownerId
      ? signToken({
          type: 'worker',
          sub: ownerId,
          exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
        })
      : '';
    const nb = buildColabWorkerNotebook(baseUrl, workerToken, extraUrls);
    res.setHeader('Content-Type', 'application/x-ipynb+json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="FluxoFrame_Worker_Colab.ipynb"');
    return res.send(nb);
  });

  app.post('/api/worker/claim', (req: Request, res: Response) => {
    const body = (req.body || {}) as {
      gpuName?: string;
      vramTotalMb?: number;
      workerToken?: string;
    };

    if (typeof body.workerToken !== 'string' || !body.workerToken.trim()) {
      return res.status(401).json({
        error: 'Token do Worker ausente. Baixe ou copie o script atualizado em "Conectar Google Colab" no site.',
      });
    }
    const verified = verifyToken(body.workerToken.trim(), 'worker');
    if (!verified) {
      return res.status(401).json({ error: 'Token do worker Colab inválido ou expirado.' });
    }
    const ownerId = verified.sub;

    const wasConnected = getWorkerStatus(ownerId).connected;
    const prev = workerStates.get(ownerId) || {
      lastSeenMs: 0,
      gpuName: null,
      vramTotalMb: null,
      lastSeenAt: null,
    };
    const nextEntry: WorkerStateEntry = {
      lastSeenMs: Date.now(),
      lastSeenAt: new Date().toISOString(),
      gpuName: typeof body.gpuName === 'string' && body.gpuName.trim() ? body.gpuName.trim() : prev.gpuName,
      vramTotalMb:
        typeof body.vramTotalMb === 'number' && Number.isFinite(body.vramTotalMb)
          ? body.vramTotalMb
          : prev.vramTotalMb,
    };
    workerStates.set(ownerId, nextEntry);

    const status = getWorkerStatus(ownerId);
    if (!wasConnected) {
      broadcastSse(ownerId, 'worker_status', status);
    }

    const idx = jobs.findIndex(
      (j) =>
        j.ownerId === ownerId &&
        j.queuedForWorker &&
        j.status === 'waiting_colab' &&
        j.hasUploadedSource
    );
    if (idx === -1) {
      return res.json({ job: null, workerStatus: status });
    }

    const job = jobs[idx];
    stopSimulation(job.id);
    canceledJobIds.delete(job.id);
    const now = new Date().toISOString();
    const claimed: VideoJob = {
      ...job,
      queuedForWorker: false,
      status: 'running',
      stage: 'connecting_gpu',
      progressPercent: 4,
      gpuName: nextEntry.gpuName || job.gpuName,
      vramTotalMb: nextEntry.vramTotalMb ?? job.vramTotalMb,
      updatedAt: now,
      logs: [
        ...job.logs.slice(-299),
        createLog(
          'info',
          `[${job.title} · ${job.fileName}] Colab conectado (${nextEntry.gpuName || 'GPU'}) assumiu a tarefa automaticamente.`,
          now
        ),
      ],
    };

    jobs[idx] = claimed;
    saveJobs(jobs);
    broadcastSse(ownerId, 'job_updated', claimed);
    return res.json({ job: claimed, workerStatus: status });
  });

  const pickActiveGpuRuntime = (runtimes: ColabRuntimeInfo[]): ColabRuntimeInfo | null => {
    return (
      runtimes.find(
        (r) =>
          ((r.accelerator && r.accelerator.toUpperCase() !== 'NONE') ||
            r.variant.toUpperCase().includes('GPU')) &&
          r.state !== 'ERROR' &&
          r.state !== 'DELETING'
      ) || null
    );
  };

  const formatRuntimeGpuLabel = (rt: ColabRuntimeInfo | null): string => {
    if (!rt) return 'GPU Colab';
    const acc = rt.accelerator && rt.accelerator.toUpperCase() !== 'NONE' ? rt.accelerator : '';
    return acc ? `Google Colab (${acc})` : 'Google Colab GPU';
  };

  const provisionGpuRuntime = async (
    client: ColabMcpClient
  ): Promise<{ runtime: ColabRuntimeInfo; reused: boolean }> => {
    const existingRuntimes = await client.listRuntimes();
    const active = pickActiveGpuRuntime(existingRuntimes);
    if (active) {
      return { runtime: active, reused: true };
    }
    const specs = await client.listRuntimeSpecs();
    const gpuSpecs = selectGpuSpecs(specs);
    if (gpuSpecs.length === 0) {
      throw new ColabMcpError(
        'Nenhuma GPU elegível disponível nesta conta Google no momento. Tente novamente ou use o Worker Manual.',
        { status: 400 }
      );
    }
    let lastError: unknown = null;
    for (const spec of gpuSpecs.slice(0, 3)) {
      try {
        const created = await client.createRuntime(spec);
        return { runtime: created, reused: false };
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError instanceof Error) {
      throw lastError;
    }
    throw new ColabMcpError('Não foi possível alocar uma GPU no Google Colab.', { status: 503 });
  };

  const runAutoColabPipeline = async (opts: {
    ownerId: string;
    jobId: string;
    googleToken: string;
    resolvedApiBase: string;
  }) => {
    const { ownerId, jobId, googleToken, resolvedApiBase } = opts;
    const isJobStillActive = (): VideoJob | null => {
      if (canceledJobIds.has(jobId)) return null;
      const current = jobs.find((j) => j.id === jobId);
      if (!current) return null;
      if (current.status === 'completed' || current.status === 'waiting_colab') return null;
      return current;
    };

    const updateJobState = (patch: ProgressWebhookPayload) => {
      const idx = jobs.findIndex((j) => j.id === jobId);
      if (idx === -1) return;
      const updated = applyProgressUpdate(jobs[idx], patch);
      jobs[idx] = updated;
      saveJobs(jobs);
      broadcastSse(ownerId, 'job_updated', updated);
    };

    let keepaliveTimer: NodeJS.Timeout | null = null;
    let keepaliveStopped = false;
    let keepaliveInFlight = false;

    try {
      const client = new ColabMcpClient({
        accessToken: googleToken,
        projectId: GOOGLE_CLOUD_PROJECT_ID,
      });
      await client.initialize();
      if (!isJobStillActive()) return;

      const { runtime, reused } = await provisionGpuRuntime(client);
      if (!isJobStillActive()) return;

      const gpuLabel = formatRuntimeGpuLabel(runtime);

      const cachedRt = googleColabRuntimes.get(ownerId);
      let sessionName =
        reused &&
        cachedRt &&
        cachedRt.runtimeName === runtime.name &&
        cachedRt.sessionName &&
        !cachedRt.runningJobId
          ? cachedRt.sessionName
          : '';
      let keepaliveSessionName =
        reused &&
        cachedRt &&
        cachedRt.runtimeName === runtime.name &&
        cachedRt.keepaliveSessionName
          ? cachedRt.keepaliveSessionName
          : '';
      const reusingSession = Boolean(sessionName);

      updateJobState({
        status: 'running',
        stage: 'connecting_gpu',
        progressPercent: 5,
        gpuName: gpuLabel,
        logMessage: reusingSession
          ? `Runtime e sessão ativos reutilizados (${gpuLabel}). Iniciando preparo rápido...`
          : reused
            ? `Runtime ativo reutilizado (${gpuLabel}). Abrindo sessão de execução...`
            : `Nova GPU provisionada (${gpuLabel}). Iniciando sessão Python no Colab...`,
        logLevel: 'info',
      });

      if (!sessionName) {
        sessionName = await client.createSession(runtime.name);
      }
      googleColabRuntimes.set(ownerId, {
        runtimeName: runtime.name,
        gpuName: gpuLabel,
        sessionName,
        keepaliveSessionName: keepaliveSessionName || undefined,
        runningJobId: jobId,
        updatedAtMs: Date.now(),
      });

      let keepaliveClient: ColabMcpClient | null = null;
      const getKeepaliveClient = async (): Promise<ColabMcpClient> => {
        if (!keepaliveClient) {
          keepaliveClient = new ColabMcpClient({
            accessToken: googleToken,
            projectId: GOOGLE_CLOUD_PROJECT_ID,
          });
          await keepaliveClient.initialize();
        }
        return keepaliveClient;
      };

      const sendColabKeepalive = async () => {
        if (keepaliveStopped || keepaliveInFlight || !isJobStillActive()) return;
        keepaliveInFlight = true;
        try {
          const kaClient = await getKeepaliveClient();
          if (keepaliveStopped || !isJobStillActive()) return;
          await kaClient.getRuntime(runtime.name).catch(() => null);
          if (!keepaliveSessionName) {
            keepaliveSessionName = await kaClient.createSession(runtime.name);
            const curRt = googleColabRuntimes.get(ownerId);
            if (curRt && curRt.runtimeName === runtime.name) {
              googleColabRuntimes.set(ownerId, {
                ...curRt,
                keepaliveSessionName,
                updatedAtMs: Date.now(),
              });
            }
          }
          await kaClient.executeCode({
            session: keepaliveSessionName,
            code: COLAB_KEEPALIVE_PYTHON,
            executionId: crypto.randomUUID(),
          });
        } catch (kaErr) {
          const kaMsg = kaErr instanceof Error ? kaErr.message.toLowerCase() : '';
          if (kaMsg.includes('not_found') || kaMsg.includes('404') || kaMsg.includes('session')) {
            keepaliveSessionName = '';
          } else {
            keepaliveClient = null;
          }
        } finally {
          keepaliveInFlight = false;
        }
      };
      keepaliveTimer = setInterval(() => {
        void sendColabKeepalive();
      }, COLAB_KEEPALIVE_INTERVAL_MS);

      const latestJob = isJobStillActive();
      if (!latestJob) return;

      const pythonCode = buildColabSnippet(latestJob, resolvedApiBase, {
        driveAccessToken: googleToken,
      });
      const launcherCode = buildDetachedColabLauncher(pythonCode, jobId);
      updateJobState({
        status: 'running',
        stage: 'connecting_gpu',
        progressPercent: 8,
        logMessage: `Sessão Colab pronta. Iniciando pipeline RIFE em segundo plano (servidor: ${resolvedApiBase})...`,
        logLevel: 'info',
      });

      const execStartedAt = Date.now();
      let attempt = 0;
      let recreatedSession = false;
      let launchedInMonitor = false;
      let execRes: { stdout: string; stderr: string; executionError: string | null } | null = null;
      while (attempt < 4) {
        const current = isJobStillActive();
        if (!current) return;
        try {
          execRes = await client.executeCode({
            session: sessionName,
            code: launcherCode,
            executionId: crypto.randomUUID(),
          });
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const lowerMsg = msg.toLowerCase();
          const lastHookMs = lastColabWebhookMs.get(jobId) ?? 0;

          if (
            reusingSession &&
            !recreatedSession &&
            lastHookMs < execStartedAt &&
            (lowerMsg.includes('not_found') || lowerMsg.includes('404') || lowerMsg.includes('session'))
          ) {
            recreatedSession = true;
            sessionName = await client.createSession(runtime.name);
            googleColabRuntimes.set(ownerId, {
              runtimeName: runtime.name,
              gpuName: gpuLabel,
              sessionName,
              keepaliveSessionName: keepaliveSessionName || undefined,
              runningJobId: jobId,
              updatedAtMs: Date.now(),
            });
            continue;
          }

          if (lastHookMs >= execStartedAt) {
            launchedInMonitor = true;
            break;
          }

          if (isReusableDeadlineOrTransientError(msg) && attempt < 3 && isJobStillActive()) {
            attempt += 1;
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          throw err;
        }
      }

      if (!launchedInMonitor && execRes?.executionError) {
        const translated = translateColabErrorToPortuguese(execRes.executionError);
        updateJobState({
          status: 'error',
          errorMessage: translated,
          logMessage: `Erro ao iniciar execução no Colab: ${translated}`,
          logLevel: 'error',
        });
        return;
      }

      let checkClient: ColabMcpClient | null = client;
      let lastRuntimeCheckMs = 0;
      let lastStatePollMs = 0;
      let lastAliveSignalMs = execStartedAt;
      let lastAppliedSeq = 0;
      let lastAppliedLogSeq = 0;
      let keepaliveNoticeSent = false;
      const validStages = new Set<PipelineStage>([
        'idle',
        'connecting_gpu',
        'downloading_source',
        'installing_rife',
        'extracting_frames',
        'interpolating',
        'encoding_video',
        'uploading_result',
        'completed',
        'error',
      ]);
      const toValidStage = (val?: string): PipelineStage | undefined =>
        val && validStages.has(val as PipelineStage) ? (val as PipelineStage) : undefined;

      while (true) {
        await new Promise((r) => setTimeout(r, 3000));
        const watched = jobs.find((j) => j.id === jobId);
        if (
          !watched ||
          canceledJobIds.has(jobId) ||
          watched.status === 'completed' ||
          watched.hasUploadedResult ||
          watched.status === 'waiting_colab' ||
          watched.status === 'error'
        ) {
          return;
        }

        const nowMs = Date.now();
        const lastHttpMs = lastColabWebhookMs.get(jobId) ?? 0;
        const webhooksSilentMs = nowMs - Math.max(lastHttpMs, execStartedAt);

        if (webhooksSilentMs >= 4_000 && nowMs - lastStatePollMs >= 4_000) {
          lastStatePollMs = nowMs;
          try {
            if (!checkClient) {
              checkClient = new ColabMcpClient({
                accessToken: googleToken,
                projectId: GOOGLE_CLOUD_PROJECT_ID,
              });
              await checkClient.initialize();
            }

            let procCheck = await checkClient
              .executeCode({
                session: sessionName,
                code: buildColabProcessCheckPython(jobId),
                executionId: crypto.randomUUID(),
              })
              .catch(async (pollErr) => {
                const msg = pollErr instanceof Error ? pollErr.message.toLowerCase() : '';
                if (msg.includes('not_found') || msg.includes('404') || msg.includes('session')) {
                  sessionName = await checkClient!.createSession(runtime.name);
                  const curRt = googleColabRuntimes.get(ownerId);
                  if (curRt && curRt.runtimeName === runtime.name) {
                    googleColabRuntimes.set(ownerId, {
                      ...curRt,
                      sessionName,
                      updatedAtMs: Date.now(),
                    });
                  }
                  return checkClient!.executeCode({
                    session: sessionName,
                    code: buildColabProcessCheckPython(jobId),
                    executionId: crypto.randomUUID(),
                  });
                }
                throw pollErr;
              });

            const parsed = procCheck?.stdout ? parseColabProcessCheckOutput(procCheck.stdout) : null;
            if (parsed?.alive) {
              lastAliveSignalMs = Date.now();
            }

            if (parsed?.state) {
              const st = parsed.state;
              lastAliveSignalMs = Date.now();
              const unseenLogs = (st.logs ?? []).filter((entry) => entry.seq > lastAppliedLogSeq);
              if (unseenLogs.length > 0) {
                lastAppliedLogSeq = unseenLogs[unseenLogs.length - 1].seq;
              }

              const curIdx = jobs.findIndex((j) => j.id === jobId);
              if (curIdx !== -1 && unseenLogs.length > 1) {
                const stampNow = new Date().toISOString();
                const extraLogs = unseenLogs
                  .slice(0, -1)
                  .map((entry) => createLog(entry.level, entry.message, stampNow));
                jobs[curIdx] = {
                  ...jobs[curIdx],
                  logs: [...jobs[curIdx].logs, ...extraLogs].slice(-300),
                };
              }
              const trailingLog = unseenLogs.length > 0 ? unseenLogs[unseenLogs.length - 1] : undefined;

              if (st.seq > lastAppliedSeq || trailingLog) {
                if (st.seq > lastAppliedSeq) {
                  lastAppliedSeq = st.seq;
                }

                if (st.status === 'completed') {
                  const curJob = jobs.find((j) => j.id === jobId);
                  if (!curJob || canceledJobIds.has(jobId)) return;

                  if (st.resultDriveFileId && isValidDriveId(st.resultDriveFileId)) {
                    const driveId = st.resultDriveFileId.trim();
                    const driveFileName =
                      typeof st.resultFileName === 'string' && st.resultFileName.trim()
                        ? st.resultFileName.trim()
                        : curJob.resultFileName;
                    const driveSizeBytes =
                      typeof st.resultSizeBytes === 'number' && Number.isFinite(st.resultSizeBytes) && st.resultSizeBytes >= 0
                        ? Math.round(st.resultSizeBytes)
                        : curJob.resultSizeBytes;
                    const doneNow = new Date().toISOString();
                    const doneIdx = jobs.findIndex((j) => j.id === jobId);
                    if (doneIdx !== -1) {
                      const prev = jobs[doneIdx];
                      const nextLogs = trailingLog
                        ? [...prev.logs.slice(-299), createLog(trailingLog.level, trailingLog.message, doneNow)]
                        : prev.logs;
                      const finalized: VideoJob = {
                        ...prev,
                        storageMode: 'google_drive',
                        hasUploadedResult: true,
                        resultDriveFileId: driveId,
                        resultFileName: driveFileName,
                        resultSizeBytes: driveSizeBytes,
                        resultUrl: undefined,
                        queuedForWorker: false,
                        status: 'completed',
                        stage: 'completed',
                        progressPercent: 100,
                        currentFrame: st.totalTargetFrames ?? prev.totalTargetFrames,
                        totalTargetFrames: st.totalTargetFrames ?? prev.totalTargetFrames,
                        sourceFps: typeof st.sourceFps === 'number' && st.sourceFps >= 1 && st.sourceFps <= 240 ? Math.round(st.sourceFps * 100) / 100 : prev.sourceFps,
                        processingFps: 0,
                        etaSeconds: 0,
                        gpuName: st.gpuName !== undefined ? st.gpuName : prev.gpuName,
                        vramUsedMb: st.vramUsedMb !== undefined ? st.vramUsedMb : prev.vramUsedMb,
                        vramTotalMb: st.vramTotalMb !== undefined ? st.vramTotalMb : prev.vramTotalMb,
                        updatedAt: doneNow,
                        completedAt: prev.completedAt || doneNow,
                        logs: nextLogs,
                      };
                      jobs[doneIdx] = finalized;
                      saveJobs(jobs);
                      broadcastSse(ownerId, 'job_updated', finalized);
                    }
                    return;
                  }

                  if (!curJob.sourceDriveFileId || curJob.hasUploadedResult) {
                    updateJobState({
                      status: 'completed',
                      stage: 'completed',
                      progressPercent: 100,
                      currentFrame: st.totalTargetFrames,
                      totalTargetFrames: st.totalTargetFrames,
                      processingFps: 0,
                      etaSeconds: 0,
                      gpuName: st.gpuName,
                      vramUsedMb: st.vramUsedMb,
                      vramTotalMb: st.vramTotalMb,
                      sourceFps: typeof st.sourceFps === 'number' ? st.sourceFps : undefined,
                      logMessage: trailingLog?.message,
                      logLevel: trailingLog?.level,
                    });
                    return;
                  }
                } else if (st.status === 'error') {
                  updateJobState({
                    status: 'error',
                    stage: 'error',
                    errorMessage: st.errorMessage || 'O processo no Google Colab retornou um erro.',
                    gpuName: st.gpuName,
                    vramUsedMb: st.vramUsedMb,
                    vramTotalMb: st.vramTotalMb,
                    logMessage: trailingLog?.message || st.errorMessage || 'Erro no processamento do Google Colab.',
                    logLevel: 'error',
                  });
                  return;
                } else {
                  updateJobState({
                    status: 'running',
                    stage: toValidStage(st.stage),
                    progressPercent: st.progressPercent,
                    currentFrame: st.currentFrame,
                    totalTargetFrames: st.totalTargetFrames,
                    processingFps: st.processingFps,
                    etaSeconds: st.etaSeconds,
                    gpuName: st.gpuName,
                    vramUsedMb: st.vramUsedMb,
                    vramTotalMb: st.vramTotalMb,
                    sourceFps: typeof st.sourceFps === 'number' ? st.sourceFps : undefined,
                    currentPart: typeof st.currentPart === 'number' ? st.currentPart : undefined,
                    totalParts: typeof st.totalParts === 'number' ? st.totalParts : undefined,
                    logMessage: trailingLog?.message,
                    logLevel: trailingLog?.level,
                  });
                }
              }
            }

            if (parsed && !parsed.alive && procCheck?.stdout && procCheck.stdout.includes('FLUXO_PROC_DEAD:')) {
              await new Promise((r) => setTimeout(r, 2500));
              const recheck = jobs.find((j) => j.id === jobId);
              if (
                recheck &&
                !canceledJobIds.has(jobId) &&
                recheck.status !== 'completed' &&
                !recheck.hasUploadedResult &&
                recheck.status !== 'error' &&
                recheck.status !== 'waiting_colab'
              ) {
                const rawTail = parsed.deadTail || '';
                const errMsg = rawTail
                  ? `O processo no Google Colab encerrou antes de concluir: ${rawTail}`
                  : 'O processo no Google Colab encerrou inesperadamente durante a etapa atual.';
                updateJobState({
                  status: 'error',
                  errorMessage: errMsg,
                  logMessage: errMsg,
                  logLevel: 'error',
                });
              }
              return;
            }
          } catch {
            checkClient = null;
          }
        }

        const latestSignal = Math.max(lastHttpMs, lastAliveSignalMs);
        const silentMs = Date.now() - latestSignal;

        if (silentMs > 45_000 && Date.now() - lastRuntimeCheckMs > 30_000) {
          lastRuntimeCheckMs = Date.now();
          try {
            if (!checkClient) {
              checkClient = new ColabMcpClient({
                accessToken: googleToken,
                projectId: GOOGLE_CLOUD_PROJECT_ID,
              });
              await checkClient.initialize();
            }
            const rtInfo = await checkClient.getRuntime(runtime.name);
            const decision = !rtInfo
              ? 'runtime_dead'
              : evaluateColabSilentWatchdog({
                  silentMs,
                  runtimeState: rtInfo.state,
                });
            if (decision === 'runtime_dead') {
              await new Promise((r) => setTimeout(r, 2500));
              const recheck = jobs.find((j) => j.id === jobId);
              if (
                recheck &&
                !canceledJobIds.has(jobId) &&
                recheck.status !== 'completed' &&
                !recheck.hasUploadedResult &&
                recheck.status !== 'error' &&
                recheck.status !== 'waiting_colab'
              ) {
                updateJobState({
                  status: 'error',
                  errorMessage:
                    'O runtime do Google Colab foi encerrado inesperadamente durante o processamento.',
                  logMessage:
                    'O runtime do Google Colab encerrou ou desconectou durante o processamento.',
                  logLevel: 'error',
                });
              }
              return;
            }

            if (!keepaliveNoticeSent && silentMs > 90_000) {
              keepaliveNoticeSent = true;
              updateJobState({
                logMessage:
                  'Runtime do Colab segue ativo em segundo plano; mantendo sessão aquecida enquanto a GPU conclui...',
                logLevel: 'info',
              });
            }
          } catch {
            checkClient = null;
          }
        }

        if (evaluateColabSilentWatchdog({ silentMs, timeoutMs: COLAB_SILENT_TIMEOUT_MS }) === 'silent_timeout') {
          throw new Error('O Google Colab ficou sem responder por mais de 10 minutos.');
        }
      }
    } catch (err) {
      if (canceledJobIds.has(jobId)) return;
      const current = jobs.find((j) => j.id === jobId);
      if (!current || current.status === 'completed' || current.status === 'waiting_colab') return;
      const rawMsg = err instanceof Error ? err.message : 'Falha ao executar no Google Colab.';
      const friendlyMsg = translateColabErrorToPortuguese(rawMsg);
      updateJobState({
        status: 'error',
        errorMessage: friendlyMsg,
        logMessage: `Falha automática no Google Colab: ${friendlyMsg}`,
        logLevel: 'error',
      });
    } finally {
      keepaliveStopped = true;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      const prevEntry = googleColabRuntimes.get(ownerId);
      if (prevEntry && prevEntry.runningJobId === jobId) {
        googleColabRuntimes.set(ownerId, {
          ...prevEntry,
          runningJobId: undefined,
          updatedAtMs: Date.now(),
        });
      }
    }
  };

  // Automatic Google Colab MCP integration routes
  app.post('/api/colab/inspect', async (req: Request, res: Response) => {
    const ownerId = resolveOwnerId(req);
    if (!ownerId) {
      return res.status(401).json({ error: 'Sessão do aplicativo não inicializada.' });
    }
    const googleToken = extractGoogleBearerToken(req);
    try {
      await verifyGoogleOAuthToken(googleToken);
      const client = new ColabMcpClient({
        accessToken: googleToken,
        projectId: GOOGLE_CLOUD_PROJECT_ID,
      });
      await client.initialize();
      const [runtimes, runtimeSpecs] = await Promise.all([
        client.listRuntimes(),
        client.listRuntimeSpecs(),
      ]);
      const eligibleGpus = selectGpuSpecs(runtimeSpecs);
      const activeGpuRuntime = pickActiveGpuRuntime(runtimes);
      if (activeGpuRuntime) {
        const prevEntry = googleColabRuntimes.get(ownerId);
        googleColabRuntimes.set(ownerId, {
          runtimeName: activeGpuRuntime.name,
          gpuName: formatRuntimeGpuLabel(activeGpuRuntime),
          sessionName:
            prevEntry?.runtimeName === activeGpuRuntime.name ? prevEntry.sessionName : undefined,
          runningJobId: prevEntry?.runningJobId,
          updatedAtMs: Date.now(),
        });
      } else {
        googleColabRuntimes.delete(ownerId);
      }
      const result: ColabInspectResult = {
        connected: true,
        projectId: GOOGLE_CLOUD_PROJECT_ID,
        runtimeSpecs,
        runtimes,
        eligibleGpus,
        activeGpuRuntime,
      };
      return res.json(result);
    } catch (err) {
      const status = err instanceof ColabMcpError && err.status ? err.status : 500;
      const message =
        err instanceof Error
          ? translateColabErrorToPortuguese(err.message)
          : 'Erro ao consultar Google Colab.';
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/colab/provision', async (req: Request, res: Response) => {
    const ownerId = resolveOwnerId(req);
    if (!ownerId) {
      return res.status(401).json({ error: 'Sessão do aplicativo não inicializada.' });
    }
    const googleToken = extractGoogleBearerToken(req);
    try {
      await verifyGoogleOAuthToken(googleToken);
      const client = new ColabMcpClient({
        accessToken: googleToken,
        projectId: GOOGLE_CLOUD_PROJECT_ID,
      });
      await client.initialize();
      const { runtime, reused } = await provisionGpuRuntime(client);
      const gpuLabel = formatRuntimeGpuLabel(runtime);
      const prevEntry = googleColabRuntimes.get(ownerId);
      googleColabRuntimes.set(ownerId, {
        runtimeName: runtime.name,
        gpuName: gpuLabel,
        sessionName: prevEntry?.runtimeName === runtime.name ? prevEntry.sessionName : undefined,
        runningJobId: prevEntry?.runningJobId,
        updatedAtMs: Date.now(),
      });
      return res.json({ runtime, reused });
    } catch (err) {
      const status = err instanceof ColabMcpError && err.status ? err.status : 500;
      const message =
        err instanceof Error
          ? translateColabErrorToPortuguese(err.message)
          : 'Erro ao alocar GPU no Google Colab.';
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/colab/gpu-details', async (req: Request, res: Response) => {
    const ownerId = resolveOwnerId(req);
    if (!ownerId) {
      return res.status(401).json({ error: 'Sessão do aplicativo não inicializada.' });
    }
    const googleToken = extractGoogleBearerToken(req);
    const body = (req.body || {}) as { runtimeName?: string };
    const requestedName = typeof body.runtimeName === 'string' ? body.runtimeName.trim() : '';

    try {
      const tokenInfo = await verifyGoogleOAuthToken(googleToken);
      const client = new ColabMcpClient({
        accessToken: googleToken,
        projectId: GOOGLE_CLOUD_PROJECT_ID,
      });
      await client.initialize();
      const runtimes = await client.listRuntimes();
      const targetRuntime =
        (requestedName
          ? runtimes.find(
              (r) => r.name === requestedName && r.state !== 'ERROR' && r.state !== 'DELETING'
            )
          : null) || pickActiveGpuRuntime(runtimes);

      if (!targetRuntime) {
        return res.status(404).json({
          error:
            'Nenhuma GPU ativa encontrada no Google Colab. Clique em "Ativar GPU Agora" primeiro.',
        });
      }

      const prevCached = googleColabRuntimes.get(ownerId);
      let sessionName =
        prevCached &&
        prevCached.runtimeName === targetRuntime.name &&
        prevCached.sessionName &&
        !prevCached.runningJobId
          ? prevCached.sessionName
          : await client.createSession(targetRuntime.name);
      const executionId = crypto.randomUUID();
      let execRes: { stdout: string; stderr: string; executionError: string | null } = {
        stdout: '',
        stderr: '',
        executionError: null,
      };
      let attempt = 0;
      let recreated = false;
      while (attempt < 5) {
        try {
          execRes = await client.executeCode({
            session: sessionName,
            code: COLAB_GPU_INSPECT_PYTHON,
            executionId,
          });
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const lowerMsg = msg.toLowerCase();
          if (
            !recreated &&
            (lowerMsg.includes('not_found') || lowerMsg.includes('404') || lowerMsg.includes('session'))
          ) {
            recreated = true;
            sessionName = await client.createSession(targetRuntime.name);
            continue;
          }
          if (isReusableDeadlineOrTransientError(msg) && attempt < 4) {
            attempt += 1;
            await new Promise((r) => setTimeout(r, 1000));
            continue;
          }
          throw err;
        }
      }

      const details = parseColabGpuInspectOutput(execRes.stdout, targetRuntime, tokenInfo.email);
      const prevWorker = workerStates.get(ownerId);
      const nextGpuLabel = details.gpuName || formatRuntimeGpuLabel(targetRuntime);
      if (prevWorker && getWorkerStatus(ownerId).connected) {
        workerStates.set(ownerId, {
          ...prevWorker,
          gpuName: nextGpuLabel,
          vramTotalMb: details.vramTotalMb ?? prevWorker.vramTotalMb,
        });
      }
      googleColabRuntimes.set(ownerId, {
        runtimeName: targetRuntime.name,
        gpuName: nextGpuLabel,
        sessionName,
        updatedAtMs: Date.now(),
      });

      return res.json(details);
    } catch (err) {
      const status = err instanceof ColabMcpError && err.status ? err.status : 500;
      const message =
        err instanceof Error
          ? translateColabErrorToPortuguese(err.message)
          : 'Erro ao inspecionar GPU ativa do Google Colab.';
      return res.status(status).json({ error: message });
    }
  });

  app.delete('/api/colab/runtime', async (req: Request, res: Response) => {
    const ownerId = resolveOwnerId(req);
    if (!ownerId) {
      return res.status(401).json({ error: 'Sessão do aplicativo não inicializada.' });
    }
    const googleToken = extractGoogleBearerToken(req);
    const body = (req.body || {}) as { runtimeName?: string };
    const requestedName =
      typeof body.runtimeName === 'string' && body.runtimeName.trim()
        ? body.runtimeName.trim()
        : googleColabRuntimes.get(ownerId)?.runtimeName || '';
    if (!requestedName) {
      return res.status(400).json({ error: 'Informe o identificador do runtime para encerrar.' });
    }
    try {
      await verifyGoogleOAuthToken(googleToken);
      const client = new ColabMcpClient({
        accessToken: googleToken,
        projectId: GOOGLE_CLOUD_PROJECT_ID,
      });
      await client.initialize();
      await client.deleteRuntime(requestedName);
      googleColabRuntimes.delete(ownerId);
      workerStates.delete(ownerId);
      broadcastSse(ownerId, 'worker_status', getWorkerStatus(ownerId));
      return res.json({ deleted: true, runtimeName: requestedName });
    } catch (err) {
      const status = err instanceof ColabMcpError && err.status ? err.status : 500;
      const message =
        err instanceof Error
          ? translateColabErrorToPortuguese(err.message)
          : 'Erro ao encerrar runtime do Google Colab.';
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/colab/run', async (req: Request, res: Response) => {
    const ownerId = resolveOwnerId(req);
    if (!ownerId) {
      return res.status(401).json({ error: 'Sessão do aplicativo não inicializada.' });
    }
    const googleToken = extractGoogleBearerToken(req);
    const body = (req.body || {}) as { jobId?: string; publicUrl?: string };
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
    if (!isValidJobId(jobId)) {
      return res.status(400).json({ error: 'ID da tarefa inválido.' });
    }
    const idx = jobs.findIndex((j) => j.id === jobId);
    if (idx === -1) {
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }
    const job = jobs[idx];
    if (!canAccessJob(req, job)) {
      return res.status(403).json({ error: 'Acesso negado.' });
    }
    const appendPreflightErrorLog = (errMsg: string) => {
      const errTs = new Date().toISOString();
      const updatedWithErr: VideoJob = {
        ...jobs[idx],
        updatedAt: errTs,
        logs: [
          ...jobs[idx].logs.slice(-299),
          createLog('error', `[${jobs[idx].title} · ${jobs[idx].fileName}] ${errMsg}`, errTs),
        ],
      };
      jobs[idx] = updatedWithErr;
      saveJobs(jobs);
      broadcastSse(ownerId, 'job_updated', updatedWithErr);
    };

    if (!job.hasUploadedSource) {
      const msg = 'Envie o arquivo de vídeo antes de iniciar no Google Colab.';
      appendPreflightErrorLog(msg);
      return res.status(400).json({ error: msg });
    }
    if (job.status === 'running') {
      return res.status(409).json({ error: 'Esta tarefa já está em execução.' });
    }

    try {
      const tokenInfo = await verifyGoogleOAuthToken(googleToken);
      if (job.sourceDriveFileId && !tokenInfo.hasDriveScope) {
        const msg =
          'Permissão do Google Drive não concedida. Reconecte com o Google marcando o acesso ao Google Drive.';
        appendPreflightErrorLog(msg);
        return res.status(403).json({ error: msg });
      }
    } catch (err) {
      const status = err instanceof ColabMcpError && err.status ? err.status : 401;
      const message =
        err instanceof Error
          ? translateColabErrorToPortuguese(err.message)
          : 'Sessão Google inválida.';
      appendPreflightErrorLog(message);
      return res.status(status).json({ error: message });
    }

    const customPublicUrl = typeof body.publicUrl === 'string' ? body.publicUrl.trim().replace(/\/+$/, '') : '';
    const serverPublicBase = resolvePublicBaseUrl(req);
    const resolvedApiBase =
      customPublicUrl && !isPrivateOrPreviewUrl(customPublicUrl)
        ? customPublicUrl
        : isPrivateOrPreviewUrl(serverPublicBase)
          ? DEFAULT_PRODUCTION_URL
          : serverPublicBase;

    stopSimulation(job.id);
    canceledJobIds.delete(job.id);
    try {
      const oldResultPath = resolveUploadPath(`${job.id}_result.mp4`);
      if (fs.existsSync(oldResultPath)) fs.unlinkSync(oldResultPath);
    } catch {
      // Ignore stale result cleanup errors
    }
    const now = new Date().toISOString();
    const updated: VideoJob = {
      ...job,
      hasUploadedResult: false,
      resultUrl: undefined,
      resultDriveFileId: undefined,
      resultFileName: undefined,
      resultSizeBytes: undefined,
      queuedForWorker: false,
      status: 'running',
      stage: 'connecting_gpu',
      progressPercent: 2,
      currentFrame: 0,
      processingFps: 0,
      etaSeconds: null,
      errorMessage: undefined,
      completedAt: undefined,
      updatedAt: now,
      logs: [
        ...job.logs.slice(-299),
        createLog(
          'info',
          `[${job.title} · ${job.fileName}] Conectando automaticamente à sua conta Google Colab via MCP...`,
          now
        ),
      ],
    };
    jobs[idx] = updated;
    saveJobs(jobs);
    broadcastSse(ownerId, 'job_updated', updated);

    void runAutoColabPipeline({
      ownerId,
      jobId: job.id,
      googleToken,
      resolvedApiBase,
    });

    return res.status(202).json(updated);
  });

  app.get('/api/events', (req: Request, res: Response) => {
    const ticketParam = typeof req.query.ticket === 'string' ? req.query.ticket : '';
    const ownerId = (ticketParam ? consumeSseTicket(ticketParam) : null) || resolveOwnerId(req) || 'unauth';

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const clientEntry = { res, ownerId };
    sseClients.add(clientEntry);
    const ownerJobs =
      ownerId === 'unauth' || isGuestOwner(ownerId)
        ? []
        : jobs.filter((j) => j.ownerId === ownerId);
    res.write(`event: jobs_snapshot\ndata: ${JSON.stringify(ownerJobs)}\n\n`);
    res.write(`event: worker_status\ndata: ${JSON.stringify(getWorkerStatus(ownerId))}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(clientEntry);
    });
  });

  app.get('/api/jobs', (req: Request, res: Response) => {
    const identity = getSessionIdentity(req);
    if (!identity || identity.isGuest) return res.json([]);
    res.json(jobs.filter((j) => j.ownerId === identity.ownerId));
  });

  app.post('/api/jobs/hydrate', (req: Request, res: Response) => {
    const identity = getSessionIdentity(req);
    if (!identity || identity.isGuest) {
      return res.status(401).json({ error: 'Faça login com o Google para sincronizar o histórico.' });
    }
    const raw = (req.body || {}) as Partial<VideoJob>;
    const jobId = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!isValidJobId(jobId)) {
      return res.status(400).json({ error: 'ID da tarefa inválido.' });
    }
    const existing = jobs.find((j) => j.id === jobId);
    if (existing) {
      if (existing.ownerId !== identity.ownerId) {
        return res.status(403).json({ error: 'Acesso negado.' });
      }
      return res.json(existing);
    }

    const now = new Date().toISOString();
    const token =
      typeof raw.token === 'string' && raw.token.trim().length >= 8
        ? raw.token.trim()
        : `tok_${crypto.randomBytes(8).toString('hex')}`;
    const sourceFps = Math.max(1, Math.min(480, Number(raw.sourceFps) || 30));
    const multiplier = normalizeInterpolationMultiplier(raw.multiplier, 2);
    const targetMode: InterpolationTargetMode =
      raw.targetMode === 'fps' ? 'fps' : 'multiplier';
    const rawTargetFps =
      typeof raw.targetFps === 'number' && Number.isFinite(raw.targetFps) && raw.targetFps > 0
        ? raw.targetFps
        : undefined;
    const durationSec = Math.max(1, Math.min(86400, Number(raw.durationSec) || 12));
    const width = Math.max(128, Math.min(16384, Number(raw.width) || 1920));
    const height = Math.max(128, Math.min(16384, Number(raw.height) || 1080));
    const engine =
      raw.engine === 'rife-v4.6' || raw.engine === 'film-net' ? raw.engine : 'rife-v4.25';
    const codec =
      raw.codec === 'hevc' || raw.codec === 'mov' || raw.codec === 'prores' || raw.codec === 'gif'
        ? raw.codec
        : 'h264';
    const crf = Math.max(0, Math.min(51, Number(raw.crf) || 16));
    const hydrateTrim = normalizeTrimRange(
      durationSec,
      typeof raw.trimStartSec === 'number' ? raw.trimStartSec : undefined,
      typeof raw.trimEndSec === 'number' ? raw.trimEndSec : undefined
    );
    const specs = calculateTargetSpecs({
      sourceFps,
      multiplier,
      targetFps: rawTargetFps,
      targetMode,
      durationSec,
      width,
      height,
      engine,
      codec,
      crf,
      trimStartSec: hydrateTrim.enabled ? hydrateTrim.startSec : undefined,
      trimEndSec: hydrateTrim.enabled ? hydrateTrim.endSec : undefined,
    });

    const hydratedSourceDriveId = isValidDriveId(raw.sourceDriveFileId)
      ? raw.sourceDriveFileId.trim()
      : undefined;
    const hydratedSourceUrl =
      typeof raw.sourceUrl === 'string' && raw.sourceUrl.trim() ? raw.sourceUrl.trim() : undefined;
    const hydratedResultDriveId = isValidDriveId(raw.resultDriveFileId)
      ? raw.resultDriveFileId.trim()
      : undefined;
    const hydratedResultUrl = typeof raw.resultUrl === 'string' && raw.resultUrl.trim() ? raw.resultUrl.trim() : undefined;
    const hydratedCompleted =
      raw.status === 'completed' ||
      raw.stage === 'completed' ||
      Boolean(raw.hasUploadedResult) ||
      Boolean(hydratedResultDriveId) ||
      Boolean(hydratedResultUrl);

    const hydrated: VideoJob = normalizeServerJobCompletion({
      id: jobId,
      token,
      ownerId: identity.ownerId,
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : 'Vídeo Salvo',
      fileName: typeof raw.fileName === 'string' && raw.fileName.trim() ? raw.fileName.trim().slice(0, 300) : 'video.mp4',
      fileSizeBytes: Math.max(0, Number(raw.fileSizeBytes) || 0),
      hasUploadedSource: Boolean(raw.hasUploadedSource) || Boolean(hydratedSourceDriveId) || Boolean(hydratedSourceUrl),
      hasUploadedResult: hydratedCompleted || Boolean(raw.hasUploadedResult),
      storageMode: raw.storageMode === 'google_drive' ? 'google_drive' : raw.storageMode === 'server' ? 'server' : undefined,
      driveFolderId: isValidDriveId(raw.driveFolderId) ? raw.driveFolderId.trim() : undefined,
      sourceDriveFileId: hydratedSourceDriveId,
      resultDriveFileId: hydratedResultDriveId,
      resultFileName: typeof raw.resultFileName === 'string' ? raw.resultFileName.slice(0, 300) : undefined,
      resultSizeBytes: typeof raw.resultSizeBytes === 'number' && raw.resultSizeBytes >= 0 ? raw.resultSizeBytes : undefined,
      sourceUrl: hydratedSourceUrl,
      resultUrl: hydratedResultUrl,
      isDemo: false,
      width,
      height,
      durationSec,
      trimStartSec: hydrateTrim.enabled ? hydrateTrim.startSec : undefined,
      trimEndSec: hydrateTrim.enabled ? hydrateTrim.endSec : undefined,
      sourceFps,
      multiplier: specs.resolvedMultiplier,
      targetFps: rawTargetFps ?? specs.targetFps,
      targetMode: specs.resolvedMode,
      engine,
      uhdMode: Boolean(raw.uhdMode),
      sceneDetection: raw.sceneDetection !== false,
      sceneThreshold: typeof raw.sceneThreshold === 'number' ? raw.sceneThreshold : 0.3,
      codec,
      crf,
      audioMode: raw.audioMode === 'mute' ? 'mute' : 'copy',
      seamlessLoop: Boolean(raw.seamlessLoop),
      importedToHistory: raw.importedToHistory === true ? true : undefined,
      chunkDurationSec: typeof raw.chunkDurationSec === 'number' ? Math.max(0, raw.chunkDurationSec) : 0,
      queuedForWorker: false,
      status: hydratedCompleted
        ? 'completed'
        : raw.status === 'error'
          ? 'error'
          : 'waiting_colab',
      stage: hydratedCompleted
        ? 'completed'
        : raw.status === 'error'
          ? 'error'
          : 'idle',
      progressPercent: hydratedCompleted
        ? 100
        : typeof raw.progressPercent === 'number'
          ? Math.max(0, Math.min(100, raw.progressPercent))
          : 0,
      currentFrame: typeof raw.currentFrame === 'number' ? Math.max(0, Math.round(raw.currentFrame)) : 0,
      totalTargetFrames:
        typeof raw.totalTargetFrames === 'number' && raw.totalTargetFrames >= 1
          ? Math.round(raw.totalTargetFrames)
          : specs.outputFrames,
      currentPart: typeof raw.currentPart === 'number' ? raw.currentPart : undefined,
      totalParts: typeof raw.totalParts === 'number' ? raw.totalParts : undefined,
      processingFps: typeof raw.processingFps === 'number' ? raw.processingFps : 0,
      etaSeconds: typeof raw.etaSeconds === 'number' ? raw.etaSeconds : null,
      gpuName: typeof raw.gpuName === 'string' ? raw.gpuName : null,
      vramUsedMb: typeof raw.vramUsedMb === 'number' ? raw.vramUsedMb : null,
      vramTotalMb: typeof raw.vramTotalMb === 'number' ? raw.vramTotalMb : null,
      logs: Array.isArray(raw.logs) ? raw.logs.slice(-100) : [],
      errorMessage: typeof raw.errorMessage === 'string' ? raw.errorMessage : undefined,
      createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
      completedAt: typeof raw.completedAt === 'string' ? raw.completedAt : undefined,
    });

    jobs = [hydrated, ...jobs];
    saveJobs(jobs);
    return res.json(hydrated);
  });

  app.post('/api/jobs', (req: Request, res: Response) => {
    const identity = getSessionIdentity(req);
    if (!identity || identity.isGuest) {
      return res.status(401).json({ error: 'Entre com sua conta Google para criar e interpolar vídeos.' });
    }
    const ownerId = identity.ownerId;
    const body = req.body as Partial<CreateJobPayload>;
    if (!body.title || !body.title.trim()) {
      return res.status(400).json({ error: 'O título do vídeo é obrigatório.' });
    }
    const sourceFps = Math.max(1, Math.min(240, Number(body.sourceFps) || 30));
    const multiplier = normalizeInterpolationMultiplier(body.multiplier, 2);
    const targetMode: InterpolationTargetMode =
      body.targetMode === 'fps' ? 'fps' : 'multiplier';
    const requestedTargetFps =
      typeof body.targetFps === 'number' && Number.isFinite(body.targetFps) && body.targetFps > 0
        ? body.targetFps
        : undefined;
    const durationSec = Math.max(1, Math.min(36000, Number(body.durationSec) || 12));
    const width = Math.max(128, Math.min(7680, Number(body.width) || 1920));
    const height = Math.max(128, Math.min(4320, Number(body.height) || 1080));
    const engine = body.engine || 'rife-v4.25';
    const codec = body.codec || 'h264';
    const crf = Math.max(0, Math.min(36, Number(body.crf) || 16));
    const createTrim = normalizeTrimRange(
      durationSec,
      typeof body.trimStartSec === 'number' ? body.trimStartSec : undefined,
      typeof body.trimEndSec === 'number' ? body.trimEndSec : undefined
    );

    const specs = calculateTargetSpecs({
      sourceFps,
      multiplier,
      targetFps: requestedTargetFps,
      targetMode,
      durationSec,
      width,
      height,
      engine,
      codec,
      crf,
      trimStartSec: createTrim.enabled ? createTrim.startSec : undefined,
      trimEndSec: createTrim.enabled ? createTrim.endSec : undefined,
    });

    const now = new Date().toISOString();
    const id = `job_${crypto.randomBytes(4).toString('hex')}`;
    const token = `tok_${crypto.randomBytes(8).toString('hex')}`;
    const title = body.title.trim();
    const fileName = body.fileName?.trim() || 'video_entrada.mp4';

    const newJob: VideoJob = {
      id,
      token,
      ownerId,
      title,
      fileName,
      fileSizeBytes: Math.max(0, Number(body.fileSizeBytes) || 0),
      hasUploadedSource: false,
      hasUploadedResult: false,
      isDemo: false,
      width,
      height,
      durationSec,
      trimStartSec: createTrim.enabled ? createTrim.startSec : undefined,
      trimEndSec: createTrim.enabled ? createTrim.endSec : undefined,
      sourceFps,
      multiplier: specs.resolvedMultiplier,
      targetFps: specs.targetFps,
      targetMode: specs.resolvedMode,
      engine,
      uhdMode: Boolean(body.uhdMode),
      sceneDetection: body.sceneDetection !== false,
      sceneThreshold: typeof body.sceneThreshold === 'number' ? body.sceneThreshold : 0.3,
      codec,
      crf,
      audioMode: body.audioMode === 'mute' ? 'mute' : 'copy',
      seamlessLoop: Boolean(body.seamlessLoop),
      importedToHistory: body.importedToHistory === true ? true : undefined,
      chunkDurationSec: typeof body.chunkDurationSec === 'number' ? Math.max(0, body.chunkDurationSec) : 0,
      status: 'waiting_colab',
      stage: 'idle',
      progressPercent: 0,
      currentFrame: 0,
      totalTargetFrames: specs.outputFrames,
      processingFps: 0,
      etaSeconds: null,
      gpuName: null,
      vramUsedMb: null,
      vramTotalMb: null,
      logs: [
        createLog(
          'info',
          `[${title} · ${fileName}] Tarefa criada (${width}x${height} · ${sourceFps} fps → ${specs.targetFps} fps, ${formatMultiplierLabel(specs.resolvedMultiplier)}${createTrim.enabled ? ` · corte ${createTrim.startSec}s–${createTrim.endSec}s` : ''}${body.seamlessLoop ? ' · loop contínuo' : ''}).`,
          now
        ),
      ],
      createdAt: now,
      updatedAt: now,
    };

    jobs = [newJob, ...jobs];
    saveJobs(jobs);
    broadcastSse(ownerId, 'job_updated', newJob);
    return res.status(201).json(newJob);
  });

  app.patch('/api/jobs/:id', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }
    const existing = jobs[idx];
    if (!canAccessJob(req, existing)) {
      return res.status(403).json({ error: 'Acesso negado.' });
    }
    if (existing.status === 'running') {
      return res.status(409).json({ error: 'Não é possível alterar parâmetros durante o processamento.' });
    }

    const patch = req.body as Partial<CreateJobPayload> & {
      clearSource?: boolean;
      clearResult?: boolean;
      trimStartSec?: number | null;
      trimEndSec?: number | null;
    };
    const sourceFps = patch.sourceFps ? Math.max(1, Math.min(240, Number(patch.sourceFps))) : existing.sourceFps;
    const multiplier =
      typeof patch.multiplier === 'number' && Number.isFinite(patch.multiplier)
        ? normalizeInterpolationMultiplier(patch.multiplier, existing.multiplier)
        : existing.multiplier;
    const targetMode: InterpolationTargetMode =
      patch.targetMode === 'fps' || patch.targetMode === 'multiplier'
        ? patch.targetMode
        : existing.targetMode === 'fps'
          ? 'fps'
          : 'multiplier';
    const requestedTargetFps =
      typeof patch.targetFps === 'number' && Number.isFinite(patch.targetFps) && patch.targetFps > 0
        ? patch.targetFps
        : targetMode === 'fps'
          ? existing.targetFps
          : undefined;
    const durationSec = patch.durationSec
      ? Math.max(1, Math.min(36000, Number(patch.durationSec)))
      : existing.durationSec;
    const width = patch.width ? Math.max(128, Number(patch.width)) : existing.width;
    const height = patch.height ? Math.max(128, Number(patch.height)) : existing.height;
    const engine = patch.engine || existing.engine;
    const codec = patch.codec || existing.codec;
    const crf = typeof patch.crf === 'number' ? patch.crf : existing.crf;

    const rawTrimStart =
      patch.trimStartSec === null
        ? undefined
        : typeof patch.trimStartSec === 'number'
          ? patch.trimStartSec
          : existing.trimStartSec;
    const rawTrimEnd =
      patch.trimEndSec === null
        ? undefined
        : typeof patch.trimEndSec === 'number'
          ? patch.trimEndSec
          : existing.trimEndSec;
    const patchTrim = normalizeTrimRange(durationSec, rawTrimStart, rawTrimEnd);

    const specs = calculateTargetSpecs({
      sourceFps,
      multiplier,
      targetFps: requestedTargetFps,
      targetMode,
      durationSec,
      width,
      height,
      engine,
      codec,
      crf,
      trimStartSec: patchTrim.enabled ? patchTrim.startSec : undefined,
      trimEndSec: patchTrim.enabled ? patchTrim.endSec : undefined,
    });

    const now = new Date().toISOString();
    let updated: VideoJob = {
      ...existing,
      title: patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
      fileName: patch.fileName !== undefined ? patch.fileName.trim() || existing.fileName : existing.fileName,
      fileSizeBytes:
        typeof patch.fileSizeBytes === 'number' && patch.fileSizeBytes >= 0
          ? patch.fileSizeBytes
          : existing.fileSizeBytes,
      sourceFps,
      multiplier: specs.resolvedMultiplier,
      targetFps: specs.targetFps,
      targetMode: specs.resolvedMode,
      durationSec,
      trimStartSec: patchTrim.enabled ? patchTrim.startSec : undefined,
      trimEndSec: patchTrim.enabled ? patchTrim.endSec : undefined,
      width,
      height,
      engine,
      uhdMode: patch.uhdMode !== undefined ? Boolean(patch.uhdMode) : existing.uhdMode,
      sceneDetection:
        patch.sceneDetection !== undefined ? Boolean(patch.sceneDetection) : existing.sceneDetection,
      sceneThreshold:
        typeof patch.sceneThreshold === 'number' ? patch.sceneThreshold : existing.sceneThreshold,
      codec,
      crf,
      audioMode: patch.audioMode || existing.audioMode,
      seamlessLoop:
        patch.seamlessLoop !== undefined ? Boolean(patch.seamlessLoop) : Boolean(existing.seamlessLoop),
      importedToHistory:
        typeof patch.importedToHistory === 'boolean'
          ? patch.importedToHistory
            ? true
            : undefined
          : existing.importedToHistory,
      chunkDurationSec:
        typeof patch.chunkDurationSec === 'number'
          ? Math.max(0, patch.chunkDurationSec)
          : existing.chunkDurationSec,
      totalTargetFrames: specs.outputFrames,
      updatedAt: now,
    };

    if (patch.clearResult) {
      stopSimulation(existing.id);
      updated = {
        ...updated,
        hasUploadedResult: false,
        resultDriveFileId: undefined,
        resultFileName: undefined,
        resultSizeBytes: undefined,
        resultUrl: undefined,
        completedAt: undefined,
        status: 'waiting_colab',
        stage: 'idle',
        progressPercent: 0,
        currentFrame: 0,
        processingFps: 0,
        etaSeconds: null,
        queuedForWorker: false,
      };
      try {
        const resultFile = resolveUploadPath(`${existing.id}_result.mp4`);
        if (fs.existsSync(resultFile)) fs.unlinkSync(resultFile);
      } catch {
        // Ignore invalid path
      }
    }

    if (patch.clearSource) {
      updated = {
        ...updated,
        hasUploadedSource: false,
        sourceDriveFileId: undefined,
        sourceUrl: undefined,
      };
      try {
        const sourceFile = resolveUploadPath(`${existing.id}_source.mp4`);
        if (fs.existsSync(sourceFile)) fs.unlinkSync(sourceFile);
      } catch {
        // Ignore invalid path
      }
    }

    jobs[idx] = updated;
    saveJobs(jobs);
    broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
    return res.json(updated);
  });

  app.delete('/api/jobs/:id', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      const identity = getSessionIdentity(req);
      if (identity && !identity.isGuest) {
        return res.json({ deleted: true, id: req.params.id });
      }
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }
    if (!canAccessJob(req, jobs[idx])) {
      return res.status(403).json({ error: 'Acesso negado.' });
    }
    stopSimulation(req.params.id);
    lastColabWebhookMs.delete(req.params.id);
    const [removed] = jobs.splice(idx, 1);
    saveJobs(jobs);

    for (const suffix of ['source.mp4', 'result.mp4']) {
      try {
        const f = resolveUploadPath(`${removed.id}_${suffix}`);
        if (fs.existsSync(f)) {
          fs.unlinkSync(f);
        }
      } catch {
        // Ignore invalid path
      }
    }

    broadcastSse(removed.ownerId || 'guest', 'job_deleted', { id: removed.id });
    return res.json({ deleted: true, id: removed.id });
  });

  app.get('/api/jobs/:id/source', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const job = jobs.find((j) => j.id === req.params.id);
    if (!job) return res.status(404).json({ error: 'Tarefa não encontrada.' });
    if (!canAccessJob(req, job)) {
      return res.status(401).json({ error: 'Token ou sessão inválida.' });
    }
    let filePath: string;
    try {
      filePath = resolveUploadPath(`${job.id}_source.mp4`);
    } catch {
      return res.status(400).json({ error: 'Caminho inválido.' });
    }
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Arquivo de entrada não enviado ao servidor.' });
    }
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (/\.gif$/i.test(job.fileName)) {
      return res.sendFile(filePath, { headers: { 'Content-Type': 'image/gif' } });
    }
    return res.sendFile(filePath);
  });

  app.get('/api/jobs/:id/result', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const job = jobs.find((j) => j.id === req.params.id);
    if (!job) return res.status(404).json({ error: 'Tarefa não encontrada.' });
    if (!canAccessJob(req, job)) {
      return res.status(401).json({ error: 'Token ou sessão inválida.' });
    }
    let filePath: string;
    try {
      filePath = resolveUploadPath(`${job.id}_result.mp4`);
    } catch {
      return res.status(400).json({ error: 'Caminho inválido.' });
    }
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Vídeo interpolado ainda não disponível no servidor.' });
    }
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (req.query.download === '1') {
      const outName = buildOutputFileNameWithFps(
        job.fileName,
        job.targetFps,
        job.codec,
        Boolean(job.seamlessLoop),
        {
          durationSec: job.durationSec,
          trimStartSec: job.trimStartSec,
          trimEndSec: job.trimEndSec,
        }
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${outName}"`
      );
    }
    if (job.codec === 'gif') {
      return res.sendFile(filePath, { headers: { 'Content-Type': 'image/gif' } });
    }
    if (job.codec === 'prores' || job.codec === 'mov') {
      return res.sendFile(filePath, { headers: { 'Content-Type': 'video/quicktime' } });
    }
    return res.sendFile(filePath);
  });

  app.get('/api/jobs/:id/notebook.ipynb', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const job = jobs.find((j) => j.id === req.params.id);
    if (!job) return res.status(404).json({ error: 'Tarefa não encontrada.' });
    if (!canAccessJob(req, job)) {
      return res.status(401).json({ error: 'Acesso negado.' });
    }
    const baseUrl = resolvePublicBaseUrl(req);
    const nb = buildColabNotebook(job, baseUrl);
    res.setHeader('Content-Type', 'application/x-ipynb+json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="FluxoFrame_${job.id}.ipynb"`);
    return res.send(nb);
  });

  // Real Colab webhook endpoint
  app.post('/api/jobs/:id/progress', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }
    const job = jobs[idx];
    const body = req.body as ProgressWebhookPayload;
    if (!safeTokenEquals(body.token, job.token)) {
      return res.status(401).json({ error: 'Token de autenticação do webhook inválido.' });
    }

    // Stop any running local simulation if real Colab pings in
    stopSimulation(job.id);

    if (canceledJobIds.has(job.id)) {
      return res.json({ ...job, canceled: true });
    }
    lastColabWebhookMs.set(job.id, Date.now());

    const updated = applyProgressUpdate(job, body);
    jobs[idx] = updated;
    saveJobs(jobs);
    broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
    return res.json(updated);
  });

  // Queue job for an already-connected Colab persistent worker
  app.post('/api/jobs/:id/queue', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }
    const job = jobs[idx];
    if (!canAccessJob(req, job)) {
      return res.status(403).json({ error: 'Acesso negado.' });
    }
    if (!job.hasUploadedSource) {
      const msg = 'Envie o arquivo de vídeo pelo site antes de iniciar no Colab conectado.';
      const errTs = new Date().toISOString();
      const updatedWithErr: VideoJob = {
        ...job,
        updatedAt: errTs,
        logs: [...job.logs.slice(-299), createLog('error', `[${job.title} · ${job.fileName}] ${msg}`, errTs)],
      };
      jobs[idx] = updatedWithErr;
      saveJobs(jobs);
      broadcastSse(updatedWithErr.ownerId || 'guest', 'job_updated', updatedWithErr);
      return res.status(400).json({ error: msg });
    }
    stopSimulation(job.id);
    canceledJobIds.delete(job.id);
    try {
      const oldResultPath = resolveUploadPath(`${job.id}_result.mp4`);
      if (fs.existsSync(oldResultPath)) fs.unlinkSync(oldResultPath);
    } catch {
      // Ignore stale result cleanup errors
    }
    const now = new Date().toISOString();
    const updated: VideoJob = {
      ...job,
      hasUploadedResult: false,
      resultUrl: undefined,
      resultDriveFileId: undefined,
      resultFileName: undefined,
      resultSizeBytes: undefined,
      queuedForWorker: true,
      status: 'waiting_colab',
      stage: 'idle',
      progressPercent: 0,
      currentFrame: 0,
      processingFps: 0,
      etaSeconds: null,
      errorMessage: undefined,
      completedAt: undefined,
      updatedAt: now,
      logs: [
        ...job.logs.slice(-299),
        createLog('info', `[${job.title} · ${job.fileName}] Tarefa enviada para a fila do Worker Contínuo do Colab.`, now),
      ],
    };
    jobs[idx] = updated;
    saveJobs(jobs);
    broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
    return res.json(updated);
  });

  const cancelOrResetJobHandler = (mode: 'cancel' | 'reset') => (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }
    const job = jobs[idx];
    if (!canAccessJob(req, job)) {
      return res.status(403).json({ error: 'Acesso negado.' });
    }
    stopSimulation(req.params.id);
    canceledJobIds.add(job.id);
    const now = new Date().toISOString();
    const logMsg =
      mode === 'cancel'
        ? `[${job.title} · ${job.fileName}] Interpolação cancelada pelo usuário.`
        : `[${job.title} · ${job.fileName}] Estado reiniciado. Aguardando nova execução no Colab.`;
    const updated: VideoJob = {
      ...job,
      queuedForWorker: false,
      status: 'waiting_colab',
      stage: 'idle',
      progressPercent: 0,
      currentFrame: 0,
      processingFps: 0,
      etaSeconds: null,
      errorMessage: undefined,
      updatedAt: now,
      logs: [...job.logs.slice(-299), createLog('warn', logMsg, now)],
    };
    jobs[idx] = updated;
    saveJobs(jobs);
    broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);
    return res.json(updated);
  };

  // Cancel queued or running interpolation
  app.post('/api/jobs/:id/cancel', cancelOrResetJobHandler('cancel'));

  // Reset job state
  app.post('/api/jobs/:id/reset', cancelOrResetJobHandler('reset'));

  // Realistic pipeline simulation (triggers the exact same progress updater + SSE flow)
  app.post('/api/jobs/:id/simulate', (req: Request, res: Response) => {
    if (!isValidJobId(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const idx = jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }
    const job = jobs[idx];
    if (!canAccessJob(req, job)) {
      return res.status(403).json({ error: 'Acesso negado.' });
    }
    stopSimulation(job.id);
    canceledJobIds.delete(job.id);
    if (job.queuedForWorker) {
      jobs[idx] = { ...job, queuedForWorker: false };
    }

    const totalFrames = Math.max(120, job.totalTargetFrames);
    const simTrim = normalizeTrimRange(job.durationSec, job.trimStartSec, job.trimEndSec);
    const effectiveDur = simTrim.enabled ? simTrim.effectiveDurationSec : job.durationSec;
    const totalParts =
      job.chunkDurationSec > 0 ? Math.max(1, Math.ceil(effectiveDur / job.chunkDurationSec)) : 1;
    const prefix = `[${job.title} · ${job.fileName}]`;
    const steps: Array<{
      stage: PipelineStage;
      pct: number;
      frameRatio: number;
      fps: number;
      vram: number;
      curPart?: number;
      log?: string;
      level?: LogEntry['level'];
    }> = [
      {
        stage: 'connecting_gpu',
        pct: 6,
        frameRatio: 0,
        fps: 0,
        vram: 420,
        log: `${prefix} Sessão Colab autenticada. GPU alocada: NVIDIA Tesla T4 (15.360 MB).`,
      },
      {
        stage: 'downloading_source',
        pct: 14,
        frameRatio: 0,
        fps: 0,
        vram: 510,
        log: `${prefix} Vídeo baixado em partes (Range HTTP) para /content/input_video.mp4.`,
      },
      {
        stage: 'installing_rife',
        pct: 22,
        frameRatio: 0,
        fps: 0,
        vram: 1840,
        log: `${prefix} Pesos do modelo ${job.engine} inicializados em FP16 (CUDA).`,
      },
      {
        stage: 'extracting_frames',
        pct: 28,
        frameRatio: 0.02,
        fps: 44.2,
        vram: 2150,
        curPart: 1,
        log:
          totalParts > 1
            ? `${prefix} Vídeo segmentado em ${totalParts} partes de ~${job.chunkDurationSec}s.`
            : `${prefix} Preparando vídeo completo (${job.sourceFps} fps) para inferência.`,
      },
      {
        stage: 'interpolating',
        pct: 44,
        frameRatio: 0.25,
        fps: 36.8,
        vram: 3890,
        curPart: 1,
        log: `${prefix} Interpolando parte 1/${totalParts} (${formatMultiplierLabel(job.multiplier)} → ${job.targetFps} fps)...`,
      },
      {
        stage: 'interpolating',
        pct: 62,
        frameRatio: 0.54,
        fps: 38.1,
        vram: 3940,
        curPart: Math.max(1, Math.ceil(totalParts * 0.5)),
        log:
          totalParts > 1
            ? `${prefix} Parte ${Math.max(1, Math.ceil(totalParts * 0.5))}/${totalParts} em andamento na GPU...`
            : undefined,
      },
      {
        stage: 'interpolating',
        pct: 78,
        frameRatio: 0.84,
        fps: 37.4,
        vram: 3910,
        curPart: totalParts,
        log:
          totalParts > 1
            ? `${prefix} Finalizando parte ${totalParts}/${totalParts} com detecção de cena.`
            : `${prefix} Detecção de cena aplicada.`,
      },
      {
        stage: 'encoding_video',
        pct: 89,
        frameRatio: 1,
        fps: 58.0,
        vram: 1420,
        curPart: totalParts,
        log: `${prefix} Unindo partes e codificando (${job.codec.toUpperCase()} · CRF ${job.crf}).`,
      },
      {
        stage: 'uploading_result',
        pct: 96,
        frameRatio: 1,
        fps: 0,
        vram: 640,
        curPart: totalParts,
        log: `${prefix} Enviando vídeo final em partes de até 15 MB...`,
      },
      {
        stage: 'completed',
        pct: 100,
        frameRatio: 1,
        fps: 37.5,
        vram: 410,
        curPart: totalParts,
        log: `${prefix} Interpolação concluída! Comparador sincronizado e download liberados.`,
        level: 'success',
      },
    ];

    let stepIdx = 0;

    const runStep = () => {
      const currentIdx = jobs.findIndex((j) => j.id === job.id);
      if (currentIdx === -1) {
        stopSimulation(job.id);
        return;
      }
      const step = steps[stepIdx];
      const currentFrame = Math.round(totalFrames * step.frameRatio);
      const remainingSteps = steps.length - 1 - stepIdx;
      const etaSeconds = remainingSteps === 0 ? 0 : remainingSteps * 1;

      const updated = applyProgressUpdate(jobs[currentIdx], {
        status: step.stage === 'completed' ? 'completed' : 'running',
        stage: step.stage,
        progressPercent: step.pct,
        currentFrame,
        totalTargetFrames: totalFrames,
        currentPart: step.curPart,
        totalParts,
        processingFps: step.fps,
        etaSeconds,
        gpuName: 'Tesla T4 (Simulação Webhook)',
        vramUsedMb: step.vram,
        vramTotalMb: 15360,
        logMessage: step.log,
        logLevel: step.level || 'info',
      });

      jobs[currentIdx] = updated;
      saveJobs(jobs);
      broadcastSse(updated.ownerId || 'guest', 'job_updated', updated);

      stepIdx += 1;
      if (stepIdx >= steps.length) {
        stopSimulation(job.id);
      }
    };

    runStep();
    const interval = setInterval(runStep, 850);
    activeSimulations.set(job.id, interval);

    return res.json(jobs.find((j) => j.id === job.id));
  });

  // Vite or static serving
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`FluxoFrame server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
