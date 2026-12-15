import type { OutputCodec } from '../types/interpolation';
import {
  deleteCachedDriveVideo,
  getCachedDriveVideoBlob,
  normalizeBlobWithFallbackMime,
  saveDriveVideoBlobToCache,
} from './driveVideoCache';
import {
  buildOutputFileNameWithFps,
  formatTrimTag,
  getFileExtension,
  getOutputExtensionForCodec,
  inferVideoMimeType,
  normalizeTrimRange,
  roundRateValue,
} from './interpolation';

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const FLUXO_FRAME_FOLDER_NAME = 'FluxoFrame';

export class GoogleDriveError extends Error {
  status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'GoogleDriveError';
    this.status = status;
  }
}

export interface DriveExistingFileMatch {
  id: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  folderId?: string;
  createdTime?: string;
  modifiedTime?: string;
}

export interface DriveInterpolatedFileMatch extends DriveExistingFileMatch {
  parsedFps: number;
  ext: string;
  seamlessLoop?: boolean;
  trimTag?: string | null;
}

export interface DriveRawFileEntry {
  id?: string;
  name?: string;
  size?: string | number;
  mimeType?: string;
  parents?: string[];
  createdTime?: string;
  modifiedTime?: string;
  thumbnailLink?: string;
}

export interface DriveLibraryFileEntry extends DriveExistingFileMatch {
  createdTime?: string;
  modifiedTime?: string;
  thumbnailLink?: string | null;
}

export interface ExistingDriveVideoAssets {
  sourceMatch: DriveExistingFileMatch | null;
  interpolatedMatch: DriveInterpolatedFileMatch | null;
  alternateInterpolatedMatch: DriveInterpolatedFileMatch | null;
  alternateMatches?: DriveInterpolatedFileMatch[];
  inferredMultiplier?: number;
}

export function escapeDriveQueryString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function buildDriveDuplicateLookupQuery(fileName: string, folderId?: string): string {
  const escapedName = escapeDriveQueryString(fileName.trim());
  const folderClause =
    folderId && folderId.trim() ? ` and '${escapeDriveQueryString(folderId.trim())}' in parents` : '';
  return `name='${escapedName}'${folderClause} and mimeType!='${DRIVE_FOLDER_MIME}' and trashed=false`;
}

export function buildDriveStemLookupQuery(stem: string, folderId?: string): string {
  const escapedStem = escapeDriveQueryString(stem.trim());
  const folderClause =
    folderId && folderId.trim() ? ` and '${escapeDriveQueryString(folderId.trim())}' in parents` : '';
  return `name contains '${escapedStem}'${folderClause} and mimeType!='${DRIVE_FOLDER_MIME}' and trashed=false`;
}

export function extractStemAndFpsFromFileName(fileName: string): {
  stem: string;
  fps: number | null;
  ext: string;
} {
  const trimmed = fileName.trim();
  const dotIdx = trimmed.lastIndexOf('.');
  const ext = dotIdx > 0 && dotIdx < trimmed.length - 1 ? getFileExtension(trimmed) : '';
  const rawNoExt = (dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed).trim();
  if (!rawNoExt) {
    return { stem: '', fps: null, ext };
  }

  const fpsMatch = rawNoExt.match(
    /^(.*?)(?:[_\-\s]+|\s*\(\s*)(\d+(?:[.,]\d+)?)\s*fps\s*\)?(?:\s*\(\d+\))?$/i
  );
  if (fpsMatch && fpsMatch[1].trim()) {
    const parsedFps = Number(fpsMatch[2].replace(',', '.'));
    if (Number.isFinite(parsedFps) && parsedFps > 0 && parsedFps <= 2000) {
      return {
        stem: fpsMatch[1].trim(),
        fps: Math.round(parsedFps * 100) / 100,
        ext,
      };
    }
  }

  return { stem: rawNoExt, fps: null, ext };
}

