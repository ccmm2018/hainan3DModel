import { describe, it, expect } from 'vitest';
import {
  buildRotatedPanBounds,
  buildSafeViewPanBounds,
  SAFE_VIEW_INIT_U,
  SAFE_VIEW_INIT_V,
  clampLngLatToRect,
  clampToRotatedPanBounds,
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

describe('buildRotatedPanBounds / clampToRotatedPanBounds - 屏幕方向对齐的拖动边界', () => {
  const WORLD: import('../panLimit').WorldRect = { minX: -520, maxX: 461, minY: -554, maxY: 497 };

  it('rotation=0 时退化为轴对齐矩形（u=东、v=北）', () => {
    const b = buildRotatedPanBounds(WORLD, 0);
    expect(b.ux).toBeCloseTo(1, 9);
    expect(b.uy).toBeCloseTo(0, 9);
    expect(b.vx).toBeCloseTo(0, 9);
    expect(b.vy).toBeCloseTo(1, 9);
    // 投影是相对 bbox 中心的偏移量
    expect(b.uMin).toBeCloseTo(WORLD.minX - b.cx, 6);
    expect(b.uMax).toBeCloseTo(WORLD.maxX - b.cx, 6);
    expect(b.vMin).toBeCloseTo(WORLD.minY - b.cy, 6);
    expect(b.vMax).toBeCloseTo(WORLD.maxY - b.cy, 6);
  });

  it('margin 四边外扩，不改变中心', () => {
    const a = buildRotatedPanBounds(WORLD, 145.5);
    const b = buildRotatedPanBounds(WORLD, 145.5, 10);
    expect(b.uMin).toBeCloseTo(a.uMin - 10, 6);
    expect(b.uMax).toBeCloseTo(a.uMax + 10, 6);
    expect(b.vMin).toBeCloseTo(a.vMin - 10, 6);
    expect(b.vMax).toBeCloseTo(a.vMax + 10, 6);
    expect(b.cx).toBe(a.cx);
    expect(b.cy).toBe(a.cy);
  });

  it('四个屏幕方向对称：从中心越界后钳到对应边，另一轴保持中线', () => {
    const b = buildRotatedPanBounds(WORLD, 145.5, 10);
    const cx = b.cx, cy = b.cy;
    const dirs = [[b.ux, b.uy], [-b.ux, -b.uy], [b.vx, b.vy], [-b.vx, -b.vy]];
    const limits = [b.uMax, b.uMin, b.vMax, b.vMin];
    dirs.forEach(([dx, dy], i) => {
      const p = clampToRotatedPanBounds(cx + dx * 5000, cy + dy * 5000, b);
      expect(p).not.toBeNull();
      const [x, y] = p!;
      const u = (x - b.cx) * b.ux + (y - b.cy) * b.uy;
      const v = (x - b.cx) * b.vx + (y - b.cy) * b.vy;
      expect(i < 2 ? u : v).toBeCloseTo(limits[i], 6); // 撞到该侧边界
      expect(i < 2 ? v : u).toBeCloseTo(0, 6);         // 另一轴未被回拽
    });
  });

  it('界内点原样放过；钳制结果幂等（不会逐把外移）', () => {
    const b = buildRotatedPanBounds(WORLD, 145.5, 10);
    expect(clampToRotatedPanBounds(b.cx, b.cy, b)).toBeNull();
    const first = clampToRotatedPanBounds(b.cx + b.ux * 9000, b.cy + b.uy * 9000, b)!;
    expect(clampToRotatedPanBounds(first[0], first[1], b)).toBeNull();
    // 在已贴边的点上继续朝同一方向推：仍算出边界点（幂等但不放行）
    const pushed = clampToRotatedPanBounds(first[0] + b.ux * 100, first[1] + b.uy * 100, b)!;
    expect(Math.hypot(pushed[0] - first[0], pushed[1] - first[1])).toBeLessThan(1e-6);
  });

  it('u/v 是正交单位基，反投影不产生缩放漂移', () => {
    const b = buildRotatedPanBounds(WORLD, 145.5, 10);
    expect(Math.hypot(b.ux, b.uy)).toBeCloseTo(1, 9);
    expect(Math.hypot(b.vx, b.vy)).toBeCloseTo(1, 9);
    expect(b.ux * b.vx + b.uy * b.vy).toBeCloseTo(0, 9);
  });
});

describe('buildSafeViewPanBounds - 贴墙仍能看到约一半模型', () => {
  const WORLD: import('../panLimit').WorldRect = { minX: -520, maxX: 461, minY: -554, maxY: 497 };

  it('活动矩形远小于 bbox 四角投影，且 v 方向按斜视透视上下不对称', () => {
    const old = buildRotatedPanBounds(WORLD, 145.5, 10);
    const safe = buildSafeViewPanBounds(WORLD, 145.5);
    expect(safe.uMax - safe.uMin).toBeLessThan((old.uMax - old.uMin) / 2);
    expect(safe.vMax - safe.vMin).toBeLessThan((old.vMax - old.vMin) / 2);
    // 斜视下屏幕上（v 大）透视更敏感，安全范围明显偏向屏幕下方
    expect(safe.vMin).toBeLessThan(-safe.vMax);
    expect(Math.hypot(safe.ux, safe.uy)).toBeCloseTo(1, 9);
    expect(Math.hypot(safe.vx, safe.vy)).toBeCloseTo(1, 9);
    expect(safe.ux * safe.vx + safe.uy * safe.vy).toBeCloseTo(0, 9);
  });

  it('初始取景中心在安全矩形内；四向越界都钳到安全墙点', () => {
    const b = buildSafeViewPanBounds(WORLD, 145.5);
    const initU = 24, initV = -164; // 浏览器实测：初始取景中心相对 bbox 中心的屏幕轴偏移
    expect(initU).toBeGreaterThan(b.uMin);
    expect(initU).toBeLessThan(b.uMax);
    expect(initV).toBeGreaterThan(b.vMin);
    expect(initV).toBeLessThan(b.vMax);
    // 安全矩形中心不在 bbox 中心（v 方向偏向屏幕下方），另一轴应停在矩形自己的中线
    const centerU = (b.uMin + b.uMax) / 2;
    const centerV = (b.vMin + b.vMax) / 2;
    const ox = b.cx + centerU * b.ux + centerV * b.vx;
    const oy = b.cy + centerU * b.uy + centerV * b.vy;
    const dirs = [[b.ux, b.uy], [-b.ux, -b.uy], [b.vx, b.vy], [-b.vx, -b.vy]];
    const limits = [b.uMax, b.uMin, b.vMax, b.vMin];
    dirs.forEach(([dx, dy], i) => {
      const p = clampToRotatedPanBounds(ox + dx * 5000, oy + dy * 5000, b)!;
      const u = (p[0] - b.cx) * b.ux + (p[1] - b.cy) * b.uy;
      const v = (p[0] - b.cx) * b.vx + (p[1] - b.cy) * b.vy;
      expect(i < 2 ? u : v).toBeCloseTo(limits[i], 6);
      expect(i < 2 ? v : u).toBeCloseTo(i < 2 ? centerV : centerU, 6);
    });
  });

  it('inset 只收紧边界，不改变屏幕轴基与中心', () => {
    const a = buildSafeViewPanBounds(WORLD, 145.5);
    const b = buildSafeViewPanBounds(WORLD, 145.5, 0.6);
    expect(b.uMin).toBeCloseTo(a.uMin + 0.6, 6);
    expect(b.uMax).toBeCloseTo(a.uMax - 0.6, 6);
    expect(b.vMin).toBeCloseTo(a.vMin + 0.6, 6);
    expect(b.vMax).toBeCloseTo(a.vMax - 0.6, 6);
    expect(b.cx).toBe(a.cx);
    expect(b.cy).toBe(a.cy);
  });

  it('小视口按初始取景中心等比收紧；大视口不放宽到未经标定的范围', () => {
    const full = buildSafeViewPanBounds(WORLD, 145.5);
    const half = buildSafeViewPanBounds(WORLD, 145.5, 0, 0.5);
    expect(half.uMin).toBeCloseTo(SAFE_VIEW_INIT_U + (full.uMin - SAFE_VIEW_INIT_U) * 0.5, 6);
    expect(half.uMax).toBeCloseTo(SAFE_VIEW_INIT_U + (full.uMax - SAFE_VIEW_INIT_U) * 0.5, 6);
    expect(half.vMin).toBeCloseTo(SAFE_VIEW_INIT_V + (full.vMin - SAFE_VIEW_INIT_V) * 0.5, 6);
    expect(half.vMax).toBeCloseTo(SAFE_VIEW_INIT_V + (full.vMax - SAFE_VIEW_INIT_V) * 0.5, 6);
    // 初始取景中心在任何缩放下都仍在边界内
    expect(SAFE_VIEW_INIT_U).toBeGreaterThan(half.uMin);
    expect(SAFE_VIEW_INIT_U).toBeLessThan(half.uMax);
    expect(SAFE_VIEW_INIT_V).toBeGreaterThan(half.vMin);
    expect(SAFE_VIEW_INIT_V).toBeLessThan(half.vMax);
    expect(buildSafeViewPanBounds(WORLD, 145.5, 0, 3).uMax).toBeCloseTo(full.uMax, 6);
  });
});
