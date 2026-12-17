/**
 * 地面诊断探针（s722）——随游戏一起打包，控制台直接敲一行即可用，开发/线上通用。
 *
 * 用法（DevTools Console，不用 import、不用传 map）：
 *   groundProbe.cad(81, -5);              // 查单个 CAD 点的地表对象
 *   groundProbe.box(60, 100, -30, 20);    // 查矩形区域：哪些是草地(G)、哪些是白砖(B)
 *   groundProbe.grid();                   // 扫描整个广场网格，打印分区字符表
 *   groundProbe.help();                   // 打印这段说明
 *
 * 地表类型判定：
 *   G = 草地几何(Lawn / Grass / S525 系列) -> 需要清除（露出下方白砖）
 *   B = Ground_Base 白板                -> 白砖底（填砖目标）
 *   # = 建筑 / 道路 / 水面等其他对象
 *   . = 空（射线未命中）
 *
 * CAD 坐标换算：与 MapScene 遮罩一致。
 *   px = CAD_x / 736 + 0.5,  py = 0.5 + CAD_z / 784
 */
import * as THREE from 'three';

type MapSceneLike = {
  modelRoot: THREE.Object3D | null;
  camera: THREE.Camera;
};

type Hit = { x: number; z: number; name: string; mat: string };

function classify(name: string): 'GRASS' | 'BRICK' | 'OTHER' {
  if (/^Lawn|^Grass|^S525/.test(name)) return 'GRASS';
  if (name === 'Ground_Base') return 'BRICK';
  return 'OTHER';
}

/** 垂直射线打单个 CAD 点，返回最上层地表对象。 */
export function probeCAD(map: MapSceneLike, cadX: number, cadZ: number): Hit | null {
  const root = map.modelRoot;
  if (!root) return null;
  const ray = new THREE.Raycaster();
  const origin = new THREE.Vector3(cadX, 15, cadZ).applyMatrix4(root.matrixWorld);
  const dir = new THREE.Vector3(0, -1, 0).transformDirection(root.matrixWorld);
  ray.set(origin, dir);
  const cand: THREE.Object3D[] = [];
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && o.visible) cand.push(o);
  });
  const hits = ray.intersectObjects(cand, false);
  if (!hits.length) return null;
  const o = hits[0].object as THREE.Mesh;
  const mat = Array.isArray(o.material) ? o.material[0] : o.material;
  return { x: cadX, z: cadZ, name: o.name, mat: mat?.name ?? '' };
}

/** 扫描矩形区域，打印地表分类统计 + GRASS 点清单。 */
export function probeBox(
  map: MapSceneLike,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  step = 5,
): void {
  const counter: Record<string, number> = {};
  const grass: string[] = [];
  for (let x = x0; x <= x1; x += step) {
    for (let z = z0; z <= z1; z += step) {
      const h = probeCAD(map, x, z);
      if (!h) continue;
      const c = classify(h.name);
      counter[c] = (counter[c] ?? 0) + 1;
      if (c === 'GRASS') grass.push(`(${x},${z}) ${h.name}`);
    }
  }
  console.table(counter);
  console.log('[GRASS 要清除]', grass.length, grass.slice(0, 200).join('; '));
}

/** 扫描整个广场网格，打印 CAD 地表分区表（G=草地要清 / B=白砖底 / .=空）。 */
export function scanGrid(map: MapSceneLike, step = 10): void {
  const X0 = -260, X1 = 260, Z0 = -250, Z1 = 250;
  const rows: string[] = [];
  for (let x = X0; x <= X1; x += step) {
    let line = '';
    for (let z = Z0; z <= Z1; z += step) {
      const h = probeCAD(map, x, z);
      const c = h ? classify(h.name) : 'EMPTY';
      line += c === 'GRASS' ? 'G' : c === 'BRICK' ? 'B' : c === 'OTHER' ? '#' : '.';
    }
    rows.push(`x=${String(x).padStart(4)} ${line}`);
  }
  console.log('CAD 地表分区 (z 从 -250 到 250, 步长 ' + step + '):\n' + rows.join('\n'));
}

declare global {
  interface Window {
    groundProbe?: {
      cad: (x: number, z: number) => Hit | null;
      box: (x0: number, x1: number, z0: number, z1: number, step?: number) => void;
      grid: (step?: number) => void;
      help: () => void;
    };
  }
}

/**
 * 把探针安装到 window.groundProbe。由 MapScene 在拿到 __map 后调用。
 * 绑定好 map，调用方完全不用关心 window.__map / THREE / import 路径。
 */
export function installGroundProbe(map: MapSceneLike): void {
  window.groundProbe = {
    cad: (x, z) => probeCAD(map, x, z),
    box: (x0, x1, z0, z1, step) => probeBox(map, x0, x1, z0, z1, step),
    grid: (step) => scanGrid(map, step),
    help: () =>
      console.log(
        'groundProbe 用法：\n' +
          '  groundProbe.cad(x, z)            查一个点的地表\n' +
          '  groundProbe.box(x0,x1,z0,z1)     查矩形：G=草地要清 B=白砖底 #=其他\n' +
          '  groundProbe.grid()               扫描整个广场分区表\n' +
          '  CAD 换算：x∈[-368,368], z∈[-392,392]，与遮罩一致',
      ),
  };
}
