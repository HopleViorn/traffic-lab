import { MAX_PLAYBACK_SPEED, SIM_STEP_SECONDS } from './constants.js';
import { createSessionRuntime } from './session-runtime.js';
import { createSnapshotView } from './view-snapshot.js';

function workerTransport(onFailure) {
  const worker = new Worker(new URL('./session-worker.js', import.meta.url), { type: 'module' });
  const requests = new Map();
  let sequence = 0;
  let stopped = null;

  function close(error = new Error('仿真实例已关闭。')) {
    if (stopped) return;
    stopped = error;
    worker.terminate();
    for (const request of requests.values()) request.reject(error);
    requests.clear();
  }

  function fail(event) {
    event.preventDefault();
    const error = new Error(event.message || '仿真线程无法运行。');
    close(error);
    onFailure(error);
  }

  worker.addEventListener('error', fail);
  worker.addEventListener('messageerror', fail);
  worker.addEventListener('message', ({ data: { id, result, error } }) => {
    const request = requests.get(id);
    if (!request) return;
    requests.delete(id);
    if (error !== undefined) request.reject(new Error(error));
    else request.resolve(result);
  });

  return {
    close,
    send(command) {
      if (stopped) return Promise.reject(stopped);
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        requests.set(id, { resolve, reject });
        try { worker.postMessage({ id, command }); }
        catch (err) { requests.delete(id); reject(err); }
      });
    }
  };
}

export async function createSimulationSession({ net, backend = 'worker', allPaths = false, onError = console.error, ...options }) {
  const { view, apply } = createSnapshotView(net);
  let transport;
  let dispatch;
  let startFailed = false;
  let started = false;
  let disposed = false;
  let paused, speed, status;
  let inFlight = false;
  let pending = 0;
  let elapsed = 0;
  let playbackVersion = 0;
  let selectionVersion = 0;
  let selectedId;

  function receive(result, version, selection, reset = false) {
    const day = started ? view.dayIndex : null;
    const previous = selectedId;
    if (result.frame) {
      apply(result.frame);
      if (selection === selectionVersion) selectedId = view.selectedId;
    }
    if (version === playbackVersion) ({ paused, speed, status } = result);
    if (started && previous !== selectedId) view.onSelectionChange?.();
    if (started && reset) view.onReset?.();
    else if (started && day !== view.dayIndex) view.onDayChange?.();
    return result.value;
  }

  async function request(type, args) {
    if (disposed) throw new Error('仿真实例已关闭。');
    const playback = playbackVersion;
    const selection = selectionVersion;
    const command = { type, args };
    pending++;
    try {
      const result = transport ? await transport.send(command) : dispatch(command);
      if (disposed) throw new Error('仿真实例已关闭。');
      return receive(result, playback, selection, type === 'reset' || type === 'population');
    } finally {
      pending--;
    }
  }

  const report = err => { if (!disposed) onError(err); };

  if (backend === 'worker' && typeof Worker !== 'undefined') {
    try {
      transport = workerTransport(error => {
        startFailed = true;
        if (started) report(error);
      });
    } catch {
      startFailed = true;
    }
  }
  if (transport) {
    try {
      await request('initialize', options);
    } catch (err) {
      transport.close();
      if (!startFailed) throw err;
      transport = null;
    }
  }
  if (!transport) {
    dispatch = createSessionRuntime();
    await request('initialize', options);
  }
  if (allPaths) {
    try { await request('allPaths', { enabled: true }); }
    catch (err) { transport?.close(); throw err; }
  }
  started = true;

  function playback(args) {
    if (args.speed !== undefined && Number.isFinite(args.speed) && args.speed > 0 && args.speed <= MAX_PLAYBACK_SPEED) speed = args.speed;
    if (args.paused !== undefined) paused = Boolean(args.paused);
    playbackVersion++;
    status = null;
    elapsed = 0;
    return request('playback', args);
  }

  function advance(delta) {
    if (disposed || (startFailed && transport) || paused || pending > Number(inFlight)) return;
    elapsed += Math.max(0, delta);
    if (inFlight || elapsed === 0) return;
    const wall = elapsed;
    elapsed = 0;
    inFlight = true;
    void request('advance', { elapsed: wall }).catch(report).finally(() => { inFlight = false; });
  }

  function resetClock() {
    elapsed = 0;
    status = null;
    playbackVersion++;
    return request('resetClock');
  }

  function selectPerson(person) {
    selectedId = person?.id ?? null;
    selectionVersion++;
    const result = request('select', { id: selectedId });
    view.onSelectionChange?.();
    return result.catch(report);
  }

  Object.assign(view, {
    backend: transport ? 'worker' : 'local', advance, resetClock, setPlayback: playback, selectPerson,
    reset() {
      elapsed = 0;
      playbackVersion++;
      selectionVersion++;
      return request('reset');
    },
    setPopulation(population) {
      elapsed = 0;
      playbackVersion++;
      selectionVersion++;
      return request('population', { population });
    },
    setAllPaths: enabled => request('allPaths', { enabled }),
    createSnapshot: () => request('save'),
    personDetail: id => request('person', { id }),
    connectors: () => request('connectors'),
    tick(seconds, step = SIM_STEP_SECONDS) {
      elapsed = 0;
      return request('tick', { seconds, step });
    },
    checkContinuity(seconds, step) {
      elapsed = 0;
      return request('continuity', { seconds, step });
    },
    status: () => ({ actualSpeed: null, targetSpeed: null, limited: false, stepsLastFrame: 0,
      backlogSeconds: 0, ...status, backend: view.backend }),
    dispose() {
      disposed = true;
      transport?.close();
    }
  });
  Object.defineProperties(view, {
    paused: { get: () => paused, set: value => { void playback({ paused: value }).catch(report); } },
    speed: { get: () => speed, set: value => { void playback({ speed: value }).catch(report); } },
    selectedPerson: { get: () => view.findPerson(selectedId) }
  });
  return view;
}
