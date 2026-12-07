import { describe, it, expect } from 'vitest';
import {
  buildRotatedPanBounds,
  buildSafeViewPanBounds,
  safeViewUMin,
  safeViewUMax,
  clampToSafeViewPanBounds,
  isPushingOutward,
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

describe('isPushingOutward - 区分朝外与沿墙切向', () => {
  it('朝外推挤判为 true；朝内/切向滑动判为 false', () => {
    // 右墙外法线 = (-0.82, 0.57)（世界坐标，指向屏幕轴 u 正方向）
    const ox = -0.82, oy = 0.57;
    expect(isPushingOutward(ox * 5, oy * 5, ox, oy)).toBe(true);   // 明确朝外
    expect(isPushingOutward(-ox * 5, -oy * 5, ox, oy)).toBe(false); // 明确朝内
    // 沿墙切向（与外法线正交）：与外法线点积≈0，旧判定 >-0.1 会误判朝外把中心钉死
    const tx = -oy, ty = ox;
    expect(isPushingOutward(tx * 100, ty * 100, ox, oy)).toBe(false);
    expect(isPushingOutward(-tx * 100, -ty * 100, ox, oy)).toBe(false);
  });
});

describe('buildSafeViewPanBounds - 贴墙仍能看到约一半校园', () => {
  const WORLD: import('../panLimit').WorldRect = { minX: -520, maxX: 461, minY: -554, maxY: 497 };

  it('安全四边形覆盖凸出区但仍小于 bbox 全投影，且左侧边界随 v 增大向右收（斜边）', () => {
    const old = buildRotatedPanBounds(WORLD, 145.5, 10);
    const safe = buildSafeViewPanBounds(WORLD, 145.5);
    // s669：左右凸出区（左侧操场/农田、右侧水面/道路）要能拖到画面内，
    // 跨度需覆盖 bbox 投影的 60% 以上，但仍小于完整投影（避免主体完全出画）。
    const uSpan = safeViewUMax(safe, safe.vMin) - safeViewUMin(safe, safe.vMin);
    expect(uSpan).toBeGreaterThan((old.uMax - old.uMin) * 0.6);
    expect(uSpan).toBeLessThan((old.uMax - old.uMin) * 0.95);
    // s665：上界放宽到 400 以支持顶部拖到中心，仍远小于 bbox 四角投影跨度
    expect(safe.vMax).toBeGreaterThanOrEqual(350);
    expect(safe.vMax - safe.vMin).toBeLessThan((old.vMax - old.vMin) * 0.75);
    expect(safeViewUMin(safe, -100)).toBeGreaterThan(safeViewUMin(safe, -500)); // 越往上左边界越靠右
    expect(safeViewUMax(safe, -100)).toBeLessThan(safeViewUMax(safe, -500));    // 越往上右边界越靠左
    expect(Math.hypot(safe.ux, safe.uy)).toBeCloseTo(1, 9);
    expect(Math.hypot(safe.vx, safe.vy)).toBeCloseTo(1, 9);
    expect(safe.ux * safe.vx + safe.uy * safe.vy).toBeCloseTo(0, 9);
  });

  it('初始取景中心在安全范围内；四向越界都钳到对应墙点', () => {
    const b = buildSafeViewPanBounds(WORLD, 145.5);
    expect(SAFE_VIEW_INIT_U).toBeGreaterThan(safeViewUMin(b, SAFE_VIEW_INIT_V));
    expect(SAFE_VIEW_INIT_U).toBeLessThan(safeViewUMax(b, SAFE_VIEW_INIT_V));
    expect(SAFE_VIEW_INIT_V).toBeGreaterThan(b.vMin);
    expect(SAFE_VIEW_INIT_V).toBeLessThan(b.vMax);
    const centerV = (b.vMin + b.vMax) / 2;
    const centerU = (safeViewUMin(b, centerV) + safeViewUMax(b, centerV)) / 2;
    const ox = b.cx + centerU * b.ux + centerV * b.vx;
    const oy = b.cy + centerU * b.uy + centerV * b.vy;
    const dirs = [[b.ux, b.uy], [-b.ux, -b.uy], [b.vx, b.vy], [-b.vx, -b.vy]];
    const limits = [safeViewUMax(b, centerV), safeViewUMin(b, centerV), b.vMax, b.vMin];
    dirs.forEach(([dx, dy], i) => {
      const p = clampToSafeViewPanBounds(ox + dx * 5000, oy + dy * 5000, b)!;
      const u = (p[0] - b.cx) * b.ux + (p[1] - b.cy) * b.uy;
      const v = (p[0] - b.cx) * b.vx + (p[1] - b.cy) * b.vy;
      expect(i < 2 ? u : v).toBeCloseTo(limits[i], 6);
      expect(i < 2 ? v : u).toBeCloseTo(i < 2 ? centerV : centerU, 6);
    });
  });

  it('v>0 时斜边锁定在 v=0 的边界值，顶部能拖到中心且左右区间不被挤没', () => {
    const b = buildSafeViewPanBounds(WORLD, 145.5);
    expect(b.vMax).toBeGreaterThanOrEqual(350);
    expect(safeViewUMin(b, 0)).toBeCloseTo(safeViewUMin(b, 400), 6);
    expect(safeViewUMax(b, 0)).toBeCloseTo(safeViewUMax(b, 400), 6);
    expect(safeViewUMax(b, 400) - safeViewUMin(b, 400)).toBeGreaterThan(200);
    // 初始 u 在顶部极限处仍可用
    expect(SAFE_VIEW_INIT_U).toBeGreaterThan(safeViewUMin(b, b.vMax));
    expect(SAFE_VIEW_INIT_U).toBeLessThan(safeViewUMax(b, b.vMax));
  });

  it('inset 只收紧四边，不改变屏幕轴基与中心', () => {
    const a = buildSafeViewPanBounds(WORLD, 145.5);
    const b = buildSafeViewPanBounds(WORLD, 145.5, 0.6);
    expect(b.vMin).toBeCloseTo(a.vMin + 0.6, 6);
    expect(b.vMax).toBeCloseTo(a.vMax - 0.6, 6);
    expect(safeViewUMin(b, a.vMin)).toBeCloseTo(safeViewUMin(a, a.vMin) + 0.6, 6);
    expect(safeViewUMax(b, a.vMin)).toBeCloseTo(safeViewUMax(a, a.vMin) - 0.6, 6);
    expect(b.cx).toBe(a.cx);
    expect(b.cy).toBe(a.cy);
  });

  it('小视口按初始取景中心等比收紧；大视口不放宽到未经标定的范围', () => {
    const full = buildSafeViewPanBounds(WORLD, 145.5);
    const half = buildSafeViewPanBounds(WORLD, 145.5, 0, 0.5);
    const edge = (b: ReturnType<typeof buildSafeViewPanBounds>, side: 'min' | 'max') => {
      const v = side === 'min' ? b.vMin : b.vMax;
      return side === 'min' ? safeViewUMin(b, v) : safeViewUMax(b, v);
    };
    expect(edge(half, 'min')).toBeCloseTo(SAFE_VIEW_INIT_U + (edge(full, 'min') - SAFE_VIEW_INIT_U) * 0.5, 5);
    expect(edge(half, 'max')).toBeCloseTo(SAFE_VIEW_INIT_U + (edge(full, 'max') - SAFE_VIEW_INIT_U) * 0.5, 5);
    expect(half.vMin).toBeCloseTo(SAFE_VIEW_INIT_V + (full.vMin - SAFE_VIEW_INIT_V) * 0.5, 6);
    expect(half.vMax).toBeCloseTo(SAFE_VIEW_INIT_V + (full.vMax - SAFE_VIEW_INIT_V) * 0.5, 6);
    expect(SAFE_VIEW_INIT_U).toBeGreaterThan(safeViewUMin(half, SAFE_VIEW_INIT_V));
    expect(SAFE_VIEW_INIT_U).toBeLessThan(safeViewUMax(half, SAFE_VIEW_INIT_V));
    expect(buildSafeViewPanBounds(WORLD, 145.5, 0, 3).vMax).toBeCloseTo(full.vMax, 6);
  });
});
