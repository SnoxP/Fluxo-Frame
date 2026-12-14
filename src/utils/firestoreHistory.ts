import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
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
  isHistoryVisibleJob,
  isJobEffectivelyCompleted,
  normalizeJobCompletionState,
  sanitizeJobForFirestore,
  sortJobsNewestFirst,
} from './firestoreDocHelpers';

export {
  buildFirestoreUpdatePatch,
  formatErrorForColabLog,
  fromFirestoreJobDoc,
  isHistoryVisibleJob,
  isJobEffectivelyCompleted,
  normalizeJobCompletionState,
  sanitizeJobForFirestore,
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

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const auth = getSharedFirebaseAuth();
  const currentUser = auth?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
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
  console.error('Firestore Error: ', JSON.stringify(errInfo));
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

let testedConnection = false;

export async function testFirestoreConnection(): Promise<void> {
  if (testedConnection) return;
  testedConnection = true;
  const db = getFirestoreDb();
  if (!db) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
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

  const jobsQuery = query(collection(db, 'jobs'), where('ownerUid', '==', uid));
  return onSnapshot(
    jobsQuery,
    (snapshot) => {
      const parsed = snapshot.docs.map((d) =>
        fromFirestoreJobDoc(d.data() as Record<string, unknown>, d.id)
      );
      onJobs(sortJobsNewestFirst(parsed));
    },
    (error) => {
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
  const path = `jobs/${job.id}`;
  return enqueueJobWrite(job.id, async () => {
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
  const path = `jobs/${job.id}`;
  return enqueueJobWrite(job.id, async () => {
    const jobRef = doc(db, 'jobs', job.id);
    let existsInCloud = false;
    try {
      const snap = await getDoc(jobRef);
      existsInCloud = snap.exists();
    } catch (readErr) {
      handleFirestoreError(readErr, OperationType.GET, path);
    }

    if (!existsInCloud) {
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

    try {
      const patch = buildFirestoreUpdatePatch(uid, job, serverTimestamp(), deleteField());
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
  const path = `jobs/${jobId}`;
  return enqueueJobWrite(jobId, async () => {
    try {
      await deleteDoc(doc(db, 'jobs', jobId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  });
}
