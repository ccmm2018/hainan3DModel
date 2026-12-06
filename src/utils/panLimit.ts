/**
 * panLimit —— 地图平移软边界的纯计算（无地图 / Three 依赖，可单测）
 *
 * 规则：地图中心只允许落在「模型实际占地的经纬度矩形」内。
 *  - 到边界即逐轴停住（撞墙感），不沿连线回拽圆心 —— 消除斜向拖动时的"回弹"。
 *  - 边界恒等于模型 bbox（外扩 PAN_MARGIN_METERS），不随缩放变化：模型最边缘到达视角
 *    中心即为拖动极限，再拖主体已不在视野内、没有意义。insetRectByZoom 保留为可配置入口，
 *    当前常量（BASE_KEEP=1 / ZOOM_INSET_EXP=0 / NORTH_EXTRA_INSET=0）下恒等返回。
 *  - 取景/定位中心若落在矩形外（viewNudge 会推出模型外），扩展矩形包含它，避免加载即贴边回弹。
 */

export interface LngLatRect {
  minLng: number;
  maxLng: number;
  minLat: number;
  maxLat: number;
}

/** 判断经纬度是否已落在矩形内（含容差，单位：度） */
export function isLngLatInRect(lng: number, lat: number, rect: LngLatRect, eps = 1e-9): boolean {
  return lng >= rect.minLng - eps && lng <= rect.maxLng + eps
    && lat >= rect.minLat - eps && lat <= rect.maxLat + eps;
}

/**
 * 把经纬度逐轴钳制到矩形边界内：超出的分量截断到边界，未超出的分量原样保留。
 * 与"沿连线缩回圆心"不同，逐轴钳制在斜向拖动时表现为"撞墙停住"，手感自然、无回弹。
 * @returns 钳制后的 [lng, lat]；若点已在矩形内，原样返回（同一引用语义：值相等）
 */
export function clampLngLatToRect(lng: number, lat: number, rect: LngLatRect): [number, number] {
  const clng = Math.min(rect.maxLng, Math.max(rect.minLng, lng));
  const clat = Math.min(rect.maxLat, Math.max(rect.minLat, lat));
  return [clng, clat];
}

/**
 * 扩展矩形以包含指定点（用于把取景/定位中心纳入边界，避免加载即贴边）。
 * 返回新矩形，不修改入参。
 */
export function expandRectToInclude(rect: LngLatRect, lng: number, lat: number): LngLatRect {
  return {
    minLng: Math.min(rect.minLng, lng),
    maxLng: Math.max(rect.maxLng, lng),
    minLat: Math.min(rect.minLat, lat),
    maxLat: Math.max(rect.maxLat, lat),
  };
}

/**
 * 把矩形各边向外扩展指定米数（经纬度按所在纬度换算），得到带余量的模型边缘边界。
 * @param meters 外扩米数（如 10m）
 * @param latRef 换算经度用的参考纬度
 */
export function expandRectByMeters(rect: LngLatRect, meters: number, latRef: number): LngLatRect {
  const R = 6378137;
  const dLat = meters / R * (180 / Math.PI);
  const dLng = dLat / Math.max(Math.cos(latRef * Math.PI / 180), 0.01);
  return {
    minLng: rect.minLng - dLng,
    maxLng: rect.maxLng + dLng,
    minLat: rect.minLat - dLat,
    maxLat: rect.maxLat + dLat,
  };
}

/** 放大时矩形相对基准的内缩衰减指数。
 *  s649 起设为 0：用户明确要求「不论放大或缩小，模型最边缘到视角中心即为拖动极限」，
 *  即中心活动范围恒等于模型 bbox（外扩 PAN_MARGIN_METERS），不随缩放收紧。 */
export const ZOOM_INSET_EXP = 0;
/** 取景态即保留的基准边长比例。1.0 = 边界就是模型 bbox 本身。
 *  历史：0.45 中心只能在 bbox 中央 41% 移动（拖不到边缘）；0.72 各极限模型仍 60-70% 可见；
 *  s649 按用户要求改为 1.0——只有模型最边缘到达视角中心时才停住，再拖就没意义了。 */
export const BASE_KEEP = 1;
/** 内缩后矩形的最小尺寸占原尺寸比例。与 BASE_KEEP 一致（1.0），即永不内缩。 */
export const MIN_RECT_FRACTION = 1;

/** 北侧额外收紧比例。s649 起为 0：边界严格贴模型 bbox，不再因斜视预期而提前收紧。 */
export const NORTH_EXTRA_INSET = 0;

