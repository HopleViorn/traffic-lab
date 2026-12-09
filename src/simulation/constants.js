// ---------- 参数 ----------
export const COLS = 5;
export const ROWS = 6;
export const GRID_COUNT = COLS * ROWS;
export const SPACING = 128;
export const MARGIN = 78;
export const EDGE_LENGTH = 200;
export const M_PER_PX = EDGE_LENGTH / SPACING;

export const LOCAL_SPEED = 40 / 3.6;
export const ARTERIAL_SPEED = 60 / 3.6;
export const EXPRESS_SPEED = 100 / 3.6;
export const RAMP_SPEED = 40 / 3.6;
export const MAX_SPEED = EXPRESS_SPEED;
export const SPEED_LIMIT = LOCAL_SPEED; // 兼容旧统计

export const TIME_SCALE = 2.2;
export const GREEN = 20;    // 单方向绿灯时长（仿真秒）
export const ALL_RED = 1.5;
export const STOP_SIGN_WAIT = 1.2;

export const POPULATION = 100;
export const METRO_CAPACITY = 10;
export const METRO_SPEED = 30;
export const METRO_DWELL = 5;
export const NUM_TRAINS = 4;
export const STATION_COLS = [0, 2, 4];
export const LINE_ROW = 3;
export const DAY_LENGTH = 600;
export const WALK_SPEED = 7;
// 车身尺寸的唯一真源是画面尺寸（像素），米制只由 M_PER_PX 换算出来。
// 以前画面固定画 9px、模型却只有 8m（≈5.1px），排队时间距 9.6m（≈6.1px）小于车身，
// 于是所有队列看上去都是后车压在前车上——这就是“汽车互相重叠”的根源。
export const CAR_BODY_PX = 9;         // 车身长度（像素，画面按此绘制）
export const CAR_BODY_W_PX = 5;       // 车身宽度（像素）
export const CAR_LENGTH = CAR_BODY_PX * M_PER_PX;   // 车身长度（米），s 以“前保险杠”为基准
export const ENTRY_CLEARANCE = 10;    // 出口 stop line 之后至少留这么长，前车车尾过线才进路口
export const MAX_CAR_LEG_TIME = 220;
export const LANE_CHANGE_SECONDS = 1.8;

// 道路横断面（像素）。laneOff = 车道中心相对道路中线的偏移，右侧通行。
export const ROAD_SPEC = {
  expressway: { width: 34, lanes: 2, laneOff: 4.8, fill: '#465a74', casing: '#151d2a' },
  ramp:       { width: 16, lanes: 1, laneOff: 4.0, fill: '#34475e', casing: '#151d2a' },
  arterial:   { width: 26, lanes: 2, laneOff: 4.1, fill: '#3a4c63', casing: '#1b2433' },
  local:      { width: 18, lanes: 1, laneOff: 4.4, fill: '#2b3748', casing: '#1b2433' }
};
export const CROSSWALK_W = 3.6;   // 斑马线宽度（像素）
export const STOP_GAP = 1.8;      // 斑马线到停止线的距离（像素）
export const CURB_PAD = 2;        // 路口铺装比路面多盖的宽度（吃掉路面描边）
export const PLAZA_R = 17;        // 快速路互通铺装半径

// IDM 跟驰参数
export const IDM_A = 2.2;
export const IDM_B = 3.2;
export const IDM_T = 1.0;
export const IDM_S0 = 1.6;

// 东西向高架快速路：3 个互通，跨过中间竖向道路
export const EXPRESS_NODES = [
  { x: 78, y: 398 }, { x: 334, y: 398 }, { x: 590, y: 398 }
];
export const EXPRESS_RAMPS = [
  [0, 0, 2], [1, 2, 2], [2, 4, 2]
];
