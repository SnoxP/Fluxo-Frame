import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';
import type { VideoJob } from '../types/interpolation';
import {
  getResolvedFirestoreDatabaseId,
  getSharedFirebaseApp,
  getSharedFirebaseAuth,
} from './googleAuth';
import {
  buildFirestoreUpdatePatch,
  formatErrorForColabLog,
  fromFirestoreJobDoc,
  hasMeaningfulFirestorePatchChange,
  isFirestoreOfflineError,
  isFirestoreQuotaError,
  isHistoryVisibleJob,
  isJobEffectivelyCompleted,
  isValidFirestoreJobId,
  normalizeJobCompletionState,
  sanitizeJobForFirestore,
  shouldSkipCompletedDowngrade,
  sortJobsNewestFirst,
} from './firestoreDocHelpers';

export {
  buildFirestoreUpdatePatch,
  formatErrorForColabLog,
  fromFirestoreJobDoc,
  hasMeaningfulFirestorePatchChange,
  isFirestoreOfflineError,
  isFirestoreQuotaError,
  isHistoryVisibleJob,
  isJobEffectivelyCompleted,
  isValidFirestoreJobId,
  normalizeJobCompletionState,
  sanitizeJobForFirestore,
  shouldSkipCompletedDowngrade,
  sortJobsNewestFirst,
};

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

const QUOTA_COOLDOWN_MS = 5 * 60 * 1000;
let quotaCooldownUntil = 0;
let lastLoggedErrorSignature = '';
let lastLoggedErrorAt = 0;

export function isFirestoreQuotaPaused(): boolean {
  return Date.now() < quotaCooldownUntil;
}

