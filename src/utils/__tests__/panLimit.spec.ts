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
  NORTH_EXTRA_INSET,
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

describe('insetRectByZoom - 边界恒等于模型 bbox（不随缩放内缩）', () => {
  it('s649：取景态、缩小态、放大态都返回同一矩形', () => {
    const atFit = insetRectByZoom(RECT, 18.16, 18.16);
    expect(atFit).toEqual(RECT);
    expect(insetRectByZoom(RECT, 18.16, 16)).toEqual(RECT);
    expect(insetRectByZoom(RECT, 18.16, 20)).toEqual(RECT);
  });

  it('常量组合保证恒等：不内缩、无北侧额外收紧', () => {
    expect(BASE_KEEP).toBe(1);
    expect(MIN_RECT_FRACTION).toBe(1);
    expect(ZOOM_INSET_EXP).toBe(0);
    expect(NORTH_EXTRA_INSET).toBe(0);
    const r = insetRectByZoom(RECT, 18, 20);
    expect((r.maxLng - r.minLng) / (RECT.maxLng - RECT.minLng)).toBeCloseTo(BASE_KEEP, 6);
    expect(r.maxLat).toBeCloseTo(RECT.maxLat, 9);
  });

  it('放大到极限仍不锁死：边界不收缩、中心始终可到模型边缘', () => {
    const r = insetRectByZoom(RECT, 18, 40);
    expect(r).toEqual(RECT);
  });

  it('非法 zoom 时安全回退基准矩形', () => {
    expect(insetRectByZoom(RECT, NaN, 20)).toEqual(RECT);
    expect(insetRectByZoom(RECT, 18, Infinity)).toEqual(RECT);
  });
});
