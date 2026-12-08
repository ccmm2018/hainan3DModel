// @vitest-environment jsdom
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import CampusStatsDialog from '../CampusStatsDialog.vue';
import { SAMPLE_BUILDING_DATA, BUILDING_CATEGORIES, resolveBizCategory } from '../../data/buildingData';
import { SAMPLE_ROOM_DATA } from '../../data/roomData';
import { buildDemoCampusData } from '../../data/demoCampusData';
import { DEFAULT_SCENE_CONFIG } from '../../config/mapConfig';

const DEMO = buildDemoCampusData(
  DEFAULT_SCENE_CONFIG.buildingNodeNames,
  DEFAULT_SCENE_CONFIG.buildingNameAliases,
);

// jsdom 无 canvas 上下文：ECharts 在组件内已按环境跳过初始化；这里再兜底避免 zrender 异步报错
beforeAll(() => {
  (HTMLCanvasElement.prototype as any).getContext = () => null;
});

describe('CampusStatsDialog 方案二：左侧导航 + 房间分类 + 详情弹窗', () => {
  function mountDialog() {
    return mount(CampusStatsDialog, {
      props: {
        buildings: DEMO.buildings,
        rooms: DEMO.rooms,
        modelBuildings: DEFAULT_SCENE_CONFIG.buildingNodeNames.length,
        businessReady: true,
        hasDemoData: true,
      },
    });
  }
  /** 点三级树里指定楼栋节点：先确保"全部"校区展开，再点楼栋 */
  async function clickTreeBuilding(w: any, name: string) {
    if (!w.findAll('.csd-tree__row--building').length) {
      const allCampus = w.findAll('.csd-tree__row--campus').find((r: any) => r.find('.csd-tree__name').text() === '全部')!;
      await allCampus.find('.csd-tree__toggle').trigger('click');
      await nextTick();
    }
    const row = w.findAll('.csd-tree__row--building').find((r: any) => r.find('.csd-tree__name').text() === name);
    if (!row) throw new Error(`树中未找到楼栋：${name}`);
    await row.find('.csd-tree__label').trigger('click');
    await nextTick();
  }

  it('演示校区：模型 36 栋归主校区，东/西校区各 2 栋演示楼', () => {
    expect(DEFAULT_SCENE_CONFIG.buildingNodeNames.length).toBe(36);
    expect(Object.keys(DEMO.buildings).length).toBe(40);
    const main = Object.values(DEMO.buildings).filter((b) => b.campus === '主校区');
    const east = Object.values(DEMO.buildings).filter((b) => b.campus === '东校区');
    const west = Object.values(DEMO.buildings).filter((b) => b.campus === '西校区');
    expect(main.length).toBe(36);
    expect(east.length).toBe(2);
    expect(west.length).toBe(2);
    // 36 栋显示名互不重复（重复别名已追加节点号）
    expect(new Set(main.map((b) => b.name)).size).toBe(36);
  });

  it('楼栋类别来自数据层 resolveBizCategory，与字典一致', () => {
    expect(resolveBizCategory(SAMPLE_BUILDING_DATA['教学楼']).id).toBe('teaching');
    expect(resolveBizCategory(SAMPLE_BUILDING_DATA['实验楼']).id).toBe('lab');
    expect(new Set(BUILDING_CATEGORIES.map((c) => c.id)).has('teaching')).toBe(true);
  });

  it('校区下拉含全部校区，默认选中全部', async () => {
    const w = mountDialog();
    await nextTick();
    expect(w.findAll('.csd-campus option').map((o) => o.text())).toEqual(['全部', '主校区', '东校区', '西校区']);
    expect((w.find('.csd-campus select').element as HTMLSelectElement).value).toBe('全部');
  });

  it('左侧默认校区 Tab 为三级树，默认展开全部校区且楼栋可见', async () => {
    const w = mountDialog();
    await nextTick();
    expect(w.find('.csd-side__tabs button.active').text()).toBe('校区列表');
    expect(w.find('.csd-side__search').exists()).toBe(true);
    const campusRows = w.findAll('.csd-tree__row--campus');
    expect(campusRows.map((r) => r.find('.csd-tree__name').text())).toEqual(['全部', '主校区', '东校区', '西校区']);
    expect(w.findAll('.csd-tree__row--building').length).toBe(Object.keys(DEMO.buildings).length);
    expect(w.text()).toContain('逐级展开校区');
    // 树节点数字带「间」单位，消除与楼栋汇总卡片的口径误解
    expect(w.find('.csd-tree__row--building .csd-tree__num').text()).toMatch(/^\d+间$/);
  });

  it('树：展开校区→楼栋→房间分类三级，点分类联动右侧且可取消', async () => {
    const w = mountDialog();
    await nextTick();
    const mainCampus = w.findAll('.csd-tree__row--campus').find((r) => r.find('.csd-tree__name').text() === '主校区')!;
    await mainCampus.find('.csd-tree__toggle').trigger('click'); // 展开主校区
    await nextTick();
    const buildingRows = w.findAll('.csd-tree__row--building');
    expect(buildingRows.length).toBeGreaterThan(Object.keys(DEMO.buildings).length); // 主校区 36 栋叠加显示
    const target = buildingRows.find((r) => r.find('.csd-tree__name').text() === '教学楼 (0)')!;
    await target.find('.csd-tree__toggle').trigger('click'); // 展开该楼栋
    await nextTick();
    const catRows = w.findAll('.csd-tree__row--category');
    expect(catRows.length).toBeGreaterThan(1);
    const label = catRows[0].find('.csd-tree__name').text();
    await catRows[0].find('.csd-tree__label').trigger('click');
    await nextTick();
    expect(w.find('.csd-chart-card h4').text()).toContain(label);
    expect(catRows[0].classes()).toContain('active');
    await catRows[0].find('.csd-tree__label').trigger('click'); // 再点取消
    await nextTick();
    expect(w.find('.csd-chart-card h4').text()).not.toContain('筛选');
  });

  it('演示数据楼名与房间用途自洽：搜「教学」不再每栋楼都命中教学用房', () => {
    const teachingBlds = Object.keys(DEMO.rooms).filter((b) =>
      DEMO.rooms[b].some((r) => r.purpose === '教学用房'));
    // 教学/实验/图书类 + 含"教学"演示楼才有教学用房；食堂/宿舍/体育类不应有
    expect(teachingBlds.some((b) => b.includes('教学楼'))).toBe(true);
    expect(teachingBlds.every((b) => !b.includes('食堂') && !b.includes('宿舍') && !b.includes('食堂'))).toBe(true);
    // 琴剑楼是艺术/文体教学， legitimately 有教学用房；纯体育场馆不应有
    expect(teachingBlds.every((b) => !/射击|游泳|搏击|体育馆|训练馆/.test(b))).toBe(true);
  });

  it('演示数据用途口径与真实台账一致：体育类无餐厅宿舍，食堂=餐饮服务，图书馆=图书阅览', () => {
    const purposesOf = (b: string) => new Set(DEMO.rooms[b].map((r) => r.purpose));
    // 搏击馆/射击馆等体育楼：只有体育训练用房，绝不含生活服务/餐饮（原先串味的 bug）
    for (const sports of ['搏击馆', '射击馆']) {
      const p = purposesOf(sports);
      expect(p.has('体育训练用房')).toBe(true);
      expect(p.has('生活服务用房')).toBe(false);
      expect(p.has('餐饮服务用房')).toBe(false);
      // 房间名也不得出现餐厅/宿舍
      expect(DEMO.rooms[sports]!.some((r) => /餐厅|宿舍|后厨|洗衣房/.test(String(r.roomName ?? '')))).toBe(false);
    }
    // 食堂楼：餐饮服务用房，不出现宿舍
    const dining = purposesOf('食堂 (3)');
    expect(dining.has('餐饮服务用房')).toBe(true);
    expect(DEMO.rooms['食堂 (3)']!.some((r) => /宿舍|洗衣房/.test(String(r.roomName ?? '')))).toBe(false);
    // 图书馆：图书阅览用房（不是教学用房）
    expect(purposesOf('图书馆').has('图书阅览用房')).toBe(true);
    // 学生公寓：生活服务用房（两个节点共用别名，去重后 key 带节点号）
    const dorm = Object.keys(DEMO.rooms).find((b) => b.startsWith('学生公寓'))!;
    expect(dorm).toBeTruthy();
    expect(purposesOf(dorm).has('生活服务用房')).toBe(true);
    // 模拟法庭/模拟街区：被业务分类 sports 正则吞入，但房间用途必须是实验实训，不是体育训练
    for (const key of Object.keys(DEMO.rooms).filter((b) => /模拟法庭|模拟街区/.test(b))) {
      const p = purposesOf(key);
      expect(p.has('实验实训用房')).toBe(true);
      expect(p.has('体育训练用房')).toBe(false);
      expect(DEMO.rooms[key]!.some((r) => /训练馆|裁判室|泳池|靶场/.test(String(r.roomName ?? '')))).toBe(false);
    }
    // 琴剑楼：艺术/文体教学，不是体育训练
    expect(purposesOf('琴剑楼').has('教学用房')).toBe(true);
    expect(purposesOf('琴剑楼').has('体育训练用房')).toBe(false);
  });

  it('树：第四级房间号按需展开，点房间号 emit open-room 携带完整房间', async () => {
    const w = mountDialog();
    await nextTick();
    await clickTreeBuilding(w, '教学楼 (0)');
    await nextTick();
    // 楼栋行默认折叠房间分类，需先展开楼栋→再展开分类才出现房间号
    expect(w.findAll('.csd-tree__row--room').length).toBe(0);
    const bldRow = w.findAll('.csd-tree__row--building').find((r: any) => r.find('.csd-tree__name').text() === '教学楼 (0)')!;
    await bldRow.find('.csd-tree__toggle').trigger('click');
    await nextTick();
    const catToggle = w.findAll('.csd-tree__row--category .csd-tree__toggle')[0];
    await catToggle.trigger('click');
    await nextTick();
    const roomRows = w.findAll('.csd-tree__row--room');
    expect(roomRows.length).toBeGreaterThan(0);
    expect(roomRows[0].find('.csd-tree__name').text()).toMatch(/室/);
    await roomRows[0].find('.csd-tree__label').trigger('click');
    await nextTick();
    const emitted = w.emitted('open-room');
    expect(emitted).toBeTruthy();
    expect(emitted![0][0]).toMatchObject({ building: '教学楼 (0)', id: expect.any(String) });
  });

  it('树：搜索房间分类时展开到房间级', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-side__search').setValue('教学用房');
    await nextTick();
    expect(w.findAll('.csd-tree__row--room').length).toBeGreaterThan(0);
  });

  it('树：搜索框按楼栋名/房间号过滤，命中节点自动展开', async () => {
    const w = mountDialog();
    await nextTick();
    const search = w.find('.csd-side__search');
    await search.setValue('图书馆');
    await nextTick();
    const names = w.findAll('.csd-tree__row--building .csd-tree__name').map((e) => e.text());
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n.includes('图书馆'))).toBe(true);
    await search.setValue('不存在的楼栋XYZ');
    await nextTick();
    expect(w.text()).toContain('没有匹配的楼栋或房间');
    expect(w.text()).toContain('不存在的楼栋XYZ'); // 提示里带出搜索词
    await search.setValue('');
    await nextTick();
    // 清空搜索后折叠所有树节点：校区行仍在，楼栋/分类/房间全部收起
    expect(w.findAll('.csd-tree__row--campus').length).toBeGreaterThan(0);
    expect(w.findAll('.csd-tree__row--building').length).toBe(0);
  });

  it('树搜索：组合词模糊匹配「101室会议室」「101室裁判室」可命中', async () => {
    const w = mountDialog();
    await nextTick();
    const search = w.find('.csd-side__search');
    for (const kw of ['101室会议室', '101室 会议室', '101室裁判室']) {
      await search.setValue(kw);
      await nextTick();
      const rooms = w.findAll('.csd-tree__row--room .csd-tree__name').map((e) => e.text());
      expect(rooms.length, `搜索「${kw}」应有命中`).toBeGreaterThan(0);
      expect(rooms[0]).toMatch(/^101室/);
    }
  });

  it('清空按钮：点击后清空搜索词并折叠全部树节点', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-side__search').setValue('101室');
    await nextTick();
    expect(w.find('.csd-tree__clear').exists()).toBe(false);
    expect(w.find('.csd-side__clear').exists()).toBe(true);
    expect(w.findAll('.csd-tree__row--room').length).toBeGreaterThan(0);
    await w.find('.csd-side__clear').trigger('click');
    await nextTick();
    expect((w.find('.csd-side__search').element as HTMLInputElement).value).toBe('');
    expect(w.find('.csd-side__clear').exists()).toBe(false);
    expect(w.findAll('.csd-tree__row--building').length).toBe(0);
    expect(w.findAll('.csd-tree__row--room').length).toBe(0);
  });

  it('树搜索：输入「101室」与「101」命中一致（房间号带室后缀也能搜到）', async () => {
    const w = mountDialog();
    await nextTick();
    const search = w.find('.csd-side__search');
    await search.setValue('101');
    await nextTick();
    const byNo = w.findAll('.csd-tree__row--room').map((e) => e.find('.csd-tree__name').text());
    expect(byNo.length).toBeGreaterThan(0);
    expect(byNo[0]).toMatch(/^101室/);
    await search.setValue('101室');
    await nextTick();
    const withShi = w.findAll('.csd-tree__row--room').map((e) => e.find('.csd-tree__name').text());
    // 两种输入都应命中同一批 101 房间，不再出现「101 能搜到、101室 搜不到」
    expect(withShi.length).toBe(byNo.length);
    expect(withShi.every((t) => t.startsWith('101室'))).toBe(true);
  });

  it('搜索态数字口径一致：楼栋间数 = 各用途命中数之和 = 房间行数（不再 12间→1间）', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-side__search').setValue('101室');
    await nextTick();
    const bldRow = w.findAll('.csd-tree__row--building')
      .find((r: any) => r.find('.csd-tree__name').text() === '办公楼')!;
    expect(bldRow).toBeTruthy();
    const bldNum = bldRow.find('.csd-tree__num').text(); // e.g. "1间"
    expect(bldNum).toMatch(/^\d+间$/);
    const bldCount = parseInt(bldNum);
    expect(bldCount).toBe(1); // 办公楼只有 101室·会议室 一间命中
    // 楼栋行在搜索态由 watch 自动展开，其下分类/房间行可直接统计
    const catRows = w.findAll('.csd-tree__row--category');
    const roomRows = w.findAll('.csd-tree__row--room');
    expect(roomRows.length).toBeGreaterThan(0);
    // 所有展示的楼栋间数之和 = 展示的房间行数
    const allBldNums = w.findAll('.csd-tree__row--building .csd-tree__num')
      .map((e) => parseInt(e.text()));
    expect(allBldNums.reduce((a, b) => a + b, 0)).toBe(roomRows.length);
    expect(catRows.length).toBeGreaterThan(0);
  });

  it('明细弹窗搜索同样支持「101室」形态', async () => {
    const w = mountDialog();
    await nextTick();
    // 打开任一分类的明细弹窗
    const link = w.find('.csd-pie-link');
    if (link.exists()) await link.trigger('click');
    else await w.find('.csd-link').trigger('click');
    await nextTick();
    const kw = w.find('.csd-detail__search');
    await kw.setValue('101室');
    await nextTick();
    expect(w.text()).not.toContain('没有符合条件的房间');
    expect(w.findAll('.csd-table--detail tbody tr').length).toBeGreaterThan(1);
  });

  it('示例数据角标常显，第一张卡片标注主校区 36 栋与全校 40 栋', async () => {
    const w = mountDialog();
    await nextTick();
    expect(w.find('.csd-head__warn').text()).toBe('示例数据');
    const firstCard = w.find('.csd-overview__card');
    expect(firstCard.find('.csd-overview__label').text()).toBe('台账楼栋');
    expect(firstCard.find('.csd-overview__sub').text()).toBe('主校区 36 栋 · 全校 40 栋');
    expect(firstCard.attributes('title')).toContain('主校区 36 栋对应三维模型建筑');
    expect(firstCard.attributes('title')).toContain('非真实台账');
  });

  it('切部门 Tab 后第一张卡片恢复部门汇总口径且保留建筑面积', async () => {
    const w = mountDialog();
    await nextTick();
    await w.findAll('.csd-side__tabs button')[1].trigger('click');
    await nextTick();
    const firstCard = w.find('.csd-overview__card');
    expect(firstCard.find('.csd-overview__label').text()).toBe('部门汇总');
    expect(firstCard.find('.csd-overview__sub').text()).toContain('建筑面积');
  });

  it('点树中具体楼栋后右侧只统计该楼栋，柱图与分类表同源', async () => {
    const w = mountDialog();
    await nextTick();
    const target = '教学楼 (0)';
    await clickTreeBuilding(w, target);
    const links = w.findAll('.csd-link').map((b) => Number(b.text().replace(/\D/g, '')));
    expect(links.reduce((a, b) => a + b, 0)).toBe(DEMO.rooms[target].length);
  });

  it('房间分类表按用途聚合，各类房间数之和 = 全局房间总数', async () => {
    const w = mountDialog();
    await nextTick();
    const links = w.findAll('.csd-link').map((b) => Number(b.text().replace(/\D/g, '')));
    const total = Object.values(DEMO.rooms).flat().length;
    expect(links.length).toBeGreaterThan(0);
    expect(links.reduce((a, b) => a + b, 0)).toBe(total);
  });

  it('切换到部门 Tab 后，左侧展示部门列表且部门筛选生效', async () => {
    const w = mountDialog();
    await nextTick();
    await w.findAll('.csd-side__tabs button').find((b) => b.text() === '部门列表')!.trigger('click');
    await nextTick();
    expect(w.find('.csd-side__tabs button.active').text()).toBe('部门列表');
    const deptItems = w.findAll('.csd-side__item');
    expect(deptItems.length).toBeGreaterThan(1);
    await deptItems[0].trigger('click');
    await nextTick();
    expect(deptItems[0].classes()).toContain('active');
  });

  it('部门 Tab 搜索框按名称过滤部门清单（部门是交叉标签，不做树）', async () => {
    const w = mountDialog();
    await nextTick();
    await w.findAll('.csd-side__tabs button').find((b) => b.text() === '部门列表')!.trigger('click');
    await nextTick();
    const search = w.find('.csd-side__search');
    expect(search.exists()).toBe(true);
    const before = w.findAll('.csd-side__item').length;
    await search.setValue('后勤');
    await nextTick();
    const after = w.findAll('.csd-side__item');
    expect(after.length).toBeLessThan(before);
    expect(after.every((b) => b.text().includes('后勤'))).toBe(true);
    // 搜索框带清除按钮（部门无树，清除只清空搜索词、不折叠）
    expect(w.find('.csd-side__clear').exists()).toBe(true);
    await w.find('.csd-side__clear').trigger('click');
    await nextTick();
    expect((w.find('.csd-side__search').element as HTMLInputElement).value).toBe('');
    expect(w.find('.csd-side__clear').exists()).toBe(false);
    expect(w.findAll('.csd-side__item').length).toBe(before);
  });

  it('图表区默认柱状图，可切换为环图并展示分类清单', async () => {
    const w = mountDialog();
    await nextTick();
    const tabs = w.findAll('.csd-chart-tabs button');
    expect(tabs.length).toBe(2);
    expect(tabs[0].classes()).toContain('active');
    expect(w.find('.csd-chart--bar').attributes('style') ?? '').not.toContain('display: none');
    expect(w.find('.csd-pie-layout').attributes('style') ?? '').toContain('display: none');
    await tabs[1].trigger('click');
    await nextTick();
    expect(tabs[1].classes()).toContain('active');
    expect(w.find('.csd-pie-layout').attributes('style') ?? '').not.toContain('display: none');
    expect(w.find('.csd-chart--bar').attributes('style') ?? '').toContain('display: none');
    expect(w.findAll('.csd-pie-list li').length).toBeGreaterThan(0);
    expect(w.find('.csd-chart-card h4').text()).toContain('房间分类占比');
  });

  it('点分类行联动柱图标题与高亮，再点一次回到全部', async () => {
    const w = mountDialog();
    await nextTick();
    expect(w.find('.csd-chart-card h4').text()).toContain('全部校区 · 各楼栋房间数');
    const firstRow = w.findAll('.csd-table--category tbody tr')[0];
    const label = firstRow.find('.csd-td-name').text();
    await firstRow.trigger('click');
    await nextTick();
    expect(w.find('.csd-chart-card h4').text()).toContain(label);
    expect(w.findAll('.csd-table--category tbody tr')[0].classes()).toContain('active');
    expect(w.text()).toContain(`柱图已按「${label}」筛选`);
    await firstRow.trigger('click');
    await nextTick();
    expect(w.find('.csd-chart-card h4').text()).toContain('全部校区 · 各楼栋房间数');
  });

  it('柱图标题跟随校区/楼栋/部门/分类筛选，与统计口径一致', async () => {
    const w = mountDialog();
    await nextTick();
    const title = () => w.find('.csd-chart-card h4').text();

    expect(title()).toContain('全部校区 · 各楼栋房间数');

    await w.find('.csd-campus select').setValue('主校区');
    await nextTick();
    expect(title()).toContain('主校区 · 各楼栋房间数');

    // 楼栋改从树中选（顶部下拉已锁定主校区，点树不重置）
    const building = '教学楼 (0)';
    await clickTreeBuilding(w, building);
    expect(title()).toContain(`主校区 · ${building} · 各楼栋房间数`);

    await w.findAll('.csd-side__tabs button').find((b) => b.text() === '部门列表')!.trigger('click');
    await nextTick();
    const dept = (w.findAll('.csd-side__select option')[1].element as HTMLOptionElement).value;
    await w.find('.csd-side__select').setValue(dept);
    await nextTick();
    expect(title()).toContain(`主校区 · ${dept} · 各部门房间数`);

    const firstRow = w.findAll('.csd-table--category tbody tr')[0];
    const label = firstRow.find('.csd-td-name').text();
    await firstRow.trigger('click');
    await nextTick();
    expect(title()).toContain(`主校区 · ${dept} · ${label} · 各部门房间数`);
  });

  it('点饼图分类清单可联动柱图，点房间数打开详情时不误触取消选中', async () => {
    const w = mountDialog();
    await nextTick();
    const firstItem = w.findAll('.csd-pie-list li')[0];
    const label = firstItem.find('.csd-pie-list__name').text();
    await firstItem.trigger('click');
    await nextTick();
    expect(w.find('.csd-chart-card h4').text()).toContain(label);
    await firstItem.find('.csd-pie-link').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail').exists()).toBe(true);
    expect(w.find('.csd-chart-card h4').text()).toContain(label);
  });

  it('点房间分类数打开详情弹窗，含 KPI、查询条件、导出与明细表', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail').exists()).toBe(true);
    expect(w.findAll('.csd-detail__kpis .csd-kpi').length).toBe(3);
    expect(w.text()).toContain('导出 Excel');
    expect(w.findAll('.csd-detail__query select').length).toBe(3);
    expect(w.findAll('.csd-table--detail tbody tr').length).toBeGreaterThan(0);
  });

  it('明细弹窗支持标题栏拖拽与最大化/还原，且不影响主弹窗', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail').attributes('style')).toContain('translate(0px, 0px)');
    expect(w.find('.csd-detail').classes()).not.toContain('csd-detail--max');

    await w.find('.csd-detail__head').trigger('pointerdown', { clientX: 100, clientY: 100 });
    const move = (x: number, y: number) => {
      const e = new Event('pointermove');
      Object.assign(e, { clientX: x, clientY: y });
      window.dispatchEvent(e);
    };
    move(180, 150);
    await nextTick();
    expect(w.find('.csd-detail').attributes('style')).toContain('translate(80px, 50px)');
    window.dispatchEvent(new Event('pointerup'));
    await nextTick();

    await w.find('.csd-detail__head .csd-max').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail').classes()).toContain('csd-detail--max');
    expect(w.find('.csd-detail').attributes('style')).toBeUndefined();
    expect(w.find('.csd-dialog').classes()).not.toContain('csd-dialog--max');

    await w.find('.csd-detail__head .csd-max').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail').classes()).not.toContain('csd-detail--max');
    expect(w.find('.csd-detail').attributes('style')).toContain('translate(0px, 0px)');
  });

  it('详情弹窗标题体现统计口径路径，弹窗内改筛选会同步更新；楼栋名标注跳转', async () => {
    const w = mountDialog();
    await nextTick();
    const target = '教学楼 (0)';
    await clickTreeBuilding(w, target);
    const category = w.find('.csd-table--category tbody tr:first-child .csd-td-name').text().trim();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail__title strong').text()).toBe(`全部校区 › ${target} › ${category} · 房间明细`);
    expect(w.find('.csd-building-link').text()).toContain('↗ 房间管理');
    await w.findAll('.csd-detail__query select')[0].setValue('主校区');
    await nextTick();
    expect(w.find('.csd-detail__title strong').text()).toBe(`主校区 › ${target} › ${category} · 房间明细`);
  });

  it('详情表行可展开面积等其他信息，关闭详情后回到主弹窗', async () => {
    const w = mountDialog();
    await nextTick();
    const category = w.find('.csd-link').text();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    await w.find('.csd-expand').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail__extra').exists()).toBe(true);
    expect(w.find('.csd-detail__extra').text()).toContain('建筑面积');
    await w.find('.csd-detail__head .csd-close').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail').exists()).toBe(false);
    expect(w.find('.csd-dialog').exists()).toBe(true);
    expect(w.text()).toContain(category);
  });

  it('详情弹窗关键词过滤可缩小结果，重置后恢复', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    const before = w.findAll('.csd-table--detail tbody tr').length;
    await w.find('.csd-detail__search').setValue('___不存在___');
    await nextTick();
    expect(w.findAll('.csd-table--detail tbody tr').length).toBeLessThan(before);
    await w.find('.csd-detail__btn').trigger('click');
    await nextTick();
    expect(w.findAll('.csd-table--detail tbody tr').length).toBe(before);
  });

  it('s673: 部门 Tab 选校区后打开明细不掉回全部校区，楼栋/部门下拉随筛选收窄', async () => {
    const rooms: any = {
      教学楼: [{ id: 'a', roomNo: '101', roomName: '教室A', building: '教学楼', floor: 1, status: 'occupied', area: 10, buildingArea: 12, department: '教务处', purpose: '教室' }],
      实验楼: [{ id: 'b', roomNo: '101', roomName: '教室B', building: '实验楼', floor: 1, status: 'occupied', area: 10, buildingArea: 12, department: '教务处', purpose: '教室' }],
    };
    const buildings: any = {
      教学楼: { name: '教学楼', campus: '主校区' },
      实验楼: { name: '实验楼', campus: '东校区' },
    };
    const w = mount(CampusStatsDialog, { props: { buildings, rooms, modelBuildings: 2, businessReady: true } });
    await nextTick();
    await w.find('.csd-campus select').setValue('主校区');
    await nextTick();
    await w.findAll('.csd-side__tabs button')[1].trigger('click');
    await nextTick();
    await w.findAll('.csd-side__item').find((b) => b.text().includes('教务处'))!.trigger('click');
    await nextTick();
    expect(w.find('.csd-link').text()).toBe('1 间');
    await w.find('.csd-link').trigger('click');
    await nextTick();
    const selects = w.findAll('.csd-detail__query select');
    expect((selects[0].element as HTMLSelectElement).value).toBe('主校区');
    expect(w.find('.csd-detail__title strong').text()).toBe('主校区 › 教务处 › 教室 · 房间明细');
    expect(w.findAll('.csd-table--detail tbody tr').length).toBe(1);
    expect(selects[1].findAll('option').map((o) => o.text())).toEqual(['全部楼栋', '教学楼']);
    await selects[0].setValue('东校区');
    await nextTick();
    const after = w.findAll('.csd-detail__query select');
    expect((after[1].element as HTMLSelectElement).value).toBe(''); // 原教学楼筛选被自动清空
    expect(after[1].findAll('option').map((o) => o.text())).toEqual(['全部楼栋', '实验楼']);
  });

  it('s673: 空用途归入未分类，不留空白分类标签', async () => {
    const rooms: any = {
      测试楼: [{ id: 'x', roomNo: '101', building: '测试楼', floor: 1, status: 'occupied', area: 10, buildingArea: 12, purpose: '' }],
    };
    const w = mount(CampusStatsDialog, {
      props: { buildings: { 测试楼: { name: '测试楼', campus: '主校区' } }, rooms, modelBuildings: 1, businessReady: true },
    });
    await nextTick();
    expect(w.findAll('.csd-table--category .csd-td-name').map((e) => e.text().trim())).toEqual(['未分类']);
  });

  it('s673: 占比表头明确为房间数占比，明细表显示房间名称列', async () => {
    const w = mountDialog();
    await nextTick();
    expect(w.findAll('.csd-table--category th').map((e) => e.text())).toContain('房间数占比');
    await w.find('.csd-link').trigger('click');
    await nextTick();
    expect(w.findAll('.csd-table--detail th').map((e) => e.text())).toContain('房间名称');
    expect(w.find('.csd-table--detail tbody tr td.csd-td-roomname').exists()).toBe(true);
  });

  it('s683: 明细表分页：默认每页 10 条，翻页/每页条数生效，筛选回到第 1 页，导出仍为全量', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    const total = Number((w.find('.csd-detail__pager .table-pager__total').text()).match(/\d+/)?.[0]);
    expect(total).toBeGreaterThan(10);
    // 默认每页 10 条：表格行数 = min(总数, 10)（展开行默认全收起）
    expect(w.findAll('.csd-table--detail tbody tr').length).toBe(Math.min(total, 10));
    expect(w.find('.csd-detail__pager').text()).toContain('第 1 /');

    // 下一页
    const btns = w.findAll('.csd-detail__pager button');
    const next = btns.find((b) => b.text() === '下一页')!;
    await next.trigger('click');
    await nextTick();
    expect(w.find('.csd-detail__pager').text()).toContain('第 2 /');

    // 改每页条数为 50：回到第 1 页且一页显示全部
    const sel = w.find('.csd-detail__pager select').element as HTMLSelectElement;
    sel.value = '50';
    await w.find('.csd-detail__pager select').trigger('change');
    await nextTick();
    expect(w.find('.csd-detail__pager').text()).toContain('第 1 /');
    expect(w.findAll('.csd-table--detail tbody tr').length).toBe(Math.min(total, 50));

    // 关键词筛选后仍回到第 1 页
    await next.trigger('click');
    await nextTick();
    expect(w.find('.csd-detail__pager').text()).toContain('第 2 /');
    await w.find('.csd-detail__search').setValue('不存在的房间号xyz');
    await nextTick();
    expect(w.find('.csd-detail__pager').text()).toContain('第 1 /');
  });

  it('s683: 分类表与明细表都包在表头吸附滚动容器内', async () => {
    const w = mountDialog();
    await nextTick();
    expect(w.findAll('.csd-table--category').every((t) => t.element.parentElement?.classList.contains('csd-table-scroll'))).toBe(true);
    await w.find('.csd-link').trigger('click');
    await nextTick();
    const detailTable = w.find('.csd-table--detail');
    expect(detailTable.element.parentElement?.classList.contains('csd-table-scroll')).toBe(true);
    expect(w.find('.csd-card--table-scroll').exists()).toBe(true);
  });

  it('s688: 明细楼栋链接带上房间身份，供房间管理精确跳转', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    await w.find('.csd-building-link').trigger('click');
    const payload = w.emitted('open-building')?.[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      building: expect.any(String),
      id: expect.any(String),
      roomNo: expect.any(String),
    });
  });

  it('s688: suspended 同时隐藏主弹窗与明细遮罩，且明细现场保留', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    const title = w.find('.csd-detail__title strong').text();
    await w.setProps({ suspended: true });
    await nextTick();
    const masks = w.findAll('.csd-mask');
    expect(masks.length).toBe(2);
    for (const m of masks) expect((m.element as HTMLElement).style.display).toBe('none');
    await w.setProps({ suspended: false });
    await nextTick();
    expect(w.find('.csd-detail__title strong').text()).toBe(title);
  });

  it('s673: 导出 Excel 的面积/楼层列为数字类型', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    let blob: Blob | null = null;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: (b: Blob) => { blob = b; return 'blob:mock'; },
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await w.findAll('.csd-detail__btn')[1].trigger('click');
    clickSpy.mockRestore();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: origCreate });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: origRevoke });
    expect(blob).not.toBeNull();
    const xml = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsText(blob as Blob);
    });
    expect(xml).toContain('<Data ss:Type="Number">');
    expect(xml).not.toContain('<Data ss:Type="String">64</Data>');
  });
});