function recordFirestoreErrorCooldown(error: unknown): void {
  if (isFirestoreQuotaError(error)) {
    quotaCooldownUntil = Date.now() + QUOTA_COOLDOWN_MS;
  }
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  recordFirestoreErrorCooldown(error);
  const auth = getSharedFirebaseAuth();
  const currentUser = auth?.currentUser;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const errInfo: FirestoreErrorInfo = {
    error: rawMessage,
    authInfo: {
      userId: currentUser?.uid ?? null,
      email: currentUser?.email ?? null,
      emailVerified: currentUser?.emailVerified ?? null,
      isAnonymous: currentUser?.isAnonymous ?? null,
      tenantId: currentUser?.tenantId ?? null,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  const signature = `${operationType}:${path ?? ''}:${rawMessage}`;
  const now = Date.now();
  if (signature !== lastLoggedErrorSignature || now - lastLoggedErrorAt > 30000) {
    lastLoggedErrorSignature = signature;
    lastLoggedErrorAt = now;
    console.error('Firestore Error: ', JSON.stringify(errInfo));
  }
  throw new Error(JSON.stringify(errInfo));
}

let cachedDb: Firestore | null = null;

export function getFirestoreDb(): Firestore | null {
  if (cachedDb) return cachedDb;
  const app = getSharedFirebaseApp();
  if (!app) return null;
  const databaseId = getResolvedFirestoreDatabaseId();
  cachedDb = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
  return cachedDb;
}

let testedConnectionForUid: string | null = null;

export async function testFirestoreConnection(uid?: string): Promise<void> {
  const db = getFirestoreDb();
  const auth = getSharedFirebaseAuth();
  const activeUid = uid ?? auth?.currentUser?.uid ?? null;
  if (!db || !activeUid || !auth?.currentUser || auth.currentUser.uid !== activeUid) {
    return;
  }
  if (testedConnectionForUid === activeUid) return;
  testedConnectionForUid = activeUid;
  try {
    // Probe a rule-allowed job path (resource == null returns 200 not-found with zero 403 logs)
    await getDocFromServer(doc(db, 'jobs', 'job_connection_check'));
  } catch (error) {
    recordFirestoreErrorCooldown(error);
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

const jobWriteQueues = new Map<string, Promise<void>>();

function enqueueJobWrite(jobId: string, task: () => Promise<void>): Promise<void> {
  const previous = jobWriteQueues.get(jobId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  const tracked = next.finally(() => {
    if (jobWriteQueues.get(jobId) === tracked) {
      jobWriteQueues.delete(jobId);
    }
  });
  jobWriteQueues.set(jobId, tracked);
  return tracked;
}

export function subscribeUserJobs(
  uid: string,
  onJobs: (jobs: VideoJob[]) => void,
  onError?: (err: Error) => void
): () => void {
  const db = getFirestoreDb();
  const auth = getSharedFirebaseAuth();
  if (!db || !auth?.currentUser || auth.currentUser.uid !== uid) {
    onJobs([]);
    return () => {};
  }

  const jobsQuery = query(collection(db, 'jobs'), where('ownerUid', '==', uid), limit(250));
  return onSnapshot(
    jobsQuery,
    (snapshot) => {
      const parsed = snapshot.docs.map((d) =>
        fromFirestoreJobDoc(d.data() as Record<string, unknown>, d.id)
      );
      onJobs(sortJobsNewestFirst(parsed));
    },
    (error) => {
      // Ignore transient permission errors triggered mid sign-out or account switch
      const activeUser = getSharedFirebaseAuth()?.currentUser;
      if (!activeUser || activeUser.uid !== uid) {
        return;
      }
      try {
        handleFirestoreError(error, OperationType.LIST, 'jobs');
      } catch (wrappedErr) {
        if (onError && wrappedErr instanceof Error) {
          onError(wrappedErr);
        }
      }
    }
  );
}

export async function createJobInFirestore(uid: string, job: VideoJob): Promise<void> {
  const db = getFirestoreDb();
  const auth = getSharedFirebaseAuth();
  if (!db || !auth?.currentUser || auth.currentUser.uid !== uid) return;
  if (!isValidFirestoreJobId(job.id)) return;
  if (isFirestoreQuotaPaused()) return;
  const path = `jobs/${job.id}`;
  return enqueueJobWrite(job.id, async () => {
    if (isFirestoreQuotaPaused()) return;
    try {
      const jobRef = doc(db, 'jobs', job.id);
      const snap = await getDoc(jobRef);
      if (snap.exists()) {
        return;
      }
      const payload = sanitizeJobForFirestore(uid, job, {
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await setDoc(jobRef, payload);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  });
}

export async function updateJobInFirestore(uid: string, job: VideoJob): Promise<void> {
  const db = getFirestoreDb();
  const auth = getSharedFirebaseAuth();
  if (!db || !auth?.currentUser || auth.currentUser.uid !== uid) return;
  if (!isValidFirestoreJobId(job.id)) return;
  if (isFirestoreQuotaPaused()) return;
  const path = `jobs/${job.id}`;
  return enqueueJobWrite(job.id, async () => {
    if (isFirestoreQuotaPaused()) return;
    const jobRef = doc(db, 'jobs', job.id);
    let existingData: Record<string, unknown> | null = null;
    try {
      const snap = await getDoc(jobRef);
      if (snap.exists()) {
        existingData = snap.data() as Record<string, unknown>;
      }
    } catch (readErr) {
      handleFirestoreError(readErr, OperationType.GET, path);
    }

    if (!existingData) {
      try {
        const payload = sanitizeJobForFirestore(uid, job, {
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        await setDoc(jobRef, payload);
        return;
      } catch (createErr) {
        handleFirestoreError(createErr, OperationType.CREATE, path);
      }
    }

    if (typeof existingData.ownerUid === 'string' && existingData.ownerUid !== uid) {
      return;
    }

    const deleteSentinel = deleteField();
    const patch = buildFirestoreUpdatePatch(uid, job, serverTimestamp(), deleteSentinel);
    if (shouldSkipCompletedDowngrade(existingData, patch)) {
      return;
    }
    if (!hasMeaningfulFirestorePatchChange(existingData, patch, (v) => v === deleteSentinel)) {
      return;
    }

    try {
      await updateDoc(jobRef, patch);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('No document to update') || msg.includes('not-found')) {
        try {
          const payload = sanitizeJobForFirestore(uid, job, {
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          await setDoc(jobRef, payload);
          return;
        } catch (fallbackErr) {
          handleFirestoreError(fallbackErr, OperationType.WRITE, path);
        }
      }
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  });
}

export async function deleteJobFromFirestore(uid: string, jobId: string): Promise<void> {
  const db = getFirestoreDb();
  const auth = getSharedFirebaseAuth();
  if (!db || !auth?.currentUser || auth.currentUser.uid !== uid) return;
  if (!isValidFirestoreJobId(jobId)) return;
  if (isFirestoreQuotaPaused()) return;
  const path = `jobs/${jobId}`;
  return enqueueJobWrite(jobId, async () => {
    if (isFirestoreQuotaPaused()) return;
    const jobRef = doc(db, 'jobs', jobId);
    try {
      // Avoid Firestore delete rule evaluation error (resource == null) on missing docs
      const snap = await getDoc(jobRef);
      if (!snap.exists()) {
        return;
      }
      const existingData = snap.data() as Record<string, unknown>;
      if (typeof existingData.ownerUid === 'string' && existingData.ownerUid !== uid) {
        return;
      }
      await deleteDoc(jobRef);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('not-found') || msg.includes('No document to update')) {
        return;
      }
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  });
}
