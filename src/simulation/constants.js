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

export const TIME_SCALE = 2.2;
export const GREEN = 20;    // 单方向绿灯时长（仿真秒）
export const ALL_RED = 1.5;
export const STOP_SIGN_WAIT = 1.2;

// 人数是仿真实例配置：默认 400，可用 1–1000 的整数覆盖。
// 路网（居住/就业锚点）不决定人数，人数也不反向改写路网。
export const POPULATION = 400;
export const POPULATION_MIN = 1;
export const POPULATION_MAX = 1000;
export const normalizePopulation = (value) => {
  const count = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(count) && count >= POPULATION_MIN && count <= POPULATION_MAX ? count : null;
};
export const METRO_CAPACITY = 24;
export const METRO_SPEED = 30;
export const METRO_DWELL = 5;
export const DAY_LENGTH = 1020;
export const WALK_SPEED = 7;
// 车身尺寸的唯一真源是画面尺寸（像素），米制只由 M_PER_PX 换算出来。
// 以前画面固定画 9px、模型却只有 8m（≈5.1px），排队时间距 9.6m（≈6.1px）小于车身，
// 于是所有队列看上去都是后车压在前车上——这就是“汽车互相重叠”的根源。
export const CAR_BODY_PX = 9;         // 车身长度（像素，画面按此绘制）
export const CAR_BODY_W_PX = 5;       // 车身宽度（像素）
export const CAR_LENGTH = CAR_BODY_PX * M_PER_PX;   // 车身长度（米），s 以“前保险杠”为基准
export const ENTRY_CLEARANCE = 10;    // 出口 stop line 之后至少留这么长，前车车尾过线才进路口
export const MAX_CAR_LEG_TIME = 420;
export const LANE_CHANGE_SECONDS = 1.8;

// 道路横断面（像素）。laneOff = 车道中心相对道路中线的偏移，右侧通行。
export const ROAD_SPEC = {
  expressway: { width: 34, lanes: 2, laneOff: 4.8, fill: '#465a74', casing: '#151d2a' },
  ramp:       { width: 16, lanes: 1, laneOff: 4.0, fill: '#34475e', casing: '#151d2a' },
  arterial:   { width: 26, lanes: 2, laneOff: 4.1, fill: '#3a4c63', casing: '#1b2433' },
  collector:  { width: 22, lanes: 1, laneOff: 4.25, fill: '#324155', casing: '#1b2433' },
  local:      { width: 18, lanes: 1, laneOff: 4.4, fill: '#2b3748', casing: '#1b2433' }
};

/**
 * 地面道路等级的唯一真源：人行道几何、步行图、编辑器校验都按这里判断。
 * 快速路与匝道是高架，不参与地面几何。
 */
export const isGroundRoadClass = (roadClass) =>
  roadClass === 'local' || roadClass === 'collector' || roadClass === 'arterial';
export const CROSSWALK_W = 3.6;   // 斑马线宽度（像素）
export const STOP_GAP = 1.8;      // 斑马线到停止线的距离（像素）
export const CURB_PAD = 2;        // 路口铺装比路面多盖的宽度（吃掉路面描边）
export const PLAZA_R = 17;        // 快速路互通铺装半径

// IDM 跟驰参数
export const IDM_A = 2.2;
export const IDM_B = 3.2;
export const IDM_T = 1.0;
export const IDM_S0 = 1.6;
