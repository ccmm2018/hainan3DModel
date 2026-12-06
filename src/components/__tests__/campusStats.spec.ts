// @vitest-environment jsdom
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import CampusStatsDialog from '../CampusStatsDialog.vue';
import { SAMPLE_BUILDING_DATA, BUILDING_CATEGORIES, resolveBizCategory } from '../../data/buildingData';
import { SAMPLE_ROOM_DATA } from '../../data/roomData';
import { DEFAULT_SCENE_CONFIG } from '../../config/mapConfig';

// jsdom 无 canvas 上下文：ECharts 在组件内已按环境跳过初始化；这里再兜底避免 zrender 异步报错
beforeAll(() => {
  (HTMLCanvasElement.prototype as any).getContext = () => null;
});

describe('CampusStatsDialog 方案二：左侧导航 + 房间分类 + 详情弹窗', () => {
  function mountDialog() {
    return mount(CampusStatsDialog, {
      props: {
        buildings: SAMPLE_BUILDING_DATA,
        rooms: SAMPLE_ROOM_DATA,
        modelBuildings: DEFAULT_SCENE_CONFIG.buildingNodeNames.length,
        businessReady: true,
      },
    });
  }

  it('模型 36 个节点归并为有房间档案的业务楼', () => {
    expect(DEFAULT_SCENE_CONFIG.buildingNodeNames.length).toBe(36);
    expect(Object.keys(SAMPLE_ROOM_DATA).length).toBe(6);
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

  it('左侧默认校区 Tab，楼栋下拉只含有房间的业务楼并说明归并关系', async () => {
    const w = mountDialog();
    await nextTick();
    expect(w.find('.csd-side__tabs button.active').text()).toBe('校区列表');
    const buildingOptions = w.findAll('.csd-side__select option').map((o) => o.text());
    expect(buildingOptions[0]).toBe('全部楼栋');
    expect(buildingOptions.length - 1).toBe(Object.keys(SAMPLE_ROOM_DATA).length);
    expect(w.text()).toContain('36 个节点已归并为 6 栋业务楼');
  });

  it('选具体楼栋后右侧只统计该楼栋，柱图与分类表同源', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-side__select').setValue('教学楼');
    await nextTick();
    const links = w.findAll('.csd-link').map((b) => Number(b.text().replace(/\D/g, '')));
    expect(links.reduce((a, b) => a + b, 0)).toBe(SAMPLE_ROOM_DATA['教学楼'].length);
  });

  it('房间分类表按用途聚合，各类房间数之和 = 全局房间总数', async () => {
    const w = mountDialog();
    await nextTick();
    const links = w.findAll('.csd-link').map((b) => Number(b.text().replace(/\D/g, '')));
    const total = Object.values(SAMPLE_ROOM_DATA).flat().length;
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
    expect(w.find('.csd-chart-card h4').text()).toContain('全部房间');
    const firstRow = w.findAll('.csd-table--category tbody tr')[0];
    const label = firstRow.find('.csd-td-name').text();
    await firstRow.trigger('click');
    await nextTick();
    expect(w.find('.csd-chart-card h4').text()).toContain(label);
    expect(w.findAll('.csd-table--category tbody tr')[0].classes()).toContain('active');
    expect(w.text()).toContain(`柱图已按「${label}」筛选`);
    await firstRow.trigger('click');
    await nextTick();
    expect(w.find('.csd-chart-card h4').text()).toContain('全部房间');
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

  it('详情弹窗标题体现统计口径路径，弹窗内改筛选会同步更新；楼栋名标注跳转', async () => {
    const w = mountDialog();
    await nextTick();
    await w.find('.csd-side__select').setValue('教学楼');
    await nextTick();
    const category = w.find('.csd-table--category tbody tr:first-child .csd-td-name').text().trim();
    await w.find('.csd-link').trigger('click');
    await nextTick();
    expect(w.find('.csd-detail__title strong').text()).toBe(`全部校区 › 教学楼 › ${category} · 房间明细`);
    expect(w.find('.csd-building-link').text()).toContain('↗ 房间管理');
    await w.findAll('.csd-detail__query select')[0].setValue('主校区');
    await nextTick();
    expect(w.find('.csd-detail__title strong').text()).toBe(`主校区 › 教学楼 › ${category} · 房间明细`);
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
});
