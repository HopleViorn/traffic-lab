// ---------- 参数 ----------
export const MARGIN = 78;
export const M_PER_PX = 200 / 128;

export const LOCAL_SPEED = 40 / 3.6;
export const COLLECTOR_SPEED = 50 / 3.6;
export const ARTERIAL_SPEED = 60 / 3.6;
export const EXPRESS_SPEED = 100 / 3.6;
export const RAMP_SPEED = 40 / 3.6;
// 快速路限速可调到 120 km/h，模拟与编辑校验共用这个上限。
export const MAX_SPEED = 120 / 3.6;
export const SPEED_LIMIT = LOCAL_SPEED; // 兼容旧统计

// 各道路等级的默认限速（m/s）。保留快速路默认 100 km/h，用户可单独调到 120。
export const ROAD_DEFAULT_SPEEDS = Object.freeze({
  local: LOCAL_SPEED,
  collector: COLLECTOR_SPEED,
  arterial: ARTERIAL_SPEED,
  expressway: EXPRESS_SPEED,
  ramp: RAMP_SPEED
});

export const SIM_STEP_SECONDS = 0.1;
// 可选档位；240× / 480× 只改变“每秒仿真时间”，不改变每一步的 0.1 仿真秒物理步长。
export const PLAYBACK_SPEEDS = Object.freeze([1, 5, 30, 120, 240, 480]);
export const MAX_PLAYBACK_SPEED = PLAYBACK_SPEEDS[PLAYBACK_SPEEDS.length - 1];
// 每帧回放预算：单帧最多花这么多毫秒推进仿真，超出就少跑几步并把积压限制在
// PLAYBACK_MAX_BACKLOG_SECONDS 内，避免高倍率下一帧跑数百步卡死界面。
// 设备慢时实际倍率低于目标，由时钟如实上报，不由物理或界面时钟补偿。
export const PLAYBACK_BUDGET_MS = 8;
export const PLAYBACK_MAX_STEPS_PER_FRAME = 120;
export const PLAYBACK_MAX_BACKLOG_SECONDS = 0.5;
export const PLAYBACK_RATE_SMOOTH_SECONDS = 0.4;
export const GREEN = 35;    // 单方向绿灯时长（仿真秒）
export const ALL_RED = 3;
export const SIGNAL_CYCLE = 2 * (GREEN + ALL_RED);

// 通勤人数和路网相互独立；上限只供压力测试，不改变默认人数。
export const POPULATION = 400;
export const POPULATION_MIN = 1;
export const POPULATION_MAX = 20000;
export const POPULATION_PRESETS = Object.freeze([POPULATION, 2000, 5000, 10000, POPULATION_MAX]);
export const normalizePopulation = (value) => {
  const count = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(count) && count >= POPULATION_MIN && count <= POPULATION_MAX ? count : null;
};
export const METRO_CAPACITY = 24;
export const METRO_SPEED = 20;       // m/s
export const METRO_ACCEL = 1;        // m/s²，加速与制动共用
export const METRO_DWELL = 25;       // 秒
export const DAY_LENGTH = 24 * 60 * 60;
export const WALK_SPEED = 1.4;       // m/s
// 车身按真实乘用车定义（米）；世界绘制尺寸只是 M_PER_PX 的派生量。
// 总览视图不得为了“看得见”放大物理车身，否则车道、排队和跨河桥的尺度全部失真。
export const CAR_LENGTH_M = 4.5;      // 车长（米），s 以“前保险杠”为基准
export const CAR_WIDTH_M = 1.8;       // 车宽（米）
export const CAR_LENGTH = CAR_LENGTH_M;
export const CAR_BODY_PX = CAR_LENGTH_M / M_PER_PX;   // 4.5m ≈ 2.88px
export const CAR_BODY_W_PX = CAR_WIDTH_M / M_PER_PX;  // 1.8m ≈ 1.15px
export const ENTRY_CLEARANCE = 10;    // 出口 stop line 之后至少留这么长，前车车尾过线才进路口
export const MAX_CAR_LEG_TIME = 30 * 60;
export const LANE_CHANGE_SECONDS = 1.8;

// 道路横断面以米定义，像素只是绘制派生量。
// laneWidth 是单条行车道宽；width 是双向车行道总宽（2 × lanes × laneWidth）；
// laneOff 是最内侧车道中心相对道路中线的偏移（右侧通行，等于半个车道宽）；
// sidewalk 是单侧人行铺装宽，corridor 是含两侧人行道的全路幅宽（只画在地面道路）。
export const LANE_WIDTH_M = Object.freeze({
  expressway: 3.5, ramp: 3.5, arterial: 3.25, collector: 3.25, local: 3.0
});
export const SIDEWALK_WIDTH_M = 3.0;

const roadSpec = (lanes, laneWidthM, fill, casing) => {
  const laneWidth = laneWidthM / M_PER_PX;
  const width = 2 * lanes * laneWidth;
  const sidewalk = SIDEWALK_WIDTH_M / M_PER_PX;
  return {
    lanes, laneWidth, width, laneOff: laneWidth / 2,
    sidewalk, corridor: width + 2 * sidewalk, fill, casing
  };
};

export const ROAD_SPEC = {
  expressway: roadSpec(2, LANE_WIDTH_M.expressway, '#465a74', '#151d2a'),
  ramp:       roadSpec(1, LANE_WIDTH_M.ramp,       '#34475e', '#151d2a'),
  arterial:   roadSpec(2, LANE_WIDTH_M.arterial,   '#3a4c63', '#1b2433'),
  collector:  roadSpec(1, LANE_WIDTH_M.collector,  '#324155', '#1b2433'),
  local:      roadSpec(1, LANE_WIDTH_M.local,      '#2b3748', '#1b2433')
};

/**
 * 地面道路等级的唯一真源：人行道几何、步行图、编辑器校验都按这里判断。
 * 快速路与匝道是高架，不参与地面几何。
 */
export const isGroundRoadClass = (roadClass) =>
  roadClass === 'local' || roadClass === 'collector' || roadClass === 'arterial';
export const CROSSWALK_W = 3.0 / M_PER_PX;   // 斑马线宽度（3m，沿行车方向）
export const STOP_GAP = 1.5 / M_PER_PX;      // 斑马线到停止线的距离（1.5m）
export const CURB_PAD = 0.9 / M_PER_PX;      // 路口铺装比车行道多盖的路缘宽度（0.9m）
export const PLAZA_R = 24 / M_PER_PX;        // 快速路互通铺装半径（24m）
// 编辑期允许的最小曲线半径按车辆可操纵半径取 6m，换算成世界像素做几何校验。
export const MIN_CURVE_RADIUS_PX = 6 / M_PER_PX;

// IDM 跟驰参数
export const IDM_A = 2.2;
export const IDM_B = 3.2;
export const IDM_T = 1.0;
export const IDM_S0 = 1.6;
