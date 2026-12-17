import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type JobObservedNotifyState,
  classifyJobNotifyState,
  evaluateCompletionNotifications,
} from './notifications';

interface MiniJob {
  id: string;
  status: 'waiting_colab' | 'running' | 'completed' | 'error';
  stage:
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
  hasUploadedResult: boolean;
  resultDriveFileId?: string;
  resultUrl?: string;
  queuedForWorker?: boolean;
}

function makeJob(overrides: Partial<MiniJob> & { id: string }): MiniJob {
  return {
    status: 'waiting_colab',
    stage: 'idle',
    hasUploadedResult: false,
    ...overrides,
  };
}

test('login hydration with empty first snapshot followed by many completed videos fires zero notifications', () => {
  const observedStates = new Map<string, JobObservedNotifyState>();
  const suppressedIds = new Set<string>();
  const sessionStartedIds = new Set<string>();

  // 1) Initial empty Firestore local cache snapshot
  assert.deepEqual(
    evaluateCompletionNotifications({
      jobs: [],
      observedStates,
      suppressedIds,
      sessionStartedIds,
    }),
    []
  );

  // 2) Server Firestore snapshot arrives with all previously interpolated videos
  const hydratedCompleted = [
    makeJob({ id: 'job_1', status: 'completed', stage: 'completed', hasUploadedResult: true }),
    makeJob({ id: 'job_2', status: 'running', resultDriveFileId: 'drive_already_done' }),
    makeJob({ id: 'job_3', status: 'completed', stage: 'completed', hasUploadedResult: true }),
  ];

  const notified = evaluateCompletionNotifications({
    jobs: hydratedCompleted,
    observedStates,
    suppressedIds,
    sessionStartedIds,
  });

  assert.equal(notified.length, 0);
  assert.equal(observedStates.get('job_1'), 'completed');
  assert.equal(observedStates.get('job_2'), 'completed');
  assert.equal(observedStates.get('job_3'), 'completed');

  // 3) Later SSE jobs_snapshot arrives with an additional historical completed video
  const laterSnapshot = [
    ...hydratedCompleted,
    makeJob({ id: 'job_4', status: 'completed', stage: 'completed', hasUploadedResult: true }),
  ];
  assert.equal(
    evaluateCompletionNotifications({
      jobs: laterSnapshot,
      observedStates,
      suppressedIds,
      sessionStartedIds,
    }).length,
    0
  );
});

test('background Drive recovery of an old stuck running job on login stays completely silent', () => {
  const observedStates = new Map<string, JobObservedNotifyState>();
  const suppressedIds = new Set<string>();
  const sessionStartedIds = new Set<string>();

  // Old stuck 2% card arrives as running on login
  const stuckJob = makeJob({ id: 'job_stuck', status: 'running', stage: 'interpolating' });
  assert.equal(
    evaluateCompletionNotifications({
      jobs: [stuckJob],
      observedStates,
      suppressedIds,
      sessionStartedIds,
    }).length,
    0
  );
  assert.equal(observedStates.get('job_stuck'), 'in_progress');

  // Background Drive reconcile suppresses notification and marks it completed
  suppressedIds.add('job_stuck');
  const recovered = makeJob({
    id: 'job_stuck',
    status: 'completed',
    stage: 'completed',
    hasUploadedResult: true,
    resultDriveFileId: 'drive_out_1',
  });
  assert.equal(
    evaluateCompletionNotifications({
      jobs: [recovered],
      observedStates,
      suppressedIds,
      sessionStartedIds,
    }).length,
    0
  );
});

test('genuinely completing an active interpolation or re-interpolation notifies exactly once', () => {
  const observedStates = new Map<string, JobObservedNotifyState>();
  const suppressedIds = new Set<string>();
  const sessionStartedIds = new Set<string>(['job_live']);

  // Initially running
  const runningJob = makeJob({ id: 'job_live', status: 'running', stage: 'interpolating' });
  assert.equal(
    evaluateCompletionNotifications({
      jobs: [runningJob],
      observedStates,
      suppressedIds,
      sessionStartedIds,
    }).length,
    0
  );

  // Transitions to completed -> MUST notify once
  const finishedJob = makeJob({
    id: 'job_live',
    status: 'completed',
    stage: 'completed',
    hasUploadedResult: true,
    resultDriveFileId: 'drive_new_1',
  });
  const firstNotify = evaluateCompletionNotifications({
    jobs: [finishedJob],
    observedStates,
    suppressedIds,
    sessionStartedIds,
  });
  assert.equal(firstNotify.length, 1);
  assert.equal(firstNotify[0].id, 'job_live');

  // Subsequent re-renders while still completed must NOT notify again
  assert.equal(
    evaluateCompletionNotifications({
      jobs: [finishedJob],
      observedStates,
      suppressedIds,
      sessionStartedIds,
    }).length,
    0
  );

  // User clicks "Interpolar novamente" -> goes back to in_progress -> completes again -> notifies once
  observedStates.set('job_live', 'in_progress');
  const reFinished = makeJob({
    id: 'job_live',
    status: 'completed',
    stage: 'completed',
    hasUploadedResult: true,
    resultDriveFileId: 'drive_new_2',
  });
  const secondNotify = evaluateCompletionNotifications({
    jobs: [reFinished],
    observedStates,
    suppressedIds,
    sessionStartedIds,
  });
  assert.equal(secondNotify.length, 1);
  assert.equal(secondNotify[0].id, 'job_live');
});

test('waiting_colab reusing an existing Drive video without running Colab does not notify', () => {
  const observedStates = new Map<string, JobObservedNotifyState>();
  const suppressedIds = new Set<string>();
  const sessionStartedIds = new Set<string>();

  const draft = makeJob({ id: 'job_reuse', status: 'waiting_colab', stage: 'idle' });
  assert.equal(classifyJobNotifyState(draft), 'other');
  evaluateCompletionNotifications({
    jobs: [draft],
    observedStates,
    suppressedIds,
    sessionStartedIds,
  });

  const reusedCompleted = makeJob({
    id: 'job_reuse',
    status: 'completed',
    stage: 'completed',
    hasUploadedResult: true,
    resultDriveFileId: 'drive_existing_1',
  });
  const notified = evaluateCompletionNotifications({
    jobs: [reusedCompleted],
    observedStates,
    suppressedIds,
    sessionStartedIds,
  });
  assert.equal(notified.length, 0);
});
