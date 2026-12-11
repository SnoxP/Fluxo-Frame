import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COLAB_KEEPALIVE_INTERVAL_MS,
  COLAB_KEEPALIVE_PYTHON,
  COLAB_SILENT_TIMEOUT_MS,
  ColabMcpClient,
  buildColabProcessCheckPython,
  buildColabSiteUrl,
  buildDetachedColabLauncher,
  evaluateColabSilentWatchdog,
  isAiStudioOrPrivateUrl,
  isReusableDeadlineOrTransientError,
  normalizeRuntimeSpecs,
  normalizeRuntimes,
  parseColabGpuInspectOutput,
  parseColabProcessCheckOutput,
  parseMcpRpcResponse,
  selectGpuSpecs,
  shouldMonitorActiveColabAfterError,
  translateColabErrorToPortuguese,
} from './colabMcp.ts';
import { spawnSync } from 'node:child_process';

test('parseMcpRpcResponse parses both JSON-RPC and SSE data payloads', () => {
  const plain = parseMcpRpcResponse(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { structured_content: { ok: true } },
    })
  );
  assert.deepEqual(plain.result, { structured_content: { ok: true } });

  const sse = parseMcpRpcResponse(
    [
      'event: message',
      'data: {"jsonrpc":"2.0","id":2,"result":{"structured_content":{"name":"runtimes/r1"}}}',
      '',
    ].join('\n')
  );
  assert.deepEqual(sse.result, { structured_content: { name: 'runtimes/r1' } });

  assert.throws(
    () =>
      parseMcpRpcResponse(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          error: { code: -32000, message: 'FAILED_PRECONDITION' },
        })
      ),
    /FAILED_PRECONDITION/
  );
});

