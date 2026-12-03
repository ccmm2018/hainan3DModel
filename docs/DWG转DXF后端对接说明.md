# DWG → DXF 后端转换服务对接说明

> 适用版本：前端已加入「格式适配层」（`src/utils/drawingFile.ts`）。
> 本文说明后端转换服务怎么接、接了以后前端要改什么、以及为什么 DXF 上传不受影响。

---

## 1. 背景与结论

- **CAD 是软件，DWG / DXF 是文件格式**：DWG 是 Autodesk 私有二进制，浏览器读不了；DXF 是公开文本格式，现有解析器直接可读。
- **当前状态（纯前端）**：只接受 `.dxf`。拖入 DWG 会弹窗引导用户在 CAD 里「另存为 DXF」，不会静默跳过。
- **后端接入后**：上传框自动变成同时接受 `.dxf` 和 `.dwg`；DWG 上传后调用后端转换接口，转出的 DXF 字节走**同一套解析 / 配准 / 入库 / 2.5D 图层链路**，用户看到的界面不变。
- **对 DXF 上传的影响：没有。** 开关只影响 DWG 分支和上传框文案/accept，DXF 走的是原来的 `enqueueDxf → parseFile → parseInWorker`，一行没动。

---

## 2. 前端代码对接位置（只需改一处）

所有能力开关集中在 `src/utils/drawingFile.ts` 顶部：

```ts
export const dwgConversion: DwgConversionConfig = {
  enabled: false,                      // ① 改为 true
  endpoint: '/api/cad/dwg-to-dxf',     // ② 填后端真实地址
};
```

改完这两行、重新 `npm run build` 即可。其余文件**不需要改**：

| 文件 | 作用 | 是否要改 |
|---|---|---|
| `src/utils/drawingFile.ts` | 格式识别、accept/文案、转换调用 | ✅ 只改上面两行 |
| `src/components/DxfImport.vue` | 上传分流；DWG 转换后复用 DXF 链路 | ❌ 不用改 |
| `src/utils/dxfParser.ts` / `dxf.worker.ts` | DXF 解析 | ❌ 不用改 |
| `AnchorPicker.vue`、房间数据、2.5D 图层 | 配准与渲染 | ❌ 不用改 |

切换前后的行为对照：

| 项 | `enabled=false`（现在） | `enabled=true`（接入后） |
|---|---|---|
| 上传框 accept | `.dxf` | `.dxf,.dwg` |
| 弹窗标题 | 导入楼层平面图（DXF） | 导入楼层平面图（DXF / DWG） |
| 上传区文案 | 提示 DWG 需另存为 | 提示 DWG 将自动转换 |
| 拖入 DWG | 弹窗引导另存为，不入列表 | 调转换接口 → 转出 DXF → 进正常解析列表 |
| 拖入 DXF | 现有解析链路 | 完全不变 |

这些行为由 `getUploadAccept()` / `getUploadHint()` / `getUploadTitle()` 三个函数按开关自动切换，测试在 `src/utils/__tests__/drawingFile.spec.ts`。

---

## 3. 后端接口约定

### 3.1 请求

```
POST {dwgConversion.endpoint}
Content-Type: multipart/form-data
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `file` | 文件（二进制） | 原始 DWG 文件，字段名必须是 `file` |

前端实现见 `convertDwgToDxf()`（`src/utils/drawingFile.ts`）：

```ts
const form = new FormData();
form.append('file', file);
const res = await fetch(dwgConversion.endpoint, { method: 'POST', body: form });
```

### 3.2 响应

| 情况 | HTTP | Body |
|---|---|---|
| 成功 | `2xx` | **DXF 文件的二进制内容**（不是 JSON、不是 base64 字符串） |
| 失败 | 非 `2xx` | 任意；前端按状态码给出「服务端返回 N」的提示 |

前端拿到响应后调用 `res.arrayBuffer()`，把字节当 DXF 喂给现有解析器。

### 3.3 后端处理流程（建议）

1. 接收上传的 DWG，限制大小（建议 ≤ 50MB）与后缀（`.dwg`）。
2. 用转换工具转成 DXF：
   - **ODA File Converter**（行业标准，支持版本广，需授权）：命令行 `ODAFileConverter.exe <in> <out> AC1027 DXF 0 0`，输出 `.dxf`。
   - 其他可选：LibreCAD / Teigha / 云转换 API；注意天正自定义实体通常要先「转 T3」再转换，否则会丢实体。
3. 用 `application/octet-stream` 或 `application/dxf` 返回 DXF 字节。
4. 加超时与并发限制；转换失败返回明确的非 2xx 状态码。

### 3.4 示例（Node.js + Express + ODA，仅示意）

```js
import express from 'express';
import multer from 'multer';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 50 * 1024 * 1024 } });
const app = express();

