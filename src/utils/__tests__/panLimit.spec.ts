import { describe, it, expect } from 'vitest';
import {
  clampLngLatToRect,
  expandRectToInclude,
  expandRectByMeters,
  insetRectByZoom,
  isLngLatInRect,
  ZOOM_INSET_EXP,
  BASE_KEEP,
  MIN_RECT_FRACTION,
  type LngLatRect,
} from '../panLimit';

/**
 * 平移边界回归测试：地图中心固定限制在模型占地矩形内，与缩放无关。
 * 核心契约：逐轴钳制（撞墙停住、不回拽）、缩放不变、外扩/包含点正确。
 */
const RECT: LngLatRect = { minLng: 110.280, maxLng: 110.289, minLat: 19.750, maxLat: 19.756 };

describe('clampLngLatToRect - 逐轴钳制到模型边缘', () => {
  it('矩形内的点原样返回', () => {
    expect(clampLngLatToRect(110.285, 19.753, RECT)).toEqual([110.285, 19.753]);
  });

  it('仅经度超界：只钳经度，纬度不动', () => {
    const [lng, lat] = clampLngLatToRect(110.300, 19.753, RECT);
    expect(lng).toBe(RECT.maxLng);
    expect(lat).toBe(19.753); // 未被回拽
  });

  it('仅纬度超界：只钳纬度，经度不动', () => {
    const [lng, lat] = clampLngLatToRect(110.285, 19.800, RECT);
    expect(lng).toBe(110.285);
    expect(lat).toBe(RECT.maxLat);
  });

  it('斜向超界（两轴都超）：逐轴停到角点，不发生回弹式回拽', () => {
    const [lng, lat] = clampLngLatToRect(110.400, 19.900, RECT);
    expect(lng).toBe(RECT.maxLng);
    expect(lat).toBe(RECT.maxLat);
  });

  it('负方向超界同样钳到最小边', () => {
    expect(clampLngLatToRect(110.100, 19.100, RECT)).toEqual([RECT.minLng, RECT.minLat]);
  });

  it('边界与缩放无关：同一个矩形在不同 zoom 下钳制结果一致（无 zoom 参数）', () => {
    // 函数签名本身不含 zoom，天然与缩放无关；这里验证重复调用幂等
    const once = clampLngLatToRect(110.400, 19.753, RECT);
    const twice = clampLngLatToRect(once[0], once[1], RECT);
    expect(twice).toEqual(once);
  });
});

describe('isLngLatInRect - 点是否在矩形内', () => {
  it('内外判定正确', () => {
    expect(isLngLatInRect(110.285, 19.753, RECT)).toBe(true);
    expect(isLngLatInRect(110.300, 19.753, RECT)).toBe(false);
    expect(isLngLatInRect(110.285, 19.900, RECT)).toBe(false);
  });
});

describe('expandRectToInclude - 扩展矩形包含取景中心', () => {
  it('点在矩形内时不改变', () => {
    expect(expandRectToInclude(RECT, 110.285, 19.753)).toEqual(RECT);
  });

  it('点在矩形外时四边按需扩展', () => {
    const r = expandRectToInclude(RECT, 110.320, 19.760);
    expect(r.minLng).toBe(RECT.minLng);
    expect(r.maxLng).toBe(110.320);
    expect(r.maxLat).toBe(19.760);
  });

  it('不修改入参矩形', () => {
    const copy = { ...RECT };
    expandRectToInclude(RECT, 110.320, 19.760);
    expect(RECT).toEqual(copy);
  });
});

describe('expandRectByMeters - 按米外扩边界', () => {
  it('四边各外扩，经度按纬度换算放大', () => {
    const r = expandRectByMeters(RECT, 10, 19.75);
    expect(r.minLng).toBeLessThan(RECT.minLng);
    expect(r.maxLng).toBeGreaterThan(RECT.maxLng);
    expect(r.minLat).toBeLessThan(RECT.minLat);
    expect(r.maxLat).toBeGreaterThan(RECT.maxLat);
    // 低纬度经度每度对应米数略小 → 同为 10m，经度扩幅（度）应大于纬度扩幅
    expect(r.maxLng - RECT.maxLng).toBeGreaterThan(r.maxLat - RECT.maxLat);
  });
});

describe('insetRectByZoom - 放大时矩形温和内缩（保证模型不出画面）', () => {
  it('取景态与缩小态都保留 BASE_KEEP 基准内缩（斜视下贴边拖会把模型推空）', () => {
    const atFit = insetRectByZoom(RECT, 18.16, 18.16);
    expect(atFit.maxLng - atFit.minLng).toBeCloseTo((RECT.maxLng - RECT.minLng) * BASE_KEEP, 6);
    expect(insetRectByZoom(RECT, 18.16, 16)).toEqual(atFit); // 缩小不再放宽
  });

  it('放大后矩形各边内缩；经度/南边保持中心对称，北边（远侧）额外收紧', () => {
    const r = insetRectByZoom(RECT, 18, 20);
    expect((r.minLng + r.maxLng) / 2).toBeCloseTo((RECT.minLng + RECT.maxLng) / 2, 9);
    expect(r.minLng).toBeGreaterThan(RECT.minLng);
    expect(r.maxLng).toBeLessThan(RECT.maxLng);
    expect(r.minLat).toBeGreaterThan(RECT.minLat);
    expect(r.maxLat).toBeLessThan(RECT.maxLat);
    // 斜视下往上（远侧）拖最易顶出画面，北边内缩比南边更多 → 中心略偏南
    const southInset = r.minLat - RECT.minLat;
    const northInset = RECT.maxLat - r.maxLat;
    expect(northInset).toBeGreaterThan(southInset);
  });

  it('放大越多内缩越多（单调）', () => {
    const r1 = insetRectByZoom(RECT, 18, 19);
    const r2 = insetRectByZoom(RECT, 18, 20);
    expect(r2.maxLng - r2.minLng).toBeLessThan(r1.maxLng - r1.minLng);
  });

  it('内缩幅度温和：放大约2级后按 BASE_KEEP 衰减、不低于最小比例', () => {
    const r = insetRectByZoom(RECT, 18.16, 20);
    const keep = (r.maxLng - r.minLng) / (RECT.maxLng - RECT.minLng);
    const expected = Math.max(MIN_RECT_FRACTION, BASE_KEEP * Math.pow(2, -ZOOM_INSET_EXP * (20 - 18.16)));
    expect(keep).toBeCloseTo(expected, 6);
    expect(keep).toBeGreaterThanOrEqual(MIN_RECT_FRACTION);
    expect(keep).toBeLessThan(BASE_KEEP);
  });

  it('放大到极限时不小于最小比例，避免完全锁死', () => {
    const r = insetRectByZoom(RECT, 18, 40);
    const keep = (r.maxLng - r.minLng) / (RECT.maxLng - RECT.minLng);
    expect(keep).toBeCloseTo(MIN_RECT_FRACTION, 6);
  });

  it('非法 zoom 时安全回退基准矩形', () => {
    expect(insetRectByZoom(RECT, NaN, 20)).toEqual(RECT);
    expect(insetRectByZoom(RECT, 18, Infinity)).toEqual(RECT);
  });
});
