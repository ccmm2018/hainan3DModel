/**
 * 楼层 / 房间 数据仓库（Pinia，新建，不改动现有 building store）。
 *
 * 四层树：Building（已有）→ Floor（新增）→ Room（新增）。
 * 楼栋外键统一使用 buildingName（= BuildingProps.name）。
 *
 * 关键约定：
 * - 解析（parse）只是预览，不写指纹；
 * - 用户「确认入库」（importFloor）那一刻，才把楼栋指纹（centerUtm / outline /
 *   azimuth / footprintArea）写回 buildingMap[name]（通过索引签名挂载）。
 * - 仅当坐标为 UTM（coordSource='utm'）或显式提供了 local→UTM 变换时，才计算并写回指纹。
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type {
  BuildingFingerprint,
  CoordSource,
  DxfParseResult,
  Floor,
  FloorTransform,
  ParseWarning,
  Room,
} from '../types/cad';
import { SAMPLE_BUILDING_DATA, type BuildingDataMap } from '../data/buildingData';
import {
  buildDefaultTransform,
  computeFloorBounds,
  computeFloorOutline,
  estimateFingerprint,
  fingerprintFromOutline,
} from '../utils/coordinate';
import { utm49nToGcj02 } from '../utils/coordTransform';
import { matchBuildings, type Fingerprint, type MatchResult } from '../utils/matcher';
import { polygonArea, polygonCentroid, transformPolygon, mergeRectOutlines, type Pt } from '../utils/geometry';
import { persistence, type LoadedState } from '../utils/persist';

/**
 * 落盘失败不再静默吞掉：历史上所有写盘都是 `.catch(reportPersistError)`，
 * 结果 IndexedDB 报 DataCloneError 时界面仍显示「已新增 / 已拆分」，刷新后全部丢失且无任何线索。
 */
function reportPersistError(e: unknown): void {
  // 单测 / SSR 环境本就没有 IndexedDB，属于预期情况，保持静默；其它真实写入错误必须留痕
  const msg = e instanceof Error ? e.message : String(e);
  if (/IndexedDB 不可用/.test(msg)) return;
  console.warn('[persist] 楼层/房间保存失败：', e);
}

function floorKey(buildingName: string, floorNo: number, version = 1): string {
  return version > 1 ? `${buildingName}#${floorNo}#${version}` : `${buildingName}#${floorNo}`;
}

function floorId(buildingName: string, floorNo: number, version = 1): string {
  return version > 1 ? `${buildingName}-F${floorNo}-v${version}` : `${buildingName}-F${floorNo}`;
}

/**
 * 计算同楼同层的下一个可用版本号。
 * 扫描 floors 主键，识别 `${buildingName}#${floorNo}`（v1）与
 * `${buildingName}#${floorNo}#${n}`（v≥2），返回最大版本 + 1。
 */
function computeNextVersion(
  floorsMap: Record<string, Floor>,
  buildingName: string,
  floorNo: number,
): number {
  let max = 1;
  const base = `${buildingName}#${floorNo}`;
  for (const k of Object.keys(floorsMap)) {
    if (k === base) max = Math.max(max, 1);
    else if (k.startsWith(base + '#')) {
      const v = Number(k.slice(base.length + 1));
      if (Number.isFinite(v) && v > max) max = v;
    }
  }
  return max + 1;
}

/** 把指纹字段写回 buildingMap（通过索引签名挂载，不修改 BuildingProps 接口） */
function writeFingerprint(map: BuildingDataMap, buildingName: string, fp: BuildingFingerprint): void {
  const base: BuildingDataMap[string] =
    map[buildingName] ?? ({ name: buildingName } as BuildingDataMap[string]);
  const rec = base as Record<string, unknown>;
  rec['centerUtm'] = fp.centerUtm;
  rec['outline'] = fp.outline;
  rec['azimuth'] = fp.azimuth;
  rec['footprintArea'] = fp.footprintArea;
  rec['centerGcj02'] = fp.centerGcj02;
  map[buildingName] = base;
}