export function parseInterpolatedOutputFileName(fileName: string): {
  stem: string;
  fps: number | null;
  ext: string;
  seamlessLoop: boolean;
  trimTag: string | null;
} {
  const parsed = extractStemAndFpsFromFileName(fileName);
  if (parsed.fps === null || parsed.fps <= 0) {
    return { ...parsed, seamlessLoop: false, trimTag: null };
  }
  let workingStem = parsed.stem;
  let seamlessLoop = false;
  const loopMatch = workingStem.match(/^(.*?)(?:[_\-\s]+loop)$/i);
  if (loopMatch && loopMatch[1].trim()) {
    workingStem = loopMatch[1].trim();
    seamlessLoop = true;
  }

  let trimTag: string | null = null;
  const trimMatch = workingStem.match(/^(.*?)(?:[_\-\s]+cut_(\d+(?:\.\d+)?s-\d+(?:\.\d+)?s))$/i);
  if (trimMatch && trimMatch[1].trim()) {
    workingStem = trimMatch[1].trim();
    trimTag = trimMatch[2].toLowerCase();
  }

  return {
    stem: workingStem,
    fps: parsed.fps,
    ext: parsed.ext,
    seamlessLoop,
    trimTag,
  };
}

function toDriveMatch(f: DriveRawFileEntry): DriveExistingFileMatch {
  const rawSize = typeof f.size === 'number' ? f.size : Number(f.size || 0);
  const name = (f.name || '').trim();
  return {
    id: (f.id || '').trim(),
    name,
    sizeBytes: Number.isFinite(rawSize) && rawSize > 0 ? Math.round(rawSize) : 0,
    mimeType: typeof f.mimeType === 'string' && f.mimeType ? f.mimeType : inferVideoMimeType(name),
    folderId: Array.isArray(f.parents) && f.parents[0] ? f.parents[0] : undefined,
    ...(typeof f.createdTime === 'string' ? { createdTime: f.createdTime } : {}),
    ...(typeof f.modifiedTime === 'string' ? { modifiedTime: f.modifiedTime } : {}),
  };
}

export function pickBestDriveDuplicateMatch(
  files: DriveRawFileEntry[],
  targetFileName: string
): DriveExistingFileMatch | null {
  const cleanTarget = targetFileName.trim();
  const normalizedTarget = cleanTarget.normalize('NFC').toLowerCase();
  if (!normalizedTarget || !Array.isArray(files) || files.length === 0) {
    return null;
  }
  const exactCandidates = files.filter(
    (f) =>
      typeof f.id === 'string' &&
      f.id.trim().length > 0 &&
      typeof f.name === 'string' &&
      f.name.trim().normalize('NFC').toLowerCase() === normalizedTarget
  );
  if (exactCandidates.length === 0) return null;

  const parsed = exactCandidates.map(toDriveMatch);
  const nonEmpty = parsed.filter((item) => item.sizeBytes > 0);
  const pool = nonEmpty.length > 0 ? nonEmpty : parsed;
  return pool.find((item) => item.name === cleanTarget) ?? pool[0];
}

