import {
  SIM_STEP_SECONDS,
  PLAYBACK_BUDGET_MS,
  PLAYBACK_MAX_STEPS_PER_FRAME,
  PLAYBACK_MAX_BACKLOG_SECONDS,
  PLAYBACK_RATE_SMOOTH_SECONDS
} from './constants.js';

const defaultNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// 回放时钟只决定“这一帧跑几个固定步”，不改变每一步的物理 dt。
// - 每帧最多花 budgetMs 推进仿真，到点就停；
// - 单帧最多 maxStepsPerFrame 步，兜底防止时间戳异常时爆量；
// - 没跑完的仿真时间最多留 maxBacklogSeconds，下一帧有界追赶，不会攒成雪崩；
// - 实际倍率按最近一段墙钟窗口的“仿真秒 / 墙钟秒”统计，设备慢就低于目标。
export function createPlaybackClock({
  budgetMs = PLAYBACK_BUDGET_MS,
  maxStepsPerFrame = PLAYBACK_MAX_STEPS_PER_FRAME,
  maxBacklogSeconds = PLAYBACK_MAX_BACKLOG_SECONDS,
  rateWindowSeconds = PLAYBACK_RATE_SMOOTH_SECONDS,
  now = defaultNow
} = {}) {
  let remaining = 0;
  let lastSpeed = null;
  let windowWall = 0;
  let windowSim = 0;
  let measured = null;
  let stepsLastFrame = 0;
  let limitedLastFrame = false;

  return {
    reset() {
      remaining = 0;
      lastSpeed = null;
      windowWall = 0;
      windowSim = 0;
      measured = null;
      stepsLastFrame = 0;
      limitedLastFrame = false;
    },
    // wallElapsed 是真实帧间隔（可大于用于推进的 elapsed 上限），只用于实测倍率；
    // 不传时按 elapsed 计，保持旧调用与单测语义。
    advance(elapsed, speed, step, wallElapsed = elapsed) {
      if (!(elapsed > 0) || !(speed > 0)) {
        stepsLastFrame = 0;
        limitedLastFrame = false;
        return 0;
      }
      if (lastSpeed !== null && speed !== lastSpeed) {
        // 换挡后旧窗口不再代表新倍率，重新测量；降速同时丢掉追赶量，避免突然快进。
        windowWall = 0;
        windowSim = 0;
        measured = null;
        if (speed < lastSpeed) remaining = 0;
      }
      lastSpeed = speed;

      // 本帧需求可以很大（480× × 0.1s = 48 仿真秒），但只执行预算内的步数；
      // 未执行的部分被 maxBacklogSeconds 截断，绝不把整帧需求原样带到下一帧。
      let available = remaining + elapsed * speed;
      const wanted = Math.floor((available + 1e-9) / SIM_STEP_SECONDS);
      const count = Math.min(wanted, maxStepsPerFrame);
      const started = now();
      let done = 0;
      for (let i = 0; i < count; i++) {
        step(SIM_STEP_SECONDS);
        done++;
        // 至少执行一步，保证极慢设备仍在前进；之后到预算就停。
        if (done < count && now() - started >= budgetMs) break;
      }
      available -= done * SIM_STEP_SECONDS;
      remaining = Math.min(Math.max(0, available), maxBacklogSeconds);

      stepsLastFrame = done;
      limitedLastFrame = done < wanted;

      windowWall += Math.max(0, Number.isFinite(wallElapsed) ? wallElapsed : elapsed);
      windowSim += done * SIM_STEP_SECONDS;
      if (windowWall >= rateWindowSeconds) {
        measured = windowSim / windowWall;
        windowWall = 0;
        windowSim = 0;
      }
      return done;
    },
    status() {
      return {
        targetSpeed: lastSpeed,
        actualSpeed: measured,
        limited: limitedLastFrame,
        stepsLastFrame,
        backlogSeconds: remaining
      };
    }
  };
}

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const lerp = (a, b, t) => a + (b - a) * t;

export function turnAngle(from, to) {
  // from 是驶入路口的路段，取它到达路口时的切向；直线路段的 endUx/endUy 就是 ux/uy。
  const fx = from.endUx ?? from.ux;
  const fy = from.endUy ?? from.uy;
  return Math.atan2(fx * to.uy - fy * to.ux, fx * to.ux + fy * to.uy);
}

export function turnDirection(from, to) {
  const angle = turnAngle(from, to);
  if (Math.abs(angle) > 2.62) return 'uturn';
  if (Math.abs(angle) < 0.35) return 'straight';
  return angle > 0 ? 'right' : 'left';
}

function laneMovement(from, to, node) {
  if (node.express && to.roadClass === 'ramp') return 'right';
  // 两臂节点只有一个合法去向，弯道也是道路延续而非分流。
  if (!node.signalized && node.degree === 2) return 'straight';
  return turnDirection(from, to);
}

export function requiredTurnLane(from, to, node) {
  if (!to || from.lanes === 1) return null;
  const turn = laneMovement(from, to, node);
  if (turn === 'left') return 0;
  if (turn === 'right') return from.lanes - 1;
  return null;
}

export function exitLaneFor(from, to, lane, node) {
  if (from.roadClass === 'ramp' && node.express) return to.lanes - 1;
  const turn = laneMovement(from, to, node);
  if (turn === 'left') return 0;
  if (turn === 'right') return to.lanes - 1;
  return Math.min(lane, to.lanes - 1);
}

// 可复现随机源，保留内部状态以便从存档继续。
export function mulberry32(seed) {
  let a = seed >>> 0;
  function random() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  random.getState = () => a;
  random.setState = state => { a = state >>> 0; };
  return random;
}