test('selectGpuSpecs prioritizes eligible T4/L4 GPUs and filters out CPU/ineligible specs', () => {
  const specs = normalizeRuntimeSpecs([
    { key: { variant: 'VARIANT_CPU', accelerator: 'NONE', shape: 'SHAPE_STANDARD' }, eligible: true },
    { key: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' }, eligible: false },
    { key: { variant: 'VARIANT_GPU', accelerator: 'L4', shape: 'SHAPE_STANDARD' }, eligible: true },
    { key: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' }, eligible: true },
  ]);
  const selected = selectGpuSpecs(specs);
  assert.equal(selected.length, 2);
  assert.equal(selected[0].accelerator, 'T4');
  assert.equal(selected[1].accelerator, 'L4');
});

test('normalizeRuntimes extracts active runtime connection and hardware info', () => {
  const runtimes = normalizeRuntimes([
    {
      name: 'runtimes/abc123',
      runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' },
      state: 'RUNNING',
      connectionInfo: { expireTime: '2026-11-23T18:00:00Z' },
    },
  ]);
  assert.equal(runtimes.length, 1);
  assert.equal(runtimes[0].name, 'runtimes/abc123');
  assert.equal(runtimes[0].accelerator, 'T4');
  assert.equal(runtimes[0].state, 'RUNNING');
});

test('ColabMcpClient sends required Bearer, X-Goog-User-Project, and Mcp-Session-Id headers', async () => {
  const recorded: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers || {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    recorded.push({ headers, body });

    if (body.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
        status: 200,
        headers: { 'mcp-session-id': 'sess-xyz' },
      });
    }
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structured_content: {
            runtimeSpecs: [
              { key: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' }, eligible: true },
            ],
          },
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const client = new ColabMcpClient({
    accessToken: 'ya29.test-token',
    projectId: 'gen-lang-client-0530995029',
    fetchFn: fakeFetch,
  });

  await client.initialize();
  const specs = await client.listRuntimeSpecs();
  assert.equal(specs.length, 1);
  assert.equal(specs[0].accelerator, 'T4');

  assert.equal(recorded[0].headers['Authorization'], 'Bearer ya29.test-token');
  assert.equal(recorded[0].headers['X-Goog-User-Project'], 'gen-lang-client-0530995029');
  assert.equal(recorded[2].headers['Mcp-Session-Id'], 'sess-xyz');
});

test('URL validation and error translation helpers behave safely', () => {
  assert.equal(isAiStudioOrPrivateUrl('https://ais-dev-abc.us-west1.run.app'), true);
  assert.equal(isAiStudioOrPrivateUrl('http://127.0.0.1:3000'), true);
  assert.equal(isAiStudioOrPrivateUrl('https://fluxo-frame.onrender.com'), false);
  assert.equal(isReusableDeadlineOrTransientError('DEADLINE_EXCEEDED waiting for kernel'), true);
  assert.match(translateColabErrorToPortuguese('FAILED_PRECONDITION: no capacity'), /GPU T4/i);
  assert.match(
    translateColabErrorToPortuguese('HTTP 403: Colaboratory API has not been used in project 662285182948 before or it is disabled.'),
    /colaboratory\.googleapis\.com/i
  );
  assert.match(
    translateColabErrorToPortuguese('HTTP 403: Permission serviceusage.services.use denied on resource project gen-lang-client-0994562923'),
    /Consumidor de Uso de Serviço|cota/i
  );
  assert.match(
    translateColabErrorToPortuguese('HTTP 403: Request had insufficient authentication scopes.'),
    /marcar a permissão/i
  );
});

test('ColabMcpClient retries without X-Goog-User-Project when serviceusage.services.use is denied', async () => {
  const seenHeaders: Array<Record<string, string>> = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers || {}) as Record<string, string>;
    seenHeaders.push(headers);
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;

    if (headers['X-Goog-User-Project']) {
      return new Response(
        JSON.stringify({
          error: {
            code: 403,
            message: 'Caller does not have required permission to use project gen-lang-client-0994562923 (serviceusage.services.use)',
          },
        }),
        { status: 403 }
      );
    }

    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }),
      { status: 200 }
    );
  }) as typeof fetch;

  const client = new ColabMcpClient({
    accessToken: 'ya29.external-user',
    projectId: 'gen-lang-client-0994562923',
    fetchFn: fakeFetch,
  });

  await client.initialize();
  assert.equal(seenHeaders[0]['X-Goog-User-Project'], 'gen-lang-client-0994562923');
  assert.equal(seenHeaders[1]['X-Goog-User-Project'], undefined);
});

test('buildColabSiteUrl attaches authuser for valid Google emails and falls back cleanly', () => {
  assert.equal(
    buildColabSiteUrl('pedronobreneto@gmail.com'),
    'https://colab.research.google.com/?authuser=pedronobreneto%40gmail.com'
  );
  assert.equal(buildColabSiteUrl(null), 'https://colab.research.google.com/');
  assert.equal(buildColabSiteUrl('invalid-email'), 'https://colab.research.google.com/');
});

test('parseColabGpuInspectOutput parses nvidia-smi telemetry JSON and handles fallback stdout', () => {
  const runtime = {
    name: 'runtimes/fluxo-123',
    variant: 'VARIANT_GPU',
    accelerator: 'T4',
    shape: 'SHAPE_STANDARD',
    state: 'RUNNING',
    expireTime: '2026-12-01T23:59:00Z',
  };
  const stdout = [
    'some banner line',
    'FLUXOFRAME_GPU_JSON:' +
      JSON.stringify({
        gpuName: 'Tesla T4',
        vramTotalMb: 15360,
        vramUsedMb: 1420,
        vramFreeMb: 13940,
        gpuUtilPercent: 42,
        temperatureC: 58,
        driverVersion: '535.104.05',
        cudaVersion: '12.2',
        ramTotalMb: 12980,
        ramUsedMb: 3420,
        diskFreeGb: 78.44,
        nvencSupported: true,
        activeProcesses: ['python3 (PID 412 · 1410 MB)'],
      }),
  ].join('\n');

  const details = parseColabGpuInspectOutput(stdout, runtime, 'pedronobreneto@gmail.com');
  assert.equal(details.runtimeName, 'runtimes/fluxo-123');
  assert.equal(details.gpuName, 'Tesla T4');
  assert.equal(details.vramTotalMb, 15360);
  assert.equal(details.vramUsedMb, 1420);
  assert.equal(details.gpuUtilPercent, 42);
  assert.equal(details.temperatureC, 58);
  assert.equal(details.driverVersion, '535.104.05');
  assert.equal(details.cudaVersion, '12.2');
  assert.equal(details.diskFreeGb, 78.4);
  assert.equal(details.nvencSupported, true);
  assert.deepEqual(details.activeProcesses, ['python3 (PID 412 · 1410 MB)']);
  assert.equal(
    details.colabSiteUrl,
    'https://colab.research.google.com/?authuser=pedronobreneto%40gmail.com'
  );

  const fallback = parseColabGpuInspectOutput('no json here', runtime, null);
  assert.equal(fallback.gpuName, 'T4');
  assert.equal(fallback.vramTotalMb, null);
  assert.equal(fallback.colabSiteUrl, 'https://colab.research.google.com/');
});