export function pickBestInterpolatedDriveMatch(params: {
  files: DriveRawFileEntry[];
  sourceFileName: string;
  targetFps: number;
  codec: OutputCodec;
  multiplier: number;
  seamlessLoop?: boolean;
  durationSec?: number;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  sourceFps?: number;
  sourceFpsKnown?: boolean;
  allowInferBestMultiplier?: boolean;
}): {
  bestMatch: DriveInterpolatedFileMatch | null;
  alternateMatch: DriveInterpolatedFileMatch | null;
  alternateMatches?: DriveInterpolatedFileMatch[];
  inferredMultiplier?: number;
} {
  const {
    files,
    sourceFileName,
    targetFps,
    codec,
    multiplier,
    seamlessLoop = false,
    durationSec,
    trimStartSec,
    trimEndSec,
    sourceFps,
    sourceFpsKnown = true,
    allowInferBestMultiplier = false,
  } = params;
  const wantLoop = Boolean(seamlessLoop);
  const cleanSourceName = sourceFileName.trim();
  const normalizedSourceName = cleanSourceName.normalize('NFC').toLowerCase();
  const sourceParsed = parseInterpolatedOutputFileName(cleanSourceName);
  const normalizedSourceStem = sourceParsed.stem.normalize('NFC').toLowerCase();

  if (!normalizedSourceStem || !Array.isArray(files) || files.length === 0) {
    return { bestMatch: null, alternateMatch: null };
  }

  const effectiveTotalDuration =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : typeof trimStartSec === 'number' || typeof trimEndSec === 'number'
        ? 86400
        : 0;
  const expectedTrimInfo =
    effectiveTotalDuration > 0
      ? normalizeTrimRange(effectiveTotalDuration, trimStartSec, trimEndSec)
      : null;
  const expectedTrimTag =
    expectedTrimInfo && expectedTrimInfo.enabled ? formatTrimTag(expectedTrimInfo).toLowerCase() : null;

  const expectedExt = getOutputExtensionForCodec(codec);
  const expectedFileNameLower = buildOutputFileNameWithFps(
    cleanSourceName,
    targetFps,
    codec,
    wantLoop,
    expectedTrimTag
      ? {
          durationSec: effectiveTotalDuration,
          trimStartSec,
          trimEndSec,
        }
      : undefined
  )
    .normalize('NFC')
    .toLowerCase();
  const fpsTolerance = Math.max(1.5, targetFps * 0.04);

  const candidates: DriveInterpolatedFileMatch[] = [];
  for (const raw of files) {
    if (typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.name !== 'string' || !raw.name.trim()) {
      continue;
    }
    const base = toDriveMatch(raw);
    const normalizedName = base.name.normalize('NFC').toLowerCase();
    if (normalizedName === normalizedSourceName) {
      continue;
    }
    const rawParsed = extractStemAndFpsFromFileName(base.name);
    if (rawParsed.fps === null || rawParsed.fps <= 0) {
      continue;
    }
    const loopParsed = parseInterpolatedOutputFileName(base.name);
    const matchesStem = loopParsed.stem.normalize('NFC').toLowerCase() === normalizedSourceStem;
    if (!matchesStem) {
      continue;
    }
    if (Boolean(loopParsed.seamlessLoop) !== wantLoop) {
      continue;
    }
    if ((loopParsed.trimTag ?? null) !== (expectedTrimTag ?? null)) {
      continue;
    }
    candidates.push({
      ...base,
      parsedFps: rawParsed.fps,
      ext: rawParsed.ext,
      seamlessLoop: loopParsed.seamlessLoop,
      trimTag: loopParsed.trimTag,
    });
  }

  if (candidates.length === 0) {
    return { bestMatch: null, alternateMatch: null };
  }

  const scoredSort = (a: DriveInterpolatedFileMatch, b: DriveInterpolatedFileMatch) => {
    const aHasSize = a.sizeBytes > 0 ? 1 : 0;
    const bHasSize = b.sizeBytes > 0 ? 1 : 0;
    if (aHasSize !== bHasSize) return bHasSize - aHasSize;

    const aExactName = a.name.normalize('NFC').toLowerCase() === expectedFileNameLower ? 1 : 0;
    const bExactName = b.name.normalize('NFC').toLowerCase() === expectedFileNameLower ? 1 : 0;
    if (aExactName !== bExactName) return bExactName - aExactName;

    const aSameExt = a.ext === expectedExt ? 1 : 0;
    const bSameExt = b.ext === expectedExt ? 1 : 0;
    if (aSameExt !== bSameExt) return bSameExt - aSameExt;

    const aDiff = Math.abs(a.parsedFps - targetFps);
    const bDiff = Math.abs(b.parsedFps - targetFps);
    if (Math.abs(aDiff - bDiff) > 0.01) return aDiff - bDiff;

    const aTs = Date.parse(a.modifiedTime || a.createdTime || '');
    const bTs = Date.parse(b.modifiedTime || b.createdTime || '');
    const validATs = Number.isFinite(aTs) ? aTs : 0;
    const validBTs = Number.isFinite(bTs) ? bTs : 0;
    if (validATs !== validBTs) return validBTs - validATs;

    return 0;
  };

  const sorted = [...candidates].sort(scoredSort);

  const exactSpecMatch = sorted.find(
    (c) =>
      c.ext === expectedExt &&
      (c.name.normalize('NFC').toLowerCase() === expectedFileNameLower ||
        Math.abs(c.parsedFps - targetFps) <= fpsTolerance)
  );
  if (exactSpecMatch) {
    return { bestMatch: exactSpecMatch, alternateMatch: null, inferredMultiplier: multiplier };
  }

  if (allowInferBestMultiplier && sourceFpsKnown && sourceFps && sourceFps > 0) {
    const validMults = [2, 4, 8];
    for (const c of sorted) {
      if (c.ext !== expectedExt) continue;
      let bestMult: number | undefined;
      let bestErr = Infinity;
      for (const m of validMults) {
        const expectedM = sourceFps * m;
        const err = Math.abs(c.parsedFps - expectedM);
        if (err <= Math.max(1.5, expectedM * 0.15) && err < bestErr) {
          bestErr = err;
          bestMult = m;
        }
      }
      if (!bestMult) {
        const ratio = roundRateValue(c.parsedFps / sourceFps);
        if (ratio >= 0.25 && ratio <= 16) {
          bestMult = ratio;
        }
      }
      if (bestMult) {
        return { bestMatch: c, alternateMatch: null, inferredMultiplier: bestMult };
      }
    }
  }

  if (!sourceFpsKnown) {
    const validMults = allowInferBestMultiplier ? [multiplier, 2, 4, 8] : [multiplier];
    for (const c of sorted) {
      if (c.ext !== expectedExt) continue;
      for (const m of validMults) {
        const impliedSourceFps = c.parsedFps / m;
        if (impliedSourceFps >= 10 && impliedSourceFps <= 240) {
          return { bestMatch: c, alternateMatch: null, inferredMultiplier: m };
        }
      }
    }
  }

  return {
    bestMatch: null,
    alternateMatch: sorted[0] ?? null,
    alternateMatches: sorted,
  };
}

