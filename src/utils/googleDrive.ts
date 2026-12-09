import { inferVideoMimeType } from './interpolation';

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

export function pickBestDriveDuplicateMatch(
  files: Array<{
    id?: string;
    name?: string;
    size?: string | number;
    mimeType?: string;
    parents?: string[];
  }>,
  targetFileName: string
): DriveExistingFileMatch | null {
  const cleanTarget = targetFileName.trim();
  if (!cleanTarget || !Array.isArray(files) || files.length === 0) {
    return null;
  }
  const exactCandidates = files.filter(
    (f) => typeof f.id === 'string' && f.id.trim().length > 0 && f.name === cleanTarget
  );
  if (exactCandidates.length === 0) return null;

  const parsed = exactCandidates.map((f) => {
    const rawSize = typeof f.size === 'number' ? f.size : Number(f.size || 0);
    return {
      id: f.id!.trim(),
      name: f.name!,
      sizeBytes: Number.isFinite(rawSize) && rawSize > 0 ? Math.round(rawSize) : 0,
      mimeType: typeof f.mimeType === 'string' && f.mimeType ? f.mimeType : inferVideoMimeType(f.name!),
      folderId: Array.isArray(f.parents) && f.parents[0] ? f.parents[0] : undefined,
    };
  });

  return parsed.find((item) => item.sizeBytes > 0) ?? parsed[0];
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

export async function ensureFluxoFrameDriveFolder(accessToken: string): Promise<string> {
  const q = encodeURIComponent(
    `name='${FLUXO_FRAME_FOLDER_NAME}' and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`
  );
  const searchRes = await fetch(`${DRIVE_FILES_API}?q=${q}&fields=files(id,name)&pageSize=5`, {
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

export async function findExistingVideoInDrive(
  accessToken: string,
  fileName: string,
  folderId?: string
): Promise<DriveExistingFileMatch | null> {
  const cleanName = fileName.trim();
  if (!accessToken || !cleanName) return null;

  const queries = folderId
    ? [
        buildDriveDuplicateLookupQuery(cleanName, folderId),
        buildDriveDuplicateLookupQuery(cleanName),
      ]
    : [buildDriveDuplicateLookupQuery(cleanName)];

  for (const query of queries) {
    const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&orderBy=modifiedTime%20desc&fields=files(id,name,size,mimeType,parents)&pageSize=10`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      if (res.status === 401) {
        throw mapDriveError(401, 'Sua sessão Google expirou.');
      }
      continue;
    }
    const json = (await res.json()) as {
      files?: Array<{
        id?: string;
        name?: string;
        size?: string;
        mimeType?: string;
        parents?: string[];
      }>;
    };
    const match = pickBestDriveDuplicateMatch(json.files || [], cleanName);
    if (match) {
      return match;
    }
  }
  return null;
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

export async function fetchDriveFileBlobUrl(fileId: string, accessToken: string): Promise<string> {
  const res = await fetch(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw mapDriveError(res.status, 'Não foi possível carregar o vídeo do seu Google Drive.');
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function deleteDriveFile(fileId: string, accessToken: string): Promise<void> {
  const res = await fetch(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 404) return;
  if (!res.ok) {
    throw mapDriveError(res.status, 'Não foi possível excluir o arquivo no Google Drive.');
  }
}
