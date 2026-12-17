/**
 * 地面交互标注工具（s727）——解决"看不见画面 + 靠截图猜坐标 + 分不清哪一层"三大痛点。
 *
 * 打开方式：网址后加 ?annotate=1，例如 http://127.0.0.1:3000/?annotate=1
 * 进入后默认是"浏览模式"：地图可自由拖动/缩放/调俯视，点地面只探点信息、绝不圈选。
 * 先调好视角，再点面板顶部"开始圈选"进入圈选模式：
 *   - 单击：加一个多边形顶点（自动换算成精确 CAD 坐标并实时显示）
 *   - "退一个点"：撤销刚加的顶点；"清当前选区"：清空未完成的选区
 *   - 双击 / "完成选区"：闭合当前多边形，成为一个待处理选区
 *   - "暂停圈选"：随时切回浏览模式调视角，不会误加点
 *   - "填绿"：把选区在 zone 遮罩设为草区、clip 遮罩设为保留草皮 → 当场看到绿
 *   - "变砖"：把选区在 zone 遮罩设为砖区、clip 遮罩设为裁掉草皮 → 当场看到白砖
 *   - "填米白"：把选区在 zone 遮罩设为 B 通道米白区、clip 遮罩设为裁掉草皮 → 门口石板路纯色
 *   - "撤销"：撤销上一次填绿/变砖/填米白；"清空"：清掉所有选区和改动
 *   - "导出遮罩"：下载改好的 campus_zone.png / campus_grass_clip.png
 *   - "复制坐标"：把选区 CAD 坐标 JSON 复制到剪贴板，发给助手精确落地
 *   - "退出"：恢复地图交互、移除面板
 *
 * 原理：
 *   屏幕像素 → 相机射线 → 与"模型局部 y=0 地面平面"求交 → 逆 modelRoot 矩阵 → CAD(x,z)
 *   CAD → 遮罩像素：px = CAD_x/736*W + W/2, py = CAD_z/784*H + H/2 （与 gen_zone_mask.py 一致）
 *   实时预览：把 zone/clip 纹理的 image 画到 canvas，改像素后写回 texture.image + needsUpdate。
 */
import * as THREE from 'three';

type MapLike = {
  container: HTMLElement;
  camera: THREE.Camera;
  modelRoot: THREE.Object3D | null;
  map: { setStatus: (s: Record<string, boolean>) => void };
  groundMaskTexture: THREE.Texture | null;
  groundClipMaskTexture: THREE.Texture | null;
  requestRender: () => void;
  scheduleRender: () => void;
};

type XY = [number, number];
type Op = { type: 'fill' | 'brick' | 'cream'; polys: XY[][] };

const CAD_W = 736;
const CAD_H = 784;