function mapDriveError(status: number, fallback: string): GoogleDriveError {
  if (status === 401) {
    return new GoogleDriveError(
      'Sua sessão Google expirou. Reconecte sua conta Google para usar o Google Drive.',
      401
    );
  }
  if (status === 403) {
    return new GoogleDriveError(
      'Permissão do Google Drive não concedida. Clique em "Conectar com Google" novamente e marque o acesso ao Google Drive.',
      403
    );
  }
  if (status === 404) {
    return new GoogleDriveError('Arquivo não encontrado no seu Google Drive.', 404);
  }
  return new GoogleDriveError(fallback, status);
}

async function queryDriveFilesPage(
  accessToken: string,
  query: string,
  pageSize = 50,
  pageToken?: string,
  includeExtendedFields = false
): Promise<{ files: DriveRawFileEntry[]; nextPageToken?: string }> {
  const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
  const fields = includeExtendedFields
    ? 'nextPageToken,files(id,name,size,mimeType,parents,createdTime,modifiedTime,thumbnailLink)'
    : 'nextPageToken,files(id,name,size,mimeType,parents,createdTime,modifiedTime)';
  const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&orderBy=modifiedTime%20desc&fields=${fields}&pageSize=${pageSize}${tokenParam}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw mapDriveError(res.status, 'Não foi possível consultar os arquivos no seu Google Drive.');
  }
  const json = (await res.json()) as { files?: DriveRawFileEntry[]; nextPageToken?: string };
  return {
    files: Array.isArray(json.files) ? json.files : [],
    nextPageToken: typeof json.nextPageToken === 'string' && json.nextPageToken ? json.nextPageToken : undefined,
  };
}