/** 世界平面（米，X 东 / Y 北）矩形 */
export interface WorldRect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** 按地图朝向旋转后的中心活动范围：u = 屏幕右，v = 屏幕上（正交单位向量） */
export interface RotatedPanBounds {
  cx: number; cy: number;
  ux: number; uy: number;
  vx: number; vy: number;
  uMin: number; uMax: number;
  vMin: number; vMax: number;
}

/**
 * s663：保证「贴墙仍能看到约一半模型」的安全中心范围（相对模型 bbox 中心，屏幕轴 u/v，米）。
 *
 * 旧边界直接取模型 bbox 四角投影，u/v 半宽约 700m；但 pitch=73 + zoom=18.66 时，
 * 视口在地面只覆盖两三百米——中心被允许跑到完全没有建筑的位置。
 * 浏览器逐点投影实测（1440×1017 可见区，zoom 18.16~18.66）得到四向可见率：
 * 旧墙点 uMin=0%、uMax=1.8%、vMin=0%、vMax=0%（仅 vMin 极端例外）。
 *
 * 下面矩形由屏幕投影扫描得出，四个角在最大缩放下仍有 ≥50% 建筑顶点在画面内：
 *  - u=-180：左边界，模型仍能露出约一半；u=280：右边界，同理。
 *  - v=-450 / v=-140：下/上边界；v 方向因斜视透视不对称，不能照搬 u 的对称范围。
 * 初始取景中心相对 bbox 约 (u=24, v=-164)，落在矩形内。
 */
export const SAFE_VIEW_U_MIN = -180;
export const SAFE_VIEW_U_MAX = 280;
export const SAFE_VIEW_V_MIN = -450;
export const SAFE_VIEW_V_MAX = -140;
/** 标定视口（1440×1017 可见区）与初始取景中心的屏幕轴偏移；小屏按此锚点等比收紧 */
export const SAFE_VIEW_REF_W = 1440;
export const SAFE_VIEW_REF_H = 1017;
export const SAFE_VIEW_INIT_U = 24;
export const SAFE_VIEW_INIT_V = -164;

/**
 * 建立「屏幕方向对齐」的拖动边界。
 *
 * 🔴 为什么不能直接用经纬度矩形：config.initialRotation=145.5°，模型在屏幕上被摆正，
 * 但模型 bbox 是轴对齐的经纬度矩形。用户沿屏幕上下左右拖时，地图中心沿的是旋转后的
 * 屏幕轴，撞到未旋转矩形的某条边时另一轴停在任意位置 —— 表现为「只有一个方向能把
 * 模型边缘摆到视角中心线」。改为把模型 bbox 四角投影到屏幕轴 (u,v)，中心钳制在投影
 * 矩形内，四个方向就完全对称：拖到极限 = 该侧模型边缘落在视角中心线上。
 *
 * @param rect 模型 bbox 的世界坐标矩形（米）
 * @param rotationDeg 高德地图 rotation（度，正值=地图逆时针旋转）
 * @param margin 各边外扩米数（PAN_MARGIN_METERS）
 */
export function buildRotatedPanBounds(rect: WorldRect, rotationDeg: number, margin = 0): RotatedPanBounds {
  const cx = (rect.minX + rect.maxX) / 2;
  const cy = (rect.minY + rect.maxY) / 2;
  // 高德 rotation=θ（度）时，屏幕右方向在地图平面是 (cosθ, sinθ)，屏幕上方向再逆时针 90°。
  // θ=0 退化为普通轴对齐矩形 u=(1,0)/v=(0,1)；θ=145.5 时 u≈(-0.825,0.566)（西北）。
  // 注意：拖拽时地图中心往「手拖方向的反向」走，别把实测的中心位移方向当成屏幕轴方向。
  const rad = rotationDeg * Math.PI / 180;
  const ux = Math.cos(rad);
  const uy = Math.sin(rad);
  const vx = -uy;
  const vy = ux;
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const x of [rect.minX, rect.maxX]) {
    for (const y of [rect.minY, rect.maxY]) {
      const dx = x - cx, dy = y - cy;
      const u = dx * ux + dy * uy;
      const v = dx * vx + dy * vy;
      uMin = Math.min(uMin, u); uMax = Math.max(uMax, u);
      vMin = Math.min(vMin, v); vMax = Math.max(vMax, v);
    }
  }
  return { cx, cy, ux, uy, vx, vy, uMin: uMin - margin, uMax: uMax + margin, vMin: vMin - margin, vMax: vMax + margin };
}

/**
 * 把世界坐标点逐轴钳制到旋转边界内。
 * @returns null 表示点在界内；否则返回钳制后的 [x,y]（逐轴截断，撞墙停住不回拽圆心）。
 */
