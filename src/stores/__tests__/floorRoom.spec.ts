import { beforeEach, describe, expect, it } from 'vitest';
import { computed, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { useBuildingStore } from '../building';
import { parseDxfToResult } from '../../utils/dxfParser';
import { SAMPLE_DXF } from '../../mock/mockData';

beforeEach(() => setActivePinia(createPinia()));

const transform = { offset: [440000, 4100000] as [number, number], rotation: 0, scale: 0.001 };

describe('building store', () => {
  it('importFloor 构建楼层与房间并写回楼栋指纹', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '教学楼', 1);
    const fid = store.importFloor({
      buildingName: '教学楼',
      floorNo: 1,
      fileName: 'a.dxf',
      parsed,
      coordSource: 'local',
      transform,
    });
    expect(fid).toBe('教学楼-F1');
    expect(store.floorsOf('教学楼')).toContain(1);
    expect(store.getFloor('教学楼', 1)?.status).toBe('parsed');
    expect(store.roomsOfFloor(fid).length).toBe(2);

    const fp = store.buildingFingerprint('教学楼');
    expect(fp.centerUtm).toBeDefined();
    expect(fp.centerUtm![0]).toBeCloseTo(440006, 0);
    expect(fp.footprintArea).toBeGreaterThan(0);
  });

  it('selected=false 的房间在入库时被剔除', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '教学楼', 1);
    parsed.rooms[0].selected = false;
    const fid = store.importFloor({
      buildingName: '教学楼',
      floorNo: 1,
      parsed,
      coordSource: 'local',
      transform,
    });
    expect(store.roomsOfFloor(fid).length).toBe(1);
  });

  it('removeFloor 删除楼层与房间', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '教学楼', 1);
    store.importFloor({ buildingName: '教学楼', floorNo: 1, parsed, coordSource: 'local', transform });
    store.removeFloor('教学楼', 1);
    expect(store.hasFloors('教学楼')).toBe(false);
  });

  it('UTM 图纸确认入库时直接写回指纹', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '图书馆', 1);
    store.importFloor({ buildingName: '图书馆', floorNo: 1, parsed, coordSource: 'utm' });
    expect(store.buildingFingerprint('图书馆').centerUtm).toBeDefined();
  });

  it('预览确认阶段补填 / 修正的 6 字段随入库写回', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '实验楼', 1);
    const r = parsed.rooms[0];
    r.code = '101';
    r.number = '101';
    r.name = '保卫处办公室';
    r.dept = '保卫处';
    r.useArea = 12.5;
    r.buildArea = 15.2;
    const fid = store.importFloor({
      buildingName: '实验楼',
      floorNo: 1,
      parsed,
      coordSource: 'local',
      transform,
    });
    const room = store.roomsOfFloor(fid)[0];
    expect(room.code).toBe('101');
    expect(room.number).toBe('101');
    expect(room.name).toBe('保卫处办公室');
    expect(room.dept).toBe('保卫处');
    expect(room.useArea).toBeCloseTo(12.5, 5);
    expect(room.buildArea).toBeCloseTo(15.2, 5);
  });

  it('同楼同层重复导入：version 产生 -v{n} 楼层 id 且不覆盖 v1', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '教学楼', 3);
    const fid1 = store.importFloor({ buildingName: '教学楼', floorNo: 3, parsed, coordSource: 'local', transform });
    expect(fid1).toBe('教学楼-F3');
    expect(store.getFloor('教学楼', 3)?.id).toBe('教学楼-F3');

    const v = store.nextVersion('教学楼', 3);
    expect(v).toBe(2);
    const fid2 = store.importFloor({ buildingName: '教学楼', floorNo: 3, parsed, coordSource: 'local', transform, version: v });
    expect(fid2).toBe('教学楼-F3-v2');
    // 两个版本并存，互不影响
    expect(store.getFloor('教学楼', 3)?.id).toBe('教学楼-F3');
    expect(store.roomsOfFloor('教学楼-F3-v2').length).toBe(2);
    expect(store.nextVersion('教学楼', 3)).toBe(3);
  });

  it('partial 楼层：status=partial，errorReason 与 warnings 一并随楼层持久化', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '图书馆', 1);
    // 一个房间未匹配到文字标签 → inspectStatus=highlight → partial
    parsed.rooms[0].inspectStatus = 'highlight';
    parsed.warnings.push({ code: 'W-TEST', level: 'warn', message: '测试告警' });
    const fid = store.importFloor({ buildingName: '图书馆', floorNo: 1, parsed, coordSource: 'local', transform });
    const f = store.getFloor('图书馆', 1)!;
    expect(f.status).toBe('partial');
    expect(f.errorReason).toBeTruthy();
    expect(f.warnings?.some((w) => w.code === 'W-TEST')).toBe(true);
  });

  it('failed 楼层（无选中房间）：仍落库且带 errorReason 与 warnings', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '图书馆', 2);
    parsed.rooms.forEach((r) => (r.selected = false));
    parsed.warnings.push({ code: 'W-FAIL', level: 'warn', message: '无房间' });
    const fid = store.importFloor({ buildingName: '图书馆', floorNo: 2, parsed, coordSource: 'local', transform });
    const f = store.getFloor('图书馆', 2)!;
    expect(f.status).toBe('failed');
    expect(f.errorReason).toBeTruthy();
    expect(f.warnings?.some((w) => w.code === 'W-FAIL')).toBe(true);
    expect(store.roomsOfFloor(fid).length).toBe(0);
  });

  it('updateRoom 补填字段并自动将 partial 楼层升级为 parsed', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '图书馆', 1);
    // 一个房间未匹配到文字标签 → 整层 partial
    parsed.rooms[0].inspectStatus = 'highlight';
    const fid = store.importFloor({ buildingName: '图书馆', floorNo: 1, parsed, coordSource: 'local', transform });
    expect(store.getFloor('图书馆', 1)!.status).toBe('partial');

    const room = store.roomsOfFloor(fid)[0];
    store.updateRoom(fid, room.id, {
      code: '101',
      name: '控制室',
      useArea: 18.5,
      buildArea: 20.1,
      inspectStatus: 'normal',
    });

    const updated = store.roomsOfFloor(fid)[0];
    expect(updated.code).toBe('101');
    expect(updated.name).toBe('控制室');
    expect(updated.useArea).toBeCloseTo(18.5, 5);
    expect(updated.buildArea).toBeCloseTo(20.1, 5);
    expect(updated.inspectStatus).toBe('normal');
    // 全部房间均已字段完整且无需复核 → 自动升级为 parsed
    expect(store.getFloor('图书馆', 1)!.status).toBe('parsed');
    expect(store.getFloor('图书馆', 1)!.errorReason).toBeUndefined();
  });

  it('updateRoom 修改字段后触发依赖 roomsOfFloor 的 computed 刷新（响应式回归）', async () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '化学楼', 1);
    const fid = store.importFloor({ buildingName: '化学楼', floorNo: 1, parsed, coordSource: 'local', transform });
    const room = store.roomsOfFloor(fid)[0];
    // 模拟视图层对房间字段的依赖（楼层图标签 / 弹窗 直接读 roomsOfFloor 派生值）
    const nameC = computed(() => store.roomsOfFloor(fid).find((r) => r.id === room.id)?.name);
    expect(nameC.value).toBe(room.name);

    store.updateRoom(fid, room.id, { name: '响应式测试名' });
    await nextTick();

    // 修复前：in-place 修改数组元素不会替换数组引用，computed 不重算，nameC 仍为旧值；
    // 修复后：updateRoom 末尾 rooms.value[fid] = [...list]，computed 立即反映新名称。
    expect(nameC.value).toBe('响应式测试名');
  });

  it('刷新后（applyPersisted）仍可按楼栋+楼层反查到房间', () => {
    // 回归：applyPersisted 曾用 floor.id（教学楼-F1）作主键，而 getFloor 按
    // floorKey（教学楼#1）反查，导致刷新/重启后楼层列表有、但打开显示「暂无房间数据」。
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '教学楼', 1);
    const fid = store.importFloor({
      buildingName: '教学楼',
      floorNo: 1,
      fileName: 'a.dxf',
      parsed,
      coordSource: 'local',
      transform,
    });
    const rooms = store.roomsOfFloor(fid);
    expect(rooms.length).toBeGreaterThan(0);

    // 模拟 IndexedDB 恢复：floors 记录以 f.id 为存储键进入 applyPersisted
    store.applyPersisted({
      floors: [{ ...store.getFloor('教学楼', 1)! }],
      roomsByFloor: { [fid]: rooms },
      fingerprints: {},
    });

    // 关键回归断言：getFloor 必须能按 buildingName+floorNo 反查（主键已由 applyPersisted 规整为 floorKey）
    expect(store.getFloor('教学楼', 1)?.id).toBe(fid);
    expect(store.floorsOf('教学楼')).toContain(1);
    expect(store.roomsOfFloor(fid).length).toBe(rooms.length);
  });

  it('面积来源随入库、新增、拆分、合并、手工修订一并落库', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '教学楼', 1);
    // 第一间带 DXF 文本面积，第二间留空回退几何面积
    parsed.rooms[0].useArea = 12;
    parsed.rooms[0].buildArea = 15;
    parsed.rooms[1].useArea = 0;
    parsed.rooms[1].buildArea = 0;
    const fid = store.importFloor({
      buildingName: '教学楼',
      floorNo: 1,
      parsed,
      coordSource: 'local',
      transform,
    });
    const imported = store.roomsOfFloor(fid);
    expect(imported[0].useAreaSource).toBe('dxf');
    expect(imported[0].buildAreaSource).toBe('dxf');
    expect(imported[1].useAreaSource).toBe('geometry');
    expect(imported[1].buildAreaSource).toBe('geometry');

    store.updateRoom(fid, imported[0].id, { useArea: 13 });
    expect(store.roomsOfFloor(fid)[0].useAreaSource).toBe('manual');

    const addedId = store.addRoom(fid, {
      outline: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    });
    const added = store.roomsOfFloor(fid).find((r) => r.id === addedId)!;
    expect(added.useAreaSource).toBe('geometry');
    expect(added.buildAreaSource).toBe('geometry');

    const splitIds = store.splitRoom(
      fid,
      addedId,
      [
        [
          [0, 0],
          [5, 0],
          [5, 10],
          [0, 10],
        ],
        [
          [5, 0],
          [10, 0],
          [10, 10],
          [5, 10],
        ],
      ],
    );
    expect(splitIds.length).toBe(2);
    splitIds.forEach((id) => {
      const part = store.roomsOfFloor(fid).find((r) => r.id === id)!;
      expect(part.useAreaSource).toBe('split');
      expect(part.buildAreaSource).toBe('split');
    });

    const mergedId = store.mergeRooms(fid, splitIds);
    const merged = store.roomsOfFloor(fid).find((r) => r.id === mergedId)!;
    expect(merged.useAreaSource).toBe('merge');
    expect(merged.buildAreaSource).toBe('merge');
  });

  it('applyVertexResize 按新轮廓强制重算面积并标来源 geometry', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '教学楼', 1);
    const fid = store.importFloor({
      buildingName: '教学楼',
      floorNo: 1,
      fileName: 'a.dxf',
      parsed,
      coordSource: 'local',
      transform,
    });
    const room = store.roomsOfFloor(fid)[0]!;
    // 原本面积来自 DXF（非 geometry）；拖大轮廓后强制按几何重算
    const big: [number, number][] = [
      [0, 0],
      [20, 0],
      [20, 10],
      [0, 10],
    ]; // 面积 200㎡（局部坐标 unit：scale=0.001 → 但此处直接测 outline 面积口径）
    store.applyVertexResize(fid, room.id, big);
    const updated = store.roomsOfFloor(fid).find((r) => r.id === room.id)!;
    expect(updated.outline).toEqual(big);
    expect(updated.useArea).toBeCloseTo(200, 6);
    expect(updated.useAreaSource).toBe('geometry');
    // 建筑面积原先若小于新使用面积，应被同步补足，避免「使用 > 建筑」
    expect(updated.buildArea).toBeGreaterThanOrEqual(updated.useArea);
    expect(updated.centroid[0]).toBeCloseTo(10, 6);
    expect(updated.centroid[1]).toBeCloseTo(5, 6);
  });

  it('导入回调可按 floorId 反查楼层并取得真实 DXF 文件名（楼层表格回写的数据契约）', () => {
    const store = useBuildingStore();
    const parsed = parseDxfToResult(SAMPLE_DXF, '教学楼', 2);
    const realName = '教学楼-2层-实测图纸.dxf';
    const fid = store.importFloor({
      buildingName: '教学楼',
      floorNo: 2,
      fileName: realName,
      parsed,
      coordSource: 'local',
      transform,
    });
    // SceneView.onImportImported 收到 { buildingName, floorIds:[fid] }，
    // 用 Object.values(floors).find(f => f.id === fid) 反查——验证该契约成立
    const importedFloors = Object.values(store.floors).filter((f) => f.id === fid);
    expect(importedFloors).toHaveLength(1);
    expect(importedFloors[0].buildingName).toBe('教学楼');
    expect(importedFloors[0].floorNo).toBe(2);
    expect(importedFloors[0].dxfFile).toBe(realName);
  });
});