async function queryDriveFiles(accessToken: string, query: string, pageSize = 25): Promise<DriveRawFileEntry[]> {
  const page = await queryDriveFilesPage(accessToken, query, pageSize);
  return page.files;
}

export async function checkGoogleDriveReadScope(
  accessToken: string
): Promise<'full_read' | 'drive_file_only' | 'unknown'> {
  if (!accessToken) return 'unknown';
  try {
    const res = await fetch(
      `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(accessToken)}`
    );
    if (!res.ok) return 'unknown';
    const data = (await res.json()) as { scope?: string };
    const scopes = (data.scope || '').split(/\s+/).filter(Boolean);
    if (
      scopes.includes('https://www.googleapis.com/auth/drive.readonly') ||
      scopes.includes('https://www.googleapis.com/auth/drive')
    ) {
      return 'full_read';
    }
    if (scopes.includes('https://www.googleapis.com/auth/drive.file')) {
      return 'drive_file_only';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function checkGoogleDriveFileExists(
  fileId: string,
  accessToken: string
): Promise<DriveExistingFileMatch | null> {
  if (!fileId || !accessToken) return null;
  const res = await fetch(
    `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?fields=id,name,size,mimeType,parents,trashed`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (res.status === 401) {
    throw mapDriveError(401, 'Sua sessão Google expirou.');
  }
  if (!res.ok) return null;
  const json = (await res.json()) as DriveRawFileEntry & { trashed?: boolean };
  if (json.trashed || !json.id || !json.name) return null;
  return toDriveMatch(json);
}

function mergeDriveEntries(existing: DriveRawFileEntry[], incoming: DriveRawFileEntry[]): DriveRawFileEntry[] {
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((f) => f.id).filter(Boolean));
  const merged = [...existing];
  for (const item of incoming) {
    if (item.id && seen.has(item.id)) continue;
    if (item.id) seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

export async function ensureFluxoFrameDriveFolder(accessToken: string): Promise<string> {
  const q = encodeURIComponent(
    `name='${FLUXO_FRAME_FOLDER_NAME}' and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`
  );
  const searchRes = await fetch(`${DRIVE_FILES_API}?q=${q}&orderBy=modifiedTime%20desc&fields=files(id,name)&pageSize=5`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!searchRes.ok) {
    throw mapDriveError(searchRes.status, 'Não foi possível localizar a pasta no Google Drive.');
  }
  const searchJson = (await searchRes.json()) as { files?: Array<{ id?: string }> };
  const existingId = searchJson.files?.[0]?.id;
  if (existingId) {
    return existingId;
  }

  const createRes = await fetch(`${DRIVE_FILES_API}?fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: FLUXO_FRAME_FOLDER_NAME,
      mimeType: DRIVE_FOLDER_MIME,
    }),
  });
  if (!createRes.ok) {
    throw mapDriveError(createRes.status, 'Não foi possível criar a pasta FluxoFrame no Google Drive.');
  }
  const created = (await createRes.json()) as { id?: string };
  if (!created.id) {
    throw new GoogleDriveError('O Google Drive não retornou o ID da pasta criada.');
  }
  return created.id;
}

export async function listFluxoFrameDriveVideos(
  accessToken: string,
  preferredFolderId?: string
): Promise<{
  files: DriveLibraryFileEntry[];
  folderIds: string[];
  scopeStatus: 'full_read' | 'drive_file_only' | 'unknown';
}> {
  if (!accessToken) {
    return { files: [], folderIds: [], scopeStatus: 'unknown' };
  }

  const folderQ = encodeURIComponent(
    `name='${FLUXO_FRAME_FOLDER_NAME}' and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`
  );
  const folderRes = await fetch(
    `${DRIVE_FILES_API}?q=${folderQ}&orderBy=modifiedTime%20desc&fields=files(id,name)&pageSize=10`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!folderRes.ok) {
    throw mapDriveError(folderRes.status, 'Não foi possível consultar a pasta FluxoFrame no seu Google Drive.');
  }
  const folderJson = (await folderRes.json()) as { files?: Array<{ id?: string }> };
  const folderIds = Array.from(
    new Set(
      [
        preferredFolderId?.trim(),
        ...(folderJson.files ?? []).map((f) => f.id?.trim()),
      ].filter((id): id is string => Boolean(id))
    )
  );

  let collected: DriveRawFileEntry[] = [];
  if (folderIds.length > 0) {
    const parentClause = folderIds.map((id) => `'${escapeDriveQueryString(id)}' in parents`).join(' or ');
    const query = `(${parentClause}) and mimeType!='${DRIVE_FOLDER_MIME}' and trashed=false`;
    let pageToken: string | undefined;
    for (let pageIdx = 0; pageIdx < 4; pageIdx += 1) {
      const page = await queryDriveFilesPage(accessToken, query, 200, pageToken, true);
      collected = mergeDriveEntries(collected, page.files);
      if (!page.nextPageToken) break;
      pageToken = page.nextPageToken;
    }
  } else {
    const fallbackQuery = `(mimeType contains 'video/' or mimeType='image/gif') and trashed=false`;
    const page = await queryDriveFilesPage(accessToken, fallbackQuery, 100, undefined, true);
    collected = mergeDriveEntries(collected, page.files);
  }

  const scopeStatus = await checkGoogleDriveReadScope(accessToken);
  const files: DriveLibraryFileEntry[] = collected
    .filter((f) => typeof f.id === 'string' && f.id.trim().length > 0 && typeof f.name === 'string' && f.name.trim().length > 0)
    .map((f) => ({
      ...toDriveMatch(f),
      createdTime: typeof f.createdTime === 'string' ? f.createdTime : undefined,
      modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : undefined,
      thumbnailLink: typeof f.thumbnailLink === 'string' && f.thumbnailLink ? f.thumbnailLink : null,
    }));

  return { files, folderIds, scopeStatus };
}

export async function findExistingVideoInDrive(
  accessToken: string,
  fileName: string,
  folderId?: string
): Promise<DriveExistingFileMatch | null> {
  const cleanName = fileName.trim();
  if (!accessToken || !cleanName) return null;

  const parsed = extractStemAndFpsFromFileName(cleanName);
  const queries = folderId
    ? [
        parsed.stem ? buildDriveStemLookupQuery(parsed.stem, folderId) : buildDriveDuplicateLookupQuery(cleanName, folderId),
        parsed.stem ? buildDriveStemLookupQuery(parsed.stem) : buildDriveDuplicateLookupQuery(cleanName),
      ]
    : [parsed.stem ? buildDriveStemLookupQuery(parsed.stem) : buildDriveDuplicateLookupQuery(cleanName)];

  for (const query of queries) {
    const files = await queryDriveFiles(accessToken, query, 50);
    const match = pickBestDriveDuplicateMatch(files, cleanName);
    if (match) {
      return match;
    }
  }
  return null;
}

export async function findExistingDriveAssetsForVideo(
  accessToken: string,
  params: {
    fileName: string;
    targetFps: number;
    codec: OutputCodec;
    multiplier: number;
    seamlessLoop?: boolean;
    durationSec?: number;
    trimStartSec?: number | null;
    trimEndSec?: number | null;
    sourceFps?: number;
    sourceFpsKnown?: boolean;
    allowInferBestMultiplier?: boolean;
    folderId?: string;
  }
): Promise<ExistingDriveVideoAssets> {
  const cleanName = params.fileName.trim();
  if (!accessToken || !cleanName) {
    return { sourceMatch: null, interpolatedMatch: null, alternateInterpolatedMatch: null };
  }

  const parsedSource = parseInterpolatedOutputFileName(cleanName);
  const searchStem = parsedSource.stem || cleanName.replace(/\.[^.]+$/, '').trim();
  let collected: DriveRawFileEntry[] = [];

  const evaluate = (): ExistingDriveVideoAssets => {
    const sourceMatch = pickBestDriveDuplicateMatch(collected, cleanName);
    const interp = pickBestInterpolatedDriveMatch({
      files: collected,
      sourceFileName: cleanName,
      targetFps: params.targetFps,
      codec: params.codec,
      multiplier: params.multiplier,
      seamlessLoop: params.seamlessLoop,
      durationSec: params.durationSec,
      trimStartSec: params.trimStartSec,
      trimEndSec: params.trimEndSec,
      sourceFps: params.sourceFps,
      sourceFpsKnown: params.sourceFpsKnown,
      allowInferBestMultiplier: params.allowInferBestMultiplier,
    });
    return {
      sourceMatch,
      interpolatedMatch: interp.bestMatch,
      alternateInterpolatedMatch: interp.alternateMatch,
      alternateMatches: interp.alternateMatches,
      inferredMultiplier: interp.inferredMultiplier,
    };
  };

  if (params.folderId && searchStem) {
    const inFolderStem = await queryDriveFiles(
      accessToken,
      buildDriveStemLookupQuery(searchStem, params.folderId),
      100
    );
    collected = mergeDriveEntries(collected, inFolderStem);
    const current = evaluate();
    if (current.interpolatedMatch && current.sourceMatch) {
      return current;
    }
  }

  if (searchStem) {
    const driveWideStem = await queryDriveFiles(accessToken, buildDriveStemLookupQuery(searchStem), 100);
    collected = mergeDriveEntries(collected, driveWideStem);
    const current = evaluate();
    if (current.interpolatedMatch && current.sourceMatch) {
      return current;
    }
  }

  if (params.folderId) {
    const folderRecent = await queryDriveFiles(
      accessToken,
      `'${escapeDriveQueryString(params.folderId)}' in parents and mimeType!='${DRIVE_FOLDER_MIME}' and trashed=false`,
      200
    );
    collected = mergeDriveEntries(collected, folderRecent);
    const current = evaluate();
    if (current.interpolatedMatch && current.sourceMatch) {
      return current;
    }
  }

  // Fallback scan across Drive (immune to Drive underscore/prefix tokenization & multiple folders)
  const driveAllQuery = `mimeType!='${DRIVE_FOLDER_MIME}' and trashed=false`;
  let pageToken: string | undefined;
  for (let pageIdx = 0; pageIdx < 3; pageIdx += 1) {
    const page = await queryDriveFilesPage(accessToken, driveAllQuery, 250, pageToken);
    collected = mergeDriveEntries(collected, page.files);
    const current = evaluate();
    if (current.interpolatedMatch && current.sourceMatch) {
      return current;
    }
    if (!page.nextPageToken) break;
    pageToken = page.nextPageToken;
  }

  return evaluate();
}

export async function uploadVideoToDrive(opts: {
  accessToken: string;
  file: File;
  folderId?: string;
  fileName?: string;
  onProgress: (pct: number) => void;
}): Promise<{ fileId: string; folderId?: string }> {
  const { accessToken, file, folderId, onProgress } = opts;
  const targetName = (opts.fileName || file.name || 'video_entrada.mp4').trim();
  const contentType = inferVideoMimeType(targetName, file.type);

  const initRes = await fetch(`${DRIVE_UPLOAD_API}?uploadType=resumable&fields=id,name,size`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': contentType,
      'X-Upload-Content-Length': String(file.size),
    },
    body: JSON.stringify({
      name: targetName,
      ...(folderId ? { parents: [folderId] } : {}),
    }),
  });

  if (!initRes.ok) {
    throw mapDriveError(initRes.status, 'Falha ao iniciar o envio direto para o Google Drive.');
  }

  const uploadUrl = initRes.headers.get('Location') || initRes.headers.get('location');
  if (!uploadUrl) {
    throw new GoogleDriveError('O Google Drive não forneceu a URL de envio.');
  }

  const uploaded = await new Promise<{ id?: string }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl);
    xhr.setRequestHeader('Content-Type', contentType);

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText || '{}') as { id?: string });
        } catch {
          resolve({});
        }
      } else {
        reject(mapDriveError(xhr.status, `Falha no envio ao Google Drive (HTTP ${xhr.status}).`));
      }
    };

    xhr.onerror = () => {
      reject(new GoogleDriveError('Erro de rede durante o envio para o Google Drive.'));
    };

    xhr.send(file);
  });

  if (!uploaded.id) {
    throw new GoogleDriveError('O Google Drive não retornou o ID do vídeo enviado.');
  }

  onProgress(100);
  return { fileId: uploaded.id, folderId };
}

const inFlightDriveBlobDownloads = new Map<string, Promise<Blob>>();

export async function fetchDriveFileBlob(
  fileId: string,
  accessToken: string,
  fallbackMimeType?: string,
  options?: { bypassCache?: boolean }
): Promise<Blob> {
  const cleanId = fileId.trim();
  const bypassCache = Boolean(options?.bypassCache);

  if (!bypassCache) {
    const cached = await getCachedDriveVideoBlob(cleanId, fallbackMimeType);
    if (cached) {
      return cached;
    }
  } else {
    await deleteCachedDriveVideo(cleanId);
  }

  if (!accessToken) {
    throw mapDriveError(401, 'Conecte sua conta Google para carregar o vídeo do Google Drive.');
  }

  const existingDownload = !bypassCache ? inFlightDriveBlobDownloads.get(cleanId) : undefined;
  if (existingDownload) {
    const sharedBlob = await existingDownload;
    return normalizeBlobWithFallbackMime(sharedBlob, fallbackMimeType);
  }

  const downloadPromise = (async () => {
    const res = await fetch(`${DRIVE_FILES_API}/${encodeURIComponent(cleanId)}?alt=media`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw mapDriveError(res.status, 'Não foi possível carregar o vídeo do seu Google Drive.');
    }
    const rawBlob = await res.blob();
    const effectiveBlob = normalizeBlobWithFallbackMime(rawBlob, fallbackMimeType);
    await saveDriveVideoBlobToCache(cleanId, effectiveBlob, fallbackMimeType);
    return effectiveBlob;
  })();

  inFlightDriveBlobDownloads.set(cleanId, downloadPromise);
  try {
    return await downloadPromise;
  } finally {
    if (inFlightDriveBlobDownloads.get(cleanId) === downloadPromise) {
      inFlightDriveBlobDownloads.delete(cleanId);
    }
  }
}

export async function fetchDriveFileBlobUrl(
  fileId: string,
  accessToken: string,
  fallbackMimeType?: string,
  options?: { bypassCache?: boolean }
): Promise<string> {
  const blob = await fetchDriveFileBlob(fileId, accessToken, fallbackMimeType, options);
  return URL.createObjectURL(blob);
}

export async function deleteDriveFile(fileId: string, accessToken: string): Promise<void> {
  const url = `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?supportsAllDrives=true`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 404) return;
  if (res.status === 403) {
    const trashRes = await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trashed: true }),
    });
    if (trashRes.ok || trashRes.status === 404) return;
    const errText = await trashRes.text().catch(() => '');
    if (
      errText.includes('appNotAuthorizedToFile') ||
      errText.includes('insufficientFilePermissions')
    ) {
      throw new GoogleDriveError(
        'O Google Drive bloqueou a exclusão automática porque este arquivo foi enviado fora desta sessão do aplicativo. Você pode removê-lo apenas da Biblioteca ou excluí-lo manualmente no Google Drive.',
        403
      );
    }
  }
  if (!res.ok) {
    throw mapDriveError(res.status, 'Não foi possível excluir o arquivo no Google Drive.');
  }
}