export function installGroundAnnotator(mapRaw: unknown): void {
  const map = mapRaw as MapLike;
  const container = map.container;
  if (!container) return;

  // 复用地面探针做垂直射线判定（installGroundProbe 已挂到 window）
  const probe = (x: number, z: number) =>
    (window as unknown as {
      groundProbe?: { cad: (x: number, z: number) => { name: string; mat: string } | null };
    }).groundProbe?.cad(x, z) ?? null;

  // —— 两张遮罩的 canvas 工作副本 ——
  const zoneTex = map.groundMaskTexture;
  const clipTex = map.groundClipMaskTexture;
  if (!zoneTex || !clipTex || !zoneTex.image || !clipTex.image) {
    console.warn('[annotate] 遮罩纹理未就绪，无法启动标注工具');
    return;
  }
  const toCanvas = (img: CanvasImageSource, w: number, h: number): HTMLCanvasElement => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d')!.drawImage(img, 0, 0, w, h);
    return c;
  };
  const ZW = (zoneTex.image as { naturalWidth?: number; width: number }).naturalWidth || (zoneTex.image as { width: number }).width;
  const ZH = (zoneTex.image as { naturalHeight?: number; height: number }).naturalHeight || (zoneTex.image as { height: number }).height;
  const CW = (clipTex.image as { naturalWidth?: number; width: number }).naturalWidth || (clipTex.image as { width: number }).width;
  const CH = (clipTex.image as { naturalHeight?: number; height: number }).naturalHeight || (clipTex.image as { height: number }).height;
  const zoneCanvas = toCanvas(zoneTex.image as CanvasImageSource, ZW, ZH);
  const clipCanvas = toCanvas(clipTex.image as CanvasImageSource, CW, CH);
  const zoneCtx = zoneCanvas.getContext('2d')!;
  const clipCtx = clipCanvas.getContext('2d')!;
  const zoneInit = toCanvas(zoneCanvas, ZW, ZH);
  const clipInit = toCanvas(clipCanvas, CW, CH);

  const applyPreview = () => {
    zoneTex.image = zoneCanvas;
    zoneTex.needsUpdate = true;
    clipTex.image = clipCanvas;
    clipTex.needsUpdate = true;
    map.requestRender();
  };
  const sampleMask = (ctx: CanvasRenderingContext2D, cadX: number, cadZ: number, w: number, h: number) => {
    const px = Math.max(0, Math.min(w - 1, Math.round((cadX / CAD_W + 0.5) * w)));
    const py = Math.max(0, Math.min(h - 1, Math.round((0.5 + cadZ / CAD_H) * h)));
    const d = ctx.getImageData(px, py, 1, 1).data;
    return [d[0], d[1], d[2]] as [number, number, number];
  };
  const fillPoly = (ctx: CanvasRenderingContext2D, poly: XY[], rgb: [number, number, number], w: number, h: number) => {
    if (poly.length < 3) return;
    ctx.beginPath();
    poly.forEach(([x, z], i) => {
      const px = (x / CAD_W + 0.5) * w;
      const py = (0.5 + z / CAD_H) * h;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    ctx.fill();
  };

  // —— 屏幕 → CAD：相机射线与模型局部 y=0 平面求交 ——
  const raycaster = new THREE.Raycaster();
  const screenToCAD = (clientX: number, clientY: number): XY | null => {
    const root = map.modelRoot;
    if (!root) return null;
    const r = container.getBoundingClientRect();
    const nx = ((clientX - r.left) / r.width) * 2 - 1;
    const ny = -((clientY - r.top) / r.height) * 2 + 1;
    raycaster.setFromCamera(new THREE.Vector2(nx, ny), map.camera);
    root.updateMatrixWorld(true);
    const normal = new THREE.Vector3(0, 1, 0).transformDirection(root.matrixWorld);
    const point = new THREE.Vector3(0, 0, 0).applyMatrix4(root.matrixWorld);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, point);
    const hit = new THREE.Vector3();
    if (!raycaster.ray.intersectPlane(plane, hit)) return null;
    const local = hit.applyMatrix4(new THREE.Matrix4().copy(root.matrixWorld).invert());
    return [local.x, local.z];
  };
  // —— CAD → 屏幕（画多边形覆盖层）——
  const cadToScreen = (x: number, z: number): [number, number] => {
    const root = map.modelRoot!;
    const v = new THREE.Vector3(x, 0, z).applyMatrix4(root.matrixWorld).project(map.camera);
    const r = container.getBoundingClientRect();
    return [(v.x * 0.5 + 0.5) * r.width, (-v.y * 0.5 + 0.5) * r.height];
  };

  // —— UI ——
  const panel = document.createElement('div');
  panel.id = 'ground-annotator-panel';
  panel.style.cssText =
    'position:fixed;top:12px;right:12px;z-index:2147483647;width:264px;max-height:calc(100vh - 24px);overflow-y:auto;' +
    'background:rgba(18,22,30,.94);color:#e8ecf2;' +
    'font:13px/1.5 -apple-system,Segoe UI,Microsoft YaHei,sans-serif;border:1px solid #3a4250;border-radius:12px;' +
    'padding:12px;box-shadow:0 8px 28px rgba(0,0,0,.35);user-select:text;';
  panel.innerHTML =
    '<div style="font-weight:600;font-size:14px;margin-bottom:6px">地面标注工具 <span style="color:#7fd1ff">?annotate=1</span></div>' +
    '<div id="ga-info" style="background:#232a36;border-radius:8px;padding:8px;margin-bottom:8px;min-height:56px;color:#b9c6d6">先调好视角，再点"开始圈选"，然后在地面点选。</div>' +
    '<button id="ga-toggle" data-a="toggle" style="width:100%;background:#c27a1f;border:0;color:#fff;padding:9px;border-radius:7px;cursor:pointer;font-weight:600;margin-bottom:8px">▶ 开始圈选（当前：浏览模式，可自由拖动/缩放）</button>' +
    '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px">' +
    '<button data-a="fill" style="background:#2f7d46;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">填绿</button>' +
    '<button data-a="brick" style="background:#8a5a2b;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">变砖</button>' +
    '<button data-a="cream" style="background:#b8a98c;color:#222;padding:7px;border-radius:7px;cursor:pointer;font-weight:600" title="门口石板路纯色">填米白</button>' +
    '<button data-a="done" style="background:#335b8a;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">完成选区</button>' +
    '<button data-a="back" style="background:#7a5a8a;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">退一个点</button>' +
    '<button data-a="undo" style="background:#5a5f6b;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">撤销操作</button>' +
    '<button data-a="clrcur" style="background:#5a5f6b;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">清当前选区</button>' +
    '<button data-a="expzone" style="background:#334;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">导出zone</button>' +
    '<button data-a="expclip" style="background:#334;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">导出clip</button>' +
    '<button data-a="copy" style="background:#3a4250;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">复制坐标</button>' +
    '<button data-a="reset" style="background:#3a4250;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer">全部重置</button>' +
    '</div>' +
    '<button data-a="exit" style="width:100%;background:#a83232;border:0;color:#fff;padding:7px;border-radius:7px;cursor:pointer;margin-top:8px">退出标注（恢复地图）</button>' +
    '<div id="ga-status" style="margin-top:8px;color:#8fd6a0;font-size:12px"></div>';
  // 面板必须挂到 body：地图容器被 skyClip 上移约 117px，挂在容器里会被顶部裁切看不到
  document.body.appendChild(panel);
  const infoEl = panel.querySelector('#ga-info') as HTMLDivElement;
  const statusEl = panel.querySelector('#ga-status') as HTMLDivElement;

  const overlay = document.createElement('canvas');
  overlay.style.cssText = 'position:absolute;inset:0;z-index:99998;pointer-events:none;';
  container.appendChild(overlay);
  const octx = overlay.getContext('2d')!;
  const redrawOverlay = () => {
    const r = container.getBoundingClientRect();
    overlay.width = r.width;
    overlay.height = r.height;
    octx.clearRect(0, 0, r.width, r.height);
    const drawPoly = (poly: XY[], color: string, filled: boolean) => {
      if (poly.length < 2) return;
      octx.beginPath();
      poly.forEach(([x, z], i) => {
        const [sx, sy] = cadToScreen(x, z);
        if (i === 0) octx.moveTo(sx, sy);
        else octx.lineTo(sx, sy);
      });
      if (filled && poly.length >= 3) octx.closePath();
      octx.strokeStyle = color;
      octx.lineWidth = 2;
      octx.stroke();
      if (filled && poly.length >= 3) {
        octx.fillStyle = color.replace(')', ',.18)').replace('rgb', 'rgba');
        octx.fill();
      }
      poly.forEach(([x, z]) => {
        const [sx, sy] = cadToScreen(x, z);
        octx.beginPath();
        octx.arc(sx, sy, 4, 0, Math.PI * 2);
        octx.fillStyle = color;
        octx.fill();
      });
    };
    done.forEach((p) => drawPoly(p, 'rgb(90,200,255)', true));
    drawPoly(cur, 'rgb(255,210,90)', false);
  };

  // —— 状态 ——
  let cur: XY[] = [];
  let done: XY[][] = [];
  let ops: Op[] = [];
  const snapshots: { zone: HTMLCanvasElement; clip: HTMLCanvasElement }[] = [];
  let lastClick = 0;
  // 模式开关：默认"浏览"——点击只探点、不圈选，避免一进来调视角就误选区域
  let marking = false;
  // 指针按下位置：用于区分"单击加点"和"拖动地图"
  let downX = 0;
  let downY = 0;
  const toggleBtn = panel.querySelector('#ga-toggle') as HTMLButtonElement;
  const setStatus = (s: string) => {
    statusEl.textContent = s;
  };

  // 保留地图全部交互：可拖动、滚轮缩放、右键调俯视角，先调好视角再标注。
  // 只关闭"双击缩放"，因为双击被本工具用作"闭合选区"，避免冲突。
  try {
    map.map.setStatus({ doubleClickZoom: false });
  } catch {
    /* ignore */
  }

  // 记录按下位置：拖动地图时按下与抬起距离大，不算"单击加点"
  const onPointerDown = (e: PointerEvent) => {
    downX = e.clientX;
    downY = e.clientY;
  };
  const onClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    if (panel.contains(target)) return;
    // 拖动（按下到抬起位移>6px）不当作点击，避免调视角时误加点
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;
    const cad = screenToCAD(e.clientX, e.clientY);
    if (!cad) return;

    // 探点信息（浏览模式也显示，方便先看清是哪一层）
    const hit = probe(cad[0], cad[1]);
    const name = hit?.name ?? '（未命中）';
    const mat = hit?.mat ?? '';
    let layer = '其他对象';
    if (/^Lawn|^Grass|^S525|^BK_M_Lawn/i.test(name)) layer = '草皮几何（受 clip 裁剪控制）';
    else if (name === 'Ground_Base') layer = '白板（受 zone 染色控制）';
    const zc = sampleMask(zoneCtx, cad[0], cad[1], ZW, ZH);
    const cc = sampleMask(clipCtx, cad[0], cad[1], CW, CH);
    const zDesc = zc[1] > 128 && zc[0] < 128 && zc[2] < 128 ? '草区' : zc[0] > 128 ? '砖区' : zc[2] > 128 ? '米白区' : '透明';
    const cDesc = cc[0] > 128 ? '保留草皮' : '裁掉草皮';
    infoEl.innerHTML =
      `CAD <b style="color:#7fd1ff">(${cad[0].toFixed(1)}, ${cad[1].toFixed(1)})</b><br>` +
      `命中：<b>${name}</b>${mat ? ` · ${mat}` : ''}<br>` +
      `图层：${layer}<br>` +
      `zone=${zDesc} (${zc.join(',')}) · clip=${cDesc} (${cc.join(',')})`;

    // 浏览模式：只看信息，绝不加点
    if (!marking) {
      setStatus('浏览模式：点地面只看信息，不会圈选。调好视角后点顶部"开始圈选"。');
      return;
    }

    const now = performance.now();
    if (now - lastClick < 320 && cur.length >= 3) {
      // 双击闭合
      done.push(cur.slice());
      cur = [];
      setStatus(`选区已闭合，共 ${done.length} 块。点"填绿/变砖/填米白"应用。`);
    } else {
      cur.push(cad);
      setStatus(`已加 ${cur.length} 个点；点错可"退一个点"，围好后双击或"完成选区"。`);
    }
    lastClick = now;
    redrawOverlay();
  };
  container.addEventListener('pointerdown', onPointerDown, { capture: true });
  container.addEventListener('click', onClick, { capture: true });

  const snapshot = () => {
    snapshots.push({ zone: toCanvas(zoneCanvas, ZW, ZH), clip: toCanvas(clipCanvas, CW, CH) });
  };
  const applyOp = (type: 'fill' | 'brick' | 'cream') => {
    const polys = done.length ? done.slice() : cur.length >= 3 ? [cur.slice()] : [];
    if (!polys.length) {
      setStatus('请先点出至少 3 个顶点围成选区');
      return;
    }
    snapshot();
    ops.push({ type, polys });
    polys.forEach((poly) => {
      if (type === 'fill') {
        fillPoly(zoneCtx, poly, [0, 255, 0], ZW, ZH);
        fillPoly(clipCtx, poly, [255, 255, 255], CW, CH);
      } else if (type === 'cream') {
        // s792 米白区=zone B 通道 255；clip 保持白（保留草皮），由草皮层 shader 就地染米白，
        // 避免"裁掉草皮露白板"产生的锯齿破口/灰绿毛边。
        fillPoly(zoneCtx, poly, [0, 0, 255], ZW, ZH);
        fillPoly(clipCtx, poly, [255, 255, 255], CW, CH);
      } else {
        fillPoly(zoneCtx, poly, [255, 0, 0], ZW, ZH);
        fillPoly(clipCtx, poly, [0, 0, 0], CW, CH);
      }
    });
    applyPreview();
    done = [];
    cur = [];
    redrawOverlay();
    const typeName = type === 'fill' ? '填绿' : type === 'cream' ? '填米白' : '变砖';
    setStatus(`已应用 ${typeName}，共 ${ops.length} 次操作。看画面确认，不满意点"撤销"。`);
  };

  const download = (canvas: HTMLCanvasElement, filename: string) => {
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = filename;
    a.click();
  };

  const onAction = (e: MouseEvent) => {
    const btn = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
    if (!btn) return;
    const a = btn.dataset.a;
    if (a === 'toggle') {
      marking = !marking;
      if (marking) {
        toggleBtn.textContent = '⏸ 暂停圈选（切回浏览，可调视角）';
        toggleBtn.style.background = '#2f7d46';
        setStatus('圈选模式：现在单击地面加点。先调视角请再点此按钮切回浏览。');
      } else {
        toggleBtn.textContent = '▶ 开始圈选（当前：浏览模式，可自由拖动/缩放）';
        toggleBtn.style.background = '#c27a1f';
        setStatus('浏览模式：可自由拖动/缩放/调俯视，点地面只看信息不加点。');
      }
    } else if (a === 'back') {
      if (cur.length > 0) {
        const removed = cur.pop();
        redrawOverlay();
        setStatus(`已退回 1 个点 (${removed![0].toFixed(1)}, ${removed![1].toFixed(1)})，当前 ${cur.length} 个点。`);
      } else {
        setStatus('当前选区没有点可退。');
      }
    } else if (a === 'clrcur') {
      cur = [];
      redrawOverlay();
      setStatus('已清空当前未完成的选区（已闭合并应用的选区不受影响）。');
    } else if (a === 'fill') applyOp('fill');
    else if (a === 'brick') applyOp('brick');
    else if (a === 'cream') applyOp('cream');
    else if (a === 'done') {
      if (cur.length >= 3) {
        done.push(cur.slice());
        cur = [];
        redrawOverlay();
        setStatus(`选区已闭合，共 ${done.length} 块。`);
      }
    } else if (a === 'undo') {
      const s = snapshots.pop();
      if (!s) {
        setStatus('没有可撤销的操作');
        return;
      }
      ops.pop();
      zoneCtx.clearRect(0, 0, ZW, ZH);
      zoneCtx.drawImage(s.zone, 0, 0);
      clipCtx.clearRect(0, 0, CW, CH);
      clipCtx.drawImage(s.clip, 0, 0);
      applyPreview();
      setStatus(`已撤销，剩 ${ops.length} 次操作。`);
    } else if (a === 'expzone') {
      download(zoneCanvas, 'campus_zone.png');
      setStatus('已导出 campus_zone.png（浏览器下载目录）');
    } else if (a === 'expclip') {
      download(clipCanvas, 'campus_grass_clip.png');
      setStatus('已导出 campus_grass_clip.png（浏览器下载目录）');
    } else if (a === 'copy') {
      const json = JSON.stringify({ note: 'CAD 坐标，x∈[-368,368] z∈[-392,392]', ops }, null, 2);
      navigator.clipboard?.writeText(json).then(
        () => setStatus('坐标 JSON 已复制，粘贴发给助手即可精确落地。'),
        () => {
          console.log('[annotate] ops JSON:\n' + json);
          setStatus('剪贴板不可用，已打印到控制台（F12 查看）。');
        },
      );
    } else if (a === 'reset') {
      zoneCtx.clearRect(0, 0, ZW, ZH);
      zoneCtx.drawImage(zoneInit, 0, 0);
      clipCtx.clearRect(0, 0, CW, CH);
      clipCtx.drawImage(clipInit, 0, 0);
      applyPreview();
      cur = [];
      done = [];
      ops = [];
      snapshots.length = 0;
      redrawOverlay();
      setStatus('已恢复到标注前的遮罩。');
    } else if (a === 'exit') {
      cleanup();
    }
  };
  panel.addEventListener('click', onAction);

  const cleanup = () => {
    container.removeEventListener('pointerdown', onPointerDown, { capture: true } as EventListenerOptions);
    container.removeEventListener('click', onClick, { capture: true } as EventListenerOptions);
    panel.remove();
    overlay.remove();
    try {
      map.map.setStatus({ doubleClickZoom: true });
    } catch {
      /* ignore */
    }
  };

  window.addEventListener('resize', redrawOverlay);
  redrawOverlay();
  console.info(
    '[annotate] 地面标注工具已启动。单击地面加点、双击闭合选区；"填绿/变砖/填米白"当场预览；' +
      '"复制坐标"发给助手精确落地；"退出"恢复地图。',
  );
}
