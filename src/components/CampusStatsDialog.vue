<template>
  <div class="csd-mask" :style="suspended ? { display: 'none' } : undefined" @click.self="$emit('close')">
    <div
      class="csd-dialog"
      :class="{ 'csd-dialog--max': maximized }"
      :style="maximized ? undefined : { transform: `translate(${dragOffset.x}px, ${dragOffset.y}px)` }"
      role="dialog" aria-modal="true" aria-label="校区数据统计"
    >
      <!-- 顶部：标题 + 校区下拉（与左侧校区导航同步）+ 最大化 / 关闭 -->
      <div
        class="csd-head"
        :class="{ 'csd-head--dragging': dragging, 'csd-head--movable': !maximized }"
        @pointerdown="onHeadPointerDown"
        @dblclick="onHeadDoubleClick"
      >
        <div class="csd-head__title">
          <span class="csd-head__dot"></span>
          <strong>校区数据统计</strong>
          <span v-if="!businessReady || hasDemoData" class="csd-head__warn">示例数据</span>
        </div>
        <label class="csd-campus">
          <span>校区</span>
          <select v-model="selectedCampus" @change="onCampusChange">
            <option v-for="c in campuses" :key="c" :value="c">{{ c }}</option>
          </select>
        </label>
        <button
          class="csd-max"
          :aria-label="maximized ? '还原窗口' : '最大化窗口'"
          :title="maximized ? '还原窗口' : '最大化窗口'"
          @click="toggleMaximized"
        >
          <svg v-if="!maximized" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <svg v-else viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M5.5 2H14v8.5M2 5.5v8H10.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <button class="csd-close" aria-label="关闭" @click="$emit('close')">×</button>
      </div>

      <div class="csd-main">
        <!-- 左侧导航：校区列表（含楼栋下拉） / 部门列表 -->
        <aside class="csd-side">
          <div class="csd-side__tabs">
            <button :class="{ active: sideTab === 'campus' }" @click="sideTab = 'campus'">校区列表</button>
            <button :class="{ active: sideTab === 'dept' }" @click="sideTab = 'dept'">部门列表</button>
          </div>

          <div v-if="sideTab === 'campus'" class="csd-side__pane csd-side__pane--tree">
            <div class="csd-side__searchbox">
              <input
                v-model="campusSearch" class="csd-side__search"
                placeholder="搜索楼栋 / 分类 / 房间号（如 101室会议室）…" aria-label="搜索楼栋与房间"
              />
              <button
                v-if="campusSearch" class="csd-side__clear" type="button"
                title="清空搜索并折叠全部" aria-label="清空搜索"
                @click="clearCampusSearch"
              >×</button>
            </div>
            <p v-if="campusSearch && campusTree.some((c) => c.children.length)" class="csd-side__hint">
              找到 {{ campusTree.reduce((n, c) => n + c.children.length, 0) }} 栋楼 ·
              {{ campusTree.reduce((n, c) => n + c.children.reduce((m, b) => m + b.children.length, 0), 0) }} 个分类
            </p>
            <p v-else-if="campusSearch" class="csd-side__hint csd-side__hint--empty">
              没有匹配「{{ campusSearch.trim() }}」的楼栋或房间，试试楼栋名 / 用途 / 房间号
            </p>
            <div class="csd-tree">
              <template v-for="cNode in campusTree" :key="cNode.key">
                <div class="csd-tree__row csd-tree__row--campus" :class="{ active: selectedCampus === cNode.campus && !selectedBuilding }">
                  <button class="csd-tree__toggle" :aria-label="isNodeExpanded(cNode.key) ? '收起' : '展开'" @click="toggleNodeExpand(cNode.key)">{{ isNodeExpanded(cNode.key) ? '▾' : '▸' }}</button>
                  <button class="csd-tree__label" @click="clickTreeNode(cNode)">
                    <span class="csd-tree__name" :title="cNode.label">{{ cNode.label }}</span>
                    <span class="csd-tree__num">{{ cNode.count }}间</span>
                  </button>
                </div>
                <template v-if="isNodeExpanded(cNode.key)">
                  <template v-for="bNode in cNode.children" :key="bNode.key">
                    <div class="csd-tree__row csd-tree__row--building" :class="{ active: selectedBuilding === bNode.building && selectedCampus === bNode.campus }">
                      <button class="csd-tree__toggle" :aria-label="isNodeExpanded(bNode.key) ? '收起' : '展开'" @click="toggleNodeExpand(bNode.key)">{{ isNodeExpanded(bNode.key) ? '▾' : '▸' }}</button>
                      <button class="csd-tree__label" @click="clickTreeNode(bNode)">
                        <span class="csd-tree__name" :title="bNode.label">{{ bNode.label }}</span>
                        <span class="csd-tree__num">{{ bNode.count }}间</span>
                      </button>
                    </div>
                    <template v-if="isNodeExpanded(bNode.key)">
                      <template v-for="catNode in bNode.children" :key="catNode.key">
                        <div
                          class="csd-tree__row csd-tree__row--category"
                          :class="{ active: selectedCategory === catNode.category && selectedBuilding === bNode.building }"
                        >
                          <button class="csd-tree__toggle" :aria-label="isNodeExpanded(catNode.key) ? '收起' : '展开'" @click="toggleNodeExpand(catNode.key)">{{ isNodeExpanded(catNode.key) ? '▾' : '▸' }}</button>
                          <button class="csd-tree__label" @click="clickTreeNode(catNode)">
                            <span class="csd-tree__name" :title="catNode.label">{{ catNode.label }}</span>
                            <span class="csd-tree__num">{{ catNode.count }}间</span>
                          </button>
                        </div>
                        <template v-if="isNodeExpanded(catNode.key)">
                          <div
                            v-for="roomNode in catNode.children" :key="roomNode.key"
                            class="csd-tree__row csd-tree__row--room"
                            :title="`点击打开 ${roomNode.building} ${roomNode.label} 的房间详情`"
                          >
                            <span class="csd-tree__leaf"></span>
                            <button class="csd-tree__label" @click="clickTreeNode(roomNode)">
                              <span class="csd-tree__name" :title="roomNode.label">{{ roomNode.label }}</span>
                            </button>
                          </div>
                        </template>
                      </template>
                    </template>
                  </template>
                </template>
              </template>
              <p v-if="campusSearch && !campusTree.some((c) => c.children.length)" class="csd-tree__empty">没有匹配的楼栋或房间</p>
            </div>
            <p class="csd-side__tip">逐级展开校区 › 楼栋 › 用途 › 房间号，数字为房间数；点用途联动右侧，点房间号打开详情。可搜楼栋名、用途或房间号。</p>
          </div>

          <div v-else class="csd-side__pane">
            <div class="csd-side__searchbox">
              <input
                v-model="deptSearch" class="csd-side__search"
                placeholder="搜索部门…" aria-label="搜索部门"
              />
              <button
                v-if="deptSearch" class="csd-side__clear" type="button"
                title="清空搜索" aria-label="清空搜索"
                @click="deptSearch = ''"
              >×</button>
            </div>
            <p class="csd-side__label">选择部门 <small>当前校区共 {{ deptOptions.length }} 个</small></p>
            <select v-model="selectedDept" class="csd-side__select">
              <option value="">全部部门</option>
              <option v-for="d in deptOptions" :key="d" :value="d">{{ d }}</option>
            </select>
            <button
              v-for="d in filteredDeptOptions" :key="d"
              class="csd-side__item" :class="{ active: selectedDept === d }"
              @click="selectedDept = selectedDept === d ? '' : d"
            ><i></i>{{ d }}</button>
            <p v-if="!filteredDeptOptions.length" class="csd-side__tip">{{ deptSearch ? '没有匹配的部门。' : '当前校区没有已分配部门的房间。' }}</p>
            <p class="csd-side__tip">统计范围跟随顶部「校区」下拉；选部门后，右侧只统计该校区内该部门使用的房间。</p>
          </div>
        </aside>

        <!-- 右侧：顶部汇总卡片 + ECharts 图表 + 房间分类表 -->
        <section class="csd-content">
          <div class="csd-overview">
            <div class="csd-overview__card" :title="overviewCardTitle">
              <div class="csd-overview__meta">
                <span class="csd-overview__label">{{ overviewStats.dimensionLabel === '楼栋' ? '台账楼栋' : '部门汇总' }}</span>
                <span v-if="overviewStats.dimensionLabel === '楼栋'" class="csd-overview__sub">主校区 {{ modelBuildings }} 栋 · 全校 {{ businessBuildings.length }} 栋</span>
                <span v-else class="csd-overview__sub">建筑面积 {{ fmtArea(overviewStats.buildingArea) }}</span>
              </div>
              <b>{{ overviewStats.dimensionCount }} <small>{{ overviewStats.dimensionLabel === '楼栋' ? '栋' : '个' }}</small></b>
            </div>
            <div class="csd-overview__card csd-overview__card--rooms">
              <div class="csd-overview__meta">
                <span class="csd-overview__label">房间汇总</span>
                <span class="csd-overview__sub">使用面积 {{ fmtArea(overviewStats.usableArea) }}</span>
              </div>
              <b>{{ overviewStats.roomCount }} <small>间</small></b>
            </div>
            <div class="csd-overview__card csd-overview__card--asset">
              <div class="csd-overview__meta">
                <span class="csd-overview__label">资产汇总</span>
                <span class="csd-overview__sub">{{ overviewStats.asset.records }} 条 / {{ overviewStats.asset.quantity }} 件 · 净值</span>
              </div>
              <b>¥{{ fmtMoney(overviewStats.asset.net) }}</b>
            </div>
          </div>

          <div class="csd-chart-card">
            <div class="csd-chart-card__head">
              <h4>
                {{ chartMode === 'bar' ? barTitle : '房间分类占比' }}
                <small>{{ chartMode === 'bar' ? 'Top 10' : '按房间数量' }}</small>
              </h4>
              <div class="csd-chart-tabs">
                <button :class="{ active: chartMode === 'bar' }" @click="setChartMode('bar')">按楼栋 / 部门看</button>
                <button :class="{ active: chartMode === 'pie' }" @click="setChartMode('pie')">看分类占比</button>
              </div>
            </div>
            <p class="csd-chart-hint">
              <template v-if="selectedCategory">
                柱图已按「{{ selectedCategory }}」筛选 <button @click="clearCategory">显示全部</button>
              </template>
              <template v-else>点饼图色块、分类清单或下方分类行，柱图将显示该类的楼栋 / 部门分布</template>
            </p>
            <div v-show="chartMode === 'bar'" ref="barEl" class="csd-chart csd-chart--bar"></div>
            <div v-show="chartMode === 'pie'" class="csd-pie-layout">
              <div ref="pieEl" class="csd-chart csd-chart--pie"></div>
              <ul class="csd-pie-list">
                <li
                  v-for="c in categoryRows" :key="c.label"
                  :class="{ active: selectedCategory === c.label }"
                  @click="selectCategory(c.label)"
                >
                  <i :style="{ background: c.color }"></i>
                  <span class="csd-pie-list__name" :title="c.label">{{ c.label }}</span>
                  <button class="csd-pie-link" @click.stop="openDetail(c.label)">{{ c.count }} 间</button>
                  <b>{{ c.pct }}%</b>
                </li>
              </ul>
              <p v-if="!categoryRows.length" class="csd-empty">当前筛选条件下暂无房间数据</p>
            </div>
          </div>

          <div class="csd-card csd-card--table">
            <h4>房间分类 <small>点分类行联动柱图，点房间数查看明细</small></h4>
            <div class="csd-table-scroll csd-table-scroll--category">
              <table class="csd-table csd-table--category">
                <thead>
                  <tr><th>房间分类</th><th class="csd-th-center">使用面积</th><th class="csd-th-center">建筑面积</th><th class="csd-th-center">房间数占比</th><th class="csd-th-center">房间数</th></tr>
                </thead>
                <tbody>
                  <tr
                    v-for="c in categoryRows" :key="c.label"
                    :class="{ active: selectedCategory === c.label }"
                    @click="selectCategory(c.label)"
                  >
                    <td class="csd-td-name"><i class="csd-cat-dot" :style="{ background: c.color }"></i>{{ c.label }}</td>
                    <td class="csd-td-center">{{ fmtArea(c.area) }}</td>
                    <td class="csd-td-center">{{ fmtArea(c.buildingArea) }}</td>
                    <td class="csd-td-center">{{ c.pct }}%</td>
                    <td class="csd-td-center"><button class="csd-link" @click.stop="openDetail(c.label)">{{ c.count }} 间</button></td>
                  </tr>
                </tbody>
              </table>
              <p v-if="!categoryRows.length" class="csd-empty">当前筛选条件下暂无房间数据</p>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>

  <!-- 房间分类详情弹窗：KPI + 查询导出 + 明细表（行可展开面积等信息） -->
  <div v-if="detailOpen" class="csd-mask csd-mask--detail" :style="suspended ? { display: 'none' } : undefined" @click.self="closeDetail">
    <div
      class="csd-detail"
      :class="{ 'csd-detail--max': detailMaximized }"
      :style="detailMaximized ? undefined : { transform: `translate(${detailDragOffset.x}px, ${detailDragOffset.y}px)` }"
      role="dialog" aria-modal="true" :aria-label="`${detailScopePath} · 房间明细`"
    >
      <div
        class="csd-detail__head"
        :class="{ 'csd-head--dragging': detailDragging, 'csd-head--movable': !detailMaximized }"
        @pointerdown="onDetailHeadPointerDown"
        @dblclick="onDetailHeadDoubleClick"
      >
        <div class="csd-detail__title"><span class="csd-head__dot"></span><strong>{{ detailScopePath }} · 房间明细</strong></div>
        <button
          class="csd-max"
          :aria-label="detailMaximized ? '还原窗口' : '最大化窗口'"
          :title="detailMaximized ? '还原窗口' : '最大化窗口'"
          @click="toggleDetailMaximized"
        >
          <svg v-if="!detailMaximized" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <svg v-else viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M5.5 2H14v8.5M2 5.5v8H10.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <button class="csd-close" aria-label="关闭详情" @click="closeDetail">×</button>
      </div>

      <div class="csd-detail__body">
        <div class="csd-detail__kpis">
          <div class="csd-kpi"><span>总建筑面积</span><b>{{ fmtArea(detailStats.area) }}</b></div>
          <div class="csd-kpi"><span>使用面积</span><b>{{ fmtArea(detailStats.usable) }}</b></div>
          <div class="csd-kpi csd-kpi--accent"><span>房间数</span><b>{{ detailStats.count }} 间</b></div>
        </div>

        <div class="csd-detail__query">
          <label>校区
            <select v-model="detailCampus"><option value="">全部校区</option><option v-for="c in campuses.filter((x) => x !== '全部')" :key="c" :value="c">{{ c }}</option></select>
          </label>
          <label>楼栋
            <select v-model="detailBuilding"><option value="">全部楼栋</option><option v-for="b in detailBuildings" :key="b" :value="b">{{ b }}</option></select>
          </label>
          <label>部门
            <select v-model="detailDept"><option value="">全部部门</option><option v-for="d in detailDeptOptions" :key="d" :value="d">{{ d }}</option></select>
          </label>
          <input v-model="detailKeyword" class="csd-detail__search" placeholder="搜索房间号 / 部门…" />
          <button class="csd-detail__btn" @click="resetDetailQuery">重置</button>
          <button class="csd-detail__btn csd-detail__btn--primary" @click="exportDetailExcel">导出 Excel</button>
        </div>

        <div class="csd-card csd-card--table csd-card--table-scroll">
          <div class="csd-table-scroll">
          <table class="csd-table csd-table--detail">
            <thead>
              <tr><th>校区</th><th>楼栋名称</th><th>房间号</th><th>房间名称</th><th>用途</th><th>部门</th><th>状态</th><th>使用面积</th><th>详情</th></tr>
            </thead>
            <tbody>
              <template v-for="r in pagedDetailRows" :key="r.id">
                <tr>
                  <td>{{ r.campus }}</td>
                  <td class="csd-td-name"><button class="csd-building-link" title="跳到该楼栋的房间管理并定位该房间" @click="$emit('open-building', { building: r.building, id: r.id, roomNo: r.roomNo, roomName: r.roomName })">{{ r.building }}<span class="csd-building-link__hint">↗ 房间管理</span></button></td>
                  <td>{{ r.roomNo }}</td>
                  <td class="csd-td-roomname" :title="r.roomName">{{ r.roomName || '—' }}</td>
                  <td>{{ r.purpose }}</td>
                  <td>{{ r.department || '—' }}</td>
                  <td><span class="csd-status-tag" :style="{ '--c': statusColor(r.status) }">{{ statusLabel(r.status) }}</span></td>
                  <td>{{ fmtArea(r.area) }}</td>
                  <td class="csd-td-arrow">
                    <button class="csd-expand" :title="expandedRows.includes(r.id) ? '收起' : '展开面积等其他信息'" @click="toggleExpand(r.id)">
                      {{ expandedRows.includes(r.id) ? '收起 ▲' : '展开 ▼' }}
                    </button>
                  </td>
                </tr>
                <tr v-if="expandedRows.includes(r.id)" class="csd-detail__extra">
                  <td colspan="9">
                    <span>建筑面积：<b>{{ fmtArea(r.buildingArea) }}</b></span>
                    <span>楼层：<b>{{ r.floor }}F</b></span>
                    <span>使用人：<b>{{ r.user || '—' }}</b></span>
                    <span>备注：<b>{{ r.remark || '—' }}</b></span>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
          <p v-if="!filteredDetailRows.length" class="csd-empty">没有符合条件的房间</p>
          </div>
          <div class="csd-detail__pager">
            <span class="table-pager__total">共 {{ filteredDetailRows.length }} 条</span>
            <span class="table-pager__count">第 {{ detailPage }} / {{ detailPageCount }} 页</span>
            <button :disabled="detailPage <= 1" @click="detailPage--">上一页</button>
            <button v-for="p in detailPageCount" :key="p" :class="{ active: p === detailPage }" @click="detailPage = p">{{ p }}</button>
            <button :disabled="detailPage >= detailPageCount" @click="detailPage++">下一页</button>
            <select v-model.number="detailPageSize" title="每页显示条数">
              <option v-for="n in [5, 10, 20, 50]" :key="n" :value="n">{{ n }} 条/页</option>
            </select>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import * as echarts from 'echarts/core';