export interface ImportFloorPayload {
  buildingName: string;
  floorNo: number;
  fileName?: string;
  parsed: DxfParseResult;
  /** 界面可覆盖自动推断的坐标来源 */
  coordSource?: CoordSource;
  /** local 图纸可显式提供变换（AnchorPicker 产出） */
  transform?: FloorTransform;
  /** 层高（米），默认 3.2 */
  height?: number;
  /** DXF 原始文件字节，落盘用（刷新后可重新下载 / 再导入） */
  dxfBytes?: ArrayBuffer;
  /** 版本号：同楼同层重复导入时 >=2 表示「另存为新版本」，floor id 追加 -v{n} */
  version?: number;
}

export const useBuildingStore = defineStore('building', () => {
  /** 当前生效的楼栋属性表（由 App 在加载数据后 setBuildingMap 注入） */
  const buildingMap = ref<BuildingDataMap>(SAMPLE_BUILDING_DATA);
  /** floorKey（${buildingName}#${floorNo}[#${version}]）→ Floor */
  const floors = ref<Record<string, Floor>>({});
  /** Floor.id → Room[] */
  const rooms = ref<Record<string, Room[]>>({});

  // ---- getters ----
  const floorsOf = (buildingName: string): number[] => {
    const out: number[] = [];
    for (const f of Object.values(floors.value)) {
      if (f.buildingName === buildingName) out.push(f.floorNo);
    }
    return [...new Set(out)].sort((a, b) => a - b);
  };

  const hasFloors = (buildingName: string): boolean =>
    Object.values(floors.value).some((f) => f.buildingName === buildingName);

  const getFloor = (buildingName: string, floorNo: number): Floor | undefined =>
    floors.value[floorKey(buildingName, floorNo)];

  const roomsOfFloor = (fid: string): Room[] => rooms.value[fid] ?? [];

  const buildingFingerprint = (buildingName: string): BuildingFingerprint => {
    const base = buildingMap.value[buildingName];
    if (!base) return {};
    const rec = base as Record<string, unknown>;
    const fp: BuildingFingerprint = {};
    if (Array.isArray(rec['centerUtm'])) fp.centerUtm = rec['centerUtm'] as [number, number];
    if (Array.isArray(rec['outline'])) fp.outline = rec['outline'] as [number, number][];
    if (typeof rec['azimuth'] === 'number') fp.azimuth = rec['azimuth'] as number;
    if (typeof rec['footprintArea'] === 'number') fp.footprintArea = rec['footprintArea'] as number;
    if (Array.isArray(rec['centerGcj02'])) fp.centerGcj02 = rec['centerGcj02'] as [number, number];
    return fp;
  };

  const buildingNames = computed(() => Object.keys(buildingMap.value));
  /** 当前生效的完整楼栋属性表（供楼栋匹配等需要遍历全部楼栋的场景） */
  const buildingData = computed<BuildingDataMap>(() => buildingMap.value);

  // ---- actions ----
  function setBuildingMap(map: BuildingDataMap): void {
    buildingMap.value = map;
  }

  /**
   * 把 GLB 模型里实际存在的「建筑节点名」（如 0–25）登记进楼栋表。
   * 仅补充缺失项、保留已有属性（不覆盖真实 GeoJSON / API 数据）。
   * 解决：替换 GLB 后，新模型的建筑节点未进入 buildingMap，
   * 导致 DXF 第 6 步「确认归属」候选列表里找不到当前选中的建筑。
   */
  function registerBuildings(names: string[]): void {
    const map = buildingMap.value;
    let changed = false;
    for (const n of names) {
      if (!n) continue;
      if (!map[n]) {
        map[n] = { name: n } as BuildingDataMap[string];
        changed = true;
      }
    }
    if (changed) buildingMap.value = { ...map };
  }

  function importFloor(payload: ImportFloorPayload): string {
    const { buildingName, floorNo, fileName, parsed } = payload;
    const version = payload.version ?? 1;
    const cs: CoordSource = payload.coordSource ?? parsed.coordSource;
    const unit = parsed.unit;
    const tr: FloorTransform = payload.transform ?? buildDefaultTransform(cs, unit);
    const fid = floorId(buildingName, floorNo, version);
    const key = floorKey(buildingName, floorNo, version);

    const selectedRooms = parsed.rooms.filter((r) => r.selected);
    const selectedPolys = selectedRooms.map((r) => r.polygon);

    // 楼层外轮廓：优先用「楼层外轮廓线」图层（楼栋指纹唯一来源），否则回退房间外包络
    const floorOutlineLocal: Pt[] | null = parsed.floorOutline ? parsed.floorOutline.polygon : null;
    const outline: [number, number][] = floorOutlineLocal
      ? transformPolygon(floorOutlineLocal, tr)
      : (computeFloorOutline(selectedPolys, tr) as [number, number][]);

    // 构建 Room（轮廓 / 质心 / 面积均变换到 UTM 米）
    const roomList: Room[] = selectedRooms.map((r, idx) => {
      const rOutline = transformPolygon(r.polygon, tr);
      const centroid = polygonCentroid(rOutline);
      const areaUtm = polygonArea(rOutline);
      return {
        id: `${fid}-${idx + 1}`,
        floorId: fid,
        code: r.code,
        number: r.number,
        name: r.name,
        dept: r.dept,
        usePurpose: r.usePurpose,
        // 优先用 DXF 文本解析出的使用 / 建筑面积；缺失（=0）时回退 2D 多边形程序算出的面积
        useArea: r.useArea > 0 ? r.useArea : areaUtm,
        useAreaSource: r.useArea > 0 ? 'dxf' : 'geometry',
        buildArea: r.buildArea > 0 ? r.buildArea : areaUtm,
        buildAreaSource: r.buildArea > 0 ? 'dxf' : 'geometry',
        outline: rOutline,
        centroid,
        inspectStatus: r.inspectStatus,
        useStatus: r.useStatus,
        remark: r.remark,
        selected: true,
      };
    });

    const bbox = computeFloorBounds(selectedPolys, tr);
    const roomCount = roomList.length;

    let status: Floor['status'] = 'parsed';
    let errorReason: string | undefined;
    if (roomCount === 0) {
      status = 'failed';
      errorReason = '未识别到房间，或未选择任何房间入库。';
    } else if (parsed.rooms.some((r) => r.inspectStatus === 'highlight')) {
      status = 'partial';
      const cnt = parsed.rooms.filter((r) => r.inspectStatus === 'highlight').length;
      errorReason = `有 ${cnt} 个房间未匹配到文字标签，已标记为需复核；建议在查看器中补全房间号 / 用途。`;
    }

    const floor: Floor = {
      id: fid,
      buildingName,
      floorNo,
      name: `${floorNo}F${version > 1 ? ` v${version}` : ''}`,
      height: payload.height ?? 3.2,
      elevation: (floorNo - 1) * (payload.height ?? 3.2),
      outline,
      roomCount,
      status,
      errorReason,
      // 解析告警（partial / failed 时一并持久化；parsed 时也保留，便于事后排查）
      warnings: parsed.warnings.length ? (parsed.warnings as ParseWarning[]) : undefined,
      dxfFile: fileName,
      coordSource: cs,
      transform: cs === 'local' ? tr : undefined,
    };

    floors.value[key] = floor;
    rooms.value[fid] = roomList;

    // 仅在坐标确为 UTM（或提供了 local→UTM 变换）时写回楼栋指纹。
    // 指纹首选「楼层外轮廓线」多边形，否则回退到房间顶点凸包。
    const canFingerprint = cs === 'utm' || Boolean(payload.transform);
    if (canFingerprint && status !== 'failed') {
      let fp: BuildingFingerprint;
      if (floorOutlineLocal) {
        fp = fingerprintFromOutline(transformPolygon(floorOutlineLocal, tr));
      } else {
        const pts = roomList.flatMap((r) => r.outline);
        fp = estimateFingerprint(pts);
      }
      if (fp.centerUtm) fp.centerGcj02 = utm49nToGcj02(fp.centerUtm[0], fp.centerUtm[1]);
      writeFingerprint(buildingMap.value, buildingName, fp);
    }

    // 落盘：fire-and-forget；浏览器外环境（如单测）IDB 不可用则静默失败，不影响内存态
    const blob =
      payload.dxfBytes
        ? { id: fid, name: fileName ?? `${fid}.dxf`, bytes: payload.dxfBytes, savedAt: Date.now() }
        : undefined;
    void persistence.saveFloor(floor, roomList, blob).catch(reportPersistError);

    return fid;
  }

  function removeFloor(buildingName: string, floorNo: number, version = 1): void {
    const key = floorKey(buildingName, floorNo, version);
    const fid = floorId(buildingName, floorNo, version);
    delete floors.value[key];
    delete rooms.value[fid];
    void persistence.removeFloor(buildingName, floorNo, version).catch(reportPersistError);
  }

  function setRoomUseStatus(fid: string, roomId: string, useStatus: Room['useStatus']): void {
    const list = rooms.value[fid];
    if (!list) return;
    const room = list.find((r) => r.id === roomId);
    if (!room) return;
    room.useStatus = useStatus;
    rooms.value[fid] = [...list];
    void persistence.saveRooms(fid, list).catch(reportPersistError);
  }

  function setRoomSelected(fid: string, roomId: string, selected: boolean): void {
    const list = rooms.value[fid];
    if (!list) return;
    const room = list.find((r) => r.id === roomId);
    if (!room) return;
    room.selected = selected;
    rooms.value[fid] = [...list];
    void persistence.saveRooms(fid, list).catch(reportPersistError);
  }

  /**
   * 补填 / 修订房间字段（查看器「继续补填」调用）。
   * 落盘后，若本层此前为 partial，且全部房间现已字段完整且无需复核，则自动升级为 parsed。
   */
  function updateRoom(
    fid: string,
    roomId: string,
    patch: Partial<
      Pick<
        Room,
        | 'code'
        | 'number'
        | 'name'
        | 'dept'
        | 'usePurpose'
        | 'useArea'
        | 'buildArea'
        | 'useAreaSource'
        | 'buildAreaSource'
        | 'inspectStatus'
        | 'useStatus'
      >
    >,
  ): void {
    const list = rooms.value[fid];
    if (!list) return;
    const room = list.find((r) => r.id === roomId);
    if (!room) return;
    // 手工改了面积、但没显式指定来源时，一律标为人工填写，避免旧来源误导审计
    if (patch.useArea !== undefined && patch.useAreaSource === undefined) room.useAreaSource = 'manual';
    if (patch.buildArea !== undefined && patch.buildAreaSource === undefined) room.buildAreaSource = 'manual';
    Object.assign(room, patch);
    // 触发响应式更新：替换数组引用，使依赖 rooms/displayedRooms 的 computed（房间标签 / 弹窗 / 图块）立即刷新
    rooms.value[fid] = [...list];
    // 补填完整后，若该房间此前因字段缺失被标记为 partial，则恢复 normal
    if (patch.code !== undefined || patch.name !== undefined) {
      if (room.code.trim() !== '' && room.name.trim() !== '' && room.inspectStatus === 'partial') {
        room.inspectStatus = 'normal';
      }
    }
    void persistence.saveRooms(fid, list).catch(reportPersistError);

    // partial 楼层：检查是否仍有待补填 / 待复核房间，已全部补全则升级为 parsed
    const f = Object.values(floors.value).find((x) => x.id === fid);
    if (f && f.status === 'partial') {
      const stillPartial = list.some(
        (r) =>
          r.inspectStatus === 'highlight' ||
          r.inspectStatus === 'warning' ||
          r.inspectStatus === 'partial' ||
          r.code.trim() === '' ||
          r.name.trim() === '',
      );
      if (!stillPartial) {
        f.status = 'parsed';
        f.errorReason = undefined;
        void persistence.saveFloor(f, list).catch(reportPersistError);
      }
    }
  }

  /**
   * 新增一个房间（楼层编辑：在 2.5D 图上拖拽画矩形后调用）。
   * outline 为 UTM 米多边形；质心与面积自动计算，面积缺失时回退几何面积。
   */
  function addRoom(fid: string, init: Partial<Room> & { outline: Pt[] }): string {
    const list = rooms.value[fid] ?? [];
    const outline = init.outline;
    const centroid = polygonCentroid(outline);
    const area = polygonArea(outline);
    const idx = list.length + 1;
    const code = init.code ?? `新房间${idx}`;
    const newRoom: Room = {
      id: init.id ?? `${fid}-r${Date.now()}`,
      floorId: fid,
      code,
      number: init.number ?? code,
      name: init.name ?? '新房间',
      dept: init.dept ?? '',
      usePurpose: init.usePurpose ?? '',
      useArea: init.useArea && init.useArea > 0 ? init.useArea : area,
      useAreaSource: init.useAreaSource ?? (init.useArea && init.useArea > 0 ? 'manual' : 'geometry'),
      buildArea: init.buildArea && init.buildArea > 0 ? init.buildArea : area,
      buildAreaSource: init.buildAreaSource ?? (init.buildArea && init.buildArea > 0 ? 'manual' : 'geometry'),
      outline,
      centroid,
      inspectStatus: init.inspectStatus ?? 'normal',
      useStatus: init.useStatus ?? '',
      selected: true,
    };
    rooms.value[fid] = [...list, newRoom];
    const f = Object.values(floors.value).find((x) => x.id === fid);
    if (f) {
      f.roomCount = rooms.value[fid].length;
      void persistence.saveFloor(f, rooms.value[fid]).catch(reportPersistError);
    }
    void persistence.saveRooms(fid, rooms.value[fid]).catch(reportPersistError);
    return newRoom.id;
  }

  /**
   * 还原某楼层房间列表（楼层编辑「取消」/ 未点「完成」直接关闭时调用）。
   * 用编辑开始前快照的数组整体覆盖，回滚本次编辑里所有 新增/删除/合并/移动/缩放 的改动。
   */
  function restoreRooms(fid: string, list: Room[]): void {
    rooms.value[fid] = list;
    const f = Object.values(floors.value).find((x) => x.id === fid);
    if (f) {
      f.roomCount = list.length;
      void persistence.saveFloor(f, list).catch(reportPersistError);
    }
    void persistence.saveRooms(fid, list).catch(reportPersistError);
  }

  /** 删除若干房间（楼层编辑：勾选后删除）。 */
  function deleteRooms(fid: string, ids: string[]): void {
    const list = rooms.value[fid];
    if (!list) return;
    const set = new Set(ids);
    rooms.value[fid] = list.filter((r) => !set.has(r.id));
    const f = Object.values(floors.value).find((x) => x.id === fid);
    if (f) {
      f.roomCount = rooms.value[fid].length;
      void persistence.saveFloor(f, rooms.value[fid]).catch(reportPersistError);
    }
    void persistence.saveRooms(fid, rooms.value[fid]).catch(reportPersistError);
  }

  /**
   * 更新房间几何（楼层编辑：拖拽移动 / 缩放房间轮廓后实时调用）。
   * 重算质心与面积；面积字段为空时回退几何面积，已填写则保留。
   */
  function updateRoomGeometry(fid: string, roomId: string, outline: Pt[]): void {
    const list = rooms.value[fid];
    if (!list) return;
    const room = list.find((r) => r.id === roomId);
    if (!room) return;
    const area = polygonArea(outline);
    room.outline = outline;
    room.centroid = polygonCentroid(outline);
    // 只有「原本没填面积」才回退到几何值并标注来源；已填面积保留原口径（人工 / DXF / 拆分等）
    if (!room.useArea || room.useArea <= 0) {
      room.useArea = area;
      room.useAreaSource = 'geometry';
    }
    if (!room.buildArea || room.buildArea <= 0) {
      room.buildArea = area;
      room.buildAreaSource = 'geometry';
    }
    rooms.value[fid] = [...list];
    void persistence.saveRooms(fid, list).catch(reportPersistError);
  }

  /**
   * 顶点拖拽专用（2.5D 平面图改形）：按新轮廓强制重算使用面积并标注「图形计算」。
   * 与 updateRoomGeometry 的区别：后者保留已填面积（适合整房平移），
   * 顶点改形＝边界真的变了，面积必须跟着变，否则出现「图形变了数字没变」。
   * 建筑面积若小于新使用面积则同步补足，避免「使用 > 建筑」非法口径。
   */
  function applyVertexResize(fid: string, roomId: string, outline: Pt[]): void {
    const list = rooms.value[fid];
    if (!list) return;
    const room = list.find((r) => r.id === roomId);
    if (!room) return;
    if (outline.length < 3) return;
    const area = polygonArea(outline);
    room.outline = outline;
    room.centroid = polygonCentroid(outline);
    room.useArea = area;
    room.useAreaSource = 'geometry';
    if (!room.buildArea || room.buildArea < area) {
      room.buildArea = area;
      room.buildAreaSource = 'geometry';
    }
    rooms.value[fid] = [...list];
    void persistence.saveRooms(fid, list).catch(reportPersistError);
  }

  /**
   * 合并多个房间为一个（楼层编辑：多选后合并）。
   * 合并轮廓取各房轮廓在对齐坐标系下的包围盒（见 geometry.mergeRectOutlines）。
   * 面积：包围盒面积会虚大（两房深度不一致时含「空缺」区），故改为逐房求和——
   * 每房优先取已填面积，未填（≤0）时回退该房轮廓的几何面积，保证合并值 = 原各房之和。
   * 房号 / 名称留空：由用户在合并后弹出的信息表单中自行填写，不再默认继承第一个房间的「101」。
   */
  /** 合并/拆分时可由弹窗预填的房间资料字段。
   *  轮廓/中心点等几何字段仍由 store 计算；面积允许弹窗覆盖（拆分时可逐间重设使用/建筑面积）。 */
  type RoomInfoPatch = Partial<
    Pick<
      Room,
      | 'code'
      | 'number'
      | 'name'
      | 'dept'
      | 'usePurpose'
      | 'useStatus'
      | 'useArea'
      | 'buildArea'
      | 'useAreaSource'
      | 'buildAreaSource'
    >
  >;

  function mergeRooms(fid: string, ids: string[], info?: RoomInfoPatch): string | null {
    const list = rooms.value[fid];
    if (!list || ids.length < 2) return null;
    const sel = list.filter((r) => ids.includes(r.id));
    if (sel.length < 2) return null;
    const outline = mergeRectOutlines(sel.map((r) => r.outline));
    const centroid = polygonCentroid(outline);
    const partArea = (r: Room, key: 'useArea' | 'buildArea'): number =>
      r[key] > 0 ? r[key] : polygonArea(r.outline);
    const useArea = sel.reduce((s, r) => s + partArea(r, 'useArea'), 0);
    const buildArea = sel.reduce((s, r) => s + partArea(r, 'buildArea'), 0);
    const merged: Room = {
      id: `${fid}-m${Date.now()}`,
      floorId: fid,
      // 弹窗预填的房号/名称等参数优先；未传时保持旧的留空行为（由合并后表单再填）。
      code: info?.code ?? '',
      number: info?.number ?? '',
      name: info?.name ?? '',
      dept: info?.dept ?? '',
      usePurpose: info?.usePurpose ?? '',
      useArea,
      buildArea,
      // 合并面积 = 各原房面积求和，来源标为「合并汇总」，便于审计区分于图纸面积
      useAreaSource: 'merge',
      buildAreaSource: 'merge',
      outline,
      centroid,
      inspectStatus: 'normal',
      useStatus: info?.useStatus ?? '',
      selected: true,
    };
    rooms.value[fid] = list.filter((r) => !ids.includes(r.id)).concat(merged);
    const f = Object.values(floors.value).find((x) => x.id === fid);
    if (f) {
      f.roomCount = rooms.value[fid].length;
      void persistence.saveFloor(f, rooms.value[fid]).catch(reportPersistError);
    }
    void persistence.saveRooms(fid, rooms.value[fid]).catch(reportPersistError);
    return merged.id;
  }

  /**
   * 把一个房间拆成多个（楼层编辑：选中 1 间 → 选份数与排列方向）。
   * outlines 由组件按网格子矩形算好后传入，这里只负责替换房间实体与持久化。
   *  - 面积按份数平分（原房已填面积优先，未填则回退轮廓几何面积），避免拆完每间仍显示整间面积；
   *  - 房号 / 名称加 -1 / -2… 后缀避免重号，用户可在「编辑资料」里逐间改；
   *  - 部门 / 用途 / 业务状态 / 审图状态继承原房（物理分割通常仍归同一部门）。
   */
  function splitRoom(fid: string, roomId: string, outlines: Pt[][], infos?: RoomInfoPatch[]): string[] {
    const list = rooms.value[fid];
    const src = list?.find((r) => r.id === roomId);
    if (!list || !src || outlines.length < 2) return [];
    const n = outlines.length;
    const base = src.code || src.number || '新房间';
    const stamp = Date.now();
    const parts: Room[] = outlines.map((outline, i) => {
      const area = polygonArea(outline);
      const suffix = `-${i + 1}`;
      const defaultCode = `${base}${suffix}`;
      // 弹窗可按子房逐间预填房号/名称等参数；未提供或某字段留空时回退到旧的自动命名 / 继承原房。
      const info = infos?.[i];
      const code = info?.code || defaultCode;
      return {
        id: `${fid}-s${stamp}-${i}`,
        floorId: fid,
        code,
        number: info?.number || code,
        name: info?.name ?? (src.name ? `${src.name}${suffix}` : ''),
        dept: info?.dept ?? src.dept,
        usePurpose: info?.usePurpose ?? src.usePurpose,
        // 弹窗逐间填写的面积优先；未填（undefined）仍按原来的平分逻辑，向后兼容。
        useArea: info?.useArea && info.useArea > 0 ? info.useArea : (src.useArea > 0 ? src.useArea / n : area),
        useAreaSource: info?.useAreaSource ?? 'split',
        buildArea: info?.buildArea && info.buildArea > 0 ? info.buildArea : (src.buildArea > 0 ? src.buildArea / n : area),
        buildAreaSource: info?.buildAreaSource ?? 'split',
        outline,
        centroid: polygonCentroid(outline),
        inspectStatus: src.inspectStatus,
        useStatus: info?.useStatus ?? src.useStatus,
        selected: true,
      };
    });
    rooms.value[fid] = list.filter((r) => r.id !== roomId).concat(parts);
    const f = Object.values(floors.value).find((x) => x.id === fid);
    if (f) {
      f.roomCount = rooms.value[fid].length;
      void persistence.saveFloor(f, rooms.value[fid]).catch(reportPersistError);
    }
    void persistence.saveRooms(fid, rooms.value[fid]).catch(reportPersistError);
    return parts.map((p) => p.id);
  }

  /**
   * 启动恢复：把持久化读出的楼层 / 房间 / 楼栋指纹合并进内存态。
   * 调用时机在「播种样例数据」之后，故持久化数据会覆盖样例中的同名项。
   */
  function applyPersisted(state: LoadedState): void {
    for (const f of state.floors) {
      // 主键必须与 importFloor 保持一致：用 floorKey（buildingName#floorNo[#version]），
      // 而非 floor.id（buildingName-FfloorNo[-v{n}]）。否则 getFloor 按 floorKey 反查会落空，
      // 表现为「楼层列表有楼栋、但打开后显示『暂无房间数据』」（刷新/重启后必现）。
      let version = 1;
      const m = /-v(\d+)$/.exec(f.id);
      if (m) version = Number(m[1]);
      floors.value[floorKey(f.buildingName, f.floorNo, version)] = f;
    }
    for (const [fid, list] of Object.entries(state.roomsByFloor)) {
      rooms.value[fid] = list;
    }
    for (const [bn, fp] of Object.entries(state.fingerprints)) {
      const has =
        !!fp &&
        (!!fp.centerUtm || !!fp.outline || fp.azimuth != null || fp.footprintArea != null || !!fp.centerGcj02);
      if (has) writeFingerprint(buildingMap.value, bn, fp);
    }
  }

  /**
   * 用「楼层外轮廓指纹」在楼栋库中匹配楼栋。
   * 仅在坐标为 UTM（可直接算出 UTM 指纹）或已提供 local→UTM 变换时才有意义。
   */
  function matchByFingerprint(fp: Fingerprint): MatchResult {
    return matchBuildings(fp, buildingMap.value);
  }

  return {
    buildingMap,
    floors,
    rooms,
    buildingNames,
    buildingData,
    floorsOf,
    hasFloors,
    getFloor,
    roomsOfFloor,
    buildingFingerprint,
    setBuildingMap,
    registerBuildings,
    importFloor,
    removeFloor,
    /** 计算同楼同层下一个可用版本号（同楼同层已存在时用于「另存为新版本」） */
    nextVersion: (buildingName: string, floorNo: number) =>
      computeNextVersion(floors.value, buildingName, floorNo),
    setRoomUseStatus,
    setRoomSelected,
    updateRoom,
    addRoom,
    restoreRooms,
    deleteRooms,
    updateRoomGeometry,
    applyVertexResize,
    mergeRooms,
    splitRoom,
    applyPersisted,
    matchByFingerprint,
  };
});