/**
 * 建立「贴墙仍能看到一半模型」的屏幕轴活动矩形。
 * 与 buildRotatedPanBounds 的区别：不用 bbox 四角投影（会被大面积地形撑大），
 * 而用相机投影实测的安全可视范围，保证任意贴墙点都有一半左右模型留在画面内。
 * @param inset 各边内收米数（抬手后惯性收敛的迟滞用；正数=收紧）
 * @param viewportScale 相对标定视口的缩放（=min(W/1440,H/1017)，最大 1）：
 *                      小屏按初始取景中心为锚点等比收紧，保证"半模型可见"不被小视口破坏。
 */
export function buildSafeViewPanBounds(
  rect: WorldRect,
  rotationDeg: number,
  inset = 0,
  viewportScale = 1,
): RotatedPanBounds {
  const cx = (rect.minX + rect.maxX) / 2;
  const cy = (rect.minY + rect.maxY) / 2;
  const rad = rotationDeg * Math.PI / 180;
  const ux = Math.cos(rad);
  const uy = Math.sin(rad);
  const vx = -uy;
  const vy = ux;
  // 只收紧不放宽（scale>1 按 1 处理）：标定矩形之外未经投影实测，不擅自放大活动范围。
  const s = Math.min(1, Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1));
  const scaled = (limit: number, anchor: number): number => anchor + (limit - anchor) * s;
  return {
    cx, cy, ux, uy, vx, vy,
    uMin: scaled(SAFE_VIEW_U_MIN, SAFE_VIEW_INIT_U) + inset,
    uMax: scaled(SAFE_VIEW_U_MAX, SAFE_VIEW_INIT_U) - inset,
    vMin: scaled(SAFE_VIEW_V_MIN, SAFE_VIEW_INIT_V) + inset,
    vMax: scaled(SAFE_VIEW_V_MAX, SAFE_VIEW_INIT_V) - inset,
  };
}

export function clampToRotatedPanBounds(x: number, y: number, b: RotatedPanBounds): [number, number] | null {
  const dx = x - b.cx, dy = y - b.cy;
  const u = dx * b.ux + dy * b.uy;
  const v = dx * b.vx + dy * b.vy;
  const cu = Math.min(b.uMax, Math.max(b.uMin, u));
  const cv = Math.min(b.vMax, Math.max(b.vMin, v));
  // 0.1m 容差：高德 getCenter/setCenter 有约 1e-7°（≈0.03m）的经纬度量化，
  // 太小会让贴边后的中心被反复判定越界 → 每帧 setCenter、拖动发抖。0.1m 在画面上 < 3px。
  if (Math.abs(cu - u) < 0.1 && Math.abs(cv - v) < 0.1) return null;
  // u/v 是正交单位基，反投影 = cx + cu*u + cv*v
  return [b.cx + cu * b.ux + cv * b.vx, b.cy + cu * b.uy + cv * b.vy];
}

/**
 * 按缩放级别返回中心活动范围。s649 起边界=模型 bbox 本身（不随缩放内缩）：
 * 常量组合 BASE_KEEP=1 / ZOOM_INSET_EXP=0 / NORTH_EXTRA_INSET=0 下恒等返回 base。
 * 保留内缩公式与参数作为可配置入口，便于日后按实测调整，不改变调用方结构。
 * @param base 基准矩形（模型 bbox 外扩后）
 * @param fitZoom 取景 zoom
 * @param zoom 当前 zoom
 */
export function insetRectByZoom(base: LngLatRect, fitZoom: number, zoom: number): LngLatRect {
  if (!Number.isFinite(fitZoom) || !Number.isFinite(zoom)) return base;
  // s649 配置下边界恒等于模型 bbox：直接返回基准，省去每帧无谓计算并避免浮点误差。
  if (BASE_KEEP === 1 && ZOOM_INSET_EXP === 0 && NORTH_EXTRA_INSET === 0) return base;
  const dZoom = Math.max(0, zoom - fitZoom); // 缩小不再放宽，保持 BASE_KEEP 基准
  const keep = Math.max(MIN_RECT_FRACTION, BASE_KEEP * Math.pow(2, -ZOOM_INSET_EXP * dZoom));
  const cx = (base.minLng + base.maxLng) / 2;
  const cy = (base.minLat + base.maxLat) / 2;
  const halfLng = (base.maxLng - base.minLng) / 2 * keep;
  const halfLat = (base.maxLat - base.minLat) / 2 * keep;
  return {
    minLng: cx - halfLng, maxLng: cx + halfLng,
    minLat: cy - halfLat,
    // 上（远）侧额外内缩：斜视下往该方向拖模型最易顶出画面
    maxLat: cy + halfLat * (1 - NORTH_EXTRA_INSET),
  };
}