import { PieChart, BarChart } from 'echarts/charts';
import { TooltipComponent, GridComponent, LegendComponent, GraphicComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { CAMPUS_ORDER } from '../data/buildingData';
import type { BuildingDataMap, BuildingProps } from '../data/buildingData';
import type { Room, RoomDataMap, RoomStatus } from '../data/roomData';
import { ROOM_STATUS_CONFIG } from '../data/roomData';

echarts.use([PieChart, BarChart, TooltipComponent, GridComponent, LegendComponent, GraphicComponent, CanvasRenderer]);
type ChartInstance = ReturnType<typeof echarts.init>;

const props = defineProps<{
  buildings: BuildingDataMap;
  rooms: RoomDataMap;
  /** 模型可点击节点数（仅用于说明"模型节点已归并为业务楼"） */
  modelBuildings: number;
  businessReady: boolean;
  /** 含代码派生的演示楼栋/房间时，示例角标常显（即使 geojson 加载成功） */
  hasDemoData?: boolean;
  /** 跳到房间管理时临时隐藏，但组件保持挂载以保留明细现场 */
  suspended?: boolean;
  /** 资产汇总：由父组件复用房间管理的资产派生规则，保证口径一致；测试环境可省略 */
  assetSummary?: (rooms: RoomRow[]) => { records: number; quantity: number; original: number; net: number };
}>();
const emit = defineEmits<{
  (e: 'close'): void;
  /** 点明细表里的楼栋名：跳到该楼栋的房间管理并定位到该房间（原明细弹窗保留现场） */
  (e: 'open-building', room: { building: string; id: string; roomNo: string; roomName: string }): void;
  /** 点树形导航第四级房间号：打开该房间详情（统计弹窗临时挂起，保留现场） */
  (e: 'open-room', room: RoomRow): void;
}>();

// ---------------------------------------------------------------------------
// 窗口化：标题栏拖拽 + 最大化
// ---------------------------------------------------------------------------
const maximized = ref(false);
const dragging = ref(false);
const dragOffset = reactive({ x: 0, y: 0 });
let dragStart: { px: number; py: number; ox: number; oy: number } | null = null;
// 明细弹窗独立一套窗口状态，避免拖主弹窗时明细跟着跑 / 两者最大化状态互相串
const detailMaximized = ref(false);
const detailDragging = ref(false);
const detailDragOffset = reactive({ x: 0, y: 0 });
let detailDragStart: { px: number; py: number; ox: number; oy: number } | null = null;

function onHeadPointerDown(e: PointerEvent): void {
  if (maximized.value) return;
  const t = e.target as HTMLElement | null;
  if (t?.closest('button, select, input, label')) return;
  dragging.value = true;
  dragStart = { px: e.clientX, py: e.clientY, ox: dragOffset.x, oy: dragOffset.y };
  e.preventDefault();
}
function onDetailHeadPointerDown(e: PointerEvent): void {
  if (detailMaximized.value) return;
  const t = e.target as HTMLElement | null;
  if (t?.closest('button, select, input, label')) return;
  detailDragging.value = true;
  detailDragStart = { px: e.clientX, py: e.clientY, ox: detailDragOffset.x, oy: detailDragOffset.y };
  e.preventDefault();
}
function onWindowPointerMove(e: PointerEvent): void {
  const maxX = Math.max(0, window.innerWidth / 2 - 120);
  const maxY = Math.max(0, window.innerHeight / 2 - 80);
  if (dragging.value && dragStart) {
    dragOffset.x = Math.min(maxX, Math.max(-maxX, dragStart.ox + e.clientX - dragStart.px));
    dragOffset.y = Math.min(maxY, Math.max(-maxY, dragStart.oy + e.clientY - dragStart.py));
  }
  if (detailDragging.value && detailDragStart) {
    detailDragOffset.x = Math.min(maxX, Math.max(-maxX, detailDragStart.ox + e.clientX - detailDragStart.px));
    detailDragOffset.y = Math.min(maxY, Math.max(-maxY, detailDragStart.oy + e.clientY - detailDragStart.py));
  }
}
function onWindowPointerUp(): void {
  dragging.value = false;
  dragStart = null;
  detailDragging.value = false;
  detailDragStart = null;
}
function toggleMaximized(): void {
  maximized.value = !maximized.value;
  dragging.value = false; dragStart = null;
  if (maximized.value) { dragOffset.x = 0; dragOffset.y = 0; }
}
function toggleDetailMaximized(): void {
  detailMaximized.value = !detailMaximized.value;
  detailDragging.value = false; detailDragStart = null;
  if (detailMaximized.value) { detailDragOffset.x = 0; detailDragOffset.y = 0; }
}
function onHeadDoubleClick(e: MouseEvent): void {
  if ((e.target as HTMLElement | null)?.closest('button, select, input, label')) return;
  toggleMaximized();
}
function onDetailHeadDoubleClick(e: MouseEvent): void {
  if ((e.target as HTMLElement | null)?.closest('button, select, input, label')) return;
  toggleDetailMaximized();
}

// ---------------------------------------------------------------------------
// 数据：统计主体 = 有房间档案的业务楼（模型节点已归并）；房间按用途分类
// ---------------------------------------------------------------------------
/** 只保留有房间数据的业务楼，校区取楼宇档案（主/东/西），不再用模型节点清单 */
const businessBuildings = computed<BuildingProps[]>(() => {
  const names = new Set<string>();
  for (const [key, rooms] of Object.entries(props.rooms ?? {})) {
    if (rooms?.length) names.add(key);
    for (const r of rooms ?? []) if (r?.building) names.add(String(r.building));
  }
  return [...names]
    .map((name) => ({ ...(props.buildings[name] ?? {}), name } as BuildingProps))
    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
});
const campuses = computed<string[]>(() => {
  const set = new Set<string>();
  for (const b of businessBuildings.value) if (b.campus) set.add(String(b.campus));
  const list = [...set].sort((a, b) => {
    const ia = CAMPUS_ORDER.indexOf(a), ib = CAMPUS_ORDER.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b, 'zh');
  });
  return ['全部', ...list];
});

