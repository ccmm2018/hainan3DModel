/**
 * 演示校区数据（代码派生，不落地到 geojson）。
 *
 * 背景：三维模型上有 36 栋可点击建筑（buildingNodeNames），而台账只录入了 6 栋业务楼。
 * 为让「校区 → 楼栋 → 房间」层级与模型一致，这里按模型节点清单派生：
 *   - 主校区：36 栋模型楼（显示名取 buildingNameAliases，重复别名追加节点号保证唯一）
 *   - 东校区 / 西校区：各 2 栋纯演示楼（无三维模型，仅台账）
 *
 * 这是演示数据，界面必须保留「示例数据」角标；替换真实台账时移除本模块即可。
 */

import { resolveBizCategory, type BuildingDataMap, type BuildingProps } from './buildingData';
import type { Room, RoomDataMap, RoomStatus } from './roomData';

/** 演示校区楼栋：东校区 2 栋 + 西校区 2 栋 */
const DEMO_EXTRA_BUILDINGS: Array<{ name: string; campus: string }> = [
  { name: '东校区教学楼', campus: '东校区' },
  { name: '东校区实训楼', campus: '东校区' },
  { name: '西校区学生公寓', campus: '西校区' },
  { name: '西校区食堂', campus: '西校区' },
];

/** 每栋演示楼的层数与每层房间数 */
const FLOORS_PER_BUILDING = 2;
const ROOMS_PER_FLOOR = 6;

const STATUSES: RoomStatus[] = ['occupied', 'vacant', 'noaccess'];
const PURPOSES = ['教学用房', '办公用房', '实验实训用房', '生活服务用房'];
const DEPARTMENTS = ['教务处', '侦查系', '后勤保障处', '学生工作处'];
const ROOM_NAMES = ['普通教室', '办公室', '研讨室', '实验室', '宿舍', '餐厅'];

/** 显示名去重：重复的别名（如 4 栋「警体综合训练馆」）追加节点号，保证 36 栋互不重名 */
function uniqueModelNames(nodeNames: string[], aliases: Record<string, string>): Map<string, string> {
  const count = new Map<string, number>();
  for (const node of nodeNames) {
    const base = aliases[node] ?? node;
    count.set(base, (count.get(base) ?? 0) + 1);
  }
  const out = new Map<string, string>();
  for (const node of nodeNames) {
    const base = aliases[node] ?? node;
    out.set(node, (count.get(base) ?? 0) > 1 ? `${base} (${node})` : base);
  }
  return out;
}

export interface DemoCampusData {
  buildings: BuildingDataMap;
  rooms: RoomDataMap;
}

/**
 * 生成演示校区楼栋档案 + 房间台账。
 * @param nodeNames 模型可点击建筑节点名（config.buildingNodeNames）
 * @param aliases 节点显示名映射（config.buildingNameAliases）
 */
export function buildDemoCampusData(
  nodeNames: string[],
  aliases: Record<string, string>,
): DemoCampusData {
  const names = uniqueModelNames(nodeNames, aliases);
  const buildings: BuildingDataMap = {};
  const rooms: RoomDataMap = {};

  const addBuilding = (name: string, campus: string, seed: number): void => {
    const meta = resolveBizCategory({ name });
    const floorCount = FLOORS_PER_BUILDING;
    const roomCount = floorCount * ROOMS_PER_FLOOR;
    buildings[name] = {
      name,
      campus,
      category: 'building',
      bizCategory: meta.id,
      department: DEPARTMENTS[seed % DEPARTMENTS.length],
      totalFloors: floorCount,
      roomCount,
      buildingArea: roomCount * 32,
      usableArea: roomCount * 26,
      description: '演示数据（模型派生，非真实台账）',
    } satisfies BuildingProps;

    const list: Room[] = [];
    for (let f = 1; f <= floorCount; f++) {
      for (let r = 1; r <= ROOMS_PER_FLOOR; r++) {
        const idx = f * 10 + r + seed;
        const status: RoomStatus = STATUSES[idx % STATUSES.length];
        const area = 20 + (idx % 5) * 4;
        const assigned = status !== 'vacant';
        list.push({
          id: `${name}-${f}${String(r).padStart(2, '0')}`,
          roomNo: `${f}${String(r).padStart(2, '0')}`,
          roomName: ROOM_NAMES[idx % ROOM_NAMES.length],
          building: name,
          floor: f,
          status,
          area,
          areaSource: 'import',
          buildingArea: Math.round(area * 1.25),
          buildingAreaSource: 'import',
          department: DEPARTMENTS[(idx + 1) % DEPARTMENTS.length],
          purpose: PURPOSES[idx % PURPOSES.length],
          user: assigned ? '演示用户' : '待分配',
          remark: '演示数据，仅用于展示校区层级',
        });
      }
    }
    rooms[name] = list;
  };

  // 主校区：36 栋模型楼
  nodeNames.forEach((node, i) => addBuilding(names.get(node) ?? node, '主校区', i));
  // 东 / 西校区：各 2 栋纯演示楼
  DEMO_EXTRA_BUILDINGS.forEach((b, i) => addBuilding(b.name, b.campus, nodeNames.length + i));

  return { buildings, rooms };
}