test('transient stream termination detection, monitor recovery predicate, and Portuguese error translation', () => {
  for (const msg of [
    'terminated',
    'TypeError: terminated',
    'fetch failed',
    'read ECONNRESET',
    'other side closed',
    'HTTP 502 Bad Gateway',
  ]) {
    assert.equal(isReusableDeadlineOrTransientError(msg), true, `expected transient for: ${msg}`);
  }

  assert.equal(
    shouldMonitorActiveColabAfterError({
      errorMessage: 'terminated',
      execStartedAtMs: 1_000,
      lastWebhookAtMs: 250_000,
      currentStage: 'interpolating',
    }),
    true
  );

  assert.equal(
    shouldMonitorActiveColabAfterError({
      errorMessage: 'DEADLINE_EXCEEDED',
      execStartedAtMs: 10_000,
      lastWebhookAtMs: 0,
      currentStage: 'downloading_source',
    }),
    true
  );

  assert.equal(
    shouldMonitorActiveColabAfterError({
      errorMessage: 'terminated',
      execStartedAtMs: 10_000,
      lastWebhookAtMs: 0,
      currentStage: 'connecting_gpu',
    }),
    false
  );

  assert.equal(
    shouldMonitorActiveColabAfterError({
      errorMessage: 'HTTP 401 UNAUTHENTICATED',
      execStartedAtMs: 1_000,
      lastWebhookAtMs: 250_000,
      currentStage: 'interpolating',
    }),
    false
  );

  assert.match(
    translateColabErrorToPortuguese('terminated'),
    /conexão de monitoramento com o Google Colab caiu/i
  );
});

test('keepalive constants and evaluateColabSilentWatchdog enforce 10-minute silent threshold and dead-runtime detection', () => {
  assert.ok(COLAB_KEEPALIVE_INTERVAL_MS >= 30_000 && COLAB_KEEPALIVE_INTERVAL_MS <= 90_000);
  assert.equal(COLAB_SILENT_TIMEOUT_MS, 600_000);
  assert.match(COLAB_KEEPALIVE_PYTHON, /ff_keepalive/);

  assert.equal(evaluateColabSilentWatchdog({ silentMs: 320_000, runtimeState: 'RUNNING' }), 'ok');
  assert.equal(evaluateColabSilentWatchdog({ silentMs: 605_000, runtimeState: 'RUNNING' }), 'silent_timeout');
  assert.equal(evaluateColabSilentWatchdog({ silentMs: 45_000, runtimeState: 'ERROR' }), 'runtime_dead');
  assert.equal(evaluateColabSilentWatchdog({ silentMs: 45_000, runtimeState: 'DELETING' }), 'runtime_dead');
  assert.equal(evaluateColabSilentWatchdog({ silentMs: 45_000, runtimeState: 'TERMINATED' }), 'runtime_dead');
});