interface RoomRow {
  id: string; roomNo: string; roomName: string; building: string; campus: string;
  floor: number; department: string; purpose: string; area: number;
  buildingArea: number; status: RoomStatus; user: string; remark: string;
}
const campusBuildings = computed(() =>
  businessBuildings.value.filter((b) => !selectedCampus.value || selectedCampus.value === '全部' || String(b.campus) === selectedCampus.value),
);
/** 全局房间清单（按业务档案归档，天然去重）；校区取业务楼宇档案，与左侧下拉同源 */
const roomRows = computed<RoomRow[]>(() => {
  const buildingCampus = new Map<string, string>();
  for (const b of businessBuildings.value) buildingCampus.set(b.name, String(b.campus ?? ''));
  const out: RoomRow[] = [];
  for (const [key, rooms] of Object.entries(props.rooms ?? {})) {
    for (const r of rooms ?? []) {
      const building = r.building || key;
      out.push({
        id: String(r.id ?? `${key}-${r.roomNo}`),
        roomNo: String(r.roomNo ?? ''),
        roomName: String(r.roomName ?? ''),
        building,
        campus: buildingCampus.get(building) ?? buildingCampus.get(key) ?? '',
        floor: Number(r.floor) || 0,
        department: String(r.department ?? ''),
        // 用 || 而非 ??：空字符串也要归到"未分类"，否则分类表/饼图会出现一个没名字的空白分类
        purpose: String(r.purpose || '未分类'),
        area: Number(r.area) || 0,
        buildingArea: Number(r.buildingArea) || 0,
        status: r.status,
        user: String(r.user ?? ''),
        remark: String(r.remark ?? ''),
      });
    }
  }
  return out;
});
/** 左侧筛选后的房间：校区 Tab 按校区+楼栋，部门 Tab 按部门 */
const scopedRooms = computed<RoomRow[]>(() =>
  roomRows.value.filter((r) => {
    if (sideTab.value === 'campus') {
      if (selectedCampus.value && selectedCampus.value !== '全部' && r.campus !== selectedCampus.value) return false;
      if (selectedBuilding.value && r.building !== selectedBuilding.value) return false;
    } else {
      // 部门 Tab 同样跟随校区：先按校区收窄，再按部门筛选（与顶部校区下拉联动）
      if (selectedCampus.value && selectedCampus.value !== '全部' && r.campus !== selectedCampus.value) return false;
      if (selectedDept.value && r.department !== selectedDept.value) return false;
    }
    return true;
  }),
);
/** 右侧顶部汇总卡片：楼栋/部门 + 房间 + 资产，全部按当前左侧筛选口径（scopedRooms）实时联动。
 *  楼栋汇总=涉及的楼栋数，部门汇总=涉及的部门数（均按房间实际归属，与柱图同源）。 */
