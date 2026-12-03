import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  detectDrawingKind,
  getUploadAccept,
  getUploadHint,
  getUploadTitle,
  dwgDisabledMessage,
  unsupportedMessage,
  convertDwgToDxf,
  dwgConversion,
} from '../drawingFile';

const originalEnabled = dwgConversion.enabled;
const originalEndpoint = dwgConversion.endpoint;

afterEach(() => {
  dwgConversion.enabled = originalEnabled;
  dwgConversion.endpoint = originalEndpoint;
  vi.unstubAllGlobals();
});

describe('detectDrawingKind 格式识别', () => {
  it('大小写不敏感地识别 DXF / DWG', () => {
    expect(detectDrawingKind('plan.dxf')).toBe('dxf');
    expect(detectDrawingKind('PLAN.DXF')).toBe('dxf');
    expect(detectDrawingKind('一层平面图.dwg')).toBe('dwg');
    expect(detectDrawingKind('A.DWG')).toBe('dwg');
  });

  it('其他格式归为 other', () => {
    expect(detectDrawingKind('plan.pdf')).toBe('other');
    expect(detectDrawingKind('plan')).toBe('other');
    expect(detectDrawingKind('plan.dxf.bak')).toBe('other');
  });
});

describe('上传能力与提示随后端转换开关切换', () => {
  it('当前纯前端态：只收 DXF，文案引导另存为', () => {
    dwgConversion.enabled = false;
    expect(getUploadAccept()).toBe('.dxf');
    expect(getUploadHint()).toContain('另存为');
    expect(getUploadTitle()).not.toContain('DWG');
  });

  it('后端接入态：accept 加 DWG，文案改为自动转换，只改配置', () => {
    dwgConversion.enabled = true;
    expect(getUploadAccept()).toBe('.dxf,.dwg');
    expect(getUploadHint()).toContain('自动转换');
    expect(getUploadTitle()).toContain('DWG');
  });

  it('DWG 引导文案包含原因与可照做的步骤', () => {
    const msg = dwgDisabledMessage('图纸.dwg');
    expect(msg).toContain('图纸.dwg');
    expect(msg).toContain('浏览器无法直接读取');
    expect(msg).toContain('另存为');
    expect(msg).toContain('DXF');
  });

  it('其他格式提示说明补救方式', () => {
    const msg = unsupportedMessage('scan.pdf');
    expect(msg).toContain('scan.pdf');
    expect(msg).toContain('.dxf');
  });
});

describe('convertDwgToDxf 转换适配', () => {
  it('未接后端时抛出可直接展示的引导文案', async () => {
    dwgConversion.enabled = false;
    const file = new File(['dwg-bytes'], '图纸.dwg');
    await expect(convertDwgToDxf(file)).rejects.toThrow(dwgDisabledMessage('图纸.dwg'));
  });

  it('后端接入后 POST 到配置接口，返回 DXF 字节', async () => {
    dwgConversion.enabled = true;
    dwgConversion.endpoint = '/api/convert-dwg';
    const bytes = new Uint8Array([1, 2, 3]);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => bytes.buffer });
    vi.stubGlobal('fetch', fetchMock);

    const file = new File(['dwg-bytes'], 'a.dwg');
    const buf = await convertDwgToDxf(file);

    expect(buf).toBe(bytes.buffer);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/convert-dwg');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
  });

  it('后端返回错误时给出可理解的提示', async () => {
    dwgConversion.enabled = true;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }));
    const file = new File(['dwg-bytes'], 'a.dwg');
    await expect(convertDwgToDxf(file)).rejects.toThrow('DWG 转换失败（服务端返回 503）');
  });
});
