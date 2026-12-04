/**
 * panLimit —— 地图平移软边界的纯计算（无地图 / Three 依赖，可单测）
 *
 * 规则：地图中心只允许落在「模型实际占地的经纬度矩形」内。
 *  - 到边界即逐轴停住（撞墙感），不沿连线回拽圆心 —— 消除斜向拖动时的"回弹"。
 *  - 放大后矩形从模型边缘温和内缩（insetRectByZoom）：斜视下视口变小，中心贴模型边缘
 *    会让模型整个跑出画面；内缩保证模型主体始终留在画面内。衰减系数经截图像素实测标定，
 *    比早期"×0.6 硬收紧"温和得多，不会让可拖范围小到卡死。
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

/** 放大时矩形相对基准的内缩衰减指数。0.25 = 温和收紧（早期 0.6 过狠，模型边缘还在就卡住）。 */
export const ZOOM_INSET_EXP = 0.25;
/** 取景态即保留的基准边长比例：边界内是"上次界内中心"整把回退的软墙，不需要过早收紧。
 *  s648 由 0.45 放宽到 0.72：0.45 时中心只能在 bbox 中央 41% 移动，放大后根本拖不到模型边缘
 *  （用户抱怨"往边缘方向拖不动"）；0.72 下各极限截图模型仍有约 60-70% 在画面内。 */
export const BASE_KEEP = 0.72;
/** 内缩后矩形的最小尺寸占原尺寸比例：防止放大到极限时边界缩成一点、完全不能拖。 */
export const MIN_RECT_FRACTION = 0.34;

/** 斜视下往上拖（纬度增大）模型较快顶出画面上方，上边界额外收紧比例（放大时生效）。
 *  s647 由 0.45 放宽到 0.1：0.45 时初始中心几乎贴北边界，放大后多个方向一拖就撞墙、
 *  移动量仅 20m 左右，观感像「拖拽失效」；0.1 仍保留北侧防护，实测模型完整可见。 */
export const NORTH_EXTRA_INSET = 0.1;

/**
 * 按缩放级别从矩形边缘向内收缩，得到"模型始终可见"的中心活动范围。
 *  - zoom <= fitZoom：原样返回（缩小/默认不影响手感）。
 *  - zoom > fitZoom：每边内缩 `半宽 × (1 - 2^(-exp×Δzoom))`，且保留至少 MIN_RECT_FRACTION 的边长。
 *    因斜视 pitch 下"向上拖"会把模型推到画面顶部外，maxLat（北/远侧）再额外收紧 NORTH_EXTRA_INSET。
 * 内缩基于矩形自身尺寸（经纬度），与缩放的物理尺度同步；衰减经截图像素实测标定。
 * @param base 基准矩形（模型 bbox 外扩后）
 * @param fitZoom 取景 zoom
 * @param zoom 当前 zoom
 */
export function insetRectByZoom(base: LngLatRect, fitZoom: number, zoom: number): LngLatRect {
  if (!Number.isFinite(fitZoom) || !Number.isFinite(zoom)) return base;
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
