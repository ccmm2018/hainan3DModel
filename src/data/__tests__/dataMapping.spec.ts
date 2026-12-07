import { describe, it, expect } from 'vitest';
import buildingsRaw from '../../../public/data/buildings.geojson?raw';
import roomsRaw from '../../../public/data/rooms.geojson?raw';
import { loadRoomDataFromGeoJSON } from '../roomData';
import { loadBuildingDataFromGeoJSON } from '../buildingData';

describe('后端数据映射：归一化结果不得被原始属性覆盖', () => {
  it('房间状态支持中文/数字键，面积楼层转成数值，扩展字段保留', () => {
    const map = loadRoomDataFromGeoJSON({
      type: 'FeatureCollection',
      features: [
        { properties: { building: '教学楼', roomNo: '101', status: '使用中', area: '64.5', floor: '3', purpose: '阶梯教室', customTag: 'X' } },
        { properties: { building: '教学楼', roomNo: '102', status: '1', area: 40, floor: 2 } },
        { properties: { building: '实验楼', roomNo: '201', status: 'unassigned_area', area: 55, floor: 1 } },
      ],
    });
    const a = map['教学楼'][0];
    expect(a.status).toBe('occupied');
    expect(a.area).toBe(64.5);
    expect(a.floor).toBe(3);
    expect(a.roomNo).toBe('101');
    expect((a as any).customTag).toBe('X');
    expect(map['教学楼'][1].status).toBe('occupied');
    expect(map['实验楼'][0].status).toBe('unassigned');
  });

  it('楼栋数值字段统一为 number，扩展字段保留', () => {
    const map = loadBuildingDataFromGeoJSON({
      type: 'FeatureCollection',
      features: [{
        properties: { name: '教学楼', campus: '主校区', totalFloors: '6', roomCount: '48', buildingArea: '12800', usableArea: '10240', newField: 'keep' },
      }],
    });
    expect(map['教学楼'].campus).toBe('主校区');
    expect((map['教学楼'] as any).newField).toBe('keep');
    expect(map['教学楼'].totalFloors).toBe(6);
    expect(map['教学楼'].roomCount).toBe(48);
    expect(map['教学楼'].buildingArea).toBe(12800);
    expect(map['教学楼'].usableArea).toBe(10240);
  });
});

describe('演示数据完整性：字段不留空，业务可串联', () => {
  const buildings = (JSON.parse(buildingsRaw) as any).features.map((f: any) => f.properties);
  const rooms = (JSON.parse(roomsRaw) as any).features.map((f: any) => f.properties);

  it('楼栋档案的建造信息与实景图均已录入，房间数与台账一致', () => {
    const required = ['name', 'campus', 'department', 'managementDept', 'description',
      'buildYear', 'structureType', 'completionDate', 'designUnit', 'builder', 'propertyOwner', 'image'];
    for (const b of buildings) {
      for (const key of required) expect(String(b[key] ?? '').trim(), `${b.name}.${key}`).not.toBe('');
      expect(String(b.image).startsWith('/images/buildings/'), `${b.name} 实景图路径`).toBe(true);
      const count = rooms.filter((r: any) => r.building === b.name).length;
      expect(b.roomCount, `${b.name} 房间数`).toBe(count);
    }
  });

  it('房间台账的具体名称与业务用途分列，管理/使用字段全部有值', () => {
    const allowed = ['教学用房', '办公用房', '实验实训用房', '图书阅览用房', '体育训练用房', '生活服务用房', '餐饮服务用房'];
    const buildingNames = new Set(buildings.map((b: any) => b.name));
    for (const r of rooms) {
      expect(buildingNames.has(r.building), r.building).toBe(true);
      for (const key of ['roomNo', 'roomName', 'purpose', 'department', 'managementDept', 'user', 'remark', 'id']) {
        expect(String(r[key] ?? '').trim(), `${r.building}/${r.roomNo}.${key}`).not.toBe('');
      }
      expect(allowed, r.purpose).toContain(r.purpose);
      expect(r.roomName, '具体房间名称不能与业务用途同名').not.toBe(r.purpose);
      expect(r.buildingArea, '建筑面积不低于使用面积').toBeGreaterThanOrEqual(r.area);
      expect(Number.isFinite(Number(r.floor))).toBe(true);
    }
  });
});