test('buildDetachedColabLauncher and buildColabProcessCheckPython generate valid detached Python scripts', () => {
  const launcher = buildDetachedColabLauncher('print("hello_fluxo")\n', 'job_abc/123');
  assert.match(launcher, /_fluxo_job_abc123\.py/);
  assert.match(launcher, /start_new_session=True/);
  assert.match(launcher, /stdin=subprocess\.DEVNULL/);
  assert.match(launcher, /FLUXO_LAUNCHED:/);

  const checker = buildColabProcessCheckPython('job_abc/123');
  assert.match(checker, /_fluxo_job_abc123\.py/);
  assert.match(checker, /_fluxo_state_job_abc123\.json/);
  assert.match(checker, /FLUXO_STATE_JSON:/);
  assert.match(checker, /FLUXO_PROC_ALIVE:/);
  assert.match(checker, /FLUXO_PROC_DEAD:/);

  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (pyCheck.status === 0) {
    const parseRes = spawnSync(
      'python3',
      ['-c', 'import ast, json, sys; d=json.load(sys.stdin); ast.parse(d["l"]); ast.parse(d["c"])'],
      { input: JSON.stringify({ l: launcher, c: checker }), encoding: 'utf8' }
    );
    assert.equal(parseRes.status, 0, parseRes.stderr || 'Python AST parse failed');
  }
});

test('parseColabProcessCheckOutput parses state snapshot, logs, completion Drive ID, and dead fallback', () => {
  const runningOut = [
    'FLUXO_STATE_JSON:' +
      JSON.stringify({
        seq: 12,
        status: 'running',
        stage: 'interpolating',
        progressPercent: 46.5,
        currentFrame: 1116,
        totalTargetFrames: 2400,
        processingFps: 18.4,
        etaSeconds: 70,
        gpuName: 'Tesla T4',
        vramUsedMb: 4120,
        vramTotalMb: 15360,
        logs: [{ seq: 11, level: 'info', message: 'Interpolando quadros na GPU: 46.5%' }],
      }),
    'FLUXO_PROC_ALIVE:4812',
  ].join('\n');

  const parsedRunning = parseColabProcessCheckOutput(runningOut);
  assert.equal(parsedRunning.alive, true);
  assert.equal(parsedRunning.pid, '4812');
  assert.equal(parsedRunning.state?.seq, 12);
  assert.equal(parsedRunning.state?.stage, 'interpolating');
  assert.equal(parsedRunning.state?.progressPercent, 46.5);
  assert.equal(parsedRunning.state?.logs?.length, 1);

  const completedExitedOut = [
    'FLUXO_STATE_JSON:' +
      JSON.stringify({
        seq: 99,
        status: 'completed',
        stage: 'completed',
        progressPercent: 100,
        resultDriveFileId: '1DgdrSSg3gnFnrcX4kZs2tpdw4rOTXmmV',
        resultFileName: 'clip_120fps.mp4',
        resultSizeBytes: 1234567,
        logs: [{ seq: 99, level: 'success', message: 'Concluído!' }],
      }),
    'FLUXO_PROC_DEAD:',
  ].join('\n');

  const parsedDone = parseColabProcessCheckOutput(completedExitedOut);
  assert.equal(parsedDone.alive, false);
  assert.equal(parsedDone.state?.status, 'completed');
  assert.equal(parsedDone.state?.resultDriveFileId, '1DgdrSSg3gnFnrcX4kZs2tpdw4rOTXmmV');
  assert.equal(parsedDone.state?.resultFileName, 'clip_120fps.mp4');

  const deadBrokenOut = [
    'FLUXO_STATE_JSON:{corrupted_json',
    'FLUXO_PROC_DEAD:RuntimeError: CUDA out of memory',
  ].join('\n');
  const parsedDead = parseColabProcessCheckOutput(deadBrokenOut);
  assert.equal(parsedDead.alive, false);
  assert.equal(parsedDead.state, null);
  assert.equal(parsedDead.deadTail, 'RuntimeError: CUDA out of memory');
});


