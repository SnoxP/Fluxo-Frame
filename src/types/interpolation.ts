export type InterpolationEngine = 'rife-v4.25' | 'rife-v4.6' | 'film-net';

export type OutputCodec = 'h264' | 'hevc' | 'mov' | 'prores' | 'gif';

export type AudioMode = 'copy' | 'mute';

export type InterpolationTargetMode = 'multiplier' | 'fps';

export type JobStatus = 'waiting_colab' | 'running' | 'completed' | 'error';

export type PipelineStage =
  | 'idle'
  | 'connecting_gpu'
  | 'downloading_source'
  | 'installing_rife'
  | 'extracting_frames'
  | 'interpolating'
  | 'encoding_video'
  | 'uploading_result'
  | 'completed'
  | 'error';

export interface InterpolationStepProgress {
  stepNumber: 1 | 2 | 3 | 4;
  label: string;
  percent: number;
  state: 'pending' | 'active' | 'completed' | 'error';
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export interface UserAccount {
  id: string;
  name: string;
  email: string;
}

export interface VideoJob {
  id: string;
  token: string;
  ownerId?: string;
  title: string;
  fileName: string;
  fileSizeBytes: number;
  hasUploadedSource: boolean;
  hasUploadedResult: boolean;
  storageMode?: 'server' | 'google_drive';
  driveFolderId?: string;
  sourceDriveFileId?: string;
  resultDriveFileId?: string;
  resultFileName?: string;
  resultSizeBytes?: number;
  sourceUrl?: string;
  resultUrl?: string;
  isDemo?: boolean;
  width: number;
  height: number;
  durationSec: number;
  sourceFps: number;
  multiplier: number;
  targetFps: number;
  targetMode?: InterpolationTargetMode;
  engine: InterpolationEngine;
  uhdMode: boolean;
  sceneDetection: boolean;
  sceneThreshold: number;
  codec: OutputCodec;
  crf: number;
  audioMode: AudioMode;
  chunkDurationSec: number;
  trimStartSec?: number;
  trimEndSec?: number;
  seamlessLoop?: boolean;
  importedToHistory?: boolean;
  queuedForWorker?: boolean;
  status: JobStatus;
  stage: PipelineStage;
  progressPercent: number;
  currentFrame: number;
  totalTargetFrames: number;
  currentPart?: number;
  totalParts?: number;
  processingFps: number;
  etaSeconds: number | null;
  gpuName: string | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  logs: LogEntry[];
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface WorkerStatus {
  connected: boolean;
  gpuName: string | null;
  vramTotalMb: number | null;
  lastSeenAt: string | null;
}

export interface CreateJobPayload {
  title: string;
  fileName: string;
  fileSizeBytes: number;
  width: number;
  height: number;
  durationSec: number;
  sourceFps: number;
  multiplier: number;
  targetFps?: number;
  targetMode?: InterpolationTargetMode;
  engine: InterpolationEngine;
  uhdMode: boolean;
  sceneDetection: boolean;
  sceneThreshold: number;
  codec: OutputCodec;
  crf: number;
  audioMode: AudioMode;
  chunkDurationSec?: number;
  trimStartSec?: number;
  trimEndSec?: number;
  seamlessLoop?: boolean;
  importedToHistory?: boolean;
}

export interface ProgressWebhookPayload {
  token?: string;
  status?: JobStatus;
  stage?: PipelineStage;
  progressPercent?: number;
  currentFrame?: number;
  totalTargetFrames?: number;
  sourceFps?: number;
  currentPart?: number;
  totalParts?: number;
  processingFps?: number;
  etaSeconds?: number | null;
  gpuName?: string | null;
  vramUsedMb?: number | null;
  vramTotalMb?: number | null;
  logMessage?: string;
  logLevel?: 'info' | 'warn' | 'error' | 'success';
  errorMessage?: string;
}

export interface GoogleUserInfo {
  uid: string;
  name: string;
  email: string;
  photoUrl?: string | null;
}

export interface ColabRuntimeSpec {
  variant: string;
  accelerator: string;
  shape: string;
  eligible: boolean;
}

export interface ColabRuntimeInfo {
  name: string;
  variant: string;
  accelerator: string;
  shape: string;
  state?: string;
  expireTime?: string;
}

export interface ColabInspectResult {
  connected: boolean;
  projectId: string;
  runtimeSpecs: ColabRuntimeSpec[];
  runtimes: ColabRuntimeInfo[];
  eligibleGpus: ColabRuntimeSpec[];
  activeGpuRuntime: ColabRuntimeInfo | null;
}

export interface ColabGpuHardwareDetails {
  runtimeName: string;
  accelerator: string;
  state?: string;
  expireTime?: string;
  colabSiteUrl: string;
  gpuName: string | null;
  vramTotalMb: number | null;
  vramUsedMb: number | null;
  vramFreeMb: number | null;
  gpuUtilPercent: number | null;
  temperatureC: number | null;
  driverVersion: string | null;
  cudaVersion: string | null;
  ramTotalMb: number | null;
  ramUsedMb: number | null;
  diskFreeGb: number | null;
  nvencSupported: boolean | null;
  activeProcesses: string[];
  inspectedAt: string;
}
