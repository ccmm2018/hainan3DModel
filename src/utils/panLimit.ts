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
