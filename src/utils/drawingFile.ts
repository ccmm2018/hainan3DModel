/**
 * 图纸文件格式识别与 DWG → DXF 转换适配层。
 *
 * 设计目的：把「当前只支持 DXF」与「后端接入后自动转换 DWG」的差异收在一处。
 * 将来接入后端转换服务时，只需把 dwgConversion.enabled 改为 true 并填好 endpoint，
 * 上传框 accept / 提示文案 / DWG 处理分支会自动切换，导入向导其余代码不用动。
 *
 * 当前纯前端阶段：浏览器读不了 DWG 的私有二进制，DWG 上传会被明确引导「先在 CAD
 * 里另存为 DXF」，而不是给一句冷冰冰的「不是 .dxf 文件，已跳过」。
 */

export type DrawingKind = 'dxf' | 'dwg' | 'other';

export interface DwgConversionConfig {
  /** 后端 DWG→DXF 转换服务是否已部署。纯前端阶段保持 false。 */
  enabled: boolean;
  /** 转换接口地址：POST multipart/form-data，字段 file，返回 DXF 二进制字节。 */
  endpoint: string;
}

/** 后端转换服务配置——接入时只改这里 */
export const dwgConversion: DwgConversionConfig = {
  enabled: false,
  endpoint: '/api/cad/dwg-to-dxf',
};

/** 按文件扩展名识别图纸类型（大小写不敏感） */
export function detectDrawingKind(name: string): DrawingKind {
  const lower = name.toLowerCase();
  if (lower.endsWith('.dxf')) return 'dxf';
  if (lower.endsWith('.dwg')) return 'dwg';
  return 'other';
}

/** 上传框 accept：后端转换未接入时只收 DXF；接入后同时收 DWG */
export function getUploadAccept(): string {
  return dwgConversion.enabled ? '.dxf,.dwg' : '.dxf';
}

/** 上传区常驻说明——用户上传前就知道该传什么、DWG 该怎么办 */
export function getUploadHint(): string {
  return dwgConversion.enabled
    ? '支持 DXF / DWG；DWG 将由服务端自动转换为 DXF 后解析，每个文件独立处理。'
    : '仅接受 .dxf；DWG 请先在 CAD 中「另存为 → DXF（R12 / R2000）」后再上传。每个文件独立解析。';
}

/** 弹窗标题随能力切换 */
export function getUploadTitle(): string {
  return dwgConversion.enabled ? '导入楼层平面图（DXF / DWG）' : '导入楼层平面图（DXF）';
}

/** DWG 暂不可解析时的引导文案：说明原因 + 给出可照做的步骤 */
export function dwgDisabledMessage(name: string): string {
  return (
    `「${name}」是 DWG 格式，浏览器无法直接读取，当前系统也尚未接入转换服务。` +
    '请在 CAD 中打开该图纸，选择「文件 → 另存为 → 文件类型选 DXF（推荐 R12 或 R2000）」，' +
    '再用生成的 .dxf 文件导入。'
  );
}

/** 其他不支持格式的提示 */
export function unsupportedMessage(name: string): string {
  return (
    `「${name}」不是 DXF 图纸文件，已跳过。请上传 .dxf 文件；` +
    '若是 DWG，请先另存为 DXF 后再导入。'
  );
}

/**
 * DWG → DXF 转换。
 * - 后端未接入：抛出可直接展示给用户的引导文案；
 * - 后端已接入：POST 到 endpoint，返回 DXF 二进制字节，随后复用现有 DXF 解析链路。
 */
export async function convertDwgToDxf(file: File): Promise<ArrayBuffer> {
  if (!dwgConversion.enabled) throw new Error(dwgDisabledMessage(file.name));
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(dwgConversion.endpoint, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`DWG 转换失败（服务端返回 ${res.status}），请改用 DXF 文件导入。`);
  return res.arrayBuffer();
}