const overviewStats = computed(() => {
  const rooms = scopedRooms.value;
  const buildingSet = new Set<string>();
  const deptSet = new Set<string>();
  for (const r of rooms) {
    if (r.building) buildingSet.add(r.building);
    const d = r.department?.trim();
    if (d) deptSet.add(d);
  }
  const buildingArea = rooms.reduce((s, r) => s + r.buildingArea, 0);
  const usableArea = rooms.reduce((s, r) => s + r.area, 0);
  const asset = props.assetSummary ? props.assetSummary(rooms) : { records: 0, quantity: 0, original: 0, net: 0 };
  return {
    dimensionLabel: sideTab.value === 'campus' ? '楼栋' : '部门',
    dimensionCount: sideTab.value === 'campus' ? buildingSet.size : deptSet.size,
    roomCount: rooms.length,
    buildingArea, usableArea,
    asset,
  };
});
/** 第一张卡片的悬浮说明：讲清「模型 36 栋 / 台账仅 6 栋」的口径差，并把建筑面积信息保留在这里 */
const overviewCardTitle = computed(() => {
  const area = fmtArea(overviewStats.value.buildingArea);
  if (sideTab.value === 'dept') return `部门汇总：统计当前筛选范围内涉及的部门数；建筑面积 ${area}。`;
  return `主校区 ${props.modelBuildings} 栋对应三维模型建筑，另有东校区、西校区演示楼栋；全校共 ${businessBuildings.value.length} 栋（均为演示数据，非真实台账）。当前范围建筑面积 ${area}。`;
});
const departments = computed<string[]>(() =>
  [...new Set(roomRows.value.map((r) => r.department).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh')),
);
/** 部门 Tab 的部门清单：与校区下拉联动，只列出当前校区实际有房的部门（明细弹窗仍用全量 departments） */
const deptOptions = computed<string[]>(() => {
  if (sideTab.value !== 'dept') return departments.value;
  const campus = selectedCampus.value;
  const pool =
    !campus || campus === '全部'
      ? roomRows.value
      : roomRows.value.filter((r) => r.campus === campus);
  return [...new Set(pool.map((r) => r.department).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh'));
});

const PALETTE = ['#378ADD', '#1D9E75', '#EF9F27', '#7F77DD', '#D4537E', '#639922', '#BA7517', '#D85A30'];
interface CategoryRow { label: string; count: number; area: number; buildingArea: number; pct: number; color: string }
const categoryRows = computed<CategoryRow[]>(() => {
  const map = new Map<string, { count: number; area: number; buildingArea: number }>();
  for (const r of scopedRooms.value) {
    const cur = map.get(r.purpose) ?? { count: 0, area: 0, buildingArea: 0 };
    cur.count += 1; cur.area += r.area; cur.buildingArea += r.buildingArea;
    map.set(r.purpose, cur);
  }
  const total = scopedRooms.value.length || 1;
  return [...map.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0], 'zh'))
    .map(([label, v], i) => ({
      label, count: v.count, area: v.area, buildingArea: v.buildingArea,
      pct: Math.round((v.count / total) * 1000) / 10, color: PALETTE[i % PALETTE.length],
    }));
});

// ---------------------------------------------------------------------------
// 左侧导航状态
// ---------------------------------------------------------------------------
const sideTab = ref<'campus' | 'dept'>('campus');
const selectedCampus = ref('');
const selectedBuilding = ref('');
const selectedDept = ref('');
watch(campuses, (list) => {
  if (!list.includes(selectedCampus.value)) selectedCampus.value = list.includes('全部') ? '全部' : list[0] ?? '';
}, { immediate: true });
function selectCampus(c: string): void { selectedCampus.value = c; selectedBuilding.value = ''; }
function onCampusChange(): void { selectedBuilding.value = ''; }
// 校区切换后原选中部门可能不在新校区的清单里（清单已联动校区），自动清空以免"幽灵筛选"
watch(deptOptions, (list) => {
  if (selectedDept.value && !list.includes(selectedDept.value)) selectedDept.value = '';
});

// ---------------------------------------------------------------------------
// 校区列表三级树：校区 → 楼栋 → 房间分类；配搜索框按楼栋/分类/房间号过滤
// ---------------------------------------------------------------------------
const campusSearch = ref('');
const deptSearch = ref('');
const expandedNodes = ref<Set<string>>(new Set());

interface CampusTreeNode {
  key: string;
  label: string;
  level: 'campus' | 'building' | 'category' | 'room';
  count: number;
  campus: string;
  building: string;
  category: string;
  /** 房间级节点携带完整房间对象，点击时 emit open-room */
  room?: RoomRow;
  children: CampusTreeNode[];
}

/**
 * 搜索归一化：去掉空白、分隔点「·」「-」并转小写，让「101室会议室」「101 室 · 会议室」
 * 这类带显示分隔符的组合输入与底层数据对齐。仅用于匹配，不影响显示。
 */
function normalizeSearchText(s: string): string {
  return String(s ?? '').toLowerCase().replace(/[\s·・\-—_]/g, '');
}

/**
 * 模糊命中判定：搜索词与文本都归一化后做子串匹配；若搜索词含空格则拆分，
 * 每一段都能在归一化文本里找到即算命中（AND），这样「101 会议室」「101室 会议」
 * 都能命中「101室 · 会议室」，凡是显示里有的 content 都能组合着搜。
 */
function fuzzyIncludes(text: string, q: string): boolean {
  if (!q) return true;
  const lower = String(text ?? '').toLowerCase();
  if (lower.includes(q)) return true;
  const haystack = normalizeSearchText(text);
  const nq = normalizeSearchText(q);
  if (nq && haystack.includes(nq)) return true;
  const tokens = q.split(/\s+/).map(normalizeSearchText).filter(Boolean);
  return tokens.length > 1 && tokens.every((t) => haystack.includes(t));
}

/**
 * 房间模糊匹配：房间号 / 带室形态 / 房间名 / 用途 / 部门 / 楼栋任一维度命中即可。
 * 用归一化组合串承载「101室会议室」这类跨字段组合输入，空格分词用 AND 兜底。
 * @param q 已 trim + toLowerCase 的搜索词
 */
function matchRoom(r: RoomRow, q: string, extra: string[] = []): boolean {
  if (!q) return true;
  const fields = [r.roomNo, `${r.roomNo}室`, r.roomName, r.purpose, ...extra];
  if (fields.some((v) => fuzzyIncludes(String(v ?? ''), q))) return true;
  const combined = `${r.roomNo}室${r.roomName ?? ''}${r.purpose ?? ''}${extra.join('')}`;
  return fuzzyIncludes(combined, q);
}

/** 由房间台账构建树；搜索词同时匹配楼栋名、分类名、房间号（含「室」形态）与房间名 */
const campusTree = computed<CampusTreeNode[]>(() => {
  const q = campusSearch.value.trim().toLowerCase();
  const rows = roomRows.value;
  return campuses.value.map((campus) => {
    const campusRows = campus === '全部' ? rows : rows.filter((r) => r.campus === campus);
    const buildingNames = [...new Set(campusRows.map((r) => r.building))].sort((a, b) => a.localeCompare(b, 'zh'));
    const buildingNodes: CampusTreeNode[] = [];
    for (const building of buildingNames) {
      const bRows = campusRows.filter((r) => r.building === building);
      const buildingHit = !!q && fuzzyIncludes(building, q);
      const catMap = new Map<string, RoomRow[]>();
      for (const r of bRows) {
        const list = catMap.get(r.purpose) ?? [];
        list.push(r);
        catMap.set(r.purpose, list);
      }
      const catNodes: CampusTreeNode[] = [];
      for (const [category, cRows] of catMap) {
        const catHit = !!q && fuzzyIncludes(category, q);
        const roomHits = q ? cRows.filter((r) => matchRoom(r, q)) : [];
        if (!q || buildingHit || catHit || roomHits.length) {
          // 第四级房间号：楼名/分类名命中则整栋整类展开，否则只列命中房间。
          // count 始终取「实际展示的房间数」，避免搜索态出现「楼栋12间→分类1间」的矛盾。
          const shownRooms = !q || buildingHit || catHit ? cRows : roomHits;
          const roomNodes: CampusTreeNode[] = shownRooms.map((r) => ({
            key: `room|${campus}|${building}|${category}|${r.id}`,
            label: `${r.roomNo}室 · ${r.roomName || '—'}`,
            level: 'room' as const,
            count: 0,
            campus, building, category,
            room: r,
            children: [],
          }));
          catNodes.push({
            key: `cat|${campus}|${building}|${category}`,
            label: category,
            level: 'category',
            count: shownRooms.length,
            campus, building, category,
            children: roomNodes,
          });
        }
      }
      if (!q || buildingHit || catNodes.length) {
        // 楼栋数字 = 其所有分类实际展示房间数之和；搜索态不再是「总数12、分类只1」
        const displayCount = catNodes.reduce((n, c) => n + c.count, 0);
        buildingNodes.push({
          key: `bld|${campus}|${building}`,
          label: building,
          level: 'building',
          count: displayCount,
          campus, building, category: '',
          children: catNodes.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh')),
        });
      }
    }
    return {
      key: `camp|${campus}`,
      label: campus,
      level: 'campus' as const,
      // 校区数字同样跟随实际展示数，三层口径一致
      count: buildingNodes.reduce((n, b) => n + b.count, 0),
      campus, building: '', category: '',
      children: buildingNodes,
    };
  });
});

function isNodeExpanded(key: string): boolean { return expandedNodes.value.has(key); }
function toggleNodeExpand(key: string): void {
  const s = new Set(expandedNodes.value);
  if (s.has(key)) s.delete(key); else s.add(key);
  expandedNodes.value = s;
}
/** 清空搜索：清空输入框并折叠所有树节点，避免搜索时自动展开的一大堆子集留在界面上 */
function clearCampusSearch(): void {
  campusSearch.value = '';
  expandedNodes.value = new Set();
}

/** 搜索词变化时：有词则展开命中节点让房间号可见；清空则全部折叠（用户反馈展开太多影响体验） */
watch(campusSearch, (val) => {
  if (!val.trim()) {
    expandedNodes.value = new Set();
    return;
  }
  const s = new Set(expandedNodes.value);
  for (const campusNode of campusTree.value) {
    s.add(campusNode.key);
    for (const bldNode of campusNode.children) {
      s.add(bldNode.key);
      for (const catNode of bldNode.children) s.add(catNode.key);
    }
  }
  expandedNodes.value = s;
});
/** 当前校区自动展开，保证楼栋可见；搜索与按需折叠由 expandedNodes 控制 */
watch(selectedCampus, (c) => {
  const s = new Set(expandedNodes.value);
  if (c) s.add(`camp|${c}`);
  expandedNodes.value = s;
}, { immediate: true });

function clickTreeNode(node: CampusTreeNode): void {
  if (node.level === 'campus') { selectCampus(node.campus); return; }
  // 房间号：打开该房间详情，不改动筛选（左侧当前筛选现场保留）
  if (node.level === 'room' && node.room) { emit('open-room', node.room); return; }
  // 顶部下拉已锁定具体校区时保留用户选择，避免点树里"全部"分支下的同名的楼把它重置回全部
  if (!selectedCampus.value || selectedCampus.value === '全部') selectedCampus.value = node.campus;
  selectedBuilding.value = node.building;
  if (node.level === 'category' && node.category) selectCategory(node.category);
}

/** 部门搜索：按名称过滤平铺清单（部门是交叉标签，不做树） */
const filteredDeptOptions = computed(() => {
  const q = deptSearch.value.trim().toLowerCase();
  return q ? deptOptions.value.filter((d) => d.toLowerCase().includes(q)) : deptOptions.value;
});

// ---------------------------------------------------------------------------
// ECharts 图表
// ---------------------------------------------------------------------------
const pieEl = ref<HTMLElement | null>(null);
const barEl = ref<HTMLElement | null>(null);
let pieChart: ChartInstance | null = null;
let barChart: ChartInstance | null = null;
const chartMode = ref<'bar' | 'pie'>('bar');
const selectedCategory = ref('');
/** 再次点击同一分类可取消筛选，回到全部范围 */
function selectCategory(label: string): void {
  selectedCategory.value = selectedCategory.value === label ? '' : label;
}
function clearCategory(): void { selectedCategory.value = ''; }
/** 柱图标题带上当前筛选范围（校区/楼栋 或 校区/部门），与图表数据的统计口径一致 */
const barTitle = computed(() => {
  const base = sideTab.value === 'campus' ? '各楼栋房间数' : '各部门房间数';
  const campus = selectedCampus.value && selectedCampus.value !== '全部' ? selectedCampus.value : '';
  const parts: string[] = [campus || '全部校区'];
  if (sideTab.value === 'campus') {
    if (selectedBuilding.value) parts.push(selectedBuilding.value);
  } else if (selectedDept.value) {
    parts.push(selectedDept.value);
  }
  if (selectedCategory.value) parts.push(selectedCategory.value);
  parts.push(base);
  return parts.join(' · ');
});
async function setChartMode(mode: 'bar' | 'pie'): Promise<void> {
  chartMode.value = mode;
  await nextTick();
  // 隐藏容器在初始化时宽度为 0，切到该视图后再惰性创建实例
  if (!canRenderChart()) return;
  if (mode === 'pie' && !pieChart && pieEl.value) {
    pieChart = echarts.init(pieEl.value);
    // 点扇区与点分类行/清单等价，三处同步联动柱图
    pieChart.on('click', (params) => { if (params.name) selectCategory(String(params.name)); });
  }
  if (mode === 'bar' && !barChart && barEl.value) barChart = echarts.init(barEl.value);
  drawCharts();
  onResize();
}

const barRows = computed(() => {
  const map = new Map<string, number>();
  const keyOf = (r: RoomRow) => sideTab.value === 'campus' ? r.building : (r.department || '未分配');
  // 选中分类后，柱图只统计该类房间在楼栋/部门的分布
  const rows = selectedCategory.value
    ? scopedRooms.value.filter((r) => r.purpose === selectedCategory.value)
    : scopedRooms.value;
  for (const r of rows) {
    const k = keyOf(r);
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
});

function drawCharts(): void {
  // 38 个用途分类标签会互相重叠：改为环图 + 中心总量，明细靠 tooltip 与右侧分类清单查看
  const roomTotal = scopedRooms.value.length;
  if (pieChart) pieChart.setOption({
    animationDuration: 300,
    tooltip: { trigger: 'item', formatter: '{b}: {c} 间 ({d}%)' },
    legend: { show: false },
    graphic: [
      { type: 'text', left: 'center', top: '44%', style: { text: String(roomTotal), fill: '#1b4e72', fontSize: 22, fontWeight: 700, textAlign: 'center' } },
      { type: 'text', left: 'center', top: '56%', style: { text: '房间总数', fill: '#93a0b2', fontSize: 11, textAlign: 'center' } },
    ],
    series: [{
      type: 'pie', radius: ['46%', '72%'], center: ['50%', '52%'],
      label: { show: false }, labelLine: { show: false },
      data: categoryRows.value.map((c) => ({
        name: c.label, value: c.count,
        itemStyle: {
          color: c.color,
          opacity: selectedCategory.value && selectedCategory.value !== c.label ? 0.28 : 1,
          borderColor: selectedCategory.value === c.label ? '#1f2a3a' : '#fff',
          borderWidth: selectedCategory.value === c.label ? 2 : 1,
        },
      })),
    }],
  }, true);
  if (barChart) barChart.setOption({
    animationDuration: 300,
    grid: { left: 8, right: 16, top: 12, bottom: 6, containLabel: true },
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    xAxis: { type: 'value', splitLine: { lineStyle: { color: '#eef1f6' } } },
    yAxis: {
      type: 'category', inverse: true,
      data: barRows.value.map((r) => r[0]),
      axisLabel: { color: '#64748b', fontSize: 11, width: 96, overflow: 'truncate' },
    },
    series: [{
      type: 'bar', data: barRows.value.map((r) => r[1]), barMaxWidth: 14,
      itemStyle: { color: '#378ADD', borderRadius: [0, 4, 4, 0] },
      label: { show: true, position: 'right', color: '#475569', fontSize: 11 },
    }],
  }, true);
}
function onResize(): void {
  if (chartMode.value === 'bar') barChart?.resize(); else pieChart?.resize();
}
/** jsdom 等无 canvas 环境跳过图表初始化，避免 zrender 在测试里抛错 */
function canRenderChart(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!c.getContext('2d');
  } catch { return false; }
}
onMounted(async () => {
  await nextTick();
  // 窗口拖拽/最大化不依赖图表：监听必须在 canRenderChart 提前返回之前注册
  window.addEventListener('resize', onResize);
  window.addEventListener('pointermove', onWindowPointerMove);
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('pointercancel', onWindowPointerUp);
  if (!canRenderChart()) return;
  if (barEl.value) barChart = echarts.init(barEl.value);
  drawCharts();
});
onBeforeUnmount(() => {
  pieChart?.dispose(); barChart?.dispose();
  window.removeEventListener('resize', onResize);
  window.removeEventListener('pointermove', onWindowPointerMove);
  window.removeEventListener('pointerup', onWindowPointerUp);
  window.removeEventListener('pointercancel', onWindowPointerUp);
});
watch([categoryRows, barRows, selectedCategory], () => drawCharts());
// 切换导航筛选后，原选中分类可能已不存在，清空以免柱图显示空数据
watch([sideTab, selectedCampus, selectedBuilding, selectedDept], () => {
  if (selectedCategory.value && !categoryRows.value.some((c) => c.label === selectedCategory.value)) {
    selectedCategory.value = '';
  }
});
watch(maximized, async () => { await nextTick(); onResize(); });

// ---------------------------------------------------------------------------
// 详情弹窗
// ---------------------------------------------------------------------------
const detailOpen = ref(false);
const detailCategory = ref('');
const detailCampus = ref('');
const detailBuilding = ref('');
const detailDept = ref('');
const detailKeyword = ref('');
const expandedRows = ref<string[]>([]);

function openDetail(category: string): void {
  // 打开明细时同步选中该分类，柱图与表格保持一致
  selectedCategory.value = category;
  detailCategory.value = category;
  // 校区 Tab 与部门 Tab 都带当前校区：否则部门 Tab 下打开的明细会悄悄变成"全部校区"口径
  detailCampus.value = selectedCampus.value && selectedCampus.value !== '全部' ? selectedCampus.value : '';
  detailBuilding.value = sideTab.value === 'campus' ? selectedBuilding.value : '';
  detailDept.value = sideTab.value === 'dept' ? selectedDept.value : '';
  detailKeyword.value = '';
  expandedRows.value = [];
  detailPage.value = 1;
  // 每次打开明细都从默认大小与居中位置开始，不沿用上次的拖拽/最大化状态
  detailDragOffset.x = 0; detailDragOffset.y = 0;
  detailMaximized.value = false;
  detailDragging.value = false; detailDragStart = null;
  detailOpen.value = true;
}
function closeDetail(): void { detailOpen.value = false; }
function resetDetailQuery(): void {
  detailCampus.value = ''; detailBuilding.value = ''; detailDept.value = ''; detailKeyword.value = '';
}
/** 楼栋 / 部门下拉随弹窗内校区与彼此的筛选收窄，与明细表同源，避免列出根本筛不出数据的选项 */
const detailBuildings = computed<string[]>(() =>
  [...new Set(roomRows.value
    .filter((r) => r.purpose === detailCategory.value
      && (!detailCampus.value || detailCampus.value === '全部' || r.campus === detailCampus.value)
      && (!detailDept.value || r.department === detailDept.value))
    .map((r) => r.building))].sort(),
);
const detailDeptOptions = computed<string[]>(() =>
  [...new Set(roomRows.value
    .filter((r) => r.purpose === detailCategory.value
      && (!detailCampus.value || detailCampus.value === '全部' || r.campus === detailCampus.value))
    .map((r) => r.department).filter(Boolean))].sort(),
);
// 切换校区/部门后，原选中楼栋或部门可能已不在范围内：自动清空，避免"幽灵筛选"导致结果恒为 0
watch([detailCampus, detailDept], () => {
  if (detailBuilding.value && !detailBuildings.value.includes(detailBuilding.value)) detailBuilding.value = '';
  if (detailDept.value && !detailDeptOptions.value.includes(detailDept.value)) detailDept.value = '';
});
const filteredDetailRows = computed<RoomRow[]>(() =>
  roomRows.value.filter((r) => {
    if (r.purpose !== detailCategory.value) return false;
    if (detailCampus.value && detailCampus.value !== '全部' && r.campus !== detailCampus.value) return false;
    if (detailBuilding.value && r.building !== detailBuilding.value) return false;
    if (detailDept.value && r.department !== detailDept.value) return false;
    const kw = detailKeyword.value.trim().toLowerCase();
    if (kw && !matchRoom(r, kw, [r.department, r.building])) return false;
    return true;
  }),
);
/** 明细弹窗的统计口径路径：校区 › 楼栋/部门 › 分类，随弹窗内筛选实时变化 */
const detailScopePath = computed(() => {
  const parts: string[] = [detailCampus.value || '全部校区'];
  if (detailDept.value) parts.push(detailDept.value);
  if (detailBuilding.value) parts.push(detailBuilding.value);
  parts.push(detailCategory.value || '全部房间');
  return parts.join(' › ');
});
const detailStats = computed(() => ({
  count: filteredDetailRows.value.length,
  area: filteredDetailRows.value.reduce((s, r) => s + r.buildingArea, 0),
  usable: filteredDetailRows.value.reduce((s, r) => s + r.area, 0),
}));
// 明细表分页：筛选变化回到第 1 页；导出仍基于全量 filteredDetailRows，不受分页影响
const detailPage = ref(1);
const detailPageSize = ref(10);
const detailPageCount = computed(() => Math.max(1, Math.ceil(filteredDetailRows.value.length / detailPageSize.value)));
const pagedDetailRows = computed(() => filteredDetailRows.value.slice(
  (detailPage.value - 1) * detailPageSize.value, detailPage.value * detailPageSize.value,
));
watch([detailCategory, detailCampus, detailBuilding, detailDept, detailKeyword, detailPageSize], () => {
  detailPage.value = 1;
  expandedRows.value = [];
});
watch(detailPageCount, (count) => { if (detailPage.value > count) detailPage.value = count; });
function toggleExpand(id: string): void {
  expandedRows.value = expandedRows.value.includes(id)
    ? expandedRows.value.filter((x) => x !== id)
    : [...expandedRows.value, id];
}
/** 零依赖 SpreadsheetML .xls 导出当前查询结果 */
function exportDetailExcel(): void {
  // 第三项 numeric=true 的列按数字导出，Excel 里可直接求和/排序；非数字值回退字符串避免 SpreadsheetML 报错
  const cols: Array<[string, (r: RoomRow) => unknown, boolean?]> = [
    ['校区', (r) => r.campus], ['楼栋名称', (r) => r.building],
    ['房间号', (r) => r.roomNo], ['房间名称', (r) => r.roomName],
    ['用途', (r) => r.purpose], ['部门', (r) => r.department],
    ['状态', (r) => statusLabel(r.status)], ['使用面积(㎡)', (r) => r.area, true],
    ['建筑面积(㎡)', (r) => r.buildingArea, true], ['楼层', (r) => r.floor, true],
    ['使用人', (r) => r.user], ['备注', (r) => r.remark],
  ];
  const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cell = (v: unknown, numeric?: boolean): string => {
    const raw = String(v ?? '');
    if (numeric && raw !== '' && Number.isFinite(Number(raw))) {
      return `<Cell><Data ss:Type="Number">${Number(raw)}</Data></Cell>`;
    }
    return `<Cell><Data ss:Type="String">${esc(raw)}</Data></Cell>`;
  };
  const head = `<Row>${cols.map(([h]) => `<Cell><Data ss:Type="String">${esc(h)}</Data></Cell>`).join('')}</Row>`;
  const rows = filteredDetailRows.value.map((r) => `<Row>${cols.map(([, get, numeric]) => cell(get(r), numeric)).join('')}</Row>`).join('');
  const xml = `<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="房间明细"><Table>${head}${rows}</Table></Worksheet></Workbook>`;
  const blob = new Blob(['\ufeff', xml], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${detailCategory.value}房间明细.xls`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function fmtArea(n: number | null | undefined): string {
  const v = Number(n);
  return n != null && Number.isFinite(v) && v > 0 ? `${v.toLocaleString()} ㎡` : '—';
}
/** 金额简写：资产汇总卡片空间有限，万以上用「万」单位，避免长数字挤爆卡片 */
function fmtMoney(n: number | null | undefined): string {
  const v = Number(n) || 0;
  if (v >= 10000) return `${(v / 10000).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 万`;
  return v.toLocaleString('zh-CN');
}
function statusLabel(s: RoomStatus): string { return ROOM_STATUS_CONFIG[s]?.label ?? s; }
function statusColor(s: RoomStatus): string { return ROOM_STATUS_CONFIG[s]?.deep ?? '#888'; }
</script>

<style scoped>
.csd-mask {
  position: absolute; inset: 0; z-index: 260;
  display: flex; align-items: center; justify-content: center;
  background: rgba(6, 10, 20, 0.6); backdrop-filter: blur(3px);
}
.csd-mask--detail { z-index: 300; }
.csd-dialog {
  width: min(1600px, 90vw); max-width: 90vw; height: min(920px, 90vh); max-height: 90vh;
  display: flex; flex-direction: column;
  border: 1px solid #e2e8f1; border-radius: 14px; background: #fff;
  box-shadow: 0 24px 70px rgba(10, 22, 40, 0.32);
  overflow: hidden;
}
.csd-dialog--max { width: 96vw; max-width: 96vw; height: 94vh; max-height: 94vh; border-radius: 12px; }
.csd-head {
  display: flex; align-items: center; gap: 16px;
  padding: 14px 18px; border-bottom: 1px solid #eef1f6; color: #16233a;
}
.csd-head--movable { cursor: move; user-select: none; }
.csd-head--dragging { user-select: none; }
.csd-head__title { display: flex; align-items: center; gap: 8px; flex: 1; }
.csd-head__title strong { font-size: 16px; font-weight: 700; }
.csd-head__dot { width: 9px; height: 9px; border-radius: 50%; background: #1a8f5a; box-shadow: 0 0 0 4px rgba(26,143,90,.13); }
.csd-head__warn { font-size: 10px; color: #b26a00; background: #fdf1dc; padding: 2px 7px; border-radius: 4px; }
.csd-campus { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #5a6678; }
.csd-campus select, .csd-side__select {
  height: 30px; padding: 0 26px 0 10px; border: 1px solid #cfd8e5; border-radius: 6px;
  color: #1f2a3a; background: #f7f9fc; font-size: 12.5px; font-weight: 600; cursor: pointer;
}
.csd-max, .csd-close {
  width: 28px; height: 28px; border: 0; border-radius: 6px; color: #7c8798;
  background: transparent; display: flex; align-items: center; justify-content: center; cursor: pointer;
}
.csd-close { font-size: 21px; line-height: 1; }
.csd-max:hover { color: #0b6fb8; background: #eef4fa; }
.csd-close:hover { color: #c0392b; background: #f2e9e9; }

.csd-main { flex: 1; display: flex; min-height: 0; }
.csd-side {
  width: 260px; flex-shrink: 0; border-right: 1px solid #e6ebf2;
  background: #fbfcfe; display: flex; flex-direction: column; overflow-y: auto;
}
.csd-side__tabs { display: flex; border-bottom: 1px solid #e6ebf2; }
.csd-side__tabs button {
  flex: 1; padding: 12px 4px; border: 0; border-bottom: 2px solid transparent;
  background: transparent; color: #6b7789; font-size: 12px; font-weight: 600; cursor: pointer;
}
.csd-side__tabs button.active { color: #0b6fb8; border-bottom-color: #0b6fb8; background: #fff; }
.csd-side__pane { padding: 14px 12px; }
.csd-side__label { margin: 0 0 8px; font-size: 11.5px; font-weight: 600; color: #475569; }
.csd-side__label small { font-weight: 400; color: #94a0b0; }
.csd-side__item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 8px 9px; margin-bottom: 4px; border: 1px solid transparent; border-radius: 7px;
  background: transparent; color: #3a4658; font-size: 12px; text-align: left; cursor: pointer;
}
.csd-side__item i { width: 7px; height: 7px; border-radius: 50%; background: #cbd5e1; flex-shrink: 0; }
.csd-side__item:hover { background: #f0f5fa; }
.csd-side__item.active { background: #e8f4fd; border-color: #b9dcf4; color: #0b6fb8; font-weight: 600; }
.csd-side__item.active i { background: #0b6fb8; }
.csd-side__sub { margin-top: 16px; padding-top: 14px; border-top: 1px dashed #dbe3ed; }
.csd-side__select { width: 100%; }
.csd-side__tip { margin: 8px 0 0; font-size: 10.5px; color: #94a0b0; line-height: 1.5; }
.csd-side__pane--tree { display: flex; flex-direction: column; min-height: 0; }
.csd-side__searchbox { position: relative; flex-shrink: 0; }
.csd-side__search {
  width: 100%; height: 32px; padding: 0 30px 0 10px; margin-bottom: 8px;
  border: 1px solid #cfd8e5; border-radius: 6px; background: #fff;
  color: #1f2a3a; font-size: 12px; outline: none;
}
.csd-side__search:focus { border-color: #0b6fb8; box-shadow: 0 0 0 2px rgba(11,111,184,.12); }
.csd-side__search::placeholder { color: #a7b1c0; }
.csd-side__clear {
  position: absolute; right: 5px; top: 5px; width: 22px; height: 22px;
  border: 0; border-radius: 50%; background: transparent; color: #8a96a8;
  font-size: 17px; line-height: 20px; cursor: pointer; padding: 0;
}
.csd-side__clear:hover { background: #eef2f7; color: #4a5568; }
.csd-side__hint { margin: 0 0 6px; font-size: 10.5px; color: #0b6fb8; }
.csd-side__hint--empty { color: #c2571a; line-height: 1.45; }
.csd-tree { flex: 1; min-height: 0; overflow-y: auto; margin: 0 -6px; padding: 0 6px; }
.csd-tree__row { display: flex; align-items: stretch; margin-bottom: 2px; border-radius: 6px; border: 1px solid transparent; }
.csd-tree__row--campus { background: #eef4fa; }
.csd-tree__row--building { margin-left: 14px; }
.csd-tree__row--category { margin-left: 30px; }
.csd-tree__row--room { margin-left: 46px; border-color: transparent; }
.csd-tree__row--room:hover { background: #f0f7fd; border-color: #d6e9f8; }
.csd-tree__row--room .csd-tree__label { padding-top: 4px; padding-bottom: 4px; font-size: 11.5px; color: #5b6a7d; }
.csd-tree__row--room .csd-tree__leaf::after { width: 4px; height: 4px; background: #dbe3ed; }
.csd-tree__row.active { background: #e8f4fd; border-color: #b9dcf4; }
.csd-tree__toggle {
  width: 22px; flex-shrink: 0; border: 0; background: transparent;
  color: #7c8798; font-size: 11px; cursor: pointer; line-height: 1;
}
.csd-tree__leaf { width: 22px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
.csd-tree__leaf::after { content: ''; width: 5px; height: 5px; border-radius: 50%; background: #cbd5e1; }
.csd-tree__row--category.active .csd-tree__leaf::after { background: #0b6fb8; }
.csd-tree__label {
  flex: 1; min-width: 0; display: flex; align-items: center; justify-content: space-between; gap: 6px;
  padding: 6px 8px 6px 0; border: 0; background: transparent; text-align: left;
  color: #3a4658; font-size: 12px; cursor: pointer;
}
.csd-tree__row--campus .csd-tree__label { font-weight: 600; color: #24344a; }
.csd-tree__row.active .csd-tree__label { color: #0b6fb8; font-weight: 600; }
.csd-tree__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.csd-tree__num { flex-shrink: 0; font-size: 10.5px; color: #94a0b0; }
.csd-tree__row.active .csd-tree__num { color: #0b6fb8; }
.csd-tree__empty { margin: 12px 4px; font-size: 11.5px; color: #94a0b0; text-align: center; }

.csd-content { flex: 1; min-width: 0; overflow-y: auto; padding: 12px 18px 12px; background: #f4f7fb; }
/* 顶部汇总卡片：楼栋/部门 + 房间 + 资产，数字跟随左侧筛选联动 */
.csd-overview { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-bottom: 14px; }
.csd-overview__card {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  min-width: 0; padding: 12px 14px; border-radius: 10px;
  background: linear-gradient(140deg, #f3f7fc, #eaf1f9); border: 1px solid #dfe9f4;
}
.csd-overview__meta { min-width: 0; flex: 1; }
.csd-overview__label { display: block; font-size: 11.5px; color: #6c7b90; margin-bottom: 4px; }
.csd-overview__card b { font-size: 24px; font-weight: 800; color: #1b4e72; line-height: 1.2; flex-shrink: 0; white-space: nowrap; }
.csd-overview__card b small { font-size: 12px; font-weight: 600; }
.csd-overview__sub { display: block; margin-top: 5px; font-size: 10.5px; color: #8392a6; line-height: 1.4; }
.csd-overview__card--rooms { background: linear-gradient(140deg, #eef8f3, #e2f1e9); border-color: #d3e9dd; }
.csd-overview__card--rooms b { color: #1a7a52; }
.csd-overview__card--asset { background: linear-gradient(140deg, #fbf5ec, #f6ebd8); border-color: #eddfc4; }
.csd-overview__card--asset b { color: #a5671c; }
.csd-chart-card {
  background: #fff; border: 1px solid #e6ebf2; border-radius: 10px;
  padding: 12px 14px; margin-bottom: 14px;
}
.csd-chart-card__head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.csd-chart-card h4 { margin: 0; min-width: 0; font-size: 13px; font-weight: 700; color: #1f2a3a; line-height: 1.4; }
.csd-chart-card h4 small { font-size: 10.5px; font-weight: 400; color: #9aa5b5; margin-left: 6px; white-space: nowrap; }
.csd-chart-tabs { display: flex; gap: 6px; }
.csd-chart-tabs button {
  border: 1px solid #dbe3ed; background: #f7f9fc; color: #64748b;
  border-radius: 6px; padding: 4px 10px; font-size: 11px; cursor: pointer;
}
.csd-chart-tabs button.active { background: #e8f4fd; border-color: #b9dcf4; color: #0b6fb8; font-weight: 600; }
.csd-chart-hint { margin: 4px 0 6px; font-size: 11px; color: #7a8698; }
.csd-chart-hint button { border: 0; background: transparent; color: #0b6fb8; font-size: 11px; cursor: pointer; padding: 0 2px; }
.csd-chart-hint button:hover { text-decoration: underline; }
.csd-chart { width: 100%; height: 200px; }
.csd-pie-layout { display: flex; align-items: center; gap: 18px; min-height: 200px; }
.csd-chart--pie { width: 38%; min-width: 250px; flex-shrink: 0; }
.csd-pie-list {
  flex: 1; min-width: 0; max-height: 200px; overflow-y: auto;
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px 18px;
  list-style: none; margin: 0; padding: 0;
}
.csd-pie-list li { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: #475569; padding: 3px 0; border-bottom: 1px solid #f0f3f7; cursor: pointer; }
.csd-pie-list li:hover { background: #f5f9fd; }
.csd-pie-list li.active { background: #e8f4fd; font-weight: 600; color: #0b6fb8; }
.csd-pie-list li i { width: 8px; height: 8px; border-radius: 2px; flex-shrink: 0; }
.csd-pie-list__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.csd-pie-list b { margin-left: auto; color: #93a0b2; font-variant-numeric: tabular-nums; }
.csd-pie-link { border: 0; background: transparent; color: #0b6fb8; font-size: 11.5px; cursor: pointer; padding: 0; white-space: nowrap; }
.csd-pie-link:hover { text-decoration: underline; }

.csd-card { background: #fff; border: 1px solid #e6ebf2; border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
.csd-card h4 { margin: 0 0 12px; font-size: 13px; font-weight: 700; color: #1f2a3a; }
.csd-card h4 small { font-size: 10.5px; font-weight: 400; color: #9aa5b5; margin-left: 6px; }
.csd-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.csd-table th {
  text-align: left; padding: 8px 10px; color: #7a8698; font-weight: 600; font-size: 11px;
  background: #f7f9fc; border-bottom: 1px solid #e6ebf2;
}
.csd-table td { padding: 9px 10px; color: #3a4658; border-bottom: 1px solid #f0f3f7; }
/* 表头吸附：滚动时表头固定在各自滚动容器顶部；z-index 保证不被选中行高亮盖住。
   分类表滚动区限高（分类变多时才滚）；明细表滚动区由 flex 撑满剩余高度。 */
.csd-table thead th { position: sticky; top: 0; z-index: 3; background: #f7f9fc; }
.csd-table-scroll { overflow-y: auto; overscroll-behavior: contain; }
.csd-table-scroll--category { max-height: 250px; }
/* 房间分类表：三个数字列 + 「房间数」列表头与数据都居中，「房间分类」名称列保持左对齐 */
.csd-table--category .csd-th-center,
.csd-table--category .csd-td-center { text-align: center; }
.csd-table--category tbody tr { cursor: pointer; }
.csd-table--category tbody tr:hover { background: #f5f9fd; }
.csd-table--category tbody tr.active { background: #e8f4fd; }
.csd-table--category tbody tr.active .csd-td-name { color: #0b6fb8 !important; }
.csd-td-name { font-weight: 700; color: #1f2a3a !important; }
.csd-td-roomname { max-width: 116px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 明细表楼栋名：可点击跳到该楼栋房间管理 Tab */
.csd-building-link {
  border: 0; background: transparent; padding: 0; margin: 0;
  font: inherit; font-weight: 700; color: inherit; cursor: pointer;
}
.csd-building-link:hover { color: #0b6fb8; text-decoration: underline; }
.csd-building-link__hint { margin-left: 6px; font-size: 10.5px; font-weight: 400; color: #94a0b0; white-space: nowrap; }
.csd-building-link:hover .csd-building-link__hint { color: #0b6fb8; }
.csd-td-arrow { text-align: right; white-space: nowrap; }
.csd-cat-dot { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 7px; }
.csd-link { border: 0; background: transparent; color: #0b6fb8; font-size: 12.5px; font-weight: 600; cursor: pointer; padding: 0; }
.csd-link:hover { text-decoration: underline; }
.csd-status-tag {
  display: inline-block; padding: 2px 8px; border-radius: 10px;
  font-size: 10.5px; color: var(--c); background: color-mix(in srgb, var(--c) 12%, #fff);
}
.csd-empty { text-align: center; color: #9aa5b5; font-size: 12px; padding: 18px 0 6px; }
.csd-expand { border: 0; background: transparent; color: #0b6fb8; font-size: 11.5px; cursor: pointer; }

/* 详情弹窗 */
.csd-detail {
  width: 1040px; max-width: 94vw; height: 82vh; display: flex; flex-direction: column;
  border: 1px solid #e2e8f1; border-radius: 14px; background: #fff; overflow: hidden;
  box-shadow: 0 24px 70px rgba(10, 22, 40, 0.32);
}
.csd-detail--max { width: 96vw; max-width: 96vw; height: 94vh; max-height: 94vh; border-radius: 12px; }
.csd-detail__head {
  display: flex; align-items: center; padding: 13px 18px;
  border-bottom: 1px solid #eef1f6; color: #16233a;
}
.csd-detail__title { flex: 1; display: flex; align-items: center; gap: 8px; font-size: 15px; }
.csd-detail__body { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 16px 18px 18px; background: #f4f7fb; }
/* KPI / 查询区固定，只有表格卡片内部滚动（方案 B） */
.csd-detail__body > .csd-detail__kpis,
.csd-detail__body > .csd-detail__query { flex: 0 0 auto; }
.csd-card--table-scroll { flex: 1; min-height: 0; display: flex; flex-direction: column; margin-bottom: 0; overflow: hidden; }
.csd-card--table-scroll .csd-table-scroll { flex: 1; min-height: 0; }
/* 明细弹窗分页条：贴近卡片底部右侧 */
.csd-detail__pager {
  display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 5px;
  padding: 8px 2px 0; color: #64748b; font-size: 11.5px; flex: 0 0 auto;
}
.csd-detail__pager .table-pager__total { margin-right: auto; }
.csd-detail__pager button {
  border: 1px solid #dbe3ed; background: #fff; color: #64748b; border-radius: 5px;
  padding: 3px 9px; font-size: 11.5px; cursor: pointer;
}
.csd-detail__pager button:hover:not(:disabled) { border-color: #0b6fb8; color: #0b6fb8; }
.csd-detail__pager button:disabled { opacity: .45; cursor: default; }
.csd-detail__pager button.active { background: #e8f4fd; border-color: #b9dcf4; color: #0b6fb8; font-weight: 600; }
.csd-detail__pager select {
  border: 1px solid #dbe3ed; background: #fff; color: #64748b; border-radius: 5px;
  padding: 3px 6px; font-size: 11.5px; cursor: pointer;
}
.csd-detail__kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 14px; }
.csd-kpi { padding: 11px 14px; border-radius: 8px; background: linear-gradient(140deg, #f3f7fc, #eaf1f9); border: 1px solid #dfe9f4; }
.csd-kpi span { display: block; font-size: 11px; color: #6c7b90; margin-bottom: 3px; }
.csd-kpi b { font-size: 19px; font-weight: 800; color: #1b4e72; }
.csd-kpi--accent { background: linear-gradient(140deg, #eaf7f1, #ddf0e6); border-color: #cfe9dc; }
.csd-kpi--accent b { color: #1a7a52; }
.csd-detail__query { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
.csd-detail__query label { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: #5a6678; }
.csd-detail__query select {
  height: 30px; padding: 0 8px; border: 1px solid #cfd8e5; border-radius: 6px;
  background: #fff; color: #1f2a3a; font-size: 12px; cursor: pointer;
}
.csd-detail__search {
  height: 30px; padding: 0 10px; border: 1px solid #cfd8e5; border-radius: 6px;
  font-size: 12px; color: #1f2a3a; width: 180px;
}
.csd-detail__btn {
  height: 30px; padding: 0 12px; border: 1px solid #cfd8e5; border-radius: 6px;
  background: #fff; color: #475569; font-size: 12px; cursor: pointer;
}
.csd-detail__btn--primary { background: #0b6fb8; border-color: #0b6fb8; color: #fff; }
.csd-detail__btn:hover { opacity: .88; }
.csd-detail__extra td { background: #f8fbfe; color: #5a6678; font-size: 11.5px; }
.csd-detail__extra span { display: inline-block; margin-right: 22px; }
.csd-detail__extra b { color: #1f2a3a; }
</style>