app.post('/api/cad/dwg-to-dxf', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).send('missing file');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dwg2dxf-'));
  try {
    const src = path.join(dir, 'source.dwg');
    await fs.copyFile(req.file.path, src);
    await run('ODAFileConverter.exe', [dir, dir, 'AC1027', 'DXF', '0', '0'], { timeout: 60000 });
    const dxf = path.join(dir, 'source.dxf');
    const buf = await fs.readFile(dxf);
    res.type('application/octet-stream').send(buf);
  } catch (e) {
    res.status(500).send('DWG convert failed');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.unlink(req.file.path).catch(() => {});
  }
});
app.listen(3001);
```

同源部署时前端 `endpoint` 用相对路径即可；跨域时后端要开 CORS，且 `fetch` 走同源代理更稳妥（在 `vite.config.ts` 的 `server.proxy` 配 `/api` → 后端地址）。

---

## 4. 接入步骤与验证

1. 后端部署好转换接口，用 `curl` 验证：
   ```bash
   curl -F "file=@test.dwg" http://localhost:3001/api/cad/dwg-to-dxf -o out.dxf
   file out.dxf   # 应显示 ASCII text，头部是 0 / SECTION
   ```
2. 改 `dwgConversion.enabled = true`、`endpoint` 填地址。
3. 复跑单测：`npm run test`（`drawingFile.spec.ts` 覆盖两态切换、成功 POST、失败提示）。
4. 构建：`npm run build`。
5. 浏览器实测：
   - 上传框标题变成「DXF / DWG」、提示变成「自动转换」；
   - 上传一个真实 DWG，文件列表出现一条解析进度并成功出房间；
   - 上传一个 DXF，行为与接入前完全一致；
   - 转出的房间在 2.5D 里正常显示、可编辑顶点、可拆分合并。

---

## 5. 关于「要不要加其他格式入口」

**DWG 入口不用另加**：开关打开后，同一个上传框就同时收 `.dxf` 和 `.dwg` 了，不需要第二个按钮或第二个页面。

**其他格式（SVG / GeoJSON / PDF / 图片）不是加个后缀就能支持的**。关键不在文件格式，而在**能否解析出房间的闭合边界顶点**：

- 2.5D 可拖拽图层的数据源是 `Room.outline`（顶点数组）+ 面积 + 来源，跟输入文件格式无关；
- DXF 只是当前唯一接通的入口；
- SVG / GeoJSON 本身含矢量坐标，理论上写个解析器转成顶点就能复用同一套图层，但要新写解析代码；
- PDF / 图片需要矢量化或 OCR，误差大，不适合作为面积依据。

所以建议顺序：**先接 DWG 转换 → 再按实际需求决定要不要加 SVG/GeoJSON 入口**。不要为了"格式多"而加入口，每个入口都要配套解析、可靠性校验和面积来源标注。

---

## 6. 已知边界与注意事项

- **天正自定义实体**：DWG→DXF 转换常丢失，需客户先执行天正的「图形导出 / 转 T3」。
- **曲线房间**：SPLINE / ELLIPSE 当前解析器不支持，会进告警清单；要客户改成直线段或多打折点。
- **面积口径**：转换只保证文件能读，房间识别仍要求「闭合的墙线多边形」；解析不出房间会在界面提示检查图层。
- **坐标配准**：局部坐标图纸仍需经过 AnchorPicker 配准后才能入库，与 DWG/DXF 来源无关。
- **数据持久化**：当前房间数据存浏览器 IndexedDB/localStorage，换电脑或清缓存会丢；多人协作与真正持久化需要后端数据库，这是与 DWG 转换独立的另一项工程。
