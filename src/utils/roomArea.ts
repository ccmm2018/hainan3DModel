/** 面积来源：用于区分「程序算的 / 图纸带来的 / 人工改的」，3D 测面结果只核验、不写档案。 */
export type AreaSource =
  | 'dxf' // DXF 图纸文本面积
  | 'geometry' // 2D 边界多边形程序计算
  | 'manual' // 人工录入 / 手工修正
  | 'split' // 拆分守恒分配
  | 'merge' // 合并逐房求和
  | 'import'; // 外部接口 / 历史数据导入

export const AREA_SOURCE_LABEL: Record<AreaSource, string> = {
  dxf: 'DXF图纸',
  geometry: '图形计算',
  manual: '人工填写',
  split: '拆分分配',
  merge: '合并汇总',
  import: '数据导入',
};

export function formatAreaSource(source?: AreaSource): string {
  return source ? AREA_SOURCE_LABEL[source] ?? source : '未标注';
}

/** 面积守恒容差：允许逐间 toFixed(2) 带来的几分钱舍入。 */
export const AREA_EPSILON = 0.05;

export interface AreaPair {
  useArea: number;
  buildArea: number;
}

/**
 * 拆分 / 合并的面积守恒校验。
 * - 使用面积、建筑面积各自合计必须等于原房对应面积（超额、不足都拦）；
 * - 每间子房仍需满足「使用 ≤ 建筑」。
 * 返回可读错误列表；空数组表示通过。
 */
export function validateAreaConservation(
  expected: AreaPair,
  parts: AreaPair[],
  eps = AREA_EPSILON,
): string[] {
  const errors: string[] = [];
  const checkSum = (label: string, sum: number, total: number): void => {
    const diff = sum - total;
    if (Math.abs(diff) > eps) {
      const dir = diff > 0 ? `超出 ${diff.toFixed(2)}㎡` : `还差 ${(-diff).toFixed(2)}㎡`;
      errors.push(`${label}合计 ${sum.toFixed(2)}㎡ 需等于原房 ${total.toFixed(2)}㎡（${dir}）`);
    }
  };
  checkSum(
    '使用面积',
    parts.reduce((s, p) => s + (Number(p.useArea) || 0), 0),
    Number(expected.useArea) || 0,
  );
  checkSum(
    '建筑面积',
    parts.reduce((s, p) => s + (Number(p.buildArea) || 0), 0),
    Number(expected.buildArea) || 0,
  );
  parts.forEach((p, i) => {
    const use = Number(p.useArea) || 0;
    const build = Number(p.buildArea) || 0;
    if (!isAreaOrderValid(use, build)) {
      errors.push(`第 ${i + 1} 间使用面积 ${use.toFixed(2)}㎡ 大于建筑面积 ${build.toFixed(2)}㎡`);
    }
  });
  return errors;
}

/** 测面核验差值文案：正数带 + 号，便于一眼看出偏大 / 偏小。 */
export function formatAreaDelta(delta: number, digits = 2): string {
  const n = Number(delta) || 0;
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}㎡`;
}

/**
 * 房间「未分配面积」口径（只读展示，不参与拆分 / 合并的面积校验）。
 *
 * 未分配面积 = 建筑面积 − 使用面积。它是同一个矩形空间的两种口径之差，
 * 不是一块独立地块，也不代表面积丢失：房间「只用这么多」是实际可用量的选择，
 * 建筑面积里未被登记为使用面积的部分，中性归为「未分配」，只做明确展示。
 *
 * 仅当「建筑面积、使用面积都填写(>0)且建筑面积 > 使用面积」时才展示；
 * 缺任一面积、面积相等、建筑 < 使用等脏数据一律返回 null（不展示）。
 */
export function unassignedArea(useArea: number, buildArea: number): number | null {
  const use = Number(useArea) || 0;
  const build = Number(buildArea) || 0;
  if (use <= 0 || build <= 0) return null;
  const gap = build - use;
  // 容差 0.005：滤掉浮点噪声（如 50.00 − 49.999999），不足 0.01㎡ 的差额不展示
  return gap > 0.005 ? gap : null;
}

/** 把未分配面积格式化为展示文本；null → 空串（配合 v-if 隐藏该行）。 */
export function formatUnassignedArea(v: number | null, digits = 2): string {
  return v === null ? '' : `未分配 ${v.toFixed(digits)}㎡`;
}

/**
 * 面积大小关系校验：填了使用面积时，建筑面积必须 ≥ 使用面积。
 * 因为「未分配 = 建筑 − 使用」，建筑 < 使用会让差额变成负数、口径不成立。
 *
 * 规则（容差 0.01㎡ 滤掉四舍五入噪声）：
 * - 两者都没填（≤0）或只填了建筑：合法。
 * - 只填了使用、建筑没填（0）：非法——必须补填不小于使用面积的建筑，否则差额无从谈起。
 * - 两者都填、使用 > 建筑：非法。
 */
export function isAreaOrderValid(useArea: number | string, buildArea: number | string): boolean {
  const use = Number(useArea) || 0;
  const build = Number(buildArea) || 0;
  if (use <= 0) return true; // 没填使用面积就无从比较
  return use <= build + 0.01;
}
