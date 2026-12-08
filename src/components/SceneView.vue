<template>
  <div ref="shellRef" class="scene-shell">
    <div ref="mapContainer" class="scene-map"></div>

    <!-- 加载/错误遮罩 -->
    <div v-if="status !== 'ready'" class="scene-overlay">
      <template v-if="status === 'loading-amap'">
        <span class="spinner"></span>
        <strong>正在加载高德地图 JS API…</strong>
      </template>
      <template v-else-if="status === 'loading-model'">
        <span class="spinner"></span>
        <strong>正在加载校园 GLB 模型…</strong>
        <small v-if="modelProgress >= 0 && modelProgress < 100">{{ modelProgress }}%</small>
        <small v-if="modelStageText">{{ modelStageText }}</small>
      </template>
      <template v-else-if="status === 'error'">
        <strong class="err">{{ errorMessage }}</strong>
        <div class="err-hint">
          <template v-if="!keyConfigured">
            1. 打开高德开放平台 console.amap.com，创建「Web端(JS API)」应用<br />
            2. 复制 Key 和「安全密钥 securityJsCode」<br />
            3. 填入项目根目录的 <code>.env</code> 文件（已为你生成）<br />
            4. 保存后重启 <code>npm run dev</code>
          </template>
          <template v-else>请检查模型路径、网络连接后刷新重试</template>
        </div>
      </template>
    </div>

    <!-- 统计概览触发按钮：占据原标题徽标位置（左上角），点击后在弹窗中校区下钻（总览 → 详情 → 楼栋 → 楼层 → 房间） -->
    <button
      v-if="modelStats || buildingOverview.modelBuildings"
      class="stats-trigger"
      type="button"
      title="打开校区数据统计（楼栋数按模型上的全部建筑统计）"
      @click="statsDialogOpen = true"
    >
      <span class="stats-trigger__dot"></span>
      <strong>统计概览</strong>
      <!-- s489: 楼栋数回到模型口径 modelBuildings（36 栋全部可点击建筑）。
           统计弹窗也以这 36 栋为唯一主体（全部主校区），首页与弹窗数字天然一致。 -->
      <span class="stats-trigger__brief">{{ buildingOverview.modelBuildings }} 栋 · {{ buildingOverview.roomTotal }} 间房</span>
      <span class="stats-trigger__arrow">↗</span>
    </button>

    <!-- v-if 保证首次打开才挂载（图表不能在隐藏的 0 尺寸容器里初始化）；
         suspended 让「明细→房间管理」跳转时组件留驻内存，明细的筛选/页码/拖拽/最大化现场不丢。
         组件是多根节点，不能用组件级 v-show，否则明细遮罩仍会挡住上层弹窗。 -->
    <CampusStatsDialog
      v-if="statsDialogOpen || statsSuspended"
      :buildings="buildingData"
      :rooms="roomData"
      :model-buildings="buildingOverview.modelBuildings"
      :business-ready="businessReady"
      :has-demo-data="true"
      :suspended="statsSuspended"
      :asset-summary="summarizeAssetsForStats"
      @close="closeStatsDialog"
      @open-building="openStatsBuilding"
      @open-room="openStatsRoom"
    />

    <!-- 工具栏 -->
    <div class="toolbar">
      <div class="toolbar__group">
        <span class="toolbar__label">视图</span>
        <!-- 2.5D / 室内暂未开发：按钮不放在本行（会加宽工具栏压住搜索框），
             改由下方 .toolbar-pending 占位展示；此处只保留默认三维。
             恢复方法见下方待开发占位条的注释与 setView() / toggleIndoor()。 -->
        <button class="toolbar__btn" :class="{ active: currentView === '3d' }" @click="setView('3d')">三维</button>
        <button
          class="toolbar__btn"
          :class="{ active: orbitMode }"
          title="视角模式：开启后按住鼠标左键拖动，左右旋转、上下俯仰（上拖更俯视），滚轮仍可缩放；按 Esc 或再点一次退出"
          @click="toggleOrbit"
        >视角</button>
      </div>
      <div class="toolbar__group">
        <span class="toolbar__label">量算</span>
        <button class="toolbar__btn" :class="{ active: measureTool === 'distance' }" @click="startMeasure('distance')">测距</button>
        <button class="toolbar__btn" :class="{ active: measureTool === 'area' }" @click="startMeasure('area')">测面</button>
        <button class="toolbar__btn toolbar__btn--ghost" @click="stopMeasure">清除</button>
      </div>
    </div>

    <!-- 待开发功能占位：让用户知道规划里有 2.5D / 室内，但明确不可点（置灰）。
         单独占右上角第二行，不塞进主工具栏——主工具栏右移会压住居中的搜索框。
         恢复 2.5D：去掉 disabled 与 --pending 样式，把按钮移回「视图」组并绑回 setView('2.5d')，
                    再删除 setView() 中的 2.5D 禁用判断（MapScene.setMapView 的 35° 分支一直保留）。
         恢复室内：去掉 disabled 与 --pending 样式，把按钮移回「视图」组并绑回 toggleIndoor，
                   再取消 toggleIndoor() / handleDoubleClick() / onDoubleClick 注册 / ESC 分支 /
                   室内视角提示 badge 的注释（MapScene.enterIndoorView 等底层实现一直保留）。 -->
    <div class="toolbar-pending">
      <button class="toolbar__btn toolbar__btn--pending" disabled aria-disabled="true" title="2.5D 视图待开发">
        2.5D<span class="toolbar__btn__tag">（待开发）</span>
      </button>
      <button class="toolbar__btn toolbar__btn--pending" disabled aria-disabled="true" title="室内视角待开发">
        室内<span class="toolbar__btn__tag">（待开发）</span>
      </button>
    </div>

    <!-- 视角操作引导条：视角模式时常驻，明确告知「怎么操作/怎么退出」 -->
    <div v-if="orbitMode" class="rotate-guide">
      <span class="rotate-guide__dot"></span>
      <div class="rotate-guide__text">
        <strong>视角模式</strong>
        <span>按住鼠标左键拖动：左右旋转视角，上下调整俯仰（上拖更俯视）；滚轮仍可缩放</span>
      </div>
      <button class="rotate-guide__exit" @click="toggleOrbit">退出 <kbd>Esc</kbd></button>
    </div>

    <!-- 右下角罗盘：N 始终指向正北，拖动罗盘旋转视角，单击回到初始朝向 -->
    <div
      class="compass"
      :class="{ 'compass--dragging': compassDragging }"
      title="拖动罗盘旋转视角 · 单击回到初始朝向"
      @pointerdown="onCompassDown"
      @pointermove="onCompassMove"
      @pointerup="onCompassUp"
      @pointercancel="onCompassUp"
      @click="onCompassClick"
    >
      <div class="compass__face">
        <span class="compass__n">N</span>
        <div class="compass__needle" :style="{ transform: `translate(-50%, -50%) rotate(${compassRotation}deg)` }">
          <span class="compass__tip compass__tip--n"></span>
          <span class="compass__tip compass__tip--s"></span>
        </div>
        <span class="compass__center"></span>
      </div>
    </div>

    <!-- 量算操作引导条：测量进行时常驻，明确告知「怎么结束」，避免只靠隐蔽的双击提示 -->
    <div v-if="measureActive" class="measure-guide" :class="measureTool === 'area' ? 'measure-guide--area' : ''">
      <span class="measure-guide__dot"></span>
      <div class="measure-guide__text">
        <strong>{{ measureTool === 'area' ? '测面中' : '测距中' }}</strong>
        <span>{{ measureGuideText }}</span>
      </div>
      <button class="measure-guide__cancel" @click="stopMeasure">清除 <kbd>Esc</kbd></button>
      <div class="measure-guide__sub">已临时切到俯视便于准确测量，点「清除」后自动恢复原视角。结束方式：双击地图空白处，或按 Enter；按 Esc 清除本次测量</div>
    </div>

    <!-- 量算结果：锚定在测绘范围内（图形质心 / 折线中点），随视角变化跟随图形 -->
    <div
      v-if="measureResult && measureAnchor"
      class="measure-anchor"
      :class="measureResult.mode === 'area' ? 'measure-anchor--area' : ''"
      :style="measureAnchorStyle"
    ></div>
    <div
      v-if="measureResult"
      ref="measurePanelEl"
      class="measure-panel"
      :class="measureResult.mode === 'area' ? 'measure-panel--area' : 'measure-panel--distance'"
      :style="measurePanelStyle"
    >
      <div class="measure-panel__head">
        <strong>{{ measureResult.mode === 'distance' ? '测距结果' : '测面结果' }}</strong>
        <span v-if="measureActive" class="measure-panel__state measure-panel__state--live">测量中</span>
        <span v-else class="measure-panel__state">已完成</span>
        <button class="measure-panel__close" aria-label="清除" @click="stopMeasure">×</button>
      </div>
      <div v-if="measureResult.mode === 'distance'" class="measure-panel__body">
        <div class="measure-panel__total">总长度：<b>{{ formatMeters(measureResult.value) }}</b></div>
        <ol v-if="measureResult.segments && measureResult.segments.length" class="measure-panel__segs">
          <li v-for="(s, i) in measureResult.segments" :key="i">
            <span>第 {{ i + 1 }} 段</span><span>{{ formatMeters(s) }}</span>
          </li>
        </ol>
      </div>
      <div v-else class="measure-panel__body">
        <div class="measure-panel__total">总面积：<b>{{ formatArea(measureResult.value) }}</b></div>
        <div class="measure-panel__meta">顶点数：{{ measureResult.points }}</div>
        <div v-if="measureAreaCheck" class="measure-panel__check">
          <div class="measure-panel__check-title">仅作核验 · 不写入房间档案</div>
          <div>房间 {{ measureAreaCheck.roomNo }}：档案 {{ formatArea(measureAreaCheck.official) }}（来源：{{ measureAreaCheck.sourceLabel }}）</div>
          <div>
            测面差值：<b :class="measureAreaCheck.warning ? 'is-warn' : 'is-ok'">{{ formatAreaDelta(measureAreaCheck.diff) }}</b>
            <span class="measure-panel__check-ratio">（{{ measureAreaCheck.ratio >= 0 ? '+' : '' }}{{ measureAreaCheck.ratio.toFixed(1) }}%）</span>
          </div>
          <div v-if="measureAreaCheck.warning" class="measure-panel__check-warn">偏差超过 5%，请在 2D 平面图核对边界；测面不直接覆盖档案面积。</div>
        </div>
      </div>
      <!-- 测量中由上方引导条负责说明操作，这里不再重复占高度；结束后给一句简短提示 -->
      <div v-if="!measureActive" class="measure-panel__tip">
        已结束 · 再点地图可开始新一次测量，点「清除」退出量算
      </div>
    </div>

    <!-- 【待开发·已注释】室内视角提示：恢复室内功能时取消本注释包裹即可。
    <div v-if="isIndoorView" class="indoor-badge">
      <span class="indoor-badge__dot"></span>
      室内视角 · 按 ESC 退出
    </div>
    -->

    <!-- 搜索框 -->
    <div class="search-box" :class="{ 'search-box--error': !!searchError }">
      <input
        ref="searchInputRef"
        v-model="searchQuery"
        type="text"
        autocomplete="off"
        placeholder="搜索楼栋或资产，回车定位…"
        :class="{ 'is-error': !!searchError }"
        @input="onSearchInput"
        @keydown.enter="onSearchEnter"
        @focus="searchFocused = true"
        @blur="searchFocused = false"
      />
      <ul
        v-if="searchFocused && (visibleObjectHits.length || globalAssetHits.length)"
        class="search-dropdown"
        :class="{ 'search-dropdown--below-guide': measureActive, 'search-dropdown--grouped': !!globalAssetHits.length }"
      >
        <template v-if="visibleObjectHits.length">
          <li class="search-dropdown__group">楼栋</li>
          <li
            v-for="item in visibleObjectHits"
            :key="item.name"
            @mousedown.prevent="selectByName(item.name)"
          >
            <span class="search-dropdown__name">{{ displayName(item.name) }}</span>
            <span class="search-dropdown__coord">{{ item.lngLat[0].toFixed(5) }}, {{ item.lngLat[1].toFixed(5) }}</span>
          </li>
          <li v-if="filteredObjects.length > visibleObjectHits.length" class="search-dropdown__hint">
            仅显示前 3 个楼栋，输入更精确的名称可缩小范围
          </li>
        </template>
        <template v-if="globalAssetHits.length">
          <li class="search-dropdown__group">
            资产<span v-if="assetBuildingCount > 1" class="search-dropdown__group-note">· 共 {{ assetBuildingCount }} 栋楼有此资产，每栋显示 1 条</span>
          </li>
          <li
            v-for="hit in globalAssetHits"
            :key="hit.source + '-' + hit.code"
            @mousedown.prevent="selectGlobalAsset(hit)"
          >
            <span class="search-dropdown__asset-main">
              <b>{{ hit.name }}</b>
              <small>{{ hit.code }} · {{ hit.building }} · {{ hit.location }}</small>
            </span>
            <span class="search-dropdown__value">¥{{ formatAssetMoney(hit.net) }}</span>
          </li>
          <li v-if="assetBuildingCount > globalAssetHits.length" class="search-dropdown__hint">
            仅显示前 {{ globalAssetHits.length }} 栋楼，输入楼栋名可缩小范围
          </li>
        </template>
      </ul>
      <!-- 无结果提示：紧贴搜索框、红色实底常驻，替代原来 3 秒即消失的轻提示。
           输入过程中给中性提示；回车确认找不到时升级为错误态并播放一次入场动画。
           测量引导条出现时整块下移（--below-guide），避免与顶部引导条叠在一起。 -->
      <div
        v-if="searchError || showNoResult"
        :key="searchAlertKey"
        class="search-alert"
        :class="{
          'search-alert--error': !!searchError,
          'search-alert--below-guide': measureActive,
        }"
        role="alert"
      >
        <span class="search-alert__icon">{{ searchError ? '!' : '?' }}</span>
        <div class="search-alert__body">
          <strong>{{ searchError ? `未找到「${searchError}」` : '没有匹配的楼栋' }}</strong>
          <span>{{ searchError ? '请检查名称或编号后重试，也可直接点下面的楼名定位' : '换个关键词试试，或点下面的楼名直接定位' }}</span>
          <div v-if="searchSuggestions.length" class="search-alert__suggest">
            <span>试试：</span>
            <button
              v-for="s in searchSuggestions"
              :key="s.name"
              type="button"
              @mousedown.prevent="selectByName(s.name)"
            >{{ s.label }}</button>
          </div>
          <button class="search-alert__reset" type="button" @mousedown.prevent="resetSearch">清空重输</button>
        </div>
        <button
          v-if="searchError"
          class="search-alert__close"
          type="button"
          aria-label="关闭提示"
          @mousedown.prevent="dismissSearchAlert"
        >×</button>
      </div>
    </div>

    <!-- 悬停 tooltip：场景模式下楼栋名称已由常驻标签展示，不再重复弹名称；房间状态 / 分配 / 室内模式仍按需显示 -->
    <div
      v-if="hovered && (hovered.isRoom || viewMode !== 'scene')"
      class="tooltip"
      :style="tooltipStyle"
    >
      <template v-if="viewMode !== 'scene'">{{ displayName(hovered.name) }}</template>
      <span v-if="hovered.isRoom" class="tooltip__status" :style="{ color: roomStatusColor(hovered.room) }">
        {{ roomStatusLabel(hovered.room) }}
      </span>
    </div>

    <!-- 节点锚点标记：指示浮层指向的模型节点 -->
    <div
      v-if="anchorDot"
      class="anchor-dot"
      :style="{ left: `${anchorDot.x}px`, top: `${anchorDot.y}px` }"
    ></div>

    <!-- 属性面板（场景模式）：锚定在被点击的模型节点旁。
         统计下钻只借 selected 给房间管理取数，不该显示「点楼栋」才有的属性面板，故加标记屏蔽。 -->
    <div
      v-if="selected && viewMode === 'scene' && !statsDrillIntoRooms"
      ref="panelEl"
      class="property-panel"
      :style="panelPos"
    >
      <div class="property-panel__head property-panel__head--movable" @pointerdown="onPanelDragStart" title="按住标题栏可拖动面板">
        <span class="dot"></span>
        <strong>{{ selectedProps.name }}</strong>
        <span class="property-panel__badge">{{ categoryLabel(selectedProps.category) }}</span>
        <button class="property-panel__locate" title="定位到该建筑" @click="flyToSelected">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>
          </svg>
        </button>
        <button class="property-panel__close" aria-label="关闭" @click="closePanel">×</button>
      </div>

      <!-- 基本属性：图标 + 标签 + 数值，两列网格 -->
      <div class="property-panel__section">
        <div class="property-panel__section-title">基本信息</div>
        <div class="pp-facts">
          <div class="pp-fact">
            <span class="pp-fact__ico pp-fact__ico--campus">校</span>
            <span class="pp-fact__body"><label>所在校区</label><b>{{ selectedProps.campus ?? '—' }}</b></span>
          </div>
          <div class="pp-fact">
            <span class="pp-fact__ico pp-fact__ico--dept">部</span>
            <span class="pp-fact__body"><label>管理部门</label><b>{{ selectedProps.managementDept ?? selectedProps.department ?? '—' }}</b></span>
          </div>
          <div class="pp-fact">
            <span class="pp-fact__ico pp-fact__ico--floor">层</span>
            <span class="pp-fact__body"><label>总层数</label><b>{{ selectedProps.totalFloors != null ? `${selectedProps.totalFloors} 层` : '—' }}</b></span>
          </div>
          <div class="pp-fact">
            <span class="pp-fact__ico pp-fact__ico--room">间</span>
            <span class="pp-fact__body"><label>房间数</label><b>{{ selectedProps.roomCount != null ? `${selectedProps.roomCount} 间` : '—' }}</b></span>
          </div>
        </div>
      </div>

      <!-- 面积：两个大数字卡片 -->
      <div class="property-panel__section">
        <div class="property-panel__section-title">面积概况 <small>单位 ㎡</small></div>
        <div class="pp-area">
          <div class="pp-area__card">
            <label>建筑面积</label>
            <b>{{ selectedProps.buildingArea != null ? selectedProps.buildingArea.toLocaleString() : '—' }}</b>
            <span>㎡</span>
          </div>
          <div class="pp-area__card pp-area__card--use">
            <label>使用面积</label>
            <b>{{ selectedProps.usableArea != null ? selectedProps.usableArea.toLocaleString() : '—' }}</b>
            <span>㎡</span>
          </div>
        </div>
      </div>

      <!-- 三个入口共用同一个弹窗，只是在打开时落到不同 Tab（不再关一个开一个） -->
      <div class="property-panel__actions">
        <button class="property-panel__btn" @click="openUnified('楼宇详情')">楼宇详情</button>
        <button class="property-panel__btn" @click="openUnified('房间管理')">房间管理</button>
        <button class="property-panel__btn property-panel__btn--primary" @click="openUnified('室内图纸')">查看室内图纸</button>
      </div>
    </div>

    <!-- 楼栋统一弹窗：楼宇详情 / 房间管理 / 室内图纸 共用一个窗口，标题常驻楼栋名 -->
    <div v-if="detailOpen && selectedProps.name" class="detail-modal" @click.self="closeUnified">
      <div
        class="detail-modal__card"
        :class="{ 'detail-modal__card--max': detailMaximized, 'detail-modal__card--plan': activeBuildingTab === '室内图纸' }"
        :style="{ transform: detailMaximized ? 'none' : `translate(${detailPos.x}px, ${detailPos.y}px)` }"
      >
        <div class="detail-modal__head" @mousedown="onDetailDragStart" title="按住头部可拖动窗口">
          <strong>{{ shownBuildingName() }} · {{ activeBuildingTab }}</strong>
          <button
            class="detail-modal__maxbtn"
            :title="activeBuildingTab === '室内图纸' ? (detailMaximized ? '还原图纸' : '放大图纸铺满') : (detailMaximized ? '还原窗口' : '最大化窗口')"
            @click.stop="toggleDetailMax"
          >{{ detailMaximized ? '❐' : '⛶' }}</button>
          <button class="property-panel__close" aria-label="关闭" @click="closeUnified">×</button>
        </div>

        <!-- 一级 Tab：三个入口直接切换，不再关开弹窗 -->
        <div class="detail-modal__tabs detail-modal__tabs--primary">
          <button
            v-for="t in buildingTabs"
            :key="t"
            class="detail-tab"
            :class="{ active: activeBuildingTab === t }"
            @click="activeBuildingTab = t"
          >{{ t }}</button>
        </div>

        <!-- 层级面包屑：楼栋 › 楼层 › 房间 › 资产，点击任一级跳回；末级不可点 -->
        <div class="detail-crumb" aria-label="当前位置">
          <template v-for="(c, i) in breadcrumbPath" :key="c.label">
            <span v-if="i" class="detail-crumb__sep">›</span>
            <button
              v-if="i < breadcrumbPath.length - 1"
              class="detail-crumb__item"
              :title="`返回${c.label}`"
              @click="onBreadcrumbClick(i)"
            >{{ c.label }}</button>
            <span v-else class="detail-crumb__item detail-crumb__item--current">{{ c.label }}</span>
          </template>
        </div>

        <!-- Tab 1：楼宇详情（保留原有二级 Tab 与全部内容，v-show 保留内部状态） -->
        <div v-show="activeBuildingTab === '楼宇详情'" class="unified-pane">
        <!-- 二级 Tab 导航 -->
        <div class="detail-modal__tabs detail-modal__tabs--secondary">
          <button
            v-for="t in detailTabs"
            :key="t"
            class="detail-tab"
            :class="{ active: detailTab === t }"
            @click="onDetailTabClick(t)"
          >{{ t }}</button>
        </div>

        <div class="detail-modal__body">
          <!-- 基础信息：分块展示（基础信息 / 建筑信息 / 建造信息） -->
          <div v-if="detailTab === '基础信息'" class="detail-tabpane">
              <section v-for="sec in detailSections" :key="sec.title" class="detail-block">
              <h4 class="detail-block__title"><span class="detail-block__bar"></span>{{ sec.title }}</h4>
              <dl class="detail-modal__grid" :class="{ 'detail-modal__grid--edit': detailEditing }">
                <div
                  v-for="f in sec.fields"
                  :key="f.key"
                  v-show="!f.hideInEdit"
                  class="detail-field"
                  :class="{ 'detail-field--wide': f.kind === 'textarea' }"
                >
                  <dt>
                    {{ f.label }}<em v-if="detailEditing && f.required" class="detail-req" title="必填">*</em>
                  </dt>
                  <dd>
                    <!-- 浏览态：统一只读展示 -->
                    <template v-if="!detailEditing">
                      <span class="detail-value">{{ detailFieldDisplay(f) }}</span>
                    </template>
                    <!-- 编辑态：固定（不可改，带标记） / 只读（不可改，无标记） -->
                    <template v-else-if="f.kind === 'fixed' || f.kind === 'readonly'">
                      <span class="detail-value detail-value--locked">{{ detailFieldDisplay(f) }}</span>
                    </template>
                    <!-- 编辑态：下拉（当前值不在预设里时补一项，避免回显空白） -->
                    <select
                      v-else-if="f.kind === 'select'"
                      v-model="detailDraft[f.key]"
                      class="detail-input"
                      :class="{ 'detail-input--error': detailErrorField === f.key }"
                    >
                      <option v-for="opt in detailSelectOptions(f)" :key="opt" :value="opt">{{ opt }}</option>
                    </select>
                    <!-- 编辑态：多行文本 -->
                    <textarea
                      v-else-if="f.kind === 'textarea'"
                      v-model="detailDraft[f.key]"
                      class="detail-input detail-textarea"
                      rows="2"
                      :class="{ 'detail-input--error': detailErrorField === f.key }"
                    ></textarea>
                    <!-- 编辑态：日期 -->
                    <input
                      v-else-if="f.kind === 'date'"
                      v-model="detailDraft[f.key]"
                      class="detail-input detail-input--date"
                      type="date"
                      placeholder="点击选择竣工日期"
                      @click="onDateInputClick"
                      :class="{ 'detail-input--error': detailErrorField === f.key }"
                    />
                    <!-- 编辑态：数字 / 文本 -->
                    <input
                      v-else
                      v-model="detailDraft[f.key]"
                      class="detail-input"
                      :type="f.kind === 'number' ? 'number' : 'text'"
                      :min="f.min"
                      :class="{ 'detail-input--error': detailErrorField === f.key }"
                    />
                  </dd>
                </div>
              </dl>
            </section>
          </div>

          <!-- 附件信息 -->
          <div v-else-if="detailTab === '附件信息'" class="detail-tabpane">
            <!-- 查询区：文件名搜索 + 类型筛选 + 列显示（导出 Excel 统一放底部操作行） -->
            <div class="attach-toolbar">
              <input v-model="attachKeyword" class="attach-search" placeholder="搜索文件名…" />
              <select v-model="attachTypeFilter" class="attach-filter">
                <option value="">全部类型</option>
                <option v-for="t in attachTypeOptions" :key="t" :value="t">{{ t }}</option>
              </select>
              <button class="attach-reset" @click="resetAttachQuery">重置</button>
              <div class="col-picker">
                <button class="col-picker__btn" @click.stop="toggleColPanel('attach', $event)">列显示 {{ attachVisibleCols.length }}/{{ ATTACH_COLUMNS.length }}</button>
                <Teleport to="body">
                <div v-if="colPanel === 'attach'" class="col-picker__panel" :style="colPanelStyle" @click.stop>
                  <div class="col-picker__title">选择要显示的列</div>
                  <div class="col-picker__hint">勾选即显示，取消即隐藏；数据不会被删除</div>
                  <label v-for="c in ATTACH_COLUMNS" :key="c.key" class="col-picker__item" :class="{ 'col-picker__item--fixed': c.fixed }">
                    <input type="checkbox" class="col-picker__check" :checked="colOn(attachVisibleCols, c.key)" :disabled="c.fixed" @change="toggleColumn(ATTACH_COLUMNS, attachVisibleCols, c.key)" />
                    <span>{{ c.label }}</span>
                    <em v-if="c.fixed">固定</em>
                  </label>
                  <div class="col-picker__foot">
                    <span>当前显示 {{ attachVisibleCols.length }} / {{ ATTACH_COLUMNS.length }} 列</span>
                    <button @click.stop="selectAllColumns(ATTACH_COLUMNS, attachVisibleCols)">全选</button>
                    <button @click.stop="resetColumns(ATTACH_COLUMNS, attachVisibleCols, ATTACH_COLS_KEY)">恢复默认</button>
                  </div>
                </div>
                </Teleport>
              </div>
            </div>
            <!-- 字段列表格（宽表横向滚动，操作列固定右侧） -->
            <div class="attach-table-wrap">
            <table class="attach-table" v-col-resizable :key="'attach-' + attachVisibleCols.join(',')">
              <thead>
                <tr>
                  <th v-if="colOn(attachVisibleCols, 'check')" class="attach-col-check">
                    <input
                      type="checkbox" class="attach-check"
                      :checked="allPageSelected" :disabled="!pagedAttachments.length"
                      title="全选当前页" @change="onSelectAll"
                    />
                  </th>
                  <th v-if="colOn(attachVisibleCols, 'idx')" class="attach-col-idx">序号</th>
                  <th v-if="colOn(attachVisibleCols, 'name')">文件名称</th>
                  <th v-if="colOn(attachVisibleCols, 'type')" class="attach-col-type">分类</th>
                  <th v-if="colOn(attachVisibleCols, 'format')" class="attach-col-fmt">格式</th>
                  <th v-if="colOn(attachVisibleCols, 'size')" class="attach-col-size">大小</th>
                  <th v-if="colOn(attachVisibleCols, 'time')" class="attach-col-time">上传时间</th>
                  <th v-if="colOn(attachVisibleCols, 'op')" class="attach-col-op">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(a, i) in pagedAttachments" :key="a.name" :class="{ 'attach-row--selected': selectedAttachNames.includes(a.name) }">
                  <td v-if="colOn(attachVisibleCols, 'check')" class="attach-check-cell cell-dict">
                    <input
                      type="checkbox" class="attach-check"
                      :checked="selectedAttachNames.includes(a.name)" @change="onSelectOne($event, a.name)"
                    />
                  </td>
                  <td v-if="colOn(attachVisibleCols, 'idx')" class="attach-idx cell-num">{{ (attachPage - 1) * pageSize + i + 1 }}</td>
                  <td v-if="colOn(attachVisibleCols, 'name')" class="attach-name-cell cell-text">
                    <span class="attach-icon" :class="`attach-icon--${a.type}`">{{ a.type === 'img' ? '图' : '档' }}</span>
                    <span class="attach-name">{{ a.name }}</span>
                    <em v-if="a.sample" class="tag-sample">示例</em>
                  </td>
                  <td v-if="colOn(attachVisibleCols, 'type')" class="cell-dict">{{ a.typeLabel }}</td>
                  <td v-if="colOn(attachVisibleCols, 'format')" class="cell-dict">{{ a.format }}</td>
                  <td v-if="colOn(attachVisibleCols, 'size')" class="cell-text">{{ a.size }}</td>
                  <td v-if="colOn(attachVisibleCols, 'time')" class="cell-text">{{ a.time }}</td>
                  <td v-if="colOn(attachVisibleCols, 'op')" class="attach-ops cell-dict">
                    <button class="attach-op" @click="previewAttachment(a)">预览</button>
                    <button class="attach-op attach-op--primary" @click="downloadAttachment(a)">下载</button>
                    <button class="attach-op attach-op--danger" @click="deleteAttachments([a.name])">删除</button>
                  </td>
                </tr>
              </tbody>
            </table>
            </div>
            <p v-if="!filteredAttachments.length" class="tab-empty">没有匹配的附件</p>
            <div class="table-pager">
              <span class="table-pager__total">共 {{ filteredAttachments.length }} 条</span>
              <span class="table-pager__count">第 {{ attachPage }} / {{ attachPageCount }} 页</span>
              <button :disabled="attachPage <= 1" @click="attachPage--">上一页</button>
              <button v-for="p in attachPageCount" :key="p" :class="{ active: p === attachPage }" @click="attachPage = p">{{ p }}</button>
              <button :disabled="attachPage >= attachPageCount" @click="attachPage++">下一页</button>
              <select class="table-pager__size" v-model.number="pageSize" title="每页显示条数">
                <option v-for="n in PAGE_SIZE_OPTIONS" :key="n" :value="n">{{ n }} 条/页</option>
              </select>
            </div>
            <p class="tab-note">示例附件的删除仅在当前页面生效，刷新后还原；正式删除需业务系统接口。</p>
          </div>

          <!-- 资产信息：指定楼栋的资产明细清单（表格） -->
          <div v-else-if="detailTab === '资产信息'" class="detail-tabpane">
            <!-- 查询区：资产名称/编码搜索 + 资产类别筛选 + 重置 -->
            <div class="attach-toolbar">
              <input v-model="assetKeyword" class="attach-search" placeholder="搜索资产名称 / 编码…" />
              <select v-model="assetCategoryFilter" class="attach-filter">
                <option value="">全部类别</option>
                <option v-for="c in assetCategoryOptions" :key="c" :value="c">{{ c }}</option>
              </select>
              <button class="attach-reset" @click="resetAssetQuery">重置</button>
              <div class="col-picker">
                <button class="col-picker__btn" @click.stop="toggleColPanel('asset', $event)">列显示 {{ assetVisibleCols.length }}/{{ ASSET_COLUMNS.length }}</button>
                <Teleport to="body">
                <div v-if="colPanel === 'asset'" class="col-picker__panel" :style="colPanelStyle" @click.stop>
                  <div class="col-picker__title">选择要显示的列</div>
                  <div class="col-picker__hint">勾选即显示，取消即隐藏；数据不会被删除</div>
                  <label v-for="c in ASSET_COLUMNS" :key="c.key" class="col-picker__item" :class="{ 'col-picker__item--fixed': c.fixed }">
                    <input type="checkbox" class="col-picker__check" :checked="colOn(assetVisibleCols, c.key)" :disabled="c.fixed" @change="toggleColumn(ASSET_COLUMNS, assetVisibleCols, c.key)" />
                    <span>{{ c.label }}</span>
                    <em v-if="c.fixed">固定</em>
                  </label>
                  <div class="col-picker__foot">
                    <span>当前显示 {{ assetVisibleCols.length }} / {{ ASSET_COLUMNS.length }} 列</span>
                    <button @click.stop="selectAllColumns(ASSET_COLUMNS, assetVisibleCols)">全选</button>
                    <button @click.stop="resetColumns(ASSET_COLUMNS, assetVisibleCols, ASSET_COLS_KEY)">恢复默认</button>
                  </div>
                </div>
                </Teleport>
              </div>
            </div>
            <div class="asset-table-wrap">
              <table class="asset-table asset-table--detail" v-col-resizable :key="'asset-' + assetVisibleCols.join(',')">
                <colgroup>
                  <col v-if="colOn(assetVisibleCols, 'check')" style="width: 34px" />
                  <col v-if="colOn(assetVisibleCols, 'idx')" style="width: 42px" />
                  <col v-if="colOn(assetVisibleCols, 'code')" style="width: 94px" /><col v-if="colOn(assetVisibleCols, 'name')" style="width: 112px" /><col v-if="colOn(assetVisibleCols, 'category')" style="width: 66px" />
                  <col v-if="colOn(assetVisibleCols, 'spec')" style="width: 62px" /><col v-if="colOn(assetVisibleCols, 'count')" style="width: 44px" /><col v-if="colOn(assetVisibleCols, 'original')" style="width: 78px" />
                  <col v-if="colOn(assetVisibleCols, 'net')" style="width: 78px" /><col v-if="colOn(assetVisibleCols, 'status')" style="width: 62px" /><col v-if="colOn(assetVisibleCols, 'date')" style="width: 86px" />
                  <col v-if="colOn(assetVisibleCols, 'op')" style="width: 84px" />
                </colgroup>
                <thead>
                  <tr>
                    <th v-if="colOn(assetVisibleCols, 'check')">
                      <input
                        type="checkbox" class="attach-check"
                        :checked="allAssetPageSelected" :disabled="!pagedAssetRows.length"
                        title="全选当前页" @change="onSelectAllAsset"
                      />
                    </th>
                    <th v-if="colOn(assetVisibleCols, 'idx')">序号</th>
                    <th v-if="colOn(assetVisibleCols, 'code')">资产编码</th><th v-if="colOn(assetVisibleCols, 'name')">资产名称</th><th v-if="colOn(assetVisibleCols, 'category')">资产类别</th><th v-if="colOn(assetVisibleCols, 'spec')">规格型号</th>
                    <th v-if="colOn(assetVisibleCols, 'count')">数量</th><th v-if="colOn(assetVisibleCols, 'original')">原值（元）</th><th v-if="colOn(assetVisibleCols, 'net')">净值（元）</th><th v-if="colOn(assetVisibleCols, 'status')">使用状态</th><th v-if="colOn(assetVisibleCols, 'date')">取得日期</th><th v-if="colOn(assetVisibleCols, 'op')">操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, i) in pagedAssetRows" :key="row.code" :class="{ 'asset-row--selected': selectedAssetCodes.includes(row.code) }">
                    <td v-if="colOn(assetVisibleCols, 'check')" class="cell-dict">
                      <input
                        type="checkbox" class="attach-check"
                        :checked="selectedAssetCodes.includes(row.code)" @change="onSelectOneAsset($event, row.code)"
                      />
                    </td>
                    <td v-if="colOn(assetVisibleCols, 'idx')" class="cell-idx">{{ (assetPage - 1) * pageSize + i + 1 }}</td>
                    <td v-if="colOn(assetVisibleCols, 'code')" class="asset-code cell-text">{{ row.code }}</td>
                    <td v-if="colOn(assetVisibleCols, 'name')" class="cell-text" :title="row.name">{{ row.name }}</td>
                    <td v-if="colOn(assetVisibleCols, 'category')" class="cell-dict" :title="row.category">{{ row.category }}</td>
                    <td v-if="colOn(assetVisibleCols, 'spec')" class="cell-text" :title="row.spec">{{ row.spec }}</td>
                    <td v-if="colOn(assetVisibleCols, 'count')" class="cell-num">{{ row.count }}</td>
                    <td v-if="colOn(assetVisibleCols, 'original')" class="asset-num cell-num" :title="moneyText(row.original.toLocaleString())">{{ moneyText(row.original.toLocaleString()) }}</td>
                    <td v-if="colOn(assetVisibleCols, 'net')" class="asset-num cell-num" :title="moneyText(row.net.toLocaleString())">{{ moneyText(row.net.toLocaleString()) }}</td>
                    <td v-if="colOn(assetVisibleCols, 'status')" class="cell-dict"><span class="asset-status" :class="{ 'asset-status--idle': row.status !== '在用' }">{{ row.status }}</span></td>
                    <td v-if="colOn(assetVisibleCols, 'date')" class="cell-text">{{ row.date }}</td>
                    <td v-if="colOn(assetVisibleCols, 'op')" class="asset-ops cell-dict">
                      <button class="asset-op" @click="viewAsset(row)">查看</button>
                      <button class="asset-op asset-op--primary" @click="editAsset(row)">修改</button>
                      <button class="asset-op asset-op--danger" @click="deleteAssets([row.code])">删除</button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-if="!filteredAssetRows.length" class="tab-empty">没有匹配的资产</p>
            <div class="table-pager">
              <span class="table-pager__total">共 {{ filteredAssetRows.length }} 条</span>
              <span class="table-pager__count">第 {{ assetPage }} / {{ assetPageCount }} 页</span>
              <button :disabled="assetPage <= 1" @click="assetPage--">上一页</button>
              <button v-for="p in assetPageCount" :key="p" :class="{ active: p === assetPage }" @click="assetPage = p">{{ p }}</button>
              <button :disabled="assetPage >= assetPageCount" @click="assetPage++">下一页</button>
              <select class="table-pager__size" v-model.number="pageSize" title="每页显示条数">
                <option v-for="n in PAGE_SIZE_OPTIONS" :key="n" :value="n">{{ n }} 条/页</option>
              </select>
            </div>
            <p class="tab-note">楼栋级资产（{{ assetDetailRows.length }} 条）：本页列出整栋楼的示例明细，金额按建筑面积测算；「主体建筑」一条即整栋楼资产，点「查看」可在弹窗中看到原楼栋资产的独有字段。房间级资产请在「房间管理」中查看。正式数据由资产台账同步。</p>
          </div>

          <!-- 楼层信息：可新增/修改/删除/上传CAD，示例数据仅本次页面生效 -->
          <div v-else-if="detailTab === '楼层信息'" class="detail-tabpane">
            <!-- 工具栏：新增按钮（直接在表格内追加一行编辑）+ 列显示 -->
            <div class="attach-toolbar">
              <button class="floor-add-btn" @click="openFloorCreate">+ 新增楼层</button>
              <input v-model="floorKeyword" class="attach-search" placeholder="搜索楼层名称 / 编码 / 楼栋…" @input="floorPage = 1" />
              <select v-model="floorMarkFilter" class="attach-filter" @change="floorPage = 1">
                <option value="">全部标识</option>
                <option v-for="m in floorMarkOptions" :key="m" :value="m">{{ m }}</option>
              </select>
              <button class="attach-reset" @click="resetFloorQuery">重置</button>
              <div class="col-picker">
                <button class="col-picker__btn" @click.stop="toggleColPanel('floor', $event)">列显示 {{ floorVisibleCols.length }}/{{ FLOOR_COLUMNS.length }}</button>
                <Teleport to="body">
                <div v-if="colPanel === 'floor'" class="col-picker__panel" :style="colPanelStyle" @click.stop>
                  <div class="col-picker__title">选择要显示的列</div>
                  <div class="col-picker__hint">勾选即显示，取消即隐藏；数据不会被删除</div>
                  <label v-for="c in FLOOR_COLUMNS" :key="c.key" class="col-picker__item" :class="{ 'col-picker__item--fixed': c.fixed }">
                    <input type="checkbox" class="col-picker__check" :checked="colOn(floorVisibleCols, c.key)" :disabled="c.fixed" @change="toggleColumn(FLOOR_COLUMNS, floorVisibleCols, c.key)" />
                    <span>{{ c.label }}</span>
                    <em v-if="c.fixed">固定</em>
                  </label>
                  <div class="col-picker__foot">
                    <span>当前显示 {{ floorVisibleCols.length }} / {{ FLOOR_COLUMNS.length }} 列</span>
                    <button @click.stop="selectAllColumns(FLOOR_COLUMNS, floorVisibleCols)">全选</button>
                    <button @click.stop="resetColumns(FLOOR_COLUMNS, floorVisibleCols, FLOOR_COLS_KEY)">恢复默认</button>
                  </div>
                </div>
                </Teleport>
              </div>
            </div>
            <p v-if="floorEditError" class="floor-edit-error">{{ floorEditError }}</p>
            <div class="asset-table-wrap">
            <table class="asset-table asset-table--floor" v-col-resizable :key="'floor-' + floorVisibleCols.join(',')">
              <colgroup>
                <template v-for="c in FLOOR_COLUMNS" :key="c.key">
                  <col v-if="colOn(floorVisibleCols, c.key)" :style="c.width ? { width: c.width } : undefined" />
                </template>
              </colgroup>
              <thead><tr>
                <template v-for="c in FLOOR_COLUMNS" :key="c.key">
                  <th v-if="colOn(floorVisibleCols, c.key)" :class="c.key === 'op' ? 'floor-op-head' : undefined">
                    <input
                      v-if="c.key === 'check'"
                      type="checkbox" class="attach-check"
                      :checked="allFloorPageSelected" :disabled="!pagedFloorRows.length"
                      title="全选当前页" @change="onSelectAllFloor"
                    />
                    <template v-else>{{ c.label }}</template>
                  </th>
                </template>
              </tr></thead>
              <tbody>
                <tr v-for="(f, fi) in pagedFloorRows" :key="f.code" :class="{ 'floor-row--selected': selectedFloorCodes.includes(f.code), 'floor-row--editing': floorEditingRow === f }">
                  <td v-if="colOn(floorVisibleCols, 'check')" class="cell-dict">
                    <input
                      type="checkbox" class="attach-check"
                      :checked="selectedFloorCodes.includes(f.code)" @change="onSelectOneFloor($event, f.code)"
                    />
                  </td>
                  <td v-if="colOn(floorVisibleCols, 'idx')" class="cell-idx">{{ (floorPage - 1) * pageSize + fi + 1 }}</td>
                  <!-- 楼栋名称：行内编辑时也只读 -->
                  <td v-if="colOn(floorVisibleCols, 'buildingName')" class="cell-text" :title="f.buildingName">{{ f.buildingName }}</td>
                  <!-- 编辑态：字段直接变成输入框 -->
                  <template v-if="floorEditingRow === f">
                    <td v-if="colOn(floorVisibleCols, 'floorName')" class="cell-text"><input v-model="floorDraft.floorName" class="floor-cell-input" placeholder="如 3F" /></td>
                    <td v-if="colOn(floorVisibleCols, 'code')" class="cell-text"><input v-model="floorDraft.code" class="floor-cell-input" /></td>
                    <td v-if="colOn(floorVisibleCols, 'graphicMark')" class="cell-dict"><input v-model="floorDraft.graphicMark" class="floor-cell-input floor-cell-input--center" /></td>
                    <td v-if="colOn(floorVisibleCols, 'floorNo')" class="cell-num"><input v-model.number="floorDraft.floorNo" type="number" class="floor-cell-input floor-cell-input--right" /></td>
                  </template>
                  <!-- 非编辑态：普通文本 -->
                  <template v-else>
                    <td v-if="colOn(floorVisibleCols, 'floorName')" class="cell-text" :title="f.floorName">{{ f.floorName }}</td>
                    <td v-if="colOn(floorVisibleCols, 'code')" class="cell-text">{{ f.code }}</td>
                    <td v-if="colOn(floorVisibleCols, 'graphicMark')" class="cell-dict">{{ f.graphicMark }}</td>
                    <td v-if="colOn(floorVisibleCols, 'floorNo')" class="cell-num">{{ f.floorNo }}</td>
                  </template>
                  <td v-if="colOn(floorVisibleCols, 'cadFile')" class="cell-text" :title="f.cadFile">{{ f.cadFile || '未上传' }}</td>
                  <td v-if="colOn(floorVisibleCols, 'cadTime')" class="cell-text">{{ f.cadTime || '—' }}</td>
                  <td v-if="colOn(floorVisibleCols, 'op')" class="floor-ops cell-dict">
                    <template v-if="floorEditingRow === f">
                      <button class="asset-op" @click="saveFloorEdit">保存</button>
                      <button class="asset-op asset-op--danger" @click="cancelFloorEdit">取消</button>
                    </template>
                    <template v-else>
                      <button class="asset-op" @click="uploadFloorCad(f)">导入图纸</button>
                      <button class="asset-op" @click="editFloor(f)">修改</button>
                      <button class="asset-op asset-op--danger" @click="deleteFloor(f)">删除</button>
                    </template>
                  </td>
                </tr>
              </tbody>
            </table>
            </div>
            <p v-if="!filteredFloorRows.length" class="tab-empty">没有匹配的楼层</p>
            <!-- 分页 -->
            <div class="table-pager">
              <span class="table-pager__total">共 {{ filteredFloorRows.length }} 条</span>
              <span class="table-pager__count">第 {{ floorPage }} / {{ floorPageCount }} 页</span>
              <button :disabled="floorPage <= 1" @click="floorPage--">上一页</button>
              <button v-for="pg in floorPageCount" :key="pg" :class="{ active: pg === floorPage }" @click="floorPage = pg">{{ pg }}</button>
              <button :disabled="floorPage >= floorPageCount" @click="floorPage++">下一页</button>
              <select class="table-pager__size" v-model.number="pageSize" title="每页显示条数">
                <option v-for="n in PAGE_SIZE_OPTIONS" :key="n" :value="n">{{ n }} 条/页</option>
              </select>
            </div>
            <div class="detail-export-row">
              <button
                class="detail-footer-btn detail-footer-btn--export floor-batch-del"
                :disabled="!selectedFloorCodes.length"
                title="删除当前勾选的楼层（需二次确认，示例数据仅本次页面生效）"
                @click="deleteFloors(selectedFloorCodes)"
              >批量删除<template v-if="selectedFloorCodes.length">（{{ selectedFloorCodes.length }}）</template></button>
            </div>
            <p class="tab-note">楼层为示例数据，新增/修改/删除/上传仅当前页面生效，刷新后还原。</p>
          </div>

          <!-- 变更记录：普通宽表（变更时间列在变更人之后），可勾选列显示 -->
          <div v-else-if="detailTab === '变更记录'" class="detail-tabpane">
            <div class="attach-toolbar">
              <input v-model="changeKeyword" class="attach-search" placeholder="搜索楼栋 / 变更人 / 操作 / 备注…" @input="changePage = 1" />
              <select v-model="changeOperationFilter" class="attach-filter" @change="changePage = 1">
                <option value="">全部操作</option>
                <option v-for="op in changeOperationOptions" :key="op" :value="op">{{ op }}</option>
              </select>
              <button class="attach-reset" @click="resetChangeQuery">重置</button>
              <div class="col-picker">
                <button class="col-picker__btn" @click.stop="toggleColPanel('change', $event)">列显示 {{ changeVisibleCols.length }}/{{ CHANGE_COLUMNS.length }}</button>
                <Teleport to="body">
                <div v-if="colPanel === 'change'" class="col-picker__panel col-picker__panel--scroll" :style="colPanelStyle" @click.stop>
                  <div class="col-picker__title">选择要显示的列</div>
                  <div class="col-picker__hint">勾选即显示，取消即隐藏；数据不会被删除</div>
                  <label v-for="c in CHANGE_COLUMNS" :key="c.key" class="col-picker__item">
                    <input type="checkbox" class="col-picker__check" :checked="colOn(changeVisibleCols, c.key)" @change="toggleColumn(CHANGE_COLUMNS, changeVisibleCols, c.key)" />
                    <span>{{ c.label }}</span>
                  </label>
                  <div class="col-picker__foot">
                    <span>当前显示 {{ changeVisibleCols.length }} / {{ CHANGE_COLUMNS.length }} 列</span>
                    <button @click.stop="selectAllColumns(CHANGE_COLUMNS, changeVisibleCols)">全选</button>
                    <button @click.stop="resetColumns(CHANGE_COLUMNS, changeVisibleCols, CHANGE_COLS_KEY)">恢复默认</button>
                  </div>
                </div>
                </Teleport>
              </div>
            </div>
            <p v-if="!filteredChangeRecords.length" class="tab-empty">没有匹配的变更记录</p>
            <div class="change-table-frame">
            <div class="asset-table-wrap asset-table-wrap--change">
              <table class="asset-table asset-table--change" v-col-resizable :key="'change-' + changeVisibleCols.join(',')">
                <colgroup>
                  <template v-for="col in CHANGE_COLUMNS" :key="col.key">
                    <col v-if="colOn(changeVisibleCols, col.key)" :style="col.width ? { width: col.width } : undefined" />
                  </template>
                </colgroup>
                <thead><tr>
                  <template v-for="col in CHANGE_COLUMNS" :key="col.key">
                    <th v-if="colOn(changeVisibleCols, col.key)" :class="changeStickyClass(col.key)">{{ col.label }}</th>
                  </template>
                </tr></thead>
                <tbody>
                  <tr v-for="c in pagedChangeRecords" :key="c.date + c.time">
                    <template v-for="col in CHANGE_COLUMNS" :key="col.key">
                      <td
                        v-if="colOn(changeVisibleCols, col.key) && col.key === 'op'"
                        :class="['cell-dict', 'change-op-cell', changeStickyClass(col.key)]"
                      >
                        <button class="attach-op" @click="openBuildingChangeDetail(c)">查看</button>
                      </td>
                      <td v-else-if="colOn(changeVisibleCols, col.key)" :class="[changeCellClass(col.key), changeStickyClass(col.key)]" :title="changeCellText(c, col.key)">{{ changeCellText(c, col.key) }}</td>
                    </template>
                  </tr>
                </tbody>
              </table>
            </div>
            </div>
            <!-- 分页（与其他页统一：共 N 条 · 第 x/y 页 + 翻页 + 每页条数） -->
            <div class="table-pager">
              <span class="table-pager__total">共 {{ filteredChangeRecords.length }} 条</span>
              <span class="table-pager__count">第 {{ changePage }} / {{ changePageCount }} 页</span>
              <button :disabled="changePage <= 1" @click="changePage--">上一页</button>
              <button v-for="p in changePageCount" :key="p" :class="{ active: p === changePage }" @click="changePage = p">{{ p }}</button>
              <button :disabled="changePage >= changePageCount" @click="changePage++">下一页</button>
              <select class="table-pager__size" v-model.number="pageSize" title="每页显示条数">
                <option v-for="n in PAGE_SIZE_OPTIONS" :key="n" :value="n">{{ n }} 条/页</option>
              </select>
            </div>
            <p class="tab-note">每条为一次楼宇信息快照，表格仅展示关键字段，点击「查看」可查看全部字段（示例数据）。</p>
          </div>
        </div>

        <!-- 底部横线上方的操作行：各页导出 Excel，附件/资产另加批量删除（样式与位置一致） -->
        <div v-if="detailTab === '基础信息' || detailTab === '附件信息' || detailTab === '资产信息'" class="detail-export-row">
          <button v-if="detailTab === '基础信息'" class="detail-footer-btn detail-footer-btn--export" @click="exportDetailExcel" title="导出当前楼宇基础信息为 Excel">导出 Excel</button>
          <template v-else-if="detailTab === '资产信息'">
            <button class="detail-footer-btn detail-footer-btn--export" @click="exportAssetInfoExcel" title="导出当前筛选的资产信息为 Excel">导出 Excel</button>
            <button class="detail-footer-btn detail-footer-btn--export" @click="exportBuildingAssetExcel" title="导出主体建筑的权属与分类信息（原楼栋资产）为 Excel">导出楼栋资产</button>
            <button
              class="detail-footer-btn detail-footer-btn--export asset-batch-del"
              :disabled="!selectedAssetCodes.length"
              title="删除当前勾选的资产（需二次确认，示例数据仅本次页面生效）"
              @click="deleteAssets(selectedAssetCodes)"
            >批量删除<template v-if="selectedAssetCodes.length">（{{ selectedAssetCodes.length }}）</template></button>
          </template>
          <template v-else>
            <button
              class="detail-footer-btn detail-footer-btn--export"
              @click="exportAttachmentsExcel"
              title="导出当前筛选的附件清单为 Excel"
            >导出 Excel</button>
            <button
              class="detail-footer-btn detail-footer-btn--export attach-batch-del"
              :disabled="!selectedAttachNames.length"
              title="删除当前勾选的附件（需二次确认，示例数据仅本次页面生效）"
              @click="deleteAttachments(selectedAttachNames)"
            >批量删除<template v-if="selectedAttachNames.length">（{{ selectedAttachNames.length }}）</template></button>
          </template>
        </div>

        </div><!-- /unified-pane 楼宇详情 -->

        <!-- Tab 2：房间管理（原右侧抽屉内容搬入，v-show 保留滚动位置与筛选状态） -->
        <div v-show="activeBuildingTab === '房间管理'" class="unified-pane unified-pane--rooms">
          <!-- 资产查询只在房间管理 Tab 出现：跨楼宇资产与全部房间资产，命中后直接打开对应资产详情 -->
          <div class="unified-asset-query">
            <div class="uaq-row">
              <span class="uaq-label">资产查询</span>
              <input
                v-model="assetQueryKeyword"
                class="uaq-input"
                placeholder="资产名称 / 编码 / 类别 / 部门 / 存放位置…"
                @keydown.enter.prevent="openFirstAssetQueryHit"
              />
              <button v-if="assetQueryKeyword" class="uaq-clear" @click="assetQueryKeyword = ''">清除</button>
              <span v-if="assetQueryKeyword" class="uaq-count">匹配 {{ assetQueryHits.length }} 条</span>
            </div>
            <div v-if="assetQueryKeyword" class="uaq-results">
              <button
                v-for="hit in assetQueryShown"
                :key="hit.source + '-' + hit.code"
                class="uaq-hit"
                @click="openAssetQueryHit(hit)"
              >
                <span class="uaq-hit__tag" :class="{ 'uaq-hit__tag--building': hit.source === 'building' }">{{ hit.source === 'building' ? '楼宇' : '房间' }}</span>
                <span class="uaq-hit__main">
                  <b>{{ hit.name }}</b>
                  <small>{{ hit.code }} · {{ hit.location }}</small>
                </span>
                <span class="uaq-hit__net">¥{{ formatAssetMoney(hit.net) }}</span>
              </button>
              <p v-if="!assetQueryHits.length" class="uaq-empty">未找到匹配资产</p>
              <p v-else-if="assetQueryHits.length > assetQueryShown.length" class="uaq-more">仅显示前 {{ assetQueryShown.length }} 条，请输入更精确的关键词</p>
            </div>
          </div>
          <div class="room-mgmt__summary">
            <span
              v-for="s in ROOM_STATUS_ORDER"
              :key="s"
              class="room-mgmt__pill"
              :style="{ '--c': ROOM_STATUS_CONFIG[s].color, '--cd': ROOM_STATUS_CONFIG[s].deep }"
            >
              <i :style="{ background: ROOM_STATUS_CONFIG[s].color, borderColor: ROOM_STATUS_CONFIG[s].deep }"></i>
              {{ ROOM_STATUS_CONFIG[s].label }}
              <b>{{ roomMgmtCounts[s] }}</b>
            </span>
            <span class="room-mgmt__asset-total">
              资产 <b>{{ roomMgmtAssetTotal.records }}</b> 条 / {{ roomMgmtAssetTotal.quantity }} 件 · 原值 <b>¥{{ formatAssetMoney(roomMgmtAssetTotal.original) }}</b> · 净值 <b>¥{{ formatAssetMoney(roomMgmtAssetTotal.net) }}</b>
            </span>
          </div>
          <div class="room-mgmt__body">
            <template v-if="roomMgmtByFloor.length">
              <section v-for="sec in roomMgmtByFloor" :key="sec.floor" class="room-mgmt__floor-section">
                <div class="room-mgmt__floor-title">
                  <b>{{ sec.floor }}F</b>
                  <span>{{ sec.rooms.length }} 间</span>
                  <span>资产 {{ sec.records }} 条 / {{ sec.quantity }} 件</span>
                  <span>原值 ¥{{ formatAssetMoney(sec.original) }}</span>
                  <span class="room-mgmt__floor-net">净值 ¥{{ formatAssetMoney(sec.net) }}</span>
                </div>
                <div class="room-mgmt__grid">
                  <div
                    v-for="room in sec.rooms"
                    :key="room.id"
                    class="room-mgmt__cell"
                    :class="{ 'room-mgmt__cell--focused': focusedRoomId === room.id }"
                    :data-room-id="room.id"
                    :style="{ '--c': ROOM_STATUS_CONFIG[room.status].color, '--cd': ROOM_STATUS_CONFIG[room.status].deep }"
                    :title="`${room.roomNo} · ${ROOM_STATUS_CONFIG[room.status].label}${room.roomName ? ' · ' + room.roomName : ''} · 房间级资产：${roomAssetStat(room.id).records} 条 / ${roomAssetStat(room.id).quantity} 件 / 净值 ¥${formatAssetMoney(roomAssetStat(room.id).net)}（点击查看房间详情）`"
                    @click="openRoomTabDetail(room)"
                  >
                    <div class="room-mgmt__cell-top">
                      <span class="room-mgmt__no">{{ room.roomNo }}</span>
                      <span class="room-mgmt__cell-count">{{ roomAssetStat(room.id).records }} 条资产</span>
                    </div>
                    <span class="room-mgmt__room-name">{{ room.roomName || room.purpose || '—' }}</span>
                    <div class="room-mgmt__asset-line">
                      <span>资产净值</span>
                      <b>¥{{ formatAssetMoney(roomAssetStat(room.id).net) }}</b>
                    </div>
                  </div>
                </div>
              </section>
            </template>
            <p v-else class="tab-empty">该楼栋暂无房间数据</p>
          </div>
        </div>

        <!-- Tab 3：室内图纸（内嵌工作区，不再弹独立全屏窗口；右上角 ⛶ 可放大铺满） -->
        <div v-show="activeBuildingTab === '室内图纸'" class="unified-pane unified-pane--plan">
          <FloorPlan2D
            v-if="planHasFloors"
            inline
            :model-value="true"
            :building-name="floorPlanBuilding"
            @request-import="dxfImportVisible = true"
          />
          <div v-else class="plan-empty">
            <el-empty description="该楼尚未导入楼层平面图（DXF）" />
            <el-button type="primary" @click="openImportFromEmpty">导入图纸</el-button>
          </div>
        </div>

        <!-- 底部操作栏：仅楼宇详情 Tab 需要修改/保存 -->
        <div v-if="activeBuildingTab === '楼宇详情'" class="detail-modal__footer">
          <div class="detail-footer-actions">
            <button class="detail-footer-btn detail-footer-btn--close" @click="closeUnified">关闭</button>
            <template v-if="detailTab === '基础信息'">
              <button v-if="!detailEditing" class="detail-footer-btn detail-footer-btn--primary" @click="startDetailEdit">修改</button>
              <template v-else>
                <span v-if="detailError" class="detail-error">{{ detailError }}</span>
                <button class="detail-footer-btn" @click="cancelDetailEdit">取消</button>
                <button class="detail-footer-btn detail-footer-btn--primary" @click="saveDetailEdit">保存</button>
              </template>
            </template>
            <span v-else class="detail-footer-hint">该页数据由业务系统同步，仅供查看</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 房间详情弹窗：与楼宇详情同款 Tab 结构，盖在房间管理抽屉之上 -->
    <div v-if="roomTabOpen && selectedRoom" class="detail-modal room-detail-modal" @click.self="closeRoomTabDetail">
      <div
        class="detail-modal__card"
        :class="{ 'detail-modal__card--max': roomTabMaximized }"
        :style="{ transform: roomTabMaximized ? 'none' : `translate(${roomTabPos.x}px, ${roomTabPos.y}px)` }"
      >
        <div class="detail-modal__head" @mousedown="onRoomTabDragStart" title="按住头部可拖动窗口">
          <strong>{{ selectedRoom.building }} › {{ selectedRoom.roomNo }}室 · 房间详情</strong>
          <button class="detail-modal__maxbtn" :title="roomTabMaximized ? '还原窗口' : '最大化窗口'" @click.stop="toggleRoomTabMax">
            {{ roomTabMaximized ? '❐' : '⛶' }}
          </button>
          <button class="property-panel__close" aria-label="关闭" @click="closeRoomTabDetail">×</button>
        </div>

        <div class="detail-modal__tabs">
          <button
            v-for="t in ROOM_DETAIL_TABS"
            :key="t"
            class="detail-tab"
            :class="{ active: roomTabActive === t }"
            @click="onRoomTabTabClick(t)"
          >{{ t }}</button>
        </div>

        <div class="detail-modal__body">
          <!-- 基础信息：与楼宇详情同款分块字段 + 修改/保存编辑态 -->
          <div v-if="roomTabActive === '基础信息'" class="detail-tabpane">
            <section v-for="sec in roomDetailSections" :key="sec.title" class="detail-block">
              <h4 class="detail-block__title"><span class="detail-block__bar"></span>{{ sec.title }}</h4>
              <dl class="detail-modal__grid" :class="{ 'detail-modal__grid--edit': roomTabEditing }">
                <div
                  v-for="f in sec.fields"
                  :key="f.key"
                  v-show="!(roomTabEditing && f.hideInEdit)"
                  class="detail-field"
                  :class="{ 'detail-field--wide': f.kind === 'textarea' }"
                >
                  <dt>
                    {{ f.label }}<em v-if="roomTabEditing && f.required" class="detail-req" title="必填">*</em>
                  </dt>
                  <dd>
                    <template v-if="!roomTabEditing">
                      <span class="detail-value">{{ roomDetailFieldDisplay(f) }}</span>
                    </template>
                    <template v-else-if="f.kind === 'fixed' || f.kind === 'readonly'">
                      <span class="detail-value detail-value--locked">{{ roomDetailFieldDisplay(f) }}</span>
                    </template>
                    <select
                      v-else-if="f.kind === 'select'"
                      v-model="roomTabDraft[f.key]"
                      class="detail-input"
                      :class="{ 'detail-input--error': roomTabErrorField === f.key }"
                    >
                      <option v-for="opt in roomDetailSelectOptions(f)" :key="opt" :value="opt">{{ opt }}</option>
                    </select>
                    <textarea
                      v-else-if="f.kind === 'textarea'"
                      v-model="roomTabDraft[f.key]"
                      class="detail-input detail-textarea"
                      rows="2"
                      :class="{ 'detail-input--error': roomTabErrorField === f.key }"
                    ></textarea>
                    <input
                      v-else
                      v-model="roomTabDraft[f.key]"
                      class="detail-input"
                      :type="f.kind === 'number' ? 'number' : 'text'"
                      :min="f.min"
                      :class="{ 'detail-input--error': roomTabErrorField === f.key }"
                    />
                  </dd>
                </div>
              </dl>
            </section>
            <p class="tab-note">房间基础信息来自房间台账；修改后的数据暂存在本地，正式数据由业务系统同步。</p>
            <div class="room-source-note">
              面积来源：<b>{{ formatAreaSource(selectedRoom.areaSource) }}</b>
              <template v-if="selectedRoom.buildingAreaSource"> · 建筑面积来源：<b>{{ formatAreaSource(selectedRoom.buildingAreaSource) }}</b></template>
            </div>
          </div>

          <!-- 资产 / 附件 / 使用记录 / 使用状态 / 变更记录：统一查询 + 列显示 + 分页 + 导出 -->
          <template v-for="t in ROOM_TABLE_VIEWS" :key="t.key">
          <div
            v-if="roomTabActive === t.tab"
            class="detail-tabpane"
          >
            <div class="attach-toolbar room-toolbar">
              <input v-model="roomQuery[t.key].keyword" class="attach-search" :placeholder="t.placeholder" />
              <select v-model="roomQuery[t.key].filter" class="attach-filter">
                <option value="">{{ t.filterAll }}</option>
                <option v-for="opt in roomFilterOptions(t.key)" :key="opt" :value="opt">{{ opt }}</option>
              </select>
              <button class="attach-reset" @click="resetRoomQuery(t.key)">重置</button>
              <div class="col-picker">
                <button class="col-picker__btn" @click.stop="toggleColPanel(t.key, $event)">
                  列显示 {{ roomVisible[t.key].length }}/{{ ROOM_TABLE_DEFS[t.key].columns.length }}
                </button>
                <Teleport to="body">
                <div v-if="colPanel === t.key" class="col-picker__panel" :style="colPanelStyle" @click.stop>
                  <div class="col-picker__title">选择要显示的列</div>
                  <div class="col-picker__hint">勾选即显示，取消即隐藏；数据不会被删除</div>
                  <label v-for="c in ROOM_TABLE_DEFS[t.key].columns" :key="c.key" class="col-picker__item">
                    <input
                      type="checkbox" class="col-picker__check" :checked="colOn(roomVisible[t.key], c.key)"
                      @change="toggleColumn(ROOM_TABLE_DEFS[t.key].columns, roomVisible[t.key], c.key)"
                    />
                    <span>{{ c.label }}</span>
                  </label>
                  <div class="col-picker__foot">
                    <span>当前显示 {{ roomVisible[t.key].length }} / {{ ROOM_TABLE_DEFS[t.key].columns.length }} 列</span>
                    <button @click.stop="selectAllColumns(ROOM_TABLE_DEFS[t.key].columns, roomVisible[t.key])">全选</button>
                    <button @click.stop="resetColumns(ROOM_TABLE_DEFS[t.key].columns, roomVisible[t.key], ROOM_TABLE_DEFS[t.key].storageKey)">恢复默认</button>
                  </div>
                </div>
                </Teleport>
              </div>
            </div>
            <div class="asset-table-wrap">
              <table :class="['room-table', { 'room-table--attach': t.key === 'roomAttach' }]" v-col-resizable :key="'room-' + t.key + '-' + roomVisible[t.key].join(',')">
                <colgroup>
                  <col v-for="c in visibleRoomColumns(t.key)" :key="c.key" :style="{ width: c.width }" />
                </colgroup>
                <thead>
                  <tr>
                    <th v-for="c in visibleRoomColumns(t.key)" :key="c.key" :class="{ 'room-col-fixed-right': c.key === 'op' }">
                      <input
                        v-if="c.key === 'check'"
                        type="checkbox" class="attach-check"
                        :checked="t.key === 'roomAsset' ? allRoomAssetPageSelected : allRoomAttachPageSelected"
                        :disabled="!roomPagedOf(t.key).length"
                        title="全选当前页"
                        @change="t.key === 'roomAsset' ? onRoomAssetSelectAll : onRoomAttachSelectAll"
                      />
                      <template v-else>{{ c.label }}</template>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="(row, i) in roomPagedOf(t.key)" :key="i"
                    :class="{ 'room-attach-row--selected':
                      (t.key === 'roomAttach' && roomAttachSelected.includes(String(row.name))) ||
                      (t.key === 'roomAsset' && roomAssetSelected.includes(String(row.code))) }"
                  >
                    <template v-for="c in visibleRoomColumns(t.key)" :key="c.key">
                      <td
                        v-if="c.key === 'check'"
                        class="attach-check-cell cell-dict"
                      >
                        <input
                          type="checkbox" class="attach-check"
                          :checked="t.key === 'roomAsset' ? roomAssetSelected.includes(String(row.code)) : roomAttachSelected.includes(String(row.name))"
                          @change="t.key === 'roomAsset' ? onRoomAssetSelectOne($event, String(row.code)) : onRoomAttachSelectOne($event, String(row.name))"
                        />
                      </td>
                      <td
                        v-else-if="c.key === 'name' && t.key === 'roomAttach'"
                        class="attach-name-cell cell-text"
                      >
                        <span class="attach-icon" :class="`attach-icon--${roomAttachIconType(row)}`">{{ roomAttachIconType(row) === 'img' ? '图' : '档' }}</span>
                        <span class="attach-name">{{ row.name }}</span>
                        <em v-if="!row.uploaded" class="tag-sample">示例</em>
                      </td>
                      <td
                        v-else-if="c.key === 'op' && t.key === 'roomAttach'"
                        class="cell-dict attach-ops room-attach-ops room-col-fixed-right"
                      >
                        <button class="attach-op" @click="roomAttachPreview(row)">预览</button>
                        <button class="attach-op attach-op--primary" @click="roomAttachDownload(row)">下载</button>
                        <button class="attach-op attach-op--danger" @click="roomAttachDelete(row)">删除</button>
                      </td>
                      <td
                        v-else-if="c.key === 'op' && t.key === 'roomAsset'"
                        class="cell-dict attach-ops room-attach-ops room-col-fixed-right"
                      >
                        <button class="attach-op" @click="openRoomAssetDetail(row, 'view')">查看</button>
                        <button class="attach-op attach-op--primary" @click="openRoomAssetDetail(row, 'edit')">修改</button>
                        <button class="attach-op attach-op--danger" @click="deleteRoomAsset(row)">删除</button>
                      </td>
                      <td
                        v-else-if="c.key === 'op' && t.key === 'roomChange'"
                        class="cell-dict attach-ops room-attach-ops room-col-fixed-right"
                      >
                        <button class="attach-op" @click="openRoomChangeDetail(row)">查看</button>
                      </td>
                      <td
                        v-else-if="c.key === 'status' && (t.key === 'roomState' || t.key === 'roomUse')"
                        class="cell-dict"
                      >
                        <span class="room-state-badge" :style="{ color: String(row.statusDeep ?? '') }">{{ row.status }}</span>
                      </td>
                      <td
                        v-else-if="c.key === 'idx'" class="cell-idx"
                      >{{ roomCellText(row, c, i, t.key) }}</td>
                      <td
                        v-else :class="roomCellClass(c.align)" :title="roomCellText(row, c, i, t.key)"
                      >{{ roomCellText(row, c, i, t.key) }}</td>
                    </template>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-if="!roomFilteredOf(t.key).length" class="tab-empty">没有匹配的记录</p>
            <div class="table-pager">
              <span class="table-pager__total">共 {{ roomFilteredOf(t.key).length }} 条</span>
              <span class="table-pager__count">第 {{ roomPage[t.key] }} / {{ roomPageCountOf(t.key) }} 页</span>
              <button :disabled="roomPage[t.key] <= 1" @click="roomPage[t.key]--">上一页</button>
              <button v-for="p in roomPageCountOf(t.key)" :key="p" :class="{ active: p === roomPage[t.key] }" @click="roomPage[t.key] = p">{{ p }}</button>
              <button :disabled="roomPage[t.key] >= roomPageCountOf(t.key)" @click="roomPage[t.key]++">下一页</button>
              <select class="table-pager__size" v-model.number="pageSize" title="每页显示条数">
                <option v-for="n in PAGE_SIZE_OPTIONS" :key="n" :value="n">{{ n }} 条/页</option>
              </select>
            </div>
            <p class="tab-note">{{ t.note }}</p>
          </div>
          </template>
        </div>

        <!-- 底部横线上方的操作行：表格页导出 Excel，附件页另加批量删除 -->
        <div v-if="activeRoomTableKey" class="detail-export-row">
          <button
            class="detail-footer-btn detail-footer-btn--export"
            @click="exportRoomExcel(activeRoomTableKey)"
            title="导出当前筛选的表格为 Excel"
          >导出 Excel</button>
          <button
            v-if="activeRoomTableKey === 'roomAttach'"
            class="detail-footer-btn detail-footer-btn--export attach-batch-del"
            :disabled="!roomAttachSelected.length"
            title="删除当前勾选的房间附件（需二次确认，示例数据仅本次页面生效）"
            @click="roomAttachDeleteBatch"
          >批量删除<template v-if="roomAttachSelected.length">（{{ roomAttachSelected.length }}）</template></button>
          <button
            v-else-if="activeRoomTableKey === 'roomAsset'"
            class="detail-footer-btn detail-footer-btn--export asset-batch-del"
            :disabled="!roomAssetSelected.length"
            title="删除当前勾选的房间资产（需二次确认，示例数据仅本次页面生效）"
            @click="roomAssetDeleteBatch"
          >批量删除<template v-if="roomAssetSelected.length">（{{ roomAssetSelected.length }}）</template></button>
        </div>

        <div class="detail-modal__footer">
          <div class="detail-footer-actions">
            <button class="detail-footer-btn detail-footer-btn--close" @click="closeRoomTabDetail">关闭</button>
            <template v-if="roomTabActive === '基础信息'">
              <button v-if="!roomTabEditing" class="detail-footer-btn detail-footer-btn--primary" @click="startRoomTabEdit">修改</button>
              <template v-else>
                <span v-if="roomTabError" class="detail-error">{{ roomTabError }}</span>
                <button class="detail-footer-btn" @click="cancelRoomTabEdit">取消</button>
                <button class="detail-footer-btn detail-footer-btn--primary" @click="saveRoomTabEdit">保存</button>
              </template>
            </template>
            <span v-else class="detail-footer-hint">该页数据由业务系统同步，仅供查看</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 房间资产详情弹窗：查看/修改共用，字段比表格更完整（分块展示） -->
    <div v-if="assetModalOpen && assetModalRow" class="detail-modal asset-modal" @click.self="closeRoomAssetDetail">
      <div
        class="detail-modal__card asset-modal__card"
        :class="{ 'detail-modal__card--max': assetModalMaximized }"
        :style="{ transform: assetModalMaximized ? 'none' : `translate(${assetModalPos.x}px, ${assetModalPos.y}px)` }"
      >
        <div class="detail-modal__head asset-modal__head" @mousedown="onAssetModalDragStart" title="按住头部可拖动窗口">
          <strong>{{ assetPath }} · {{ assetModalMode === 'edit' ? '修改资产' : '资产详情' }}</strong>
          <button class="detail-modal__maxbtn" :title="assetModalMaximized ? '还原窗口' : '最大化窗口'" @click.stop="toggleAssetModalMax">
            {{ assetModalMaximized ? '❐' : '⛶' }}
          </button>
          <button class="property-panel__close" aria-label="关闭" @click="closeRoomAssetDetail">×</button>
        </div>
        <div class="detail-modal__body">
          <section v-for="sec in assetModalSections" :key="sec.title" class="detail-block">
            <h4 class="detail-block__title"><span class="detail-block__bar"></span>{{ sec.title }}</h4>
            <dl class="detail-modal__grid detail-modal__grid--asset" :class="{ 'detail-modal__grid--edit': assetModalMode === 'edit' }">
              <div
                v-for="f in sec.fields" :key="f.key" class="detail-field"
                :class="{ 'detail-field--wide': f.kind === 'textarea' }"
              >
                <dt>{{ f.label }}<em v-if="assetModalMode === 'edit' && f.required" class="detail-req" title="必填">*</em></dt>
                <dd>
                  <template v-if="assetModalMode === 'view' || f.kind === 'fixed'">
                    <span
                      class="detail-value"
                      :class="{ 'detail-value--locked': f.kind === 'fixed', 'detail-value--wrap': f.kind === 'textarea' }"
                    >{{ assetModalDisplay(f) }}</span>
                  </template>
                  <select
                    v-else-if="f.kind === 'select'"
                    v-model="assetModalDraft[f.key]"
                    class="detail-input"
                    :class="{ 'detail-input--error': assetModalErrorField === f.key }"
                  >
                    <option v-for="opt in assetModalOptions(f)" :key="opt" :value="opt">{{ opt }}</option>
                  </select>
                  <textarea
                    v-else-if="f.kind === 'textarea'"
                    v-model="assetModalDraft[f.key]"
                    class="detail-input detail-textarea" rows="3"
                    :class="{ 'detail-input--error': assetModalErrorField === f.key }"
                  ></textarea>
                  <!-- 编辑态：日期（点击任意位置弹出原生日历） -->
                  <input
                    v-else-if="f.kind === 'date'"
                    v-model="assetModalDraft[f.key]"
                    class="detail-input detail-input--date"
                    type="date"
                    placeholder="点击选择购置日期"
                    @click="onDateInputClick"
                    :class="{ 'detail-input--error': assetModalErrorField === f.key }"
                  />
                  <!-- 编辑态：数字（只允许数字和一个小数点，输入字母等字符会被直接过滤） -->
                  <input
                    v-else-if="f.kind === 'number'"
                    :value="assetModalDraft[f.key]"
                    class="detail-input"
                    type="text"
                    inputmode="decimal"
                    placeholder="仅可输入数字"
                    @input="onAssetNumberInput($event, f.key)"
                    :class="{ 'detail-input--error': assetModalErrorField === f.key }"
                  />
                  <input
                    v-else
                    v-model="assetModalDraft[f.key]"
                    class="detail-input"
                    type="text"
                    :class="{ 'detail-input--error': assetModalErrorField === f.key }"
                  />
                </dd>
              </div>
            </dl>
          </section>
          <!-- 楼宇「主体建筑」一条即整栋楼资产：并入原楼栋资产的独有字段（不重复基础信息已有项） -->
          <section v-if="assetModalIsMainBuilding" class="detail-block">
            <h4 class="detail-block__title"><span class="detail-block__bar"></span>分类与权属（原楼栋资产）</h4>
            <dl class="detail-modal__grid detail-modal__grid--asset">
              <div v-for="f in buildingAssetExtraFields" :key="f.label" class="detail-field">
                <dt>{{ f.label }}</dt>
                <dd><span class="detail-value">{{ f.value }}</span></dd>
              </div>
            </dl>
          </section>
        </div>
        <div class="detail-modal__footer">
          <div class="detail-footer-actions">
            <template v-if="assetModalMode === 'view'">
              <button class="detail-footer-btn detail-footer-btn--close" @click="closeRoomAssetDetail">关闭</button>
            </template>
            <template v-else>
              <span v-if="assetModalError" class="detail-error">{{ assetModalError }}</span>
              <button class="detail-footer-btn" @click="closeRoomAssetDetail">取消</button>
              <button class="detail-footer-btn detail-footer-btn--primary" @click="saveRoomAssetEdit">保存</button>
            </template>
          </div>
        </div>
      </div>
    </div>

    <!-- 房间变更记录详情弹窗：完整展示 22 个字段（表格只展示关键列），只读 -->
    <div v-if="changeModalOpen && changeModalRow" class="detail-modal change-modal" @click.self="closeRoomChangeDetail">
      <div
        class="detail-modal__card change-modal__card"
        :class="{ 'detail-modal__card--max': changeModalMaximized }"
        :style="{ transform: changeModalMaximized ? 'none' : `translate(${changeModalPos.x}px, ${changeModalPos.y}px)` }"
      >
        <div class="detail-modal__head change-modal__head" @mousedown="onChangeModalDragStart" title="按住头部可拖动窗口">
          <strong>房间变更详情 · {{ changeModalRow.roomNo }}</strong>
          <button class="detail-modal__maxbtn" :title="changeModalMaximized ? '还原窗口' : '最大化窗口'" @click.stop="toggleChangeModalMax">
            {{ changeModalMaximized ? '❐' : '⛶' }}
          </button>
          <button class="property-panel__close" aria-label="关闭" @click="closeRoomChangeDetail">×</button>
        </div>
        <div class="detail-modal__body">
          <section v-for="sec in ROOM_CHANGE_SECTIONS" :key="sec.title" class="detail-block">
            <h4 class="detail-block__title"><span class="detail-block__bar"></span>{{ sec.title }}</h4>
            <dl class="detail-modal__grid detail-modal__grid--change">
              <div
                v-for="f in sec.fields" :key="f.key" class="detail-field"
                :class="{ 'detail-field--wide': f.wide }"
              >
                <dt>{{ f.label }}</dt>
                <dd>
                  <span class="detail-value" :class="{ 'detail-value--wrap': f.wide, 'detail-value--num': isNumericValue(changeModalDisplay(f)) }">{{ changeModalDisplay(f) }}</span>
                </dd>
              </div>
            </dl>
          </section>
        </div>
        <div class="detail-modal__footer">
          <div class="detail-footer-actions">
            <button class="detail-footer-btn detail-footer-btn--close" @click="closeRoomChangeDetail">关闭</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 楼宇变更详情弹窗：完整展示全部字段（表格只展示关键列），只读 -->
    <div v-if="buildingChangeModalOpen && buildingChangeModalRow" class="detail-modal change-modal building-change-modal" @click.self="closeBuildingChangeDetail">
      <div
        class="detail-modal__card change-modal__card building-change-modal__card"
        :class="{ 'detail-modal__card--max': buildingChangeModalMaximized }"
        :style="{ transform: buildingChangeModalMaximized ? 'none' : `translate(${buildingChangeModalPos.x}px, ${buildingChangeModalPos.y}px)` }"
      >
        <div class="detail-modal__head" @mousedown="onBuildingChangeDragStart" title="按住头部可拖动窗口">
          <strong>楼宇变更详情 · {{ buildingChangeModalRow.buildingName }}</strong>
          <button class="detail-modal__maxbtn" :title="buildingChangeModalMaximized ? '还原窗口' : '最大化窗口'" @click.stop="toggleBuildingChangeMax">
            {{ buildingChangeModalMaximized ? '❐' : '⛶' }}
          </button>
          <button class="property-panel__close" aria-label="关闭" @click="closeBuildingChangeDetail">×</button>
        </div>
        <div class="detail-modal__body">
          <section v-for="sec in BUILDING_CHANGE_SECTIONS" :key="sec.title" class="detail-block">
            <h4 class="detail-block__title"><span class="detail-block__bar"></span>{{ sec.title }}</h4>
            <dl class="detail-modal__grid detail-modal__grid--change">
              <div
                v-for="f in sec.fields" :key="f.key" class="detail-field"
                :class="{ 'detail-field--wide': f.wide }"
              >
                <dt>{{ f.label }}</dt>
                <dd>
                  <span class="detail-value" :class="{ 'detail-value--wrap': f.wide, 'detail-value--num': isNumericValue(buildingChangeModalDisplay(f)) }">{{ buildingChangeModalDisplay(f) }}</span>
                </dd>
              </div>
            </dl>
          </section>
        </div>
        <div class="detail-modal__footer">
          <div class="detail-footer-actions">
            <button class="detail-footer-btn detail-footer-btn--close" @click="closeBuildingChangeDetail">关闭</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 楼盘表面板（房间模式 / 分配模式共用） -->
    <div v-if="viewMode === 'room' || viewMode === 'allocate'" class="room-panel">
      <div class="room-panel__head">
        <span class="dot"></span>
        <strong>{{ roomBuilding?.name ?? '' }} · {{ viewMode === 'allocate' ? '房屋分配' : '楼盘表' }}</strong>
        <button v-if="viewMode === 'room'" class="room-panel__alloc" @click="enterAllocationMode">分配模式</button>
        <button class="room-panel__exit" @click="viewMode === 'allocate' ? exitAllocationMode() : exitRoomMode()">退出</button>
      </div>
      <div class="floor-switch">
        <button
          v-for="f in roomFloors"
          :key="f"
          class="floor-switch__btn"
          :class="{ active: f === currentFloor }"
          @click="switchFloor(f)"
        >
          {{ f }}F
        </button>
      </div>
      <div class="legend">
        <span v-for="s in ROOM_STATUS_ORDER" :key="s">
          <i :style="{ background: ROOM_STATUS_CONFIG[s].color, borderColor: ROOM_STATUS_CONFIG[s].deep }"></i>
          {{ ROOM_STATUS_CONFIG[s].label }}
        </span>
      </div>
    </div>

    <!-- 房间详情面板（仅房间模式）：锚定在被点击的房间格子旁 -->
    <div
      v-if="selectedRoom && viewMode === 'room'"
      ref="roomDetailEl"
      class="room-detail"
      :style="roomDetailPos"
    >
      <div class="room-detail__head">
        <strong>房间 {{ selectedRoom.roomNo }}</strong>
        <span class="room-detail__status" :style="{ color: roomStatusColor(selectedRoom) }">
          {{ roomStatusLabel(selectedRoom) }}
        </span>
        <button class="room-detail__close" aria-label="关闭" @click="selectedRoom = null">×</button>
      </div>
      <dl>
        <div><dt>楼层</dt><dd>{{ selectedRoom.floor }}F</dd></div>
        <div><dt>面积</dt><dd>{{ selectedRoom.area }} ㎡</dd></div>
        <div><dt>使用部门</dt><dd>{{ selectedRoom.department ?? '—' }}</dd></div>
        <div><dt>状态</dt><dd>{{ roomStatusLabel(selectedRoom) }}</dd></div>
      </dl>
      <p v-if="selectedRoom.remark" class="room-detail__desc">{{ selectedRoom.remark }}</p>
    </div>

    <!-- 房屋分配侧边栏 -->
    <AllocationPanel
      v-if="viewMode === 'allocate'"
      :rooms="selectedRooms"
      :total-area="totalArea"
      :submitting="allocating"
      :result-message="allocResultMessage"
      :result-type="allocResultType"
      @close="exitAllocationMode"
      @remove="removeSelectedRoom"
      @confirm="confirmAllocation"
    />

    <!-- 操作提示 -->
    <div class="hint-bar">
      <!-- 【待开发】原提示含「双击进入室内视角」，室内功能注释后已去掉；恢复时加回该短语 -->
      <template v-if="viewMode === 'scene'">点击模型拾取建筑 · 楼栋名称常驻显示 · 输入搜索定位</template>
      <template v-else-if="viewMode === 'room'">点击房间查看详情 · 切换楼层查看不同布局</template>
      <template v-else>点击房间选中（可跨楼层） · 右侧查看已选与总面积</template>
    </div>

    <!-- DXF 导入：由统一弹窗「室内图纸」Tab（空态或图纸内导入入口）触发 -->
    <DxfImport
      v-model="dxfImportVisible"
      :building-names="buildingNames"
      :default-building="floorPlanBuilding"
      @imported="onImportImported"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch, type Directive, type Ref } from 'vue';
import * as THREE from 'three';
import { ElMessage, ElMessageBox } from 'element-plus';
import { loadAMap } from '../utils/loadAMap';
import { MapScene, type PickResult, type MeasureResult, type ModelStats } from '../core/MapScene';
import { DEFAULT_SCENE_CONFIG, type SceneConfig } from '../config/mapConfig';
import {
  SAMPLE_BUILDING_DATA,
  fetchBuildingData,
  BUILDING_CATEGORIES,
  OTHER_CATEGORY,
  resolveBizCategory,
  type BuildingDataMap,
  type BuildingProps,
} from '../data/buildingData';
import {
  SAMPLE_ROOM_DATA,
  fetchRoomData,
  ROOM_STATUS_CONFIG,
  ROOM_STATUS_ORDER,
  type Room,
  type RoomDataMap,
  type RoomStatus,
} from '../data/roomData';
import { buildDemoCampusData } from '../data/demoCampusData';
import AllocationPanel from './AllocationPanel.vue';
import DxfImport from './DxfImport.vue';
import FloorPlan2D from './FloorPlan2D.vue';
import CampusStatsDialog from './CampusStatsDialog.vue';
import { useBuildingStore } from '../stores/building';
import { computeTotalArea, submitAllocation } from '../utils/allocation';
import { formatAreaSource, formatAreaDelta } from '../utils/roomArea';

type Status = 'loading-amap' | 'loading-model' | 'ready' | 'error';

/* ---- 弹窗表格列宽拖拽：表头右缘把手，拖动改 colgroup 宽度 ---- */
interface ResizeState {
  cols: HTMLTableColElement[];
  cleanup: () => void;
  addHandle: (th: HTMLTableCellElement, index: number) => void;
}
const resizeStates = new WeakMap<HTMLTableElement, ResizeState>();

/** 变更记录固定列偏移：随可见列与拖动列宽实时更新 left/right */
function refreshChangeSticky(table: HTMLTableElement): void {
  if (!table.classList.contains('asset-table--change')) return;
  const ths = Array.from(table.querySelectorAll<HTMLTableCellElement>('thead tr:first-child th'));
  const cols = Array.from(table.querySelectorAll<HTMLTableColElement>('colgroup col'));
  if (!ths.length) return;
  const widths = ths.map((th, i) => parseFloat(cols[i]?.style.width || '') || th.getBoundingClientRect().width || 0);
  const setVar = (i: number, name: string, value: number): void => {
    const px = `${Math.round(value)}px`;
    ths[i].style.setProperty(name, px);
    const body = table.tBodies[0];
    if (body) for (const row of Array.from(body.rows)) {
      (row.cells[i] as HTMLTableCellElement | undefined)?.style.setProperty(name, px);
    }
  };
  let left = 0;
  ths.forEach((th, i) => {
    if (th.classList.contains('change-sticky-left')) setVar(i, '--sticky-left', left);
    left += widths[i];
  });
  let right = 0;
  for (let i = ths.length - 1; i >= 0; i--) {
    if (ths[i].classList.contains('change-sticky-right')) setVar(i, '--sticky-right', right);
    right += widths[i];
  }
  // border-collapse + sticky 下共享边框由表格本体绘制：固定列滚动后会露出 1px 缝隙，
  // 滚动中的文字会从缝里划过。给固定列内缘补不透明遮边（同时画竖线），两侧都要补。
  const seamLeft = new Set<number>();
  const seamRight = new Set<number>();
  const leftIdx = ths.map((th, i) => th.classList.contains('change-sticky-left') ? i : -1).filter((i) => i >= 0);
  const rightIdx = ths.map((th, i) => th.classList.contains('change-sticky-right') ? i : -1).filter((i) => i >= 0);
  // 内缝线一律画在「右侧单元格的左缘」：同 z-index 下后绘制的单元格不会被前一个盖住，
  // 初始渲染即可见，不依赖拖动滚动条触发重绘。最左/最右边线由 .change-table-frame 负责。
  for (const i of leftIdx.slice(1)) seamLeft.add(i);          // 楼栋名称 → 所在校区
  if (leftIdx.length) seamRight.add(leftIdx[leftIdx.length - 1]); // 所在校区 → 滚动区
  for (const i of rightIdx) seamLeft.add(i);                  // 滚动区 → 备注、备注 → 操作内容
  const firstIdx = 0;
  const lastIdx = ths.length - 1;
  const bodyRows = Array.from(table.tBodies[0]?.rows || []);
  ths.forEach((th, i) => {
    const hasLeft = seamLeft.has(i);
    const hasRight = seamRight.has(i);
    const outerLeft = i === firstIdx;
    const outerRight = i === lastIdx;
    th.classList.toggle('change-seam-left', hasLeft);
    th.classList.toggle('change-seam-right', hasRight);
    th.classList.toggle('change-outer-left', outerLeft);
    th.classList.toggle('change-outer-right', outerRight);
    for (const row of bodyRows) {
      const cell = row.cells[i] as HTMLTableCellElement | undefined;
      if (!cell) continue;
      cell.classList.toggle('change-seam-left', hasLeft);
      cell.classList.toggle('change-seam-right', hasRight);
      cell.classList.toggle('change-outer-left', outerLeft);
      cell.classList.toggle('change-outer-right', outerRight);
    }
  });
  syncChangeFrameHeight(table);
}

/** 外框竖线高度只覆盖表格本体，不把横向滚动条高度算进去 */
function syncChangeFrameHeight(table: HTMLTableElement): void {
  const frame = table.closest('.change-table-frame') as HTMLElement | null;
  if (!frame) return;
  frame.style.setProperty('--change-line-height', `${Math.round(table.getBoundingClientRect().height)}px`);
}

function setupResizableColumns(table: HTMLTableElement): void {
  const headRow = table.querySelector<HTMLTableRowElement>('thead tr');
  if (!headRow) return;
  const ths = Array.from(headRow.children).filter((n): n is HTMLTableCellElement => n.tagName === 'TH');
  if (!ths.length) return;

  // 模板自带 colgroup 的表格（房间详情各表）列宽是业务声明值；
  // 指令自动生成的 colgroup（楼宇附件/资产/楼层/变更记录）没有声明宽度。
  const hasDeclaredCols = !!table.querySelector('colgroup');
  let colgroup = table.querySelector<HTMLElement>('colgroup');
  if (!colgroup) {
    colgroup = document.createElement('colgroup');
    const thead = table.querySelector('thead');
    table.insertBefore(colgroup, thead ?? table.firstChild);
  }
  const cg = colgroup;
  while (cg.children.length < ths.length) cg.appendChild(document.createElement('col'));
  const cols = Array.from(cg.children).slice(0, ths.length) as HTMLTableColElement[];

  // 宽度基准：滚动容器可用宽（扣掉表格左右 margin）与内容所需宽取较大值。
  // 内容宽取表头与数据单元格的最大值，避免操作列按钮被 text-overflow 省略；
  // 最后一列吸收四舍五入余数，保证列宽合计精确，不再多出 1~3px 虚假横向滚动条。
  const wrap = table.parentElement as HTMLElement | null;
  const tableStyle = getComputedStyle(table);
  const marginX = parseFloat(tableStyle.marginLeft) + parseFloat(tableStyle.marginRight);
  const tableWidth = Math.max(240, Math.floor((wrap?.clientWidth ?? table.getBoundingClientRect().width) - marginX - 2));
  const measured = ths.map((th) => th.getBoundingClientRect().width);
  // 只有「操作」列按内容撑足（保证按钮文字不被省略）；普通数据列仍可省略过长文本，
  // 按剩余宽度等比分配，避免内容较长的单元格把整张表顶出横向滚动条。
  const isOp = ths.map((th) => th.textContent.trim() === '操作');
  const opMin = ths.map((th, i) => {
    if (!isOp[i]) return 0;
    const declared = parseFloat(cols[i]?.style.width || '') || 0;
    // 有声明列宽的表格以声明值为准：table-layout:fixed 会把窄列按比例撑大，
    // 若拿撑大后的测量值当内容宽度，操作列会被锁成 289px 之类的大空白列。
    let w = hasDeclaredCols && declared ? declared : measured[i];
    for (const tr of Array.from(table.tBodies[0]?.rows ?? [])) {
      const cell = tr.cells[i] as HTMLElement | undefined;
      if (!cell) continue;
      const cs = getComputedStyle(cell);
      const borderX = parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
      // scrollWidth 至少等于当前列宽，无法反映「最小所需宽度」；
      // 有按钮的操作列用按钮实际跨度 + 内边距 + 边框来校验。
      const btns = cell.querySelectorAll('button');
      if (btns.length) {
        const first = btns[0].getBoundingClientRect();
        const last = btns[btns.length - 1].getBoundingClientRect();
        const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
        w = Math.max(w, last.right - first.left + padX + borderX + 4);
      } else {
        w = Math.max(w, cell.scrollWidth + borderX);
      }
    }
    return w;
  });
  const opTotal = opMin.reduce((a, b) => a + b, 0);
  const otherSum = measured.reduce((s, w, i) => isOp[i] ? s : s + w, 0) || 1;
  const othersTarget = Math.max(tableWidth - opTotal, 28 * (ths.length - isOp.filter(Boolean).length));
  const lastNonOp = isOp.map((v, i) => v ? -1 : i).filter((i) => i >= 0).pop() ?? -1;
  let acc = 0;
  cols.forEach((col, i) => {
    const w = isOp[i]
      ? Math.max(28, opMin[i])
      : i === lastNonOp
        ? Math.max(28, tableWidth - acc - opTotal)
        : Math.max(28, Math.round((measured[i] / otherSum) * othersTarget));
    acc += w;
    col.style.width = `${w}px`;
  });
  const applyTableWidth = () => {
    const total = cols.reduce((s, c) => s + (parseFloat(c.style.width) || c.getBoundingClientRect().width), 0);
    table.style.width = `${Math.round(total)}px`;
  };
  table.style.tableLayout = 'fixed';
  applyTableWidth();
  refreshChangeSticky(table);
  // 行数变化（翻页/筛选/每页条数）时同步外框竖线高度，避免线高出表格
  const frameObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => syncChangeFrameHeight(table))
    : null;
  frameObserver?.observe(table);

  const unbinders: Array<() => void> = [];
  let active: { col: HTMLTableColElement; handle: HTMLElement; startX: number; startW: number } | null = null;
  const onMove = (e: MouseEvent) => {
    if (!active) return;
    active.col.style.width = `${Math.max(28, Math.round(active.startW + e.clientX - active.startX))}px`;
    applyTableWidth();
    refreshChangeSticky(table);
  };
  const onUp = () => {
    if (active) active.handle.classList.remove('col-resize-handle--active');
    active = null;
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.style.userSelect = '';
  };
  // scoped 样式需要作用域属性，动态创建的把手必须带上，否则样式不生效（宽高为 0）
  const scopeAttr = Array.from(table.attributes).find((a) => a.name.startsWith('data-v-'));
  const addHandle = (th: HTMLTableCellElement, i: number) => {
    if (th.querySelector('.col-resize-handle')) return;
    if (getComputedStyle(th).position === 'static') th.style.position = 'relative';
    const handle = document.createElement('span');
    handle.className = 'col-resize-handle';
    handle.title = '拖动调整列宽';
    if (scopeAttr) handle.setAttribute(scopeAttr.name, scopeAttr.value);
    const onDown = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      active = { col: cols[i], handle, startX: e.clientX, startW: cols[i].getBoundingClientRect().width };
      handle.classList.add('col-resize-handle--active');
      document.body.style.userSelect = 'none';
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    };
    handle.addEventListener('mousedown', onDown);
    th.appendChild(handle);
    unbinders.push(() => handle.removeEventListener('mousedown', onDown));
  };
  ths.forEach((th, i) => addHandle(th, i));
  resizeStates.set(table, {
    cols,
    addHandle,
    cleanup: () => { onUp(); frameObserver?.disconnect(); unbinders.forEach((fn) => fn()); table.querySelectorAll('.col-resize-handle').forEach((n) => n.remove()); },
  });
}

const vColResizable: Directive<HTMLTableElement> = {
  mounted: setupResizableColumns,
  updated(el) {
    const st = resizeStates.get(el);
    if (!st) return;
    // 表头被 Vue 重绘后补齐把手，已拖动的列宽保持不变
    el.querySelectorAll<HTMLTableCellElement>('thead tr:first-child th').forEach((th, i) => st.addHandle(th, i));
    refreshChangeSticky(el);
  },
  unmounted(el) {
    resizeStates.get(el)?.cleanup();
    resizeStates.delete(el);
  },
};

const mapContainer = ref<HTMLDivElement | null>(null);
const status = ref<Status>('loading-amap');
const errorMessage = ref('');
const keyConfigured = ref(false);
const modelProgress = ref(-1);
// 模型加载后处理阶段（解码贴图 / 优化贴图 / 检测损坏贴图…）：进度到 100% 后仍有
// 解析 + 贴图后处理 + 首帧准备等重活，低配机器上可达数十秒，必须显示当前步骤
// 避免「卡在 100%」的观感
const modelStage = ref('');
const modelStageDone = ref(0);
const modelStageTotal = ref(0);
const modelStageText = computed(() => {
  if (modelStage.value) {
    return modelStageTotal.value > 0
      ? `${modelStage.value} ${modelStageDone.value}/${modelStageTotal.value}`
      : modelStage.value;
  }
  // 下载完成后、首个阶段回调前的窗口期是 GLB 同步解析（含贴图解码）
  if (modelProgress.value >= 100) return '解析模型数据…';
  return '';
});

// 模型统计：onModelReady 后由 MapScene.getModelStats() 从当前 GLB 实时统计（用于触发按钮 v-if）。
// 详细统计已移到 CampusStatsDialog 弹窗，首页只保留一个触发按钮。
const modelStats = ref<ModelStats | null>(null);
const statsDialogOpen = ref(false);
/** 从统计明细跳到房间管理时临时隐藏统计弹窗（组件留驻，明细现场不丢）；房间管理关闭后自动恢复 */
const statsSuspended = ref(false);
/** 统计明细跳转后要定位的房间 id，房间管理网格据此高亮 */
const focusedRoomId = ref('');
/** 本轮统一弹窗是否由「统计明细→房间管理」下钻打开。
 *  selectByName 会回填搜索框 + 选中楼栋（适合搜索/点击路径），但统计下钻只是看数据：
 *  下钻期间不回填搜索框、不渲染属性面板，关完弹窗再清掉 selected。
 *  用 ref 供模板（属性面板 v-if）读取；搜索或点地图建筑会清掉本标记，正常路径不受影响。 */
const statsDrillIntoRooms = ref(false);
const businessReady = ref(false); // buildings.geojson / rooms.geojson 是否都加载成功（防止把示例数据当真实数据展示）

const config: SceneConfig = DEFAULT_SCENE_CONFIG;
// 属性数据源：优先从 GeoJSON / 后端 API 读取，失败则回退到内置示例数据
// 楼宇详情「修改」的本地持久化：本地项目无后端，编辑结果存 localStorage，刷新后仍生效
const DETAIL_EDITS_KEY = 'hnjcxy_building_detail_edits';
type DetailEdits = Record<string, Record<string, unknown>>;
function loadStoredDetailEdits(): DetailEdits {
  try {
    const raw = localStorage.getItem(DETAIL_EDITS_KEY);
    return raw ? (JSON.parse(raw) as DetailEdits) : {};
  } catch {
    return {};
  }
}
function applyStoredDetailEdits(map: BuildingDataMap): BuildingDataMap {
  const edits = loadStoredDetailEdits();
  const out: BuildingDataMap = { ...map };
  for (const key of Object.keys(edits)) {
    if (out[key]) out[key] = { ...out[key], ...edits[key] };
  }
  return out;
}
/** 演示校区主体数据：模型 36 栋归主校区 + 东/西校区各 2 栋。
 *  真实 geojson 仅覆盖同名楼栋的属性，不引入新楼栋，保证主校区恒为 36 栋。 */
const DEMO_CAMPUS = buildDemoCampusData(
  DEFAULT_SCENE_CONFIG.buildingNodeNames,
  DEFAULT_SCENE_CONFIG.buildingNameAliases,
);
const buildingData = ref<BuildingDataMap>(applyStoredDetailEdits(DEMO_CAMPUS.buildings));
// 房间详情「修改」的本地持久化：与楼宇详情一致，编辑结果存 localStorage，刷新后仍生效
const ROOM_DETAIL_EDITS_KEY = 'hnjcxy_room_detail_edits';
type RoomDetailEdits = Record<string, Record<string, unknown>>;
function loadStoredRoomEdits(): RoomDetailEdits {
  try {
    const raw = localStorage.getItem(ROOM_DETAIL_EDITS_KEY);
    return raw ? (JSON.parse(raw) as RoomDetailEdits) : {};
  } catch {
    return {};
  }
}
function applyStoredRoomEdits(map: RoomDataMap): RoomDataMap {
  const edits = loadStoredRoomEdits();
  const out: RoomDataMap = {};
  for (const key of Object.keys(map)) {
    out[key] = map[key].map((room) => ({ ...room, ...(edits[room.id] ?? {}) }));
  }
  return out;
}
/** 只保留演示楼栋中已存在的房间 key，避免真实台账的旧 6 栋业务名混入主校区 */
function pickKnownRooms(fetched: RoomDataMap): RoomDataMap {
  const out: RoomDataMap = {};
  for (const [name, rooms] of Object.entries(fetched ?? {})) {
    if (DEMO_CAMPUS.rooms[name]) out[name] = rooms;
  }
  return out;
}
const roomData = ref<RoomDataMap>(applyStoredRoomEdits(DEMO_CAMPUS.rooms));

const hovered = ref<PickResult | null>(null);
const selected = ref<PickResult | null>(null);

const viewMode = ref<'scene' | 'room' | 'allocate'>('scene');
const roomBuilding = ref<{ name: string; object: THREE.Object3D } | null>(null);
const roomFloors = ref<number[]>([]);
const currentFloor = ref(1);
const selectedRoom = ref<Room | null>(null);

const isIndoorView = ref(false);
const detailOpen = ref(false);
const detailMaximized = ref(false); // 楼宇详情弹窗最大化状态
function toggleDetailMax(): void {
  detailMaximized.value = !detailMaximized.value;
  if (detailMaximized.value) detailDragReset(); // 最大化时回到居中，避免带着旧偏移
}

// ---- 楼宇详情弹窗拖拽（仅拖动头部，整卡位移）----
const detailPos = reactive({ x: 0, y: 0 }); // 相对居中位置的偏移量（px）
let detailDrag: { startX: number; startY: number; originX: number; originY: number } | null = null;
function detailDragReset(): void {
  detailPos.x = 0;
  detailPos.y = 0;
}
function onDetailDragStart(e: MouseEvent): void {
  // 忽略关闭按钮等交互元素；最大化状态下不允许拖动
  if (detailMaximized.value || (e.target as HTMLElement)?.closest('button')) return;
  detailDrag = { startX: e.clientX, startY: e.clientY, originX: detailPos.x, originY: detailPos.y };
  window.addEventListener('mousemove', onDetailDragMove);
  window.addEventListener('mouseup', onDetailDragEnd);
}
function onDetailDragMove(e: MouseEvent): void {
  if (!detailDrag) return;
  detailPos.x = detailDrag.originX + (e.clientX - detailDrag.startX);
  detailPos.y = detailDrag.originY + (e.clientY - detailDrag.startY);
}
function onDetailDragEnd(): void {
  detailDrag = null;
  window.removeEventListener('mousemove', onDetailDragMove);
  window.removeEventListener('mouseup', onDetailDragEnd);
}

const detailTab = ref('基础信息'); // 楼宇详情弹窗当前 Tab（默认「基础信息」）

// 房间管理：原独立抽屉的状态位保留为兼容字段，内容已并入统一弹窗的「房间管理」Tab
const roomMgmtOpen = ref(false);

// 楼层平面图（DXF 导入 + 2.5D 查看）——新增 building store（不动原 building store）
const buildingStore = useBuildingStore();
const dxfImportVisible = ref(false);
const floorPlanBuilding = ref('');
const buildingNames = computed(() => Object.keys(buildingData.value));

// 楼栋统一弹窗：三个入口共用一个窗口，顶部一级 Tab 直接切换
const buildingTabs = ['楼宇详情', '房间管理', '室内图纸'] as const;
type BuildingTab = typeof buildingTabs[number];
const activeBuildingTab = ref<BuildingTab>('楼宇详情');
/** 当前楼栋是否已有楼层图：决定「室内图纸」Tab 显示内嵌工作区还是导入空态 */
const planHasFloors = computed(() => !!floorPlanBuilding.value && buildingStore.hasFloors(floorPlanBuilding.value));

// 把当前生效的楼栋属性表注入 building store（指纹写回目标）
watch(buildingData, (m) => buildingStore.setBuildingMap(m), { immediate: true });

/** 真实楼栋主键（用于查楼层图 / 取属性数据）：把模型数字节点经别名 / 经纬度归并到 buildingData 里的楼栋名。
 * 显示名仍用 selected.value.name（数字节点，如 15），本值仅作数据查找键——两者解耦，
 * 既满足「点击建筑显示数字节点」，又不破坏「查看图纸 / 属性数据」的匹配。 */
const selectedKey = computed(() =>
  selected.value ? resolveBuildingName(selected.value.name, selected.value.lngLat) : '',
);

/** 三个入口统一入口：打开同一个弹窗并落到指定 Tab（不再关一个开一个） */
function openUnified(tab: BuildingTab): void {
  if (!selected.value?.name) return;
  activeBuildingTab.value = tab;
  focusedRoomId.value = '';        // 普通入口不带定位目标，避免沿用上一次的高亮
  detailMaximized.value = false;   // 每次打开恢复默认窗口大小
  cancelDetailEdit();              // 回到浏览态（各 Tab 的滚动/筛选等状态仍保留）
  detailDragReset();
  floorPlanBuilding.value = selectedKey.value;
  detailOpen.value = true;
}

function closeUnified(): void {
  detailOpen.value = false;
  cancelDetailEdit();
}

/** 统计弹窗关闭：连同「临时隐藏」状态一起清掉，避免下次打开仍是隐藏态 */
function closeStatsDialog(): void {
  statsDialogOpen.value = false;
  statsSuspended.value = false;
}

/** 统计概览明细表点楼栋名：定位该楼栋、落到「房间管理」并高亮对应房间块。
 *  只高亮、不自动弹房间详情——由用户点击该房间块再进入详情。
 *  统计弹窗只隐藏不卸载，关掉房间管理后可原样回到刚才的房间明细。 */
function openStatsBuilding(room: { building: string; id: string; roomNo: string; roomName: string }): void {
  // 明细里的 building 是 6 栋业务名（教学楼/实验楼/图书馆/警体综合训练馆/学生公寓/食堂），
  // 而 objectList 是数字节点名（如 '3'/'6'/'12'）或英文节点名。displayName 带「(编号)」后缀、
  // resolveBuildingName 又依赖 buildingStore 别名，都会漏掉「实验楼」「食堂」等楼栋 → 静默 return 表现为「点了没反应」。
  // toBusinessBuildingName 用别名+正则把任意节点归并到 6 栋业务名，是这里唯一可靠的映射。
  const obj = objectList.value.find(
    (o) => toBusinessBuildingName(o.name) === room.building
      || o.name === room.building
      || displayName(o.name) === room.building
      || resolveBuildingName(o.name, o.lngLat) === room.building,
  );
  if (!obj) return; // 找不到楼栋时保持明细弹窗原样，不误关
  statsDrillIntoRooms.value = true; // 先打标记：属性面板 v-if 立即屏蔽
  selectByName(obj.name, true); // 静默定位：只取 selected 供房间管理读数，不飞行/不回填/不清高亮——地图纹丝不动
  statsSuspended.value = true; // v-show 隐藏：明细的筛选、页码、拖拽/最大化状态全部保留
  openUnified('房间管理');

  // 用房间 id 精确定位；id 缺失时退回房间号，避免历史数据主键不一致导致定位失败。
  const target = roomMgmtAllRooms.value.find(
    (r) => r.id === room.id || (!room.id && r.roomNo === room.roomNo),
  );
  if (!target) return; // 楼栋已定位，房间找不到时至少保留房间管理可见
  focusedRoomId.value = target.id; // 仅高亮目标房间块，不自动弹出房间详情，交由用户点击房间进入
  nextTick(() => {
    const el = document.querySelector(`[data-room-id="${CSS.escape(target.id)}"]`) as HTMLElement | null;
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}

/** 本轮房间详情是否由「统计树第四级房间号」直接打开：关闭详情时要恢复统计弹窗，
 *  而非像房间管理里点房间那样回到房间管理。 */
const statsRoomDirectOpen = ref(false);
/** 统计树点房间号：挂起统计弹窗（保留现场）并打开该房间详情；不动地图/搜索/选中态 */
function openStatsRoom(room: { id: string; building: string; roomNo: string }): void {
  const all = Object.values(roomData.value ?? {}).flat();
  const target = all.find((r) => r.id === room.id)
    ?? all.find((r) => r.building === room.building && r.roomNo === room.roomNo);
  if (!target) return;
  statsRoomDirectOpen.value = true;
  statsSuspended.value = true; // 统计两个遮罩 display:none，房间详情才不被盖住
  openRoomTabDetail(target);
}

// 统一弹窗任何路径关闭（按钮 / 遮罩 / Esc / 切换建筑）都自动恢复被临时隐藏的统计明细
watch(detailOpen, (open) => {
  if (open) return;
  if (statsSuspended.value) statsSuspended.value = false;
  // 统计下钻路径：关完弹窗后清掉 selected（属性面板随标记屏蔽），回到干净地图。
  // 下钻时本就没飞行/没回填/没高亮，统计明细现场照常恢复。
  if (statsDrillIntoRooms.value) {
    statsDrillIntoRooms.value = false;
    searchQuery.value = '';
    clearSearchError();
    selected.value = null;
    panelAnchor.value = null;
    scene?.clearHighlight();
    scene?.setSelectedBuilding('');
  }
});

/** 兼容旧调用名：都转发到统一弹窗 */
function openBuildingDetail(): void { openUnified('楼宇详情'); }
function openRoomManagement(): void { openUnified('房间管理'); }
function openIndoorPlan(): void { openUnified('室内图纸'); }

/** 图纸 Tab 空态里的【导入图纸】 */
function openImportFromEmpty(): void {
  if (!selected.value?.name) return;
  floorPlanBuilding.value = selectedKey.value;
  dxfImportVisible.value = true;
}

/**
 * 把模型/搜索返回的「节点名」反查成 buildingData 里的真实楼栋名。
 * 替换后的真实 GLB 节点命名（RoofShed_Rig / 63 / Parapet_Obj5…）并不等于楼栋名，
 * 直接拿它去 floorsOf / 属性面板查找必然落空，这就是「上传 DXF 后查不到楼层图」的根因。
 * 反查优先级：① 已是 buildingData 键 → 直接用；② 命中手动别名表；③ 有经纬度 → 取已导入楼栋
 * 指纹中心（centerGcj02）最近者（导入 DXF 后才有指纹，故仅对已导入楼栋生效）。
 */
function resolveBuildingName(raw: string, lngLat?: [number, number]): string {
  if (!raw) return raw;
  const names = buildingStore.buildingNames;
  if (names.includes(raw)) return raw;
  const alias = DEFAULT_SCENE_CONFIG.buildingNameAliases[raw];
  if (alias && names.includes(alias)) return alias;
  if (lngLat) {
    let best = raw;
    let bestD = Infinity;
    for (const bn of names) {
      const c = buildingStore.buildingFingerprint(bn).centerGcj02;
      if (!c) continue;
      const d = Math.hypot(lngLat[0] - c[0], lngLat[1] - c[1]); // 度，仅做相对比较
      if (d < bestD) {
        bestD = d;
        best = bn;
      }
    }
    if (bestD < 0.015) return best; // 约 1.5km 内视为同一楼栋
  }
  return raw;
}

/** 楼栋显示名：GLB 节点数字(0–25) → 真实楼名（取 buildingNameAliases），未配置则原样返回数字。
 * 仅用于「界面展示」（搜索下拉 / 悬停 / 属性面板标题），与数据查找键(selectedKey)解耦，可安全替换。 */
function displayName(raw: string): string {
  if (!raw) return raw;
  return DEFAULT_SCENE_CONFIG.buildingNameAliases[raw] ?? raw;
}

// 分配模式状态
const selectedRooms = ref<Room[]>([]);
const allocating = ref(false);
const allocResultMessage = ref<string | null>(null);
const allocResultType = ref<'success' | 'error' | null>(null);

const searchQuery = ref('');
const searchFocused = ref(false);
// 「未找到楼栋」提示状态：searchError 为回车确认后仍未匹配到的关键词。
// 与一次性 toast 不同，它会一直留在搜索框下方，直到输入变化 / 选中楼栋 / 手动清除。
const searchError = ref<string | null>(null);
const searchAlertDismissed = ref(false); // 手动关闭后不再反复弹出中性提示，直到关键词变化
const searchAlertKey = ref(0); // 每次回车重挂载提示，重新播放一次入场动画
const searchInputRef = ref<HTMLInputElement | null>(null);
const objectList = ref<Array<{ name: string; lngLat: [number, number]; object: THREE.Object3D }>>([]);

let scene: MapScene | null = null;

// 视图 / 量算 UI 状态
// 2D 入口已按需求移除。
// 2.5D / 室内：功能暂未开发，入口全部禁用/注释，只在工具栏下方保留「（待开发）」置灰占位按钮，
// 让用户知道有此规划。类型与 MapScene.setMapView() 的 35° 分支、enterIndoorView() 等底层实现均保留，便于恢复。
// 恢复 2.5D：删除 setView() 中的 `if (mode === '2.5d') return;`，并按模板占位条注释把按钮接回「视图」组。
// 恢复室内：取消 toggleIndoor() / handleDoubleClick() / onDoubleClick 注册 / ESC 分支 / badge 的注释。
// 恢复 2D：在工具栏加回 `setView('2d')` 按钮、把此处类型加回 '2d'，
// 并在 MapScene.setMapView() 里加回 pitch=0 / rotation=0 的分支。
const currentView = ref<'2.5d' | '3d'>('3d');
const orbitMode = ref(false); // 工具栏「视角」模式：左键拖动同时改旋转与俯仰（左右旋转 / 上下俯仰）
const compassRotation = ref(0); // 罗盘指针角度（=地图 bearing），随 onViewChange 实时刷新
const compassDragging = ref(false); // 正在拖动罗盘（用于指针样式）
const measureActive = ref(false); // 是否正在打点测量中（控制「完成」按钮显隐）
const measureTool = ref<'none' | 'distance' | 'area'>('none'); // 已选中的量算工具（高亮，清除前保持）
const measureResult = ref<MeasureResult | null>(null);

/** 测量引导条主文案：随已打点数变化，始终说明「下一步做什么 / 何时可以结束」，
 *  避免用户只看到隐蔽的双击提示而不知道如何收尾。 */
const measureGuideText = computed(() => {
  const pts = measureResult.value?.points ?? 0;
  const isArea = measureTool.value === 'area';
  if (pts === 0) {
    return isArea ? '在地图上连续点击打点，至少 3 个点围成面' : '在地图上连续点击打点，至少 2 个点连成线';
  }
  if (isArea && pts < 3) return `已打 ${pts} 个点，还需 ${3 - pts} 个点才能围成面`;
  if (!isArea && pts < 2) return `已打 ${pts} 个点，再点 1 个点即可连成线`;
  return `已打 ${pts} 个点，双击地图或按 Enter 即可结束`;
});

/** 3D 测面只做核验：与当前选中房间的正式面积对比，结果不写回档案、不改面积来源。 */
const measureAreaCheck = computed(() => {
  const result = measureResult.value;
  const room = selectedRoom.value;
  if (!result || result.mode !== 'area' || !room) return null;
  const official = Number(room.area) || 0;
  if (official <= 0) return null;
  const measured = Number(result.value) || 0;
  const diff = measured - official;
  const ratio = (diff / official) * 100;
  return {
    roomNo: room.roomNo,
    official,
    measured,
    diff,
    ratio,
    sourceLabel: formatAreaSource(room.areaSource),
    warning: Math.abs(ratio) > 5,
  };
});

// ---------------------------------------------------------------------------
// 浮层锚定：弹窗显示在被点击的「模型节点」位置，而不是固定右下角
// ---------------------------------------------------------------------------
/** 外层容器（计算边界、做边缘夹紧） */
const shellRef = ref<HTMLDivElement | null>(null);
/** 属性面板 / 房间详情 DOM（用于测量真实尺寸，实现边缘自动翻转） */
const panelEl = ref<HTMLElement | null>(null);
const roomDetailEl = ref<HTMLElement | null>(null);

/** 浮层与节点之间的间距（px），保持「紧挨着节点」的观感 */
const ANCHOR_GAP = 14;
/** 浮层与容器边缘的最小留白（px） */
const EDGE_MARGIN = 12;

/** 容器尺寸（窗口 resize 时刷新） */
const containerSize = ref({ w: 0, h: 0 });

function readContainerSize() {
  const el = shellRef.value;
  containerSize.value = {
    w: el?.clientWidth || window.innerWidth,
    h: el?.clientHeight || window.innerHeight,
  };
}

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);
const toStyle = (p: { left: number; top: number }) => ({
  left: `${Math.round(p.left)}px`,
  top: `${Math.round(p.top)}px`,
});

/**
 * 创建「贴着节点显示」的面板定位。
 * 默认显示在节点右下方，空间不足时自动翻到左侧 / 上方，并夹紧在容器内。
 */
function createAnchoredPanel(
  elRef: Ref<HTMLElement | null>,
  anchorRef: Ref<{ x: number; y: number } | null>,
) {
  const size = ref({ w: 300, h: 240 });

  /** 面板内容变化后调用：等 DOM 更新完测量真实尺寸 */
  function measure() {
    readContainerSize();
    nextTick(() => {
      const el = elRef.value;
      if (!el) return;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w && h) size.value = { w, h };
    });
  }

  const style = computed(() => {
    // 容器尺寸兜底：读不到时用视口尺寸，避免算出 (0,0) 导致浮层被夹到页面左上角
    const cw = containerSize.value.w || window.innerWidth;
    const ch = containerSize.value.h || window.innerHeight;
    const a = anchorRef.value;
    const m = EDGE_MARGIN;

    // 无锚点时的兜底：贴右侧居中
    if (!a) {
      return toStyle({
        left: Math.max(m, cw - size.value.w - m),
        top: Math.max(m, (ch - size.value.h) / 2),
      });
    }

    // 默认显示在节点「左上方」，紧挨着节点；
    // 左侧/上方空间不足时翻到节点右侧/下方，再夹紧在容器内。
    let left = a.x - ANCHOR_GAP - size.value.w;
    let top = a.y - ANCHOR_GAP - size.value.h;
    if (left < m) left = a.x + ANCHOR_GAP;
    if (top < m) top = a.y + ANCHOR_GAP;

    return toStyle({
      left: clamp(left, m, Math.max(m, cw - size.value.w - m)),
      top: clamp(top, m, Math.max(m, ch - size.value.h - m)),
    });
  });

  return { style, measure };
}

// ---------------------------------------------------------------------------
// 量算结果：锚定到「测绘范围」内（图形质心 / 折线中点），而不是固定右下角
// ---------------------------------------------------------------------------
type MeasureAnchor = {
  x: number; y: number;
  minX: number; minY: number; maxX: number; maxY: number;
};
const measureAnchor = ref<MeasureAnchor | null>(null);
const measurePanelEl = ref<HTMLElement | null>(null);
const measurePanelSize = ref({ w: 236, h: 150 });

/** 卡片内容变化（点数 / 分段 / 状态）后重测真实尺寸，定位才算得准 */
watch([measureResult, measureActive], () => {
  nextTick(() => {
    const el = measurePanelEl.value;
    if (el && el.offsetWidth && el.offsetHeight) {
      measurePanelSize.value = { w: el.offsetWidth, h: el.offsetHeight };
    }
  });
}, { flush: 'post' });

/** 锚点小圆点：明确指示这张卡片对应哪一处测绘图形 */
const measureAnchorStyle = computed(() => {
  const a = measureAnchor.value;
  return a ? { left: `${Math.round(a.x)}px`, top: `${Math.round(a.y)}px` } : {};
});

/** 卡片定位：测面尽量夹在图形包围盒内；测距放到折线中点上方、横向仍贴着测绘范围 */
const measurePanelStyle = computed(() => {
  const cw = containerSize.value.w || window.innerWidth;
  const ch = containerSize.value.h || window.innerHeight;
  const m = EDGE_MARGIN;
  const { w, h } = measurePanelSize.value;
  const a = measureAnchor.value;
  // 拿不到锚点时兜底回右下角，避免卡片消失
  if (!a) return toStyle({ left: Math.max(m, cw - w - m), top: Math.max(m, ch - h - m) });

  const isArea = measureResult.value?.mode === 'area';
  const pad = 24;
  const minL = Math.max(m, a.minX - pad);
  const maxL = Math.min(cw - w - m, a.maxX + pad - w);
  const minT = Math.max(m, a.minY - pad);
  const maxT = Math.min(ch - h - m, a.maxY + pad - h);
  let left = a.x - w / 2;
  if (maxL >= minL) left = clamp(left, minL, maxL);
  else left = clamp(left, m, Math.max(m, cw - w - m));

  let top: number;
  if (isArea) {
    // 测面：卡片中心对准质心，并尽量夹在图形包围盒内
    top = a.y - h / 2;
    if (maxT >= minT) top = clamp(top, minT, maxT);
    else top = clamp(top, m, Math.max(m, ch - h - m));
  } else {
    // 测距：整块卡片放到折线包围盒上方，避免压住量出来的线；
    // 上方空间不够时改放下方，最后统一夹紧到容器内
    const above = a.minY - h - 16;
    top = above >= m ? above : a.maxY + 16;
    top = clamp(top, m, Math.max(m, ch - h - m));
  }
  return toStyle({ left, top });
});

/** 被点击节点在容器内的像素坐标（面板 / 房间详情各一份） */
const panelAnchor = ref<{ x: number; y: number } | null>(null);
const roomAnchor = ref<{ x: number; y: number } | null>(null);

const panel = createAnchoredPanel(panelEl, panelAnchor);
/**
 * 属性面板拖拽后的自由位置（相对容器像素）。非空时覆盖锚点定位、面板固定在屏幕上，
 * 不再随地图移动而跟随节点；切换楼栋 / 关闭面板时清空，恢复自动锚定。
 */
const panelFreePos = ref<{ left: number; top: number } | null>(null);
const panelPos = computed(() =>
  panelFreePos.value ? toStyle(panelFreePos.value) : panel.style.value,
);
watch(selected, () => { panelFreePos.value = null; }); // 点新楼：回到锚定位置

// 属性面板标题栏拖拽：以面板当前的真实位置为起点，拖到哪固定在哪，并夹取在容器内。
// 用 window 级指针事件，鼠标移出标题栏也能继续拖；控件（定位/关闭按钮）上不触发。
let panelDrag: { sx: number; sy: number; left: number; top: number } | null = null;
function onPanelDragStart(e: PointerEvent): void {
  if ((e.target as HTMLElement)?.closest('button')) return;
  const el = panelEl.value;
  if (!el) return;
  panelDrag = { sx: e.clientX, sy: e.clientY, left: el.offsetLeft, top: el.offsetTop };
  window.addEventListener('pointermove', onPanelDragMove);
  window.addEventListener('pointerup', onPanelDragEnd);
  window.addEventListener('pointercancel', onPanelDragEnd);
  e.preventDefault(); // 拖动时不要选中标题文字
}
function onPanelDragMove(e: PointerEvent): void {
  if (!panelDrag) return;
  const cw = containerSize.value.w || window.innerWidth;
  const ch = containerSize.value.h || window.innerHeight;
  const el = panelEl.value;
  const w = el?.offsetWidth ?? 322;
  const h = el?.offsetHeight ?? 240;
  const m = EDGE_MARGIN;
  panelFreePos.value = {
    left: clamp(panelDrag.left + e.clientX - panelDrag.sx, m, Math.max(m, cw - w - m)),
    top: clamp(panelDrag.top + e.clientY - panelDrag.sy, m, Math.max(m, ch - h - m)),
  };
}
function onPanelDragEnd(): void {
  panelDrag = null;
  window.removeEventListener('pointermove', onPanelDragMove);
  window.removeEventListener('pointerup', onPanelDragEnd);
  window.removeEventListener('pointercancel', onPanelDragEnd);
}

const roomDetail = createAnchoredPanel(roomDetailEl, roomAnchor);
const roomDetailPos = roomDetail.style;

/** 锚点标记：指示浮层指向的模型节点 */
const anchorDot = computed(() => {
  if (selected.value && viewMode.value === 'scene') return panelAnchor.value;
  if (selectedRoom.value && viewMode.value === 'room') return roomAnchor.value;
  return null;
});

/** 悬停 tooltip 位置（贴光标，靠近边缘时自动翻转） */
const tooltipStyle = computed(() => {
  const h = hovered.value;
  if (!h) return {};
  const { w: cw, h: ch } = containerSize.value;
  // 粗略估算气泡尺寸（中文约 13px/字），用于判断是否需要翻转
  const estW = Math.min(280, (h.name.length + 6) * 13);
  const estH = 30;
  const flipX = h.screenX + 14 + estW > cw;
  const flipY = h.screenY + 14 + estH > ch;
  return {
    left: `${h.screenX + (flipX ? -14 : 14)}px`,
    top: `${h.screenY + (flipY ? -14 : 14)}px`,
    transform: `translate(${flipX ? '-100%' : '0'}, ${flipY ? '-100%' : '0'})`,
  };
});

/** 视角变化（拖拽/缩放/旋转/飞行）后重新投影锚点，让浮层跟随节点 */
function updateAnchors() {
  if (!scene) return;
  // 防抖：仅当投影位置实际移动超过 0.5px 才写入响应式 ref，
  // 避免视角静止时（onViewChange 仍可能偶发触发）每帧无谓地引发 Vue 重渲染。
  if (selected.value) {
    const pos = scene.projectToScreen(selected.value.point);
    if (pos && (!panelAnchor.value ||
      Math.abs(panelAnchor.value.x - pos.x) > 0.5 ||
      Math.abs(panelAnchor.value.y - pos.y) > 0.5)) {
      panelAnchor.value = pos;
    }
  }
  if (selectedRoom.value) {
    const pos = scene.getRoomScreenPos(selectedRoom.value.id);
    if (pos && (!roomAnchor.value ||
      Math.abs(roomAnchor.value.x - pos.x) > 0.5 ||
      Math.abs(roomAnchor.value.y - pos.y) > 0.5)) {
      roomAnchor.value = pos;
    }
  }
  // 量算结果卡片：图形变了或视角变了都重新投影，保证卡片一直跟着测绘范围
  if (measureResult.value) {
    const a = scene.getMeasureAnchor();
    const p = measureAnchor.value;
    if (!a) {
      // 图形整体跑出视野时退回右下角兜底位置，不留一个飘在旧位置的卡片
      if (p) measureAnchor.value = null;
    } else if (!p ||
      Math.abs(p.x - a.x) > 0.5 || Math.abs(p.y - a.y) > 0.5 ||
      Math.abs(p.minX - a.minX) > 0.5 || Math.abs(p.maxX - a.maxX) > 0.5 ||
      Math.abs(p.minY - a.minY) > 0.5 || Math.abs(p.maxY - a.maxY) > 0.5) {
      measureAnchor.value = a;
    }
  } else if (measureAnchor.value) {
    measureAnchor.value = null;
  }
}

function onWindowResize() {
  readContainerSize();
  updateAnchors();
  scene?.onResize();
}

/** 开发态诊断：输出锚点与容器尺寸，便于排查浮层定位问题（生产构建不输出） */
function debugAnchor(label: string) {
  if (!import.meta.env.DEV) return;
  console.debug(
    `[浮层锚定] ${label}`,
    '节点屏幕坐标 =',
    panelAnchor.value ?? roomAnchor.value,
    '容器尺寸 =',
    containerSize.value,
  );
}

/** 容器尺寸变化监听（窗口 resize + 布局变化都覆盖） */
let shellObserver: ResizeObserver | null = null;

function observeContainer() {
  readContainerSize();
  window.addEventListener('resize', onWindowResize);
  if (typeof ResizeObserver !== 'undefined' && shellRef.value) {
    shellObserver = new ResizeObserver(() => {
      readContainerSize();
      updateAnchors();
    });
    shellObserver.observe(shellRef.value);
  }
}

function unobserveContainer() {
  window.removeEventListener('resize', onWindowResize);
  shellObserver?.disconnect();
  shellObserver = null;
}

const filteredObjects = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return [];
  const list = objectList.value.filter(
    (o) => o.name.toLowerCase().includes(q) || displayName(o.name).toLowerCase().includes(q),
  );
  // 精确匹配 / 前缀匹配优先排在前面，避免输入「0」时回车误选「10」「20」等楼栋
  list.sort((a, b) => {
    const rank = (s: string): number => {
      const n = s.toLowerCase();
      if (n === q) return 0;
      if (n.startsWith(q)) return 1;
      return 2;
    };
    // 节点号与显示名都参与排序，直接用楼名搜索时精确命中项才会排第一
    const rankOf = (o: { name: string }) => Math.min(rank(o.name), rank(displayName(o.name)));
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });
  return list.slice(0, 10);
});

/** 首页资产索引：与弹窗查询同源（楼栋资产 + 全部房间资产），只给已录入业务数据的楼栋建索引 */
interface GlobalAssetHit {
  code: string;
  name: string;
  category: string;
  building: string;
  location: string;
  net: number;
  objectName: string;
  source: 'room' | 'building';
  row: RoomAssetRow | AssetDetailRow;
  room: Room | null;
}
const globalAssetIndex = computed<GlobalAssetHit[]>(() => {
  const hits: GlobalAssetHit[] = [];
  const seen = new Set<string>(); // 多栋同类楼共享房间示例数据，按编码去重避免下拉重复
  for (const o of objectList.value) {
    const resolved = resolveBuildingName(o.name, o.lngLat);
    const key = toBusinessBuildingName(resolved);
    const data = buildingData.value[key] ?? buildingData.value[resolved];
    if (!data) continue;
    const props: BuildingProps = { ...data, name: displayName(o.name) };
    for (const row of buildAssetDetailRows(props)) {
      if (!row.original || seen.has(row.code)) continue; // 未录入面积的楼栋不产生 0 元资产
      seen.add(row.code);
      hits.push({
        code: row.code, name: row.name, category: row.category, building: props.name,
        location: row.location, net: row.net, objectName: o.name, source: 'building', row, room: null,
      });
    }
    for (const r of roomsOf(props.name)) {
      for (const a of buildRoomAssets(r)) {
        if (seen.has(a.code)) continue;
        seen.add(a.code);
        hits.push({
          code: a.code, name: a.name, category: a.category, building: props.name,
          location: `${r.roomNo} 室`, net: parseAssetAmount(a.net), objectName: o.name, source: 'room', row: a, room: r,
        });
      }
    }
  }
  return hits;
});
/** 首页下拉的资产分组：按楼栋去重，每个楼栋最多 1 条代表，避免搜「课桌椅」这类
 *  跨楼栋通用资产时，6 条全被同一栋楼的房间占满、看不到其他楼栋也有。
 *  搜具体资产编号时编号唯一，去重不影响命中。 */
const globalAssetHits = computed<GlobalAssetHit[]>(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return [];
  const matched = globalAssetIndex.value.filter((h) =>
    [h.code, h.name, h.category, h.building, h.location].some((v) => String(v ?? '').toLowerCase().includes(q)),
  );
  // 每个楼栋只保留第一条代表（globalAssetIndex 已按 GLB 节点顺序遍历，代表即最小节点号）
  const seenBuildings = new Set<string>();
  const unique = matched.filter((h) => {
    if (seenBuildings.has(h.building)) return false;
    seenBuildings.add(h.building);
    return true;
  });
  // 最多 6 条，避免把楼栋结果挤出可视区
  return unique.slice(0, filteredObjects.value.length ? 4 : 6);
});
/** 命中资产涉及的不同楼栋数（去重前统计），用于下拉提示「共 N 栋楼有此资产」 */
const assetBuildingCount = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return 0;
  return new Set(
    globalAssetIndex.value
      .filter((h) => [h.code, h.name, h.category, h.building, h.location].some((v) => String(v ?? '').toLowerCase().includes(q)))
      .map((h) => h.building),
  ).size;
});
/** 有资产结果时楼栋只显示 3 条，保证「资产」分组不用滚动就能看到 */
const visibleObjectHits = computed(() =>
  globalAssetHits.value.length ? filteredObjects.value.slice(0, 3) : filteredObjects.value,
);

/** 聚焦输入但零匹配：即时给反馈，避免下拉列表「凭空消失」让人以为搜索没反应 */
const showNoResult = computed(() =>
  !searchError.value &&
  !searchAlertDismissed.value &&
  searchFocused.value &&
  searchQuery.value.trim().length > 0 &&
  filteredObjects.value.length === 0 &&
  globalAssetHits.value.length === 0,
);

/** 无结果时给 3 个真实存在、可直接点选的楼名（取自当前 GLB 楼栋列表，不使用示例数据） */
const searchSuggestions = computed(() => {
  const all = objectList.value.map((o) => ({ name: o.name, label: displayName(o.name) }));
  const picks: Array<{ name: string; label: string }> = [];
  const push = (x: { name: string; label: string }) => {
    if (picks.length < 3 && !picks.some((p) => p.label === x.label)) picks.push(x);
  };
  for (const key of ['教学楼', '图书馆', '搏击馆', '食堂', '宿舍楼']) {
    const hit = all.find((x) => x.label.includes(key));
    if (hit) push(hit);
  }
  for (const x of all) {
    if (picks.length >= 3) break;
    if (!/^\d+(?:\.\d+)?$/.test(x.label)) push(x);
  }
  return picks;
});

/**
 * 模型节点名 → 业务楼栋名（buildings.geojson 里的 6 个中文名）。
 * 点模型时 selectedKey 是数字节点名（如 "0"/"18"），而六项业务属性挂在中文名下，
 * 直接 buildingData[selectedKey] 必然落空、弹窗六个字段全是「—」。
 * 这里按「别名表 → 类别归并」把节点名映射到业务楼栋名，让点击任意一栋都能对上数据。
 * geojson 未录入的楼（模拟法庭/办公楼等）返回原 key，保持显示「—」而不误挂别栋数据。
 */
function toBusinessBuildingName(nodeName?: string): string {
  if (!nodeName) return '';
  const displayed = displayName(nodeName); // '教学楼 (18)' / '图书馆' / '18'
  // 只认「带业务字段」的记录：registerBuildings 会把数字节点登记成 {name:'0'} 空记录，
  // 若仅按 key 存在判断会命中空记录而错失真正的中文楼栋数据。
  const hasBiz = (name: string): boolean => {
    const p = buildingData.value[name];
    return !!p && (p.campus != null || p.managementDept != null || p.totalFloors != null ||
      p.buildingArea != null || p.usableArea != null || p.roomCount != null);
  };
  // ① 直接命中带业务字段的名字（点的是中文名时）
  if (hasBiz(nodeName)) return nodeName;
  if (hasBiz(displayed)) return displayed;
  // ② 去掉「 (节点号)」后缀后命中，如 '教学楼 (18)' → '教学楼'
  const noSuffix = displayed.replace(/\s*\(\d+\)\s*$/, '').trim();
  if (hasBiz(noSuffix)) return noSuffix;
  // ③ 类别归并到 geojson 的楼栋名（别名不含编号，按关键字兜底）
  const RULES: Array<[RegExp, string]> = [
    [/教学楼/, '教学楼'],
    [/图书/, '图书馆'],
    [/食堂/, '食堂'],
    [/宿舍|学生公寓/, '学生公寓'],
    [/体育馆|游泳|射击|搏击|警体|训练馆/, '警体综合训练馆'],
    [/实验|实训/, '实验楼'],
  ];
  for (const [re, target] of RULES) {
    if (re.test(displayed) && hasBiz(target)) return target;
  }
  return nodeName;
}

const selectedProps = computed<BuildingProps>(() => {
  if (!selected.value) return { name: '' };
  // 业务字段按归并楼栋名取（教学楼(18) → '教学楼'），命中 geojson 六项真实数据
  const bizName = toBusinessBuildingName(selectedKey.value);
  const base = buildingData.value[bizName] ?? buildingData.value[selectedKey.value];
  const height = base?.height ?? estimateHeight(selected.value.target);
  // 总层数 / 房间数以房间台账为准，与「房间管理」列表条数、统计概览口径一致；
  // 档案值仅在台账缺失时兜底（部分楼栋档案是规划数，如警体馆 24 / 台账 18，此前会显示成 24 间）。
  const rooms = roomsOf(bizName);
  const totalFloors = rooms.length ? Math.max(...rooms.map((r) => r.floor)) : base?.totalFloors;
  const roomCount = rooms.length ? rooms.length : base?.roomCount;
  return { ...(base ?? {}), name: displayName(selected.value.name), height, totalFloors, roomCount };
});

const categoryLabel = (c?: string) =>
  ({ building: '建筑', road: '道路', water: '水系', other: '其他' } as Record<string, string>)[c ?? 'other'] ?? '其他';

// ---------------------------------------------------------------------------
// 首页「校园建筑概览」：业务口径（楼栋 / 楼层 / 房间 / 面积），
// 全部由 buildingData、roomData、objectList 实时聚合，不写死任何数值。
// 注意：模型楼栋数（GLB 真实节点）与已录入业务楼栋数是两个不同口径，界面分别标注，
// 不把 6 栋的面积说成全校 26 栋的面积。
// ---------------------------------------------------------------------------
function classifyBuilding(raw: string): string {
  const n = displayName(raw);
  if (n.includes('教学楼')) return '教学楼';
  if (n.includes('宿舍')) return '宿舍楼';
  if (n.includes('模拟街区')) return '模拟街区';
  if (n.includes('食堂')) return '食堂';
  if (/体育馆|游泳馆|射击馆|搏击馆|琴剑楼/.test(n)) return '场馆';
  return '其他';
}

const buildingOverview = computed(() => {
  // buildingStore.registerBuildings() 会把 GLB 的 26 个数字节点作为「空属性记录」
  // 登记进 buildingData（供 DXF 归属候选使用），它们不是业务楼栋，必须排除：
  // 只统计带有层数 / 面积 / 房间数等真实业务字段的记录。
  const props = Object.values(buildingData.value).filter(
    (p) => (p.category ?? 'building') === 'building' &&
      (p.totalFloors != null || p.buildingArea != null || p.roomCount != null || p.usableArea != null),
  );
  const rooms = Object.values(roomData.value).flat();

  const floorMap = new Map<number, number>();
  const roomByBuilding = new Map<string, number>();
  const statusMap = new Map<string, number>();
  for (const r of rooms) {
    floorMap.set(r.floor, (floorMap.get(r.floor) ?? 0) + 1);
    roomByBuilding.set(r.building, (roomByBuilding.get(r.building) ?? 0) + 1);
    statusMap.set(r.status, (statusMap.get(r.status) ?? 0) + 1);
  }
  const floors = [...floorMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([floor, count]) => ({ floor, count }));

  const status = ROOM_STATUS_ORDER.filter((k) => (statusMap.get(k) ?? 0) > 0).map((k) => ({
    key: k,
    label: ROOM_STATUS_CONFIG[k].label,
    color: ROOM_STATUS_CONFIG[k].deep,
    count: statusMap.get(k) ?? 0,
  }));

  const details = props.map((p) => ({
    name: p.name,
    floors: p.totalFloors ?? null,
    area: p.buildingArea ?? null,
    rooms: roomByBuilding.get(p.name) ?? p.roomCount ?? 0,
    dept: (p.department as string) ?? '',
  }));

  const typeMap = new Map<string, number>();
  for (const o of objectList.value) {
    const t = classifyBuilding(o.name);
    typeMap.set(t, (typeMap.get(t) ?? 0) + 1);
  }
  const typesText = [...typeMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([t, n]) => `${t} ${n}`)
    .join(' · ');

  return {
    modelBuildings: objectList.value.length,
    recordedBuildings: props.length,
    totalFloors: props.reduce((s, p) => s + (Number(p.totalFloors) || 0), 0),
    buildingArea: props.reduce((s, p) => s + (Number(p.buildingArea) || 0), 0),
    usableArea: props.reduce((s, p) => s + (Number(p.usableArea) || 0), 0),
    roomTotal: rooms.length,
    roomArea: rooms.reduce((s, r) => s + (Number(r.area) || 0), 0),
    floors,
    maxFloorCount: Math.max(1, ...floors.map((f) => f.count)),
    status,
    details,
    typesText,
  };
});

/**
 * 按建筑名查找房间列表（容错版）。
 * 兼容：精确匹配 → 去空格匹配 → 大小写不敏感匹配 → 包含关系模糊匹配
 * （例如模型节点名 "一号教学楼" / "教学大楼" / "TeachingBuilding" 也能命中数据主键 "教学楼"）。
 */
function roomsOf(name?: string): Room[] {
  if (!name) return [];
  const key = String(name).trim();
  if (roomData.value[key]) return roomData.value[key];
  // 模型节点显示名（如「功能实训」「食堂 (3)」「教学楼 (0)」）先归并到 6 栋业务名，
  // 否则 roomsOf('功能实训') 与房间台账的「实验楼」无包含关系，会取不到任何房间。
  // 归并只在该 key 不是业务名（精确命中失败）时兜底，不影响正常业务名查询。
  const biz = toBusinessBuildingName(key);
  if (biz && biz !== key && roomData.value[biz]) return roomData.value[biz];
  const lower = key.toLowerCase();
  for (const k of Object.keys(roomData.value)) {
    const kl = k.toLowerCase();
    if (kl === lower) return roomData.value[k];
    if (kl.includes(lower) || lower.includes(kl)) return roomData.value[k];
  }
  return [];
}

const roomStatusLabel = (room?: Room): string =>
  room ? (ROOM_STATUS_CONFIG[room.status]?.label ?? '') : '';

const roomStatusColor = (room?: Room): string =>
  room ? (ROOM_STATUS_CONFIG[room.status]?.deep ?? '#888') : '#888';

function estimateHeight(obj: THREE.Object3D): string {
  const box = new THREE.Box3().setFromObject(obj);
  // 地图 customCoords 空间为 Z-up，建筑高度取 Z 轴方向跨度
  const h = box.max.z - box.min.z;
  if (h > 0) return `${h.toFixed(1)} m`;
  return '';
}

function closePanel() {
  selected.value = null;
  panelAnchor.value = null;
  detailOpen.value = false;
  cancelDetailEdit();
  roomMgmtOpen.value = false; // 关闭属性面板时一并关闭房间管理面板
  scene?.clearHighlight();
}

function flyToSelected() {
  if (selected.value) scene?.flyToObjectCenter(selected.value.target);
}

// ---------------------------------------------------------------------------
// 房间管理弹窗：按楼层展示房间号与状态（使用中 / 无权限 / 空置）
// ---------------------------------------------------------------------------
/** 当前选中楼栋的全部房间 */
const roomMgmtAllRooms = computed<Room[]>(() => {
  return roomsOf(selectedProps.value.name);
});

/** 该楼栋涉及的所有楼层（升序） */
const roomMgmtFloors = computed<number[]>(() => {
  const set = new Set(roomMgmtAllRooms.value.map((r) => r.floor));
  return [...set].sort((a, b) => a - b);
});

/** 三种状态的数量汇总 */
const roomMgmtCounts = computed<Record<string, number>>(() => {
  const counts: Record<string, number> = { occupied: 0, noaccess: 0, vacant: 0, unassigned: 0 };
  for (const r of roomMgmtAllRooms.value) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return counts;
});

/** 房间资产统计：复用房间详情的示例资产数据，按房间汇总数量/原值/净值 */
interface RoomAssetStat { records: number; quantity: number; original: number; net: number }
function parseAssetAmount(v: unknown): number {
  const n = Number(String(v ?? '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}
function formatAssetMoney(n: number): string {
  return Math.round(n || 0).toLocaleString('zh-CN');
}
const roomMgmtAssetStats = computed<Record<string, RoomAssetStat>>(() => {
  const stats: Record<string, RoomAssetStat> = {};
  for (const r of roomMgmtAllRooms.value) {
    const assets = buildRoomAssets(r);
    stats[r.id] = {
      records: assets.length,
      quantity: assets.reduce((n, a) => n + (Number(a.count) || 0), 0),
      original: assets.reduce((n, a) => n + parseAssetAmount(a.original), 0),
      net: assets.reduce((n, a) => n + parseAssetAmount(a.net), 0),
    };
  }
  return stats;
});
function roomAssetStat(id: string): RoomAssetStat {
  // 兜底必须与 RoomAssetStat 同形（records / quantity），否则汇总时读成 undefined → NaN
  return roomMgmtAssetStats.value[id] ?? { records: 0, quantity: 0, original: 0, net: 0 };
}
function sumRoomAssets(rooms: Room[]): RoomAssetStat {
  return rooms.reduce<RoomAssetStat>((acc, r) => {
    const s = roomAssetStat(r.id);
    acc.records += s.records;
    acc.quantity += s.quantity;
    acc.original += s.original;
    acc.net += s.net;
    return acc;
  }, { records: 0, quantity: 0, original: 0, net: 0 });
}
/** 当前楼栋全部房间资产的合计 */
const roomMgmtAssetTotal = computed<RoomAssetStat>(() => sumRoomAssets(roomMgmtAllRooms.value));

/** 按楼层分组（升序），每层包含按房间号排序的房间及该层资产合计 */
const roomMgmtByFloor = computed<({ floor: number; rooms: Room[] } & RoomAssetStat)[]>(() => {
  return roomMgmtFloors.value.map((f) => {
    const rooms = roomMgmtAllRooms.value
      .filter((r) => r.floor === f)
      .sort((a, b) => a.roomNo.localeCompare(b.roomNo, undefined, { numeric: true }));
    return { floor: f, rooms, ...sumRoomAssets(rooms) };
  });
});

// ---------------------------------------------------------------------------
// 房间详情弹窗：基础信息 / 资产信息 / 附件信息 / 使用记录 / 使用状态 / 变更记录
// ---------------------------------------------------------------------------
const ROOM_DETAIL_TABS = ['基础信息', '资产信息', '附件信息', '使用记录', '使用状态', '变更记录'] as const;
type RoomDetailTab = typeof ROOM_DETAIL_TABS[number];
const roomTabOpen = ref(false);
const roomTabActive = ref<RoomDetailTab>('基础信息');
const roomTabMaximized = ref(false);
const roomTabPos = reactive({ x: 0, y: 0 });
let roomTabDrag: { startX: number; startY: number; originX: number; originY: number } | null = null;

function roomTabDragReset(): void {
  roomTabPos.x = 0;
  roomTabPos.y = 0;
}
function toggleRoomTabMax(): void {
  roomTabMaximized.value = !roomTabMaximized.value;
  if (roomTabMaximized.value) roomTabDragReset();
}
function onRoomTabDragStart(e: MouseEvent): void {
  if (roomTabMaximized.value || (e.target as HTMLElement)?.closest('button')) return;
  roomTabDrag = { startX: e.clientX, startY: e.clientY, originX: roomTabPos.x, originY: roomTabPos.y };
  window.addEventListener('mousemove', onRoomTabDragMove);
  window.addEventListener('mouseup', onRoomTabDragEnd);
}
function onRoomTabDragMove(e: MouseEvent): void {
  if (!roomTabDrag) return;
  roomTabPos.x = roomTabDrag.originX + (e.clientX - roomTabDrag.startX);
  roomTabPos.y = roomTabDrag.originY + (e.clientY - roomTabDrag.startY);
}
function onRoomTabDragEnd(): void {
  roomTabDrag = null;
  window.removeEventListener('mousemove', onRoomTabDragMove);
  window.removeEventListener('mouseup', onRoomTabDragEnd);
}
function openRoomTabDetail(room: Room): void {
  selectedRoom.value = room;
  focusedRoomId.value = room.id; // 点哪间就高亮哪间（统计跳转预置的高亮也在点击其他房间时随之切换）
  cancelRoomTabEdit(); // 每次打开均回到浏览态
  roomTabActive.value = '基础信息';
  roomTabMaximized.value = false;
  roomTabDragReset();
  roomTabOpen.value = true;
}
function closeRoomTabDetail(): void {
  cancelRoomTabEdit();
  roomTabOpen.value = false;
}

// 房间基础信息字段定义：与楼宇详情同款编辑类型（fixed 固定 / readonly 只读 / select 下拉 / text|number|textarea 可编辑）
type RoomDetailFieldKind = 'fixed' | 'readonly' | 'select' | 'text' | 'number' | 'textarea';
interface RoomDetailFieldDef {
  key: string;
  label: string;
  kind: RoomDetailFieldKind;
  required?: boolean;
  options?: string[];
  unit?: string;
  min?: number;
  /** 预留字段：当前房间基础信息所有字段均展示 */
  hideInEdit?: boolean;
}
interface RoomDetailSectionDef { title: string; fields: RoomDetailFieldDef[] }
/** 管理部门 / 使用部门下拉选项：内置常见部门 + 数据中已有部门 */
const ROOM_DEPARTMENT_OPTIONS = [
  '教务处', '实验实训中心', '图书馆', '警体部', '后勤保障', '后勤保障处', '学生工作处', '基建处', '资产管理处',
];
/** 使用状态下拉显示中文标签，写回房间数据时转成状态键 */
const ROOM_STATUS_LABEL_TO_KEY: Record<string, RoomStatus> = {
  '使用中': 'occupied', '无权限': 'noaccess', '空置': 'vacant', '未分配': 'unassigned',
};
const ROOM_DETAIL_SECTIONS: RoomDetailSectionDef[] = [
  {
    title: '房间信息',
    fields: [
      { key: 'roomNo', label: '房间编号', kind: 'fixed' },
      { key: 'roomName', label: '房间名称', kind: 'text', required: true },
      { key: 'building', label: '所属楼栋', kind: 'fixed' },
      { key: 'floor', label: '所在楼层', kind: 'number', required: true, unit: 'F', min: 1 },
      { key: 'status', label: '使用状态', kind: 'select', options: ROOM_STATUS_ORDER.map((s) => ROOM_STATUS_CONFIG[s].label), required: true },
    ],
  },
  {
    title: '面积与用途',
    fields: [
      { key: 'area', label: '使用面积', kind: 'number', required: true, unit: '㎡', min: 0 },
      { key: 'buildingArea', label: '建筑面积', kind: 'number', unit: '㎡', min: 0 },
      { key: 'purpose', label: '房间用途', kind: 'text' },
    ],
  },
  {
    title: '使用与管理',
    fields: [
      { key: 'department', label: '使用部门', kind: 'select', options: ROOM_DEPARTMENT_OPTIONS },
      { key: 'managementDept', label: '管理部门', kind: 'select', options: ROOM_DEPARTMENT_OPTIONS },
      { key: 'user', label: '使用人', kind: 'text' },
      { key: 'remark', label: '备注', kind: 'textarea' },
    ],
  },
];
const roomText = (v: unknown, fallback = '—'): string => {
  const s = String(v ?? '').trim();
  return s || fallback;
};
const roomArea = (v: unknown): string => typeof v === 'number' && Number.isFinite(v) ? `${v} ㎡` : '—';

const roomDetailStatus = computed(() => {
  const r = selectedRoom.value;
  return r ? ROOM_STATUS_CONFIG[r.status] ?? { label: r.status, color: '#e2e8f0', deep: '#64748b' }
    : { label: '—', color: '#e2e8f0', deep: '#64748b' };
});

const roomDetailSections = computed<RoomDetailSectionDef[]>(() => ROOM_DETAIL_SECTIONS);

const roomTabEditing = ref(false);
const roomTabDraft = reactive<Record<string, string>>({});
const roomTabError = ref('');
const roomTabErrorField = ref('');

/** 下拉字段选项：当前值不在预设列表里时补到最前，保证回显不空白 */
function roomDetailSelectOptions(f: RoomDetailFieldDef): string[] {
  const opts = f.options ?? [];
  const cur = String(roomTabDraft[f.key] ?? '');
  return cur && !opts.includes(cur) ? [cur, ...opts] : opts;
}

/** 字段展示值（浏览态 / 编辑锁定态共用） */
function roomDetailFieldDisplay(f: RoomDetailFieldDef): string {
  const r = selectedRoom.value;
  if (!r) return '—';
  if (f.key === 'status') return roomDetailStatus.value.label;
  if (f.key === 'area' || f.key === 'buildingArea') return roomArea((r as Record<string, unknown>)[f.key]);
  const v = (r as Record<string, unknown>)[f.key];
  if (v == null || v === '') return '—';
  const s = typeof v === 'number' ? v.toLocaleString() : String(v);
  return f.unit ? `${s} ${f.unit}` : s;
}

/** 字段进入编辑态时的初值（不带单位 / 不带后缀） */
function roomDetailFieldDraft(f: RoomDetailFieldDef): string {
  const r = selectedRoom.value;
  if (!r) return '';
  if (f.key === 'status') return roomDetailStatus.value.label; // 下拉直接回显中文状态
  const v = (r as Record<string, unknown>)[f.key];
  return v == null ? '' : String(v);
}

function startRoomTabEdit(): void {
  for (const sec of ROOM_DETAIL_SECTIONS) {
    for (const f of sec.fields) roomTabDraft[f.key] = roomDetailFieldDraft(f);
  }
  roomTabError.value = '';
  roomTabErrorField.value = '';
  roomTabEditing.value = true;
}

function cancelRoomTabEdit(): void {
  roomTabEditing.value = false;
  roomTabError.value = '';
  roomTabErrorField.value = '';
}

function saveRoomTabEdit(): void {
  const fields = ROOM_DETAIL_SECTIONS.flatMap((s) => s.fields);
  for (const f of fields) {
    if (f.required && !String(roomTabDraft[f.key] ?? '').trim()) {
      roomTabError.value = `「${f.label}」为必填项，请填写后再保存`;
      roomTabErrorField.value = f.key;
      return;
    }
  }
  for (const f of fields) {
    if (f.kind !== 'number') continue;
    const raw = String(roomTabDraft[f.key] ?? '').trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || (f.min != null && n < f.min)) {
      roomTabError.value = `「${f.label}」请输入有效数字${f.min != null ? `（不小于 ${f.min}）` : ''}`;
      roomTabErrorField.value = f.key;
      return;
    }
  }
  const r = selectedRoom.value;
  if (!r) {
    roomTabError.value = '当前房间暂无可编辑的属性记录';
    return;
  }
  const patch: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.kind === 'fixed' || f.kind === 'readonly') continue; // 固定 / 只读字段不写回
    const raw = String(roomTabDraft[f.key] ?? '').trim();
    if (f.key === 'status') {
      const mapped = ROOM_STATUS_LABEL_TO_KEY[raw];
      if (!mapped) {
        roomTabError.value = '「使用状态」请选择有效状态';
        roomTabErrorField.value = f.key;
        return;
      }
      patch.status = mapped; // 下拉中文 → RoomStatus 键
    } else {
      patch[f.key] = f.kind === 'number' ? (raw === '' ? undefined : Number(raw)) : raw;
    }
  }
  // 手工编辑面积即改变来源：避免测面核验 / 审计时误以为仍来自 DXF 或图形计算
  if (patch.area !== undefined) patch.areaSource = 'manual';
  if (patch.buildingArea !== undefined) patch.buildingAreaSource = 'manual';
  const nextMap: RoomDataMap = { ...roomData.value };
  let updated: Room | null = null;
  for (const key of Object.keys(nextMap)) {
    const idx = nextMap[key].findIndex((item) => item.id === r.id);
    if (idx < 0) continue;
    updated = { ...nextMap[key][idx], ...patch } as Room;
    const list = [...nextMap[key]];
    list[idx] = updated;
    nextMap[key] = list;
    break;
  }
  if (!updated) {
    roomTabError.value = '当前房间暂无可编辑的属性记录';
    return;
  }
  roomData.value = nextMap;
  selectedRoom.value = updated;
  scene?.updateRoomStatus(updated.id, updated.status); // 同步 3D 房间格子的状态色
  const edits = loadStoredRoomEdits();
  edits[r.id] = { ...(edits[r.id] ?? {}), ...patch };
  localStorage.setItem(ROOM_DETAIL_EDITS_KEY, JSON.stringify(edits));
  ElMessage.success('房间基础信息已保存');
  cancelRoomTabEdit();
}

function onRoomTabTabClick(t: RoomDetailTab): void {
  if (roomTabEditing.value && t !== '基础信息') cancelRoomTabEdit(); // 离开本页时放弃未保存的修改
  roomTabActive.value = t;
}

/** 房间资产：示例数据，字段比表格更完整（供查看/修改弹窗展示）；可变列表支持编辑/删除，切换房间重建、刷新还原 */
type RoomAssetRow = RoomRow & {
  code: string; name: string; model: string; count: number; price: string; total: string;
  date: string; dept: string; method: string;
  category: string; brand: string; unit: string; original: string; net: string; status: string;
  supplier: string; warranty: string; location: string; keeper: string; remark: string;
};
const ROOM_ASSET_METHODS = ['公开招标', '竞争性谈判', '询价采购', '单一来源', '协议供货', '自行采购'];
/** 金额字段：显示态统一加人民币符号；编辑输入框与 Excel 导出仍用纯数值 */
const MONEY_FIELD_KEYS = new Set(['price', 'total', 'original', 'net', 'cost', 'totalValue']);
function moneyText(value: unknown): string {
  const s = String(value ?? '').trim();
  return s ? `¥${s}` : '';
}
const roomDetailAssets = ref<RoomAssetRow[]>([]);
/**
 * 房间资产按房间真实用途派生：实验用房配实验设备、阅览室配书架、宿舍配床柜……
 * 使用部门/使用人/位置全部取当前房间，保证「房间 → 资产 → 使用人」可串联。
 */
function buildRoomAssets(r: Room | null): RoomAssetRow[] {
  if (!r) return [];
  const dept = roomText(r.department);
  const keeper = roomText(r.user, dept);
  const location = `${r.building} ${r.roomNo}`;
  const purpose = String(r.purpose ?? '');
  const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const mk = (
    suffix: string, name: string, model: string, count: number, price: number,
    category: string, brand: string, unit: string, method: string,
    supplier: string, warranty: string, remark: string, date: string,
  ): RoomAssetRow => ({
    code: `${r.id}-ZC${suffix}`, name, model, count, price: money(price),
    total: money(price * count), date, dept, method,
    category, brand, unit, original: money(price * count), net: money(price * count * 0.7),
    status: '在用', supplier, warranty, location, keeper,
    remark: `${roomText(r.roomName, name)}（${purpose || '办公用房'}）：${remark}`,
  });

  let defs: RoomAssetRow[];
  if (purpose === '实验实训用房') {
    defs = [
      mk('01', '实验实训台', '标准实验台', 4, 6800, '专用设备', '国产', '张', '公开招标', '教学仪器供应中心', '3 年', '按实训课程配置', '2023-09-12'),
      mk('02', '台式计算机', '商用办公型', 2, 5800, '通用设备', '联想', '台', '协议供货', '信息技术有限公司', '3 年', '用于实验数据采集', '2023-09-12'),
      mk('03', '通风柜', '1.5 米标准型', 1, 9200, '专用设备', '国产', '台', '竞争性谈判', '实验室设备有限公司', '5 年', '实验安全防护', '2024-05-20'),
    ];
  } else if (purpose === '图书阅览用房') {
    defs = [
      mk('01', '阅览桌椅', '四人位', 6, 1200, '家具用具', '国产', '套', '询价采购', '省直机关物资供应中心', '5 年', '阅览区使用', '2023-09-12'),
      mk('02', '书架', '六层钢制', 4, 2400, '家具用具', '国产', '组', '询价采购', '省直机关物资供应中心', '8 年', '馆藏图书存放', '2023-09-12'),
      mk('03', '电子阅览终端', '一体机', 2, 5800, '通用设备', '联想', '台', '公开招标', '信息技术有限公司', '3 年', '电子资源检索', '2024-05-20'),
    ];
  } else if (purpose === '体育训练用房') {
    defs = [
      mk('01', '训练器材', '综合训练架', 2, 8600, '专用设备', '国产', '套', '公开招标', '体育器材供应中心', '5 年', '体能训练使用', '2023-09-12'),
      mk('02', '器械柜', '钢制五门', 3, 1800, '家具用具', '国产', '组', '询价采购', '省直机关物资供应中心', '8 年', '器材存放', '2023-09-12'),
      mk('03', '分体空调', '2 匹', 2, 3200, '通用设备', '格力', '台', '询价采购', '机电设备经销部', '6 年', '训练场馆通风降温', '2024-05-20'),
    ];
  } else if (purpose === '餐饮服务用房') {
    defs = [
      mk('01', '厨房设备', '灶具成套', 1, 28000, '专用设备', '国产', '套', '公开招标', '厨具设备工程有限公司', '5 年', '供餐加工使用', '2023-09-12'),
      mk('02', '冷藏柜', '四门不锈钢', 2, 4600, '通用设备', '海尔', '台', '协议供货', '机电设备经销部', '5 年', '食材冷藏', '2023-09-12'),
      mk('03', '餐桌椅', '四人位', 6, 900, '家具用具', '国产', '套', '询价采购', '省直机关物资供应中心', '5 年', '就餐区使用', '2024-05-20'),
    ];
  } else if (purpose === '生活服务用房') {
    defs = [
      mk('01', '储物柜', '钢制四门', 6, 800, '家具用具', '国产', '组', '询价采购', '省直机关物资供应中心', '8 年', '个人物品存放', '2023-09-12'),
      mk('02', '分体空调', '1.5 匹', 1, 3200, '通用设备', '格力', '台', '询价采购', '机电设备经销部', '6 年', '房间降温', '2023-09-12'),
      mk('03', '热水设备', '集中供热水', 1, 5600, '通用设备', '国产', '套', '竞争性谈判', '机电设备经销部', '5 年', '生活热水供应', '2024-05-20'),
    ];
  } else {
    defs = [
      mk('01', purpose === '教学用房' ? '课桌椅' : '办公桌椅', purpose === '教学用房' ? '单人单座' : '常规型',
        purpose === '教学用房' ? 30 : 2, 1200, '家具用具', '国产', '套', '协议供货',
        '省直机关物资供应中心', '5 年', purpose === '教学用房' ? '按教室座位配置' : '满足日常办公需要', '2023-09-12'),
      mk('02', '台式计算机', '商用办公型', 1, 5800, '通用设备', '联想', '台', '公开招标', '信息技术有限公司', '3 年', '配置按年度采购标准执行', '2023-09-12'),
      mk('03', '分体空调', '1.5 匹', 1, 3200, '通用设备', '格力', '台', '询价采购', '机电设备经销部', '6 年', '改善房间使用环境', '2024-05-20'),
    ];
  }
  return defs;
}
watch(selectedRoom, (r) => { roomDetailAssets.value = buildRoomAssets(r); }, { immediate: true });

/** 统计概览顶部「资产汇总」卡片：按房间列表汇总，口径与房间管理 roomMgmtAssetStats 完全一致
 *  （同样走 buildRoomAssets + parseAssetAmount）。传函数给统计弹窗，避免在弹窗里复制资产派生规则。 */
interface AssetSummary { records: number; quantity: number; original: number; net: number }
function summarizeAssetsForStats(rooms: Array<{
  id?: string; roomNo?: string; roomName?: string; building?: string; purpose?: string;
  department?: string; user?: string; status?: unknown; area?: number;
}>): AssetSummary {
  const out: AssetSummary = { records: 0, quantity: 0, original: 0, net: 0 };
  for (const r of rooms) {
    const assets = buildRoomAssets(r as Room);
    out.records += assets.length;
    out.quantity += assets.reduce((n, a) => n + (Number(a.count) || 0), 0);
    out.original += assets.reduce((n, a) => n + parseAssetAmount(a.original), 0);
    out.net += assets.reduce((n, a) => n + parseAssetAmount(a.net), 0);
  }
  return out;
}

/* ---- 房间资产详情弹窗：查看/修改共用，字段比表格更完整 ---- */
type RoomAssetFieldKind = 'fixed' | 'text' | 'number' | 'date' | 'select' | 'textarea';
interface RoomAssetFieldDef {
  key: string; label: string; kind: RoomAssetFieldKind; required?: boolean;
  options?: string[]; min?: number; step?: number; format?: 'money'; unit?: string;
}
interface RoomAssetSectionDef { title: string; fields: RoomAssetFieldDef[] }
const ROOM_ASSET_SECTIONS: RoomAssetSectionDef[] = [
  {
    title: '基本信息',
    fields: [
      { key: 'code', label: '资产编号', kind: 'fixed' },
      { key: 'name', label: '资产名称', kind: 'text', required: true },
      { key: 'category', label: '资产类别', kind: 'select', options: ['房屋建筑物', '通用设备', '专用设备', '家具用具', '其他'] },
      { key: 'model', label: '规格型号', kind: 'text' },
      { key: 'brand', label: '品牌', kind: 'text' },
      { key: 'unit', label: '计量单位', kind: 'text' },
    ],
  },
  {
    title: '采购信息',
    fields: [
      { key: 'method', label: '采购方式', kind: 'select', options: ROOM_ASSET_METHODS },
      { key: 'supplier', label: '供应商', kind: 'text' },
      { key: 'date', label: '购置日期', kind: 'date' },
      { key: 'warranty', label: '保修期限', kind: 'text' },
    ],
  },
  {
    title: '财务信息',
    fields: [
      { key: 'count', label: '数量', kind: 'number', min: 0, step: 1 },
      { key: 'price', label: '单价（元）', kind: 'number', min: 0, step: 0.01, format: 'money' },
      { key: 'total', label: '总价（元）', kind: 'number', min: 0, step: 0.01, format: 'money' },
      { key: 'original', label: '原值（元）', kind: 'number', min: 0, step: 0.01, format: 'money' },
      { key: 'net', label: '净值（元）', kind: 'number', min: 0, step: 0.01, format: 'money' },
    ],
  },
  {
    title: '使用与管理',
    fields: [
      { key: 'status', label: '使用状态', kind: 'select', options: ['在用', '闲置', '维修中', '已报废'] },
      { key: 'dept', label: '使用部门', kind: 'select' },
      { key: 'keeper', label: '保管人', kind: 'text' },
      { key: 'location', label: '存放位置', kind: 'text' },
      { key: 'remark', label: '备注', kind: 'textarea' },
    ],
  },
];
/** 楼宇资产详情：字段与房间资产不同，同样分块展示（表格 9 列 → 弹窗 19 字段） */
const BUILDING_ASSET_SECTIONS: RoomAssetSectionDef[] = [
  {
    title: '基本信息',
    fields: [
      { key: 'code', label: '资产编码', kind: 'fixed' },
      { key: 'name', label: '资产名称', kind: 'text', required: true },
      { key: 'category', label: '资产类别', kind: 'select', options: ['房屋建筑物', '通用设备', '专用设备', '家具用具', '其他'] },
      { key: 'spec', label: '规格型号', kind: 'text' },
      { key: 'brand', label: '品牌', kind: 'text' },
      { key: 'unit', label: '计量单位', kind: 'text' },
    ],
  },
  {
    title: '采购信息',
    fields: [
      { key: 'method', label: '采购方式', kind: 'select', options: ROOM_ASSET_METHODS },
      { key: 'supplier', label: '供应商', kind: 'text' },
      { key: 'date', label: '取得日期', kind: 'date' },
      { key: 'warranty', label: '保修期限', kind: 'text' },
    ],
  },
  {
    title: '财务信息',
    fields: [
      { key: 'count', label: '数量', kind: 'number', min: 0, step: 1 },
      { key: 'original', label: '原值（元）', kind: 'number', min: 0, step: 0.01, format: 'money' },
      { key: 'net', label: '净值（元）', kind: 'number', min: 0, step: 0.01, format: 'money' },
    ],
  },
  {
    title: '使用与管理',
    fields: [
      { key: 'status', label: '使用状态', kind: 'select', options: ['在用', '部分闲置', '闲置', '维修中', '已报废'] },
      { key: 'dept', label: '使用部门', kind: 'select' },
      { key: 'keeper', label: '保管人', kind: 'text' },
      { key: 'location', label: '存放位置', kind: 'text' },
      { key: 'remark', label: '备注', kind: 'textarea' },
    ],
  },
];
/** 资产弹窗来源：room=房间资产 / building=楼宇资产；两者共用弹窗与交互，仅字段不同 */
const assetModalSource = ref<'room' | 'building'>('room');
const assetModalSections = computed<RoomAssetSectionDef[]>(() =>
  assetModalSource.value === 'room' ? ROOM_ASSET_SECTIONS : BUILDING_ASSET_SECTIONS);
const assetModalOpen = ref(false);
const assetModalMode = ref<'view' | 'edit'>('view');
const assetModalRow = ref<RoomAssetRow | AssetDetailRow | null>(null);
/** 弹窗里只有楼宇「主体建筑」才追加原楼栋资产的独有字段 */
const assetModalIsMainBuilding = computed(() =>
  assetModalSource.value === 'building' && !!assetModalRow.value?.name?.includes('主体建筑'));
const assetModalDraft = reactive<Record<string, string>>({});

/** 层级面包屑：楼栋 › 楼层/房间 › 资产，仅表达业务归属，不改变现有 Tab 结构 */
interface BreadcrumbCrumb { label: string; target: 'root' | 'building' | 'floor' | 'assetTab' | 'rooms' | 'room' | 'asset' }
const breadcrumbPath = computed<BreadcrumbCrumb[]>(() => {
  const name = shownBuildingName() || selectedProps.value.name || '楼栋';
  const path: BreadcrumbCrumb[] = [{ label: name, target: 'root' }];
  if (activeBuildingTab.value === '楼宇详情') {
    // 显示当前二级 Tab 名，让用户一眼看出自己在楼栋的哪一页
    const t = detailTab.value;
    path.push(t === '楼层信息'
      ? { label: '楼层信息', target: 'floor' }
      : t === '资产信息'
        ? { label: '资产信息', target: 'assetTab' }
        : { label: t, target: 'building' });
  } else if (activeBuildingTab.value === '室内图纸') {
    path.push({ label: '楼层信息', target: 'floor' });
  } else if (roomTabOpen.value && selectedRoom.value) {
    path.push({ label: `${selectedRoom.value.roomNo}室`, target: 'room' });
  } else {
    path.push({ label: '房间管理', target: 'rooms' });
  }
  if (assetModalOpen.value && assetModalRow.value) {
    path.push({ label: '资产详情', target: 'asset' });
  }
  return path;
});
/** 点面包屑任一级跳回对应界面；末级「资产详情」不可点 */
function onBreadcrumbClick(index: number): void {
  const crumb = breadcrumbPath.value[index];
  if (!crumb || crumb.target === 'asset') return;
  if (crumb.target === 'root' || crumb.target === 'building') {
    closeRoomAssetDetail();
    closeRoomTabDetail();
    activeBuildingTab.value = '楼宇详情';
    onDetailTabClick('基础信息');
  } else if (crumb.target === 'floor') {
    closeRoomAssetDetail();
    closeRoomTabDetail();
    activeBuildingTab.value = '楼宇详情';
    onDetailTabClick('楼层信息');
  } else if (crumb.target === 'assetTab') {
    closeRoomAssetDetail();
    closeRoomTabDetail();
    activeBuildingTab.value = '楼宇详情';
    onDetailTabClick('资产信息');
  } else if (crumb.target === 'rooms') {
    closeRoomAssetDetail();
    activeBuildingTab.value = '房间管理';
  } else if (crumb.target === 'room' && selectedRoom.value && !roomTabOpen.value) {
    openRoomTabDetail(selectedRoom.value);
  }
}
/** 资产详情标题的层级路径：楼宇资产=楼名›主体建筑，房间资产=楼名›房间号›资产名 */
const assetPath = computed(() => {
  const row = assetModalRow.value as { name?: string } | null;
  if (!row) return '';
  const b = shownBuildingName() || selectedProps.value.name || '';
  const nm = String(row.name ?? '');
  if (assetModalSource.value === 'building') {
    const tail = b && nm.startsWith(b) ? nm.slice(b.length).trim() : nm;
    return `${b} › ${tail || '楼栋资产'}`;
  }
  const rn = selectedRoom.value?.roomNo;
  return rn ? `${b} › ${rn}室 › ${nm}` : `${b} › ${nm}`;
});

const assetModalError = ref('');
const assetModalErrorField = ref('');
// 资产详情弹窗（查看/修改共用）：与楼宇/房间详情同款最大化 + 拖拽
const assetModalMaximized = ref(false);
const assetModalPos = reactive({ x: 0, y: 0 });
let assetModalDrag: { startX: number; startY: number; originX: number; originY: number } | null = null;
function assetModalDragReset(): void {
  assetModalPos.x = 0;
  assetModalPos.y = 0;
}
function toggleAssetModalMax(): void {
  assetModalMaximized.value = !assetModalMaximized.value;
  if (assetModalMaximized.value) assetModalDragReset(); // 最大化时回到居中，避免带着旧偏移
}
function onAssetModalDragStart(e: MouseEvent): void {
  if (assetModalMaximized.value || (e.target as HTMLElement)?.closest('button')) return;
  assetModalDrag = { startX: e.clientX, startY: e.clientY, originX: assetModalPos.x, originY: assetModalPos.y };
  window.addEventListener('mousemove', onAssetModalDragMove);
  window.addEventListener('mouseup', onAssetModalDragEnd);
}
function onAssetModalDragMove(e: MouseEvent): void {
  if (!assetModalDrag) return;
  assetModalPos.x = assetModalDrag.originX + (e.clientX - assetModalDrag.startX);
  assetModalPos.y = assetModalDrag.originY + (e.clientY - assetModalDrag.startY);
}
function onAssetModalDragEnd(): void {
  assetModalDrag = null;
  window.removeEventListener('mousemove', onAssetModalDragMove);
  window.removeEventListener('mouseup', onAssetModalDragEnd);
}
/** 使用部门字典：内置常见部门 + 当前房间/楼宇数据里出现的部门，保证下拉项与字典数据一致 */
function departmentDictOptions(): string[] {
  const set = new Set<string>(ROOM_DEPARTMENT_OPTIONS);
  for (const rooms of Object.values(roomData.value ?? {})) {
    for (const r of rooms ?? []) {
      if (r?.department) set.add(String(r.department).trim());
      if (r?.managementDept) set.add(String(r.managementDept).trim());
    }
  }
  for (const b of Object.values(buildingData.value ?? {})) {
    if (b?.department) set.add(String(b.department).trim());
    if (b?.managementDept) set.add(String(b.managementDept).trim());
  }
  return [...set].filter(Boolean);
}
function assetModalOptions(f: RoomAssetFieldDef): string[] {
  if (f.options) return f.options;
  if (f.key === 'dept') {
    const opts = departmentDictOptions();
    // 已回填的旧值可能不在字典里（如示例数据中的「各使用部门」），补进选项避免下拉框显示为空
    const current = String((assetModalRow.value as RoomRow | null)?.dept ?? '').trim();
    return current && !opts.includes(current) ? [current, ...opts] : opts;
  }
  return [];
}
function assetModalDisplay(f: RoomAssetFieldDef, rowOverride?: RoomRow | AssetDetailRow): string {
  const row = rowOverride ?? assetModalRow.value;
  if (!row) return '—';
  let v = String((row as RoomRow)[f.key] ?? '').trim();
  // 楼宇资产金额是数值，查看态补千分位；房间资产金额本身已是带逗号字符串，原样显示
  if (f.format === 'money' && v && !v.includes(',') && Number.isFinite(Number(v))) {
    v = Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  if (!v) return '—';
  if (f.format === 'money') return moneyText(v);
  return f.unit ? `${v} ${f.unit}` : v;
}
/** 数字输入：只保留数字与一个小数点，字母/符号等字符直接过滤，无法写入输入框 */
function onAssetNumberInput(e: Event, key: string): void {
  const el = e.target as HTMLInputElement;
  const cleaned = el.value.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
  if (el.value !== cleaned) el.value = cleaned;
  assetModalDraft[key] = cleaned;
}
/** 填充编辑草稿：金额去掉千分位逗号，保证纯数字输入框能正常显示与编辑 */
function fillAssetModalDraft(row: RoomRow): void {
  for (const sec of assetModalSections.value) {
    for (const f of sec.fields) {
      const raw = String((row as RoomRow)[f.key] ?? '');
      assetModalDraft[f.key] = f.kind === 'number' ? raw.replace(/,/g, '') : raw;
    }
  }
}
/** 打开资产详情弹窗：source 区分房间资产 / 楼宇资产，字段分块随来源切换 */
function openAssetDetail(row: RoomRow, mode: 'view' | 'edit', source: 'room' | 'building'): void {
  assetModalSource.value = source;
  assetModalRow.value = row as RoomAssetRow | AssetDetailRow;
  assetModalMode.value = mode;
  assetModalError.value = '';
  assetModalErrorField.value = '';
  assetModalMaximized.value = false; // 每次打开恢复默认窗口大小与居中位置
  assetModalDragReset();
  assetModalOpen.value = true;
  if (mode === 'edit') fillAssetModalDraft(row);
}
function openRoomAssetDetail(row: RoomRow, mode: 'view' | 'edit'): void {
  openAssetDetail(row, mode, 'room');
}
function closeRoomAssetDetail(): void {
  assetModalOpen.value = false;
  assetModalError.value = '';
  assetModalErrorField.value = '';
}
function startRoomAssetEdit(): void {
  const row = assetModalRow.value;
  if (!row) return;
  fillAssetModalDraft(row as RoomRow);
  assetModalMode.value = 'edit';
  assetModalError.value = '';
  assetModalErrorField.value = '';
}
function saveRoomAssetEdit(): void {
  const row = assetModalRow.value;
  if (!row) return;
  const fields = assetModalSections.value.flatMap((s) => s.fields);
  for (const f of fields) {
    if (f.required && !String(assetModalDraft[f.key] ?? '').trim()) {
      assetModalError.value = `「${f.label}」为必填项，请填写后再保存`;
      assetModalErrorField.value = f.key;
      return;
    }
  }
  for (const f of fields) {
    if (f.kind !== 'number') continue;
    const raw = String(assetModalDraft[f.key] ?? '').trim();
    if (raw && (!Number.isFinite(Number(raw)) || (f.min != null && Number(raw) < f.min))) {
      assetModalError.value = `「${f.label}」请输入有效数字${f.min != null ? `（不小于 ${f.min}）` : ''}`;
      assetModalErrorField.value = f.key;
      return;
    }
  }
  for (const f of fields) {
    if (f.kind === 'fixed') continue;
    const raw = String(assetModalDraft[f.key] ?? '').trim();
    if (f.kind === 'number') {
      const n = raw === '' ? 0 : Number(raw);
      // 房间资产金额为带千分位字符串；楼宇资产金额为数值，需写回 number 才能按数值展示
      (row as RoomRow)[f.key] = f.format === 'money'
        ? (assetModalSource.value === 'room'
            ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
            : n)
        : n;
    } else {
      (row as RoomRow)[f.key] = raw;
    }
  }
  // 房间资产：单价/数量变化时按「单价 × 数量」同步总价（示例数据口径）
  if (assetModalSource.value === 'room') {
    const roomRow = row as RoomAssetRow;
    const price = Number(String(roomRow.price ?? '').replace(/,/g, '')) || 0;
    const count = Number(roomRow.count) || 0;
    roomRow.total = (price * count).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  assetModalMode.value = 'view';
  ElMessage.success('资产信息已更新（本次页面生效，刷新后还原）');
}
async function deleteRoomAsset(row: RoomRow): Promise<void> {
  const code = String(row.code ?? '');
  try {
    await ElMessageBox.confirm(`确认删除资产「${String(row.name ?? '')}」（${code}）？`, '删除资产', {
      type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消',
    });
  } catch { return; }
  roomDetailAssets.value = roomDetailAssets.value.filter((a) => a.code !== code);
  roomAssetSelected.value = roomAssetSelected.value.filter((c) => c !== code);
  if (assetModalRow.value?.code === code) assetModalOpen.value = false;
  ElMessage.success('已删除资产（本次页面生效，刷新后还原）');
}

/** 房间附件操作（上传/下载/删除）：示例数据，操作仅本次页面生效 */
function roomAttachUpload(): void {
  ElMessageBox.prompt('请输入要上传的文件名（示例，不会上传真实文件）', '上传附件', {
    confirmButtonText: '确定', cancelButtonText: '取消', inputPlaceholder: '如：101房间设备清单.pdf',
  }).then(({ value }) => {
    if (!value || !value.trim()) return;
    const name = value.trim();
    const dot = name.lastIndexOf('.');
    const fmt = dot > 0 ? name.slice(dot + 1).toLowerCase() : '文件';
    roomAttachExtra.value.push({ name, category: '文档', format: fmt, size: '—', time: '刚刚', uploaded: true });
    ElMessage.success('已添加附件（本次页面生效，刷新后还原）');
  }).catch(() => { /* 取消 */ });
}
function roomAttachPreview(row: RoomRow): void {
  ElMessage.warning(`「${String(row.name)}」为示例附件，暂无真实文件可预览`);
}
function roomAttachDownload(row: RoomRow): void {
  ElMessage.warning(`「${String(row.name)}」为示例附件，暂无真实文件可下载`);
}
async function roomAttachDelete(row: RoomRow): Promise<void> {
  try {
    await ElMessageBox.confirm(`确认删除附件「${String(row.name)}」？`, '删除附件', {
      type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消',
    });
  } catch { return; }
  const name = String(row.name);
  roomAttachExtra.value = roomAttachExtra.value.filter((a) => a.name !== name);
  roomAttachRemoved.value.push(name);
  roomAttachSelected.value = roomAttachSelected.value.filter((n) => n !== name);
  ElMessage.success('已删除附件（本次页面生效，刷新后还原）');
}
/** 上传新增 / 删除：按房间号分别记录，切换房间互不干扰 */
const roomAttachExtra = ref<RoomRow[]>([]);
const roomAttachRemoved = ref<string[]>([]);
/** 房间附件勾选（批量删除）：按文件名记录，切换房间/筛选后保留勾选状态 */
const roomAttachSelected = ref<string[]>([]);
watch(selectedRoom, () => {
  roomAttachExtra.value = [];
  roomAttachRemoved.value = [];
  roomAttachSelected.value = [];
});

/** 房间附件勾选：全选/单选只针对当前页，跨页勾选保持不变 */
const allRoomAttachPageSelected = computed(() => {
  const rows = roomPagedOf('roomAttach');
  return rows.length > 0 && rows.every((r) => roomAttachSelected.value.includes(String(r.name)));
});
function onRoomAttachSelectAll(e: Event): void {
  const checked = (e.target as HTMLInputElement).checked;
  const names = roomPagedOf('roomAttach').map((r) => String(r.name));
  roomAttachSelected.value = checked
    ? [...new Set([...roomAttachSelected.value, ...names])]
    : roomAttachSelected.value.filter((n) => !names.includes(n));
}
function onRoomAttachSelectOne(e: Event, name: string): void {
  const checked = (e.target as HTMLInputElement).checked;
  roomAttachSelected.value = checked
    ? [...new Set([...roomAttachSelected.value, name])]
    : roomAttachSelected.value.filter((n) => n !== name);
}
async function roomAttachDeleteBatch(): Promise<void> {
  const names = roomAttachSelected.value.slice();
  if (!names.length) return;
  try {
    await ElMessageBox.confirm(
      `确定删除 ${names.length} 个附件吗？\n\n示例附件的删除仅在本次页面生效，刷新后还原；不会删除服务器上的任何文件。`,
      '批量删除房间附件 - 二次确认',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    );
  } catch { return; }
  const removed = new Set(names);
  roomAttachExtra.value = roomAttachExtra.value.filter((a) => !removed.has(String(a.name)));
  roomAttachRemoved.value.push(...names);
  roomAttachSelected.value = [];
  ElMessage.success(`已删除 ${names.length} 个附件（本次页面生效，刷新后还原）`);
}

/** 房间资产勾选（批量删除）：按资产编号记录，切换房间时清空 */
const roomAssetSelected = ref<string[]>([]);
watch(selectedRoom, () => { roomAssetSelected.value = []; });
const allRoomAssetPageSelected = computed(() => {
  const rows = roomPagedOf('roomAsset');
  return rows.length > 0 && rows.every((r) => roomAssetSelected.value.includes(String(r.code)));
});
function onRoomAssetSelectAll(e: Event): void {
  const checked = (e.target as HTMLInputElement).checked;
  const codes = roomPagedOf('roomAsset').map((r) => String(r.code));
  roomAssetSelected.value = checked
    ? [...new Set([...roomAssetSelected.value, ...codes])]
    : roomAssetSelected.value.filter((c) => !codes.includes(c));
}
function onRoomAssetSelectOne(e: Event, code: string): void {
  const checked = (e.target as HTMLInputElement).checked;
  roomAssetSelected.value = checked
    ? [...new Set([...roomAssetSelected.value, code])]
    : roomAssetSelected.value.filter((c) => c !== code);
}
async function roomAssetDeleteBatch(): Promise<void> {
  const codes = roomAssetSelected.value.slice();
  if (!codes.length) return;
  try {
    await ElMessageBox.confirm(
      `确定删除 ${codes.length} 条资产吗？\n\n示例资产的删除仅在本次页面生效，刷新后还原；不会删除资产系统中的任何记录。`,
      '批量删除房间资产 - 二次确认',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    );
  } catch { return; }
  const removed = new Set(codes);
  roomDetailAssets.value = roomDetailAssets.value.filter((a) => !removed.has(a.code));
  const openedCode = assetModalRow.value ? String((assetModalRow.value as RoomRow).code ?? '') : '';
  if (removed.has(openedCode)) assetModalOpen.value = false;
  roomAssetSelected.value = [];
  ElMessage.success(`已删除 ${codes.length} 条资产（本次页面生效，刷新后还原）`);
}

const roomDetailAttachments = computed(() => {
  const r = selectedRoom.value;
  if (!r) return [];
  const base = [
    { name: `${r.roomNo}房间平面图.dxf`, category: 'CAD 图纸', format: 'dxf', time: '2024-03-12 09:20', size: '1.8 MB', uploaded: false },
    { name: `${r.roomNo}房间现场照片.jpg`, category: '图片', format: 'jpg', time: '2024-03-12 09:35', size: '860 KB', uploaded: false },
    { name: `${r.roomNo}房间使用协议.pdf`, category: '文档', format: 'pdf', time: '2024-06-01 14:10', size: '240 KB', uploaded: false },
  ];
  return [...base.filter((a) => !roomAttachRemoved.value.includes(a.name)), ...roomAttachExtra.value];
});

const roomDetailUseRecords = computed(() => {
  const r = selectedRoom.value;
  if (!r) return [];
  const dept = roomText(r.department);
  const mgmt = roomText(r.managementDept, dept);
  const user = roomText(r.user, '待分配');
  const purpose = roomText(r.purpose, '办公用房');
  const name = roomText(r.roomName, `${r.roomNo} 房间`);
  const cur: RoomStatus = r.status in ROOM_STATUS_CONFIG ? (r.status as RoomStatus) : 'vacant';
  // 关联状态：本次事件发生后房间所处的业务状态，配色与状态轨迹/外层图例一致
  const linked = (s: RoomStatus) => ({ status: ROOM_STATUS_CONFIG[s].label, statusDeep: ROOM_STATUS_CONFIG[s].deep });
  return [
    { time: '2024-09-01 08:30', dept, user, purpose, type: '开始使用', remark: `${user} 按 ${dept} 安排启用 ${name}`, ...linked(cur) },
    { time: '2024-03-01 10:15', dept: mgmt, user, purpose: '房间检修', type: '临时占用', remark: `${name} 水电线路检修`, ...linked('noaccess') },
    { time: '2023-09-01 09:00', dept: mgmt, user: `${mgmt} 资产管理员`, purpose: '房间交接', type: '登记入住', remark: `${name} 资产清点完成`, ...linked('occupied') },
  ];
});

const roomDetailUseStates = computed(() => {
  const r = selectedRoom.value;
  if (!r) return [];
  const cur: RoomStatus = r.status in ROOM_STATUS_CONFIG ? (r.status as RoomStatus) : 'vacant';
  const dept = roomText(r.department);
  const mgmt = roomText(r.managementDept, dept);
  const user = roomText(r.user, '待分配');
  const name = roomText(r.roomName, `${r.roomNo} 房间`);
  // 示例轨迹覆盖外层全部四态；非当前态也沿用本房间的部门/使用人，避免串到其他房间
  const samples: Record<RoomStatus, { start: string; end: string; dept: string; useType: string; useObject: string; remark: string }> = {
    occupied: { start: '2024-09-01', end: '至今', dept, useType: name, useObject: user, remark: `当前由 ${dept} 使用` },
    noaccess: { start: '2024-06-15', end: '2024-08-31', dept: mgmt, useType: name, useObject: user, remark: `${name} 临时管控期间限制进入` },
    vacant: { start: '2024-03-01', end: '2024-06-14', dept: mgmt, useType: name, useObject: '待分配', remark: '上一使用部门搬离，待调配' },
    unassigned: { start: '2023-09-01', end: '2024-02-29', dept: mgmt, useType: name, useObject: '待分配', remark: `${name} 建成后尚未分配` },
  };
  // 当前实际状态排首位并用房间真实数据，其余三态补齐，保证四种状态都能看到
  const keys = [cur, ...ROOM_STATUS_ORDER.filter((s) => s !== cur)];
  return keys.map((key) => {
    const cfg = ROOM_STATUS_CONFIG[key];
    const s = samples[key];
    const isCur = key === cur;
    return {
      statusKey: key,
      status: cfg.label,
      statusColor: cfg.color,
      statusDeep: cfg.deep,
      start: s.start,
      end: s.end,
      dept: s.dept,
      useType: s.useType,
      useObject: s.useObject,
      remark: isCur ? roomText(r.remark, s.remark) : s.remark,
    };
  });
});

/** 房间变更记录：每条为一次房间信息快照，完整保存 22 个字段（表格只展示关键列，查看弹窗展示全部） */
const roomDetailChanges = computed<RoomRow[]>(() => {
  const r = selectedRoom.value;
  if (!r) return [];
  const purpose = roomText(r.purpose, '办公用房');
  const roomName = roomText(r.roomName, `${r.roomNo} 房间`);
  const dept = roomText(r.department);
  const mgmt = roomText(r.managementDept, dept);
  const user = roomText(r.user, '待分配');
  const campus = String(buildingData.value[r.building]?.campus ?? '主校区');
  // 详细字段按房间面积与用途派生，保证 22 个字段都有可解释的值，不出现「—」断链
  const areaNum = Number(r.area) || 40;
  const side = Math.sqrt(areaNum * 1.5);
  const capacityByPurpose: Record<string, number> = {
    教学用房: 60, 实验实训用房: 24, 图书阅览用房: 40, 体育训练用房: 30,
    生活服务用房: 8, 餐饮服务用房: 80, 办公用房: 8,
  };
  const current = {
    campus,
    building: roomText(r.building),
    floor: String(r.floor ?? '1'),
    roomNo: roomText(r.roomNo),
    roomName,
    managementDept: mgmt,
    department: dept,
    section: roomText(r.section, dept),
    // 口径统一：房间台账只有 purpose（房间用途），没有 roomCategory 字段，变更记录不再凭空造"房间分类"
    purpose,
    specificPurpose: roomText(r.specificPurpose, roomName),
    actualPurpose: roomText(r.actualPurpose, purpose),
    nature: roomText(r.nature, '自用'),
    buildingArea: roomText(r.buildingArea),
    area: roomText(r.area),
    roomType: roomText(r.roomType, purpose),
    length: roomText(r.length, String(Math.round(side))),
    height: roomText(r.height, '3.2'),
    width: roomText(r.width, String(Math.max(1, Math.round(areaNum / side)))),
    capacity: roomText(r.capacity, String(capacityByPurpose[purpose] ?? 8)),
    user,
    contact: roomText(r.contact, `${mgmt} 办公室`),
    remark: roomText(r.remark, `用于${roomName}`),
  };
  const keeper = `${mgmt} 资产管理员`;
  return [
    { ...current, changeTime: '2024-09-01 08:30', changeUser: user },
    {
      ...current, changeTime: '2024-06-15 16:40', changeUser: keeper,
      department: mgmt, user, purpose, managementDept: mgmt,
    },
    {
      ...current, changeTime: '2024-03-12 09:35', changeUser: `${dept} 管理员`,
      section: dept, specificPurpose: roomName, actualPurpose: purpose, nature: `${purpose} 自用`,
    },
    {
      ...current, changeTime: '2023-09-01 09:00', changeUser: keeper,
      department: dept, user, roomName, remark: `初始建档：${roomName}`,
    },
  ];
});

// ---- 房间变更记录详情弹窗：22 个字段分块只读展示（与资产弹窗同款最大化/拖拽） ----
interface RoomChangeFieldDef { key: string; label: string; wide?: boolean }
interface RoomChangeSectionDef { title: string; fields: RoomChangeFieldDef[] }
const ROOM_CHANGE_SECTIONS: RoomChangeSectionDef[] = [
  {
    title: '基本信息',
    fields: [
      { key: 'roomNo', label: '房间编号' }, { key: 'roomName', label: '房间名称' },
      { key: 'campus', label: '所在校区' }, { key: 'building', label: '楼栋名称' },
      { key: 'floor', label: '所在楼层' }, { key: 'purpose', label: '房间用途' },
      { key: 'roomType', label: '房间类别' },
    ],
  },
  {
    title: '使用与管理',
    fields: [
      { key: 'managementDept', label: '管理部门' }, { key: 'department', label: '使用部门' },
      { key: 'section', label: '系(科室)' }, { key: 'specificPurpose', label: '具体用途' },
      { key: 'actualPurpose', label: '实际用途' }, { key: 'nature', label: '使用性质' },
      { key: 'capacity', label: '容量' }, { key: 'user', label: '责任人' },
      { key: 'contact', label: '联系方式' },
    ],
  },
  {
    title: '面积与尺寸',
    fields: [
      { key: 'buildingArea', label: '建筑面积(㎡)' }, { key: 'area', label: '使用面积(㎡)' },
      { key: 'length', label: '房间长(m)' }, { key: 'width', label: '房间宽(m)' },
      { key: 'height', label: '房间高(m)' },
    ],
  },
  { title: '备注', fields: [{ key: 'remark', label: '备注', wide: true }] },
];
const changeModalOpen = ref(false);
const changeModalRow = ref<RoomRow | null>(null);
const changeModalMaximized = ref(false);
const changeModalPos = reactive({ x: 0, y: 0 });
let changeModalDrag: { startX: number; startY: number; originX: number; originY: number } | null = null;
function changeModalDragReset(): void {
  changeModalPos.x = 0;
  changeModalPos.y = 0;
}
function toggleChangeModalMax(): void {
  changeModalMaximized.value = !changeModalMaximized.value;
  if (changeModalMaximized.value) changeModalDragReset();
}
function onChangeModalDragStart(e: MouseEvent): void {
  if (changeModalMaximized.value || (e.target as HTMLElement)?.closest('button')) return;
  changeModalDrag = { startX: e.clientX, startY: e.clientY, originX: changeModalPos.x, originY: changeModalPos.y };
  window.addEventListener('mousemove', onChangeModalDragMove);
  window.addEventListener('mouseup', onChangeModalDragEnd);
}
function onChangeModalDragMove(e: MouseEvent): void {
  if (!changeModalDrag) return;
  changeModalPos.x = changeModalDrag.originX + (e.clientX - changeModalDrag.startX);
  changeModalPos.y = changeModalDrag.originY + (e.clientY - changeModalDrag.startY);
}
function onChangeModalDragEnd(): void {
  changeModalDrag = null;
  window.removeEventListener('mousemove', onChangeModalDragMove);
  window.removeEventListener('mouseup', onChangeModalDragEnd);
}
/** 纯数字（含千分位/小数）右对齐，与表格「字符串居左、纯数字居右」口径一致 */
function isNumericValue(v: string): boolean {
  return /^¥?\d[\d,]*(?:\.\d+)?$/.test(v.trim());
}
function changeModalDisplay(f: RoomChangeFieldDef): string {
  return roomText(changeModalRow.value?.[f.key]);
}
function openRoomChangeDetail(row: RoomRow): void {
  changeModalRow.value = row;
  changeModalMaximized.value = false;
  changeModalDragReset();
  changeModalOpen.value = true;
}
function closeRoomChangeDetail(): void {
  changeModalOpen.value = false;
}

// ---------------------------------------------------------------------------
// 楼宇详情 Tab：基础信息 / 附件信息 / 资产信息（含原楼栋资产）/ 楼层信息 / 变更记录
// ---------------------------------------------------------------------------
// 按层级顺序：楼栋级（基础/附件/变更）→ 楼层级 → 资产级
const detailTabs = ['基础信息', '附件信息', '变更记录', '楼层信息', '资产信息'] as const;

// ---------------------------------------------------------------------------
// 基础信息分块字段定义 + 修改模式
// 字段类型：fixed 固定（主键）/ readonly 只读 / select 下拉 / text|number|textarea 可编辑
// required 必填保存时校验；编辑结果写回 buildingData 并同步 localStorage
// ---------------------------------------------------------------------------
type DetailFieldKind = 'fixed' | 'readonly' | 'select' | 'text' | 'number' | 'date' | 'textarea';
interface DetailFieldDef {
  key: string;
  label: string;
  kind: DetailFieldKind;
  required?: boolean;
  options?: string[];
  unit?: string;
  min?: number;
  /** 浏览态与编辑态均隐藏（字段定义保留，便于后续恢复展示） */
  hideInEdit?: boolean;
}
interface DetailSectionDef { title: string; fields: DetailFieldDef[] }

/** 管理部门 / 使用部门下拉选项：内置常见部门 + 数据中已有部门 */
const DEPARTMENT_OPTIONS = [
  '教务处', '实验实训中心', '图书馆', '警体部', '后勤保障', '后勤保障处', '学生工作处', '基建处', '资产管理处',
];

const detailSections: DetailSectionDef[] = [
  {
    title: '基础信息',
    fields: [
      { key: 'name', label: '楼宇名称', kind: 'text', required: true },
      { key: 'campus', label: '所在校区', kind: 'select', options: ['主校区', '东校区', '西校区'], required: true },
      { key: 'bizCategoryLabel', label: '楼宇类型', kind: 'select', options: [...BUILDING_CATEGORIES, OTHER_CATEGORY].map((c) => c.label), required: true },
      { key: 'managementDept', label: '管理部门', kind: 'select', options: DEPARTMENT_OPTIONS, required: true },
      { key: 'department', label: '使用部门', kind: 'select', options: DEPARTMENT_OPTIONS },
      { key: 'lngLat', label: '经纬度', kind: 'readonly' },
      { key: 'description', label: '备注', kind: 'textarea' },
    ],
  },
  {
    title: '建筑信息',
    fields: [
      { key: 'totalFloors', label: '总层数', kind: 'number', required: true, unit: '层', min: 1 },
      // 房间数由房间台账回推，档案里不单独维护，故只读展示（浏览态 / 编辑态均可见）
      { key: 'roomCount', label: '房间数', kind: 'readonly', unit: '间' },
      { key: 'buildingArea', label: '建筑面积', kind: 'number', required: true, unit: '㎡', min: 0 },
      { key: 'usableArea', label: '使用面积', kind: 'number', unit: '㎡', min: 0 },
      { key: 'height', label: '建筑高度', kind: 'readonly', unit: 'm' },
    ],
  },
  {
    title: '建造信息',
    fields: [
      // 建造年代：档案字段，浏览/编辑均可见但只读；选项保留，日后若允许维护可直接切回 select
      { key: 'buildYear', label: '建造年代', kind: 'readonly', options: ['1950 年前', '1950-1979', '1980-1999', '2000-2010', '2011 年以后'] },
      { key: 'structureType', label: '结构类型', kind: 'select', options: ['框架结构', '砖混结构', '剪力墙结构', '钢结构', '其他'] },
      { key: 'completionDate', label: '竣工日期', kind: 'date' },
      { key: 'designUnit', label: '设计单位', kind: 'text' },
      { key: 'builder', label: '施工单位', kind: 'text' },
      { key: 'propertyOwner', label: '产权单位', kind: 'fixed' },
    ],
  },
];

const detailEditing = ref(false);
const detailDraft = reactive<Record<string, string>>({});
const detailError = ref('');
const detailErrorField = ref('');

/** 当前楼栋在 buildingData 中的真实主键（与 selectedProps 查数口径一致） */
const selectedDataKey = computed(() => {
  if (!selected.value) return '';
  const bizName = toBusinessBuildingName(selectedKey.value);
  return buildingData.value[bizName] ? bizName : selectedKey.value;
});

/** 楼宇名称：优先取本地编辑覆盖值（改名后即时显示），否则用模型节点显示名 */
function shownBuildingName(): string {
  const key = selectedDataKey.value;
  const edits = loadStoredDetailEdits();
  const edited = key && typeof edits[key]?.name === 'string' ? String(edits[key].name) : '';
  return edited || (selected.value ? displayName(selected.value.name) : '');
}

/** 下拉字段选项：当前值不在预设列表里时补到最前，保证回显不空白 */
function detailSelectOptions(f: DetailFieldDef): string[] {
  const opts = f.options ?? [];
  const cur = String(detailDraft[f.key] ?? '');
  return cur && !opts.includes(cur) ? [cur, ...opts] : opts;
}

/** 字段展示值（浏览态 / 浏览态与锁定态共用） */
function detailFieldDisplay(f: DetailFieldDef): string {
  const p = selectedProps.value;
  if (f.key === 'name') {
    return shownBuildingName();
  }
  if (f.key === 'lngLat') {
    return selected.value ? `${selected.value.lngLat[0].toFixed(6)}, ${selected.value.lngLat[1].toFixed(6)}` : '—';
  }
  if (f.key === 'bizCategoryLabel') {
    return resolveBizCategory(p).label;
  }
  if (f.key === 'propertyOwner') {
    return String((p as Record<string, unknown>).propertyOwner ?? '学校自有');
  }
  const v = (p as Record<string, unknown>)[f.key];
  if (v == null || v === '') return '—';
  const s = typeof v === 'number' ? v.toLocaleString() : String(v);
  return f.unit ? `${s} ${f.unit}` : s;
}

/** 字段进入编辑态时的初值（不带单位 / 不带后缀） */
function detailFieldDraft(f: DetailFieldDef): string {
  if (f.key === 'name') return shownBuildingName();
  if (f.key === 'lngLat') return detailFieldDisplay(f);
  if (f.key === 'bizCategoryLabel') return resolveBizCategory(selectedProps.value).label;
  const v = (selectedProps.value as Record<string, unknown>)[f.key];
  return v == null ? '' : String(v);
}

/** 日期框：点击任意位置都主动弹出原生日历面板（Chrome 点文本区默认只进分段输入，不弹面板） */
function onDateInputClick(e: MouseEvent): void {
  const el = e.currentTarget as HTMLInputElement | null;
  if (!el || typeof el.showPicker !== 'function') return;
  try {
    el.showPicker();
  } catch {
    // 浏览器不支持或面板已打开时忽略，保持原生行为
  }
}

function startDetailEdit(): void {
  for (const sec of detailSections) {
    for (const f of sec.fields) detailDraft[f.key] = detailFieldDraft(f);
  }
  detailError.value = '';
  detailErrorField.value = '';
  detailEditing.value = true;
}

function cancelDetailEdit(): void {
  detailEditing.value = false;
  detailError.value = '';
  detailErrorField.value = '';
}

function saveDetailEdit(): void {
  const fields = detailSections.flatMap((s) => s.fields);
  // 必填校验
  for (const f of fields) {
    if (f.required && !String(detailDraft[f.key] ?? '').trim()) {
      detailError.value = `「${f.label}」为必填项，请填写后再保存`;
      detailErrorField.value = f.key;
      return;
    }
  }
  // 数字校验
  for (const f of fields) {
    if (f.kind !== 'number') continue;
    const raw = String(detailDraft[f.key] ?? '').trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || (f.min != null && n < f.min)) {
      detailError.value = `「${f.label}」请输入有效数字${f.min != null ? `（不小于 ${f.min}）` : ''}`;
      detailErrorField.value = f.key;
      return;
    }
  }
  const key = selectedDataKey.value;
  const target = key ? buildingData.value[key] : undefined;
  if (!target) {
    detailError.value = '当前楼栋暂无可编辑的属性记录';
    return;
  }
  const patch: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.kind === 'fixed' || f.kind === 'readonly' || f.hideInEdit) continue; // 固定 / 只读 / 编辑态隐藏字段不写回
    const raw = String(detailDraft[f.key] ?? '').trim();
    if (f.key === 'bizCategoryLabel') {
      const meta = [...BUILDING_CATEGORIES, OTHER_CATEGORY].find((c) => c.label === raw);
      patch.bizCategory = meta?.id ?? 'other';
    } else if (f.kind === 'number') {
      patch[f.key] = raw === '' ? undefined : Number(raw);
    } else {
      patch[f.key] = raw;
    }
  }
  buildingData.value = { ...buildingData.value, [key]: { ...target, ...patch } };
  const edits = loadStoredDetailEdits();
  edits[key] = { ...(edits[key] ?? {}), ...patch };
  localStorage.setItem(DETAIL_EDITS_KEY, JSON.stringify(edits));
  ElMessage.success('楼宇基础信息已保存');
  cancelDetailEdit();
}

function onDetailTabClick(t: (typeof detailTabs)[number]): void {
  if (detailEditing && t !== '基础信息') cancelDetailEdit(); // 离开本页时放弃未保存的修改
  detailTab.value = t;
}

// ---------------------------------------------------------------------------
// 楼宇详情导出 Excel：零依赖生成 SpreadsheetML 2003 (.xls)，Excel 可直接打开。
// 三个分块各占一个工作表，每表两列（字段 / 值），表头带楼名与导出时间。
// ---------------------------------------------------------------------------
function xmlEscape(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
function exportDetailExcel(): void {
  const p = selectedProps.value;
  if (!p.name) return;
  const esc = xmlEscape;
  const exportName = shownBuildingName() || p.name; // 用改名后的名称（若已修改）
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const sheets = detailSections.map((sec) => {
    const rows = sec.fields.map((f) => {
      const label = esc(f.label);
      const value = esc(detailFieldDisplay(f));
      return `<Row><Cell><Data ss:Type="String">${label}</Data></Cell><Cell><Data ss:Type="String">${value}</Data></Cell></Row>`;
    }).join('');
    return `<Worksheet ss:Name="${esc(sec.title)}"><Table>
      <Row><Cell><Data ss:Type="String">${esc(exportName)} · ${esc(sec.title)}</Data></Cell><Cell><Data ss:Type="String">导出时间：${esc(stamp)}</Data></Cell></Row>
      <Row><Cell><Data ss:Type="String">字段</Data></Cell><Cell><Data ss:Type="String">值</Data></Cell></Row>
      ${rows}
      </Table></Worksheet>`;
  }).join('');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
${sheets}
</Workbook>`;

  const blob = new Blob(['\ufeff', xml], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${exportName}_楼宇详情.xls`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  ElMessage.success('楼宇详情已导出为 Excel');
}

interface AttachmentItem {
  name: string;
  type: 'img' | 'doc';
  typeLabel: string;
  format: string;
  size: string;
  time: string;
  sample: boolean;
}

/** 附件信息：若干示例文档（无真实附件接口）。
 *  用可变列表支持前端临时删除；切换楼宇重建，刷新页面还原（无后端接口）。 */
function buildAttachmentList(p: BuildingProps): AttachmentItem[] {
  const list: AttachmentItem[] = [];
  const completed = String(p.completionDate || '2015-09-18');
  const year = Number(completed.slice(0, 4)) || 2015;
  list.push(
    { name: `${p.name} 建筑平面图.dwg`, type: 'doc', typeLabel: 'CAD 图纸', format: 'dwg', size: '3.4 MB', time: `${year + 3}-11-08`, sample: true },
    { name: `${p.name} 竣工验收备案表.pdf`, type: 'doc', typeLabel: '文档', format: 'pdf', size: '860 KB', time: completed, sample: true },
    { name: `${p.name} 资产清查表.xlsx`, type: 'doc', typeLabel: '表格', format: 'xlsx', size: '210 KB', time: `${year + 7}-06-01`, sample: true },
  );
  return list;
}
const selectedAttachNames = ref<string[]>([]);
const attachmentList = ref<AttachmentItem[]>([]);
watch(
  () => selectedProps.value.name,
  () => {
    attachmentList.value = buildAttachmentList(selectedProps.value);
    selectedAttachNames.value = [];
  },
  { immediate: true },
);

/* ---- 弹窗表格：列显示/隐藏（勾选=显示，取消=隐藏，数据不删除） ---- */
interface ColumnDef { key: string; label: string; fixed?: boolean; width?: string }
const ATTACH_COLUMNS: ColumnDef[] = [
  { key: 'check', label: '勾选列', fixed: true },
  { key: 'idx', label: '序号' },
  { key: 'name', label: '文件名称' },
  { key: 'type', label: '附件分类' },
  { key: 'format', label: '格式' },
  { key: 'size', label: '大小' },
  { key: 'time', label: '上传时间' },
  { key: 'op', label: '操作', fixed: true },
];
const ASSET_COLUMNS: ColumnDef[] = [
  { key: 'check', label: '勾选列', fixed: true },
  { key: 'idx', label: '序号' },
  { key: 'code', label: '资产编码' },
  { key: 'name', label: '资产名称' },
  { key: 'category', label: '资产类别' },
  { key: 'spec', label: '规格型号' },
  { key: 'count', label: '数量' },
  { key: 'original', label: '原值（元）' },
  { key: 'net', label: '净值（元）' },
  { key: 'status', label: '使用状态' },
  { key: 'date', label: '取得日期' },
  { key: 'op', label: '操作', fixed: true },
];
/* 楼层信息：勾选列在最前、序号居中，楼栋名称只读固定，操作列固定右侧（必须始终显示） */
const FLOOR_COLUMNS: ColumnDef[] = [
  { key: 'check', label: '勾选列', fixed: true, width: '34px' },
  { key: 'idx', label: '序号', width: '42px' },
  { key: 'buildingName', label: '楼栋名称', fixed: true, width: '110px' },
  { key: 'floorName', label: '楼层名称', width: '96px' },
  { key: 'code', label: '编码', width: '116px' },
  { key: 'graphicMark', label: '图形标识', width: '90px' },
  { key: 'floorNo', label: '楼层号', width: '70px' },
  { key: 'cadFile', label: '楼层CAD', width: '160px' },
  { key: 'cadTime', label: 'CAD上传时间', width: '110px' },
  { key: 'op', label: '操作', fixed: true, width: '158px' },
];
/* 变更记录：表格只展示关键字段，完整字段由「查看」弹窗承载（与房间变更记录同款） */
const CHANGE_COLUMNS: ColumnDef[] = [
  { key: 'buildingName', label: '楼栋名称', width: '104px', fixed: true },
  { key: 'campus', label: '所在校区', width: '84px', fixed: true },
  { key: 'use', label: '楼栋用途', width: '88px' },
  { key: 'buildingArea', label: '建筑面积(m²)', width: '112px' },
  { key: 'usableArea', label: '使用面积(m²)', width: '112px' },
  { key: 'aboveFloors', label: '地上层数', width: '70px' },
  { key: 'builtYear', label: '建成年份', width: '74px' },
  { key: 'operator', label: '变更人', width: '76px' },
  { key: 'changeTime', label: '变更时间', width: '132px' },
  { key: 'op', label: '操作', width: '66px', fixed: true },
];
const ATTACH_COLS_KEY = 'hnjcxy.attach.visibleCols';
const ASSET_COLS_KEY = 'hnjcxy.asset.visibleCols.v2';
const FLOOR_COLS_KEY = 'hnjcxy.floor.visibleCols.v2';
const CHANGE_COLS_KEY = 'hnjcxy.change.visibleCols.v2';

function loadVisibleCols(key: string, defs: ColumnDef[]): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const saved = JSON.parse(raw) as string[];
      if (Array.isArray(saved)) {
        const valid = saved.filter((k) => defs.some((d) => d.key === k));
        const fixed = defs.filter((d) => d.fixed).map((d) => d.key);
        const merged = [...new Set([...valid, ...fixed])];
        if (merged.length) return defs.filter((d) => merged.includes(d.key)).map((d) => d.key);
      }
    }
  } catch { /* 存储不可用时使用默认全显 */ }
  return defs.map((d) => d.key);
}
const attachVisibleCols = ref<string[]>(loadVisibleCols(ATTACH_COLS_KEY, ATTACH_COLUMNS));
const assetVisibleCols = ref<string[]>(loadVisibleCols(ASSET_COLS_KEY, ASSET_COLUMNS));
const floorVisibleCols = ref<string[]>(loadVisibleCols(FLOOR_COLS_KEY, FLOOR_COLUMNS));
const changeVisibleCols = ref<string[]>(loadVisibleCols(CHANGE_COLS_KEY, CHANGE_COLUMNS));
// ---------------------------------------------------------------------------
// 房间详情五个表格页（资产/附件/使用记录/使用状态/变更记录）：
// 查询 + 重置 + 列显示 + 分页 + 导出 Excel，由统一配置驱动模板。
// ---------------------------------------------------------------------------
// ---- 通用分页：每页条数可由用户选择（楼宇四页 / 房间五表共用） ----
const pageSize = ref(10);
const PAGE_SIZE_OPTIONS = [3, 5, 10, 20];

type RoomTableKey = 'roomAsset' | 'roomAttach' | 'roomUse' | 'roomState' | 'roomChange';
interface RoomColumnDef { key: string; label: string; width: string; align?: 'text' | 'num' | 'dict'; fixed?: boolean }
interface RoomTableView {
  key: RoomTableKey; tab: string; title: string;
  placeholder: string; filterAll: string; filterKey: string; note: string;
}
const ROOM_TABLE_DEFS: Record<RoomTableKey, { columns: RoomColumnDef[]; storageKey: string }> = {
  roomAsset: {
    storageKey: 'hnjcxy.roomAsset.visibleCols.v4',
    columns: [
      { key: 'check', label: '勾选列', width: '40px', align: 'dict', fixed: true },
      { key: 'idx', label: '序号', width: '42px' },
      { key: 'code', label: '资产编号', width: '104px' }, { key: 'name', label: '资产名称', width: '112px' },
      { key: 'model', label: '规格型号', width: '104px' }, { key: 'count', label: '数量', width: '58px', align: 'num' },
      { key: 'price', label: '单价(元)', width: '88px', align: 'num' }, { key: 'total', label: '总价(元)', width: '88px', align: 'num' },
      { key: 'method', label: '采购方式', width: '100px', align: 'dict' },
      { key: 'date', label: '购置日期', width: '104px' }, { key: 'dept', label: '使用部门', width: '104px', align: 'dict' },
      { key: 'op', label: '操作', width: '150px', align: 'dict', fixed: true },
    ],
  },
  roomAttach: {
    storageKey: 'hnjcxy.roomAttach.visibleCols.v4',
    columns: [
      { key: 'check', label: '勾选列', width: '40px', align: 'dict', fixed: true },
      { key: 'idx', label: '序号', width: '42px' },
      { key: 'name', label: '文件名称', width: '220px' },
      { key: 'category', label: '分类', width: '110px', align: 'dict' },
      { key: 'format', label: '格式', width: '80px', align: 'dict' },
      { key: 'size', label: '大小', width: '90px', align: 'num' },
      { key: 'time', label: '上传时间', width: '150px' },
      { key: 'op', label: '操作', width: '170px', align: 'dict', fixed: true },
    ],
  },
  roomUse: {
    storageKey: 'hnjcxy.roomUse.visibleCols.v3',
    columns: [
      { key: 'idx', label: '序号', width: '42px' },
      { key: 'time', label: '记录时间', width: '140px' }, { key: 'dept', label: '使用部门', width: '104px', align: 'dict' },
      { key: 'user', label: '使用人', width: '90px', align: 'dict' }, { key: 'purpose', label: '用途', width: '120px' },
      { key: 'type', label: '记录类型', width: '100px', align: 'dict' }, { key: 'remark', label: '说明', width: '150px' },
      { key: 'status', label: '关联状态', width: '100px', align: 'dict' },
    ],
  },
  roomState: {
    storageKey: 'hnjcxy.roomState.visibleCols.v3',
    columns: [
      { key: 'idx', label: '序号', width: '42px' },
      { key: 'dept', label: '使用部门', width: '110px', align: 'dict' },{ key: 'useType', label: '使用类型', width: '110px', align: 'dict' },
      { key: 'useObject', label: '使用对象', width: '120px', align: 'dict' },{ key: 'status', label: '状态', width: '90px', align: 'dict' },
      { key: 'start', label: '开始时间', width: '110px' },{ key: 'end', label: '结束时间', width: '110px' }, 
      { key: 'remark', label: '说明', width: '150px' },
    ],
  },
  roomChange: {
    // v4：关键列 key 由 roomCategory 改为 purpose（真实字段），旧存储需失效以免新列默认被隐藏
    storageKey: 'hnjcxy.roomChange.visibleCols.v4',
    // 22 个字段中精选关键列；完整字段由「查看」弹窗承载
    columns: [
      { key: 'idx', label: '序号', width: '42px' },
      { key: 'roomNo', label: '房间编号', width: '90px', align: 'num' },
      { key: 'roomName', label: '房间名称', width: '110px' },
      { key: 'campus', label: '所在校区', width: '88px', align: 'dict' },
      { key: 'building', label: '楼栋名称', width: '110px' },
      { key: 'floor', label: '所在楼层', width: '76px', align: 'num' },
      { key: 'purpose', label: '房间用途', width: '96px', align: 'dict' },
      { key: 'department', label: '使用部门', width: '100px', align: 'dict' },
      { key: 'area', label: '使用面积(㎡)', width: '100px', align: 'num' },
      { key: 'user', label: '责任人', width: '80px', align: 'dict' },
      { key: 'op', label: '操作', width: '84px', align: 'dict', fixed: true },
    ],
  },
};
const ROOM_TABLE_VIEWS: RoomTableView[] = [
  { key: 'roomAsset', tab: '资产信息', title: '房间资产信息', placeholder: '搜索资产编号 / 名称 / 部门…', filterAll: '全部部门', filterKey: 'dept', note: '该页为示例资产明细，正式数据由资产系统同步。' },
  { key: 'roomAttach', tab: '附件信息', title: '房间附件清单', placeholder: '搜索文件名 / 分类…', filterAll: '全部分类', filterKey: 'category', note: '附件清单为示例数据，正式文件由业务系统同步。' },
  { key: 'roomUse', tab: '使用记录', title: '房间使用记录', placeholder: '搜索部门 / 使用人 / 用途 / 关联状态…', filterAll: '全部类型', filterKey: 'type', note: '使用记录为示例数据，关联状态表示本次事件后房间所处的状态，正式数据由业务系统同步。' },
  { key: 'roomState', tab: '使用状态', title: '房间状态轨迹', placeholder: '搜索状态 / 部门 / 使用类型 / 使用对象…', filterAll: '全部状态', filterKey: 'status', note: '状态轨迹为示例数据，正式数据由业务系统同步。' },
  { key: 'roomChange', tab: '变更记录', title: '房间变更记录', placeholder: '搜索房间编号 / 名称 / 备注…', filterAll: '全部房间用途', filterKey: 'purpose', note: '每条为一次房间信息快照，表格仅展示关键字段，点击「查看」可查看全部 22 个字段（示例数据）。' },
];
const ROOM_TABLE_KEYS = ROOM_TABLE_VIEWS.map((v) => v.key);
/** 当前房间详情激活的表格页 key（基础信息为 null），用于底部导出行 */
const activeRoomTableKey = computed<RoomTableKey | null>(
  () => ROOM_TABLE_VIEWS.find((v) => v.tab === roomTabActive.value)?.key ?? null,
);
const roomQuery = reactive<Record<RoomTableKey, { keyword: string; filter: string }>>((() => {
  const q = {} as Record<RoomTableKey, { keyword: string; filter: string }>;
  for (const k of ROOM_TABLE_KEYS) q[k] = { keyword: '', filter: '' };
  return q;
})());
const roomPage = reactive<Record<RoomTableKey, number>>((() => {
  const p = {} as Record<RoomTableKey, number>;
  for (const k of ROOM_TABLE_KEYS) p[k] = 1;
  return p;
})());
const roomVisible = reactive<Record<RoomTableKey, string[]>>((() => {
  const v = {} as Record<RoomTableKey, string[]>;
  for (const k of ROOM_TABLE_KEYS) v[k] = loadVisibleCols(ROOM_TABLE_DEFS[k].storageKey, ROOM_TABLE_DEFS[k].columns);
  return v;
})());
const colPanel = ref<'attach' | 'asset' | 'floor' | 'change' | RoomTableKey | null>(null);
/* 列显示面板统一向右弹出；用 fixed 定位避免被弹窗 overflow 裁切 */
const colPanelStyle = ref<Record<string, string>>({});
function toggleColPanel(key: 'attach' | 'asset' | 'floor' | 'change' | RoomTableKey, e: MouseEvent) {
  if (colPanel.value === key) { colPanel.value = null; return; }
  const btn = e.currentTarget as HTMLElement;
  const rect = btn.getBoundingClientRect();
  const width = 290;
  const height = 420;
  const gap = 6;
  const margin = 12;
  // 优先落在按钮右侧；空间不足时贴住视口右边缘，始终保持在右边
  let left = rect.right + gap;
  const maxLeft = Math.max(margin, window.innerWidth - width - margin);
  if (left > maxLeft) left = maxLeft;
  let top = rect.bottom + gap;
  const maxTop = Math.max(margin, window.innerHeight - height - margin);
  if (top > maxTop) top = maxTop;
  colPanelStyle.value = { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` };
  colPanel.value = key;
}
// 弹窗关闭时一并收起列显示面板，避免浮层残留
watch(detailOpen, (v) => { if (!v) colPanel.value = null; });
watch(roomTabOpen, (v) => {
  if (!v) colPanel.value = null;
  // 房间详情关闭：仅「统计树直开」路径恢复统计弹窗；房间管理里点房间的路径不受影响
  if (!v && statsRoomDirectOpen.value) {
    statsRoomDirectOpen.value = false;
    statsSuspended.value = false;
  }
});
for (const k of ROOM_TABLE_KEYS) {
  const storageKey = ROOM_TABLE_DEFS[k].storageKey;
  watch(() => roomVisible[k], (v) => { try { localStorage.setItem(storageKey, JSON.stringify(v)); } catch { /* 忽略 */ } }, { deep: true });
}

type RoomRow = Record<string, unknown>;
function roomRawRowsOf(key: RoomTableKey): RoomRow[] {
  switch (key) {
    case 'roomAsset': return roomDetailAssets.value as unknown as RoomRow[];
    case 'roomAttach': return roomDetailAttachments.value as unknown as RoomRow[];
    case 'roomUse': return roomDetailUseRecords.value as unknown as RoomRow[];
    case 'roomState': return roomDetailUseStates.value as unknown as RoomRow[];
    default: return roomDetailChanges.value as unknown as RoomRow[];
  }
}
function roomViewOf(key: RoomTableKey): RoomTableView {
  return ROOM_TABLE_VIEWS.find((v) => v.key === key)!;
}
function roomFilteredOf(key: RoomTableKey): RoomRow[] {
  const rows = roomRawRowsOf(key);
  const { keyword, filter } = roomQuery[key];
  const kw = keyword.trim().toLowerCase();
  const fk = roomViewOf(key).filterKey;
  return rows.filter((r) => {
    if (filter && String(r[fk] ?? '') !== filter) return false;
    return !kw || Object.values(r).some((v) => String(v ?? '').toLowerCase().includes(kw));
  });
}
function roomPageCountOf(key: RoomTableKey): number {
  return Math.max(1, Math.ceil(roomFilteredOf(key).length / pageSize.value));
}
function roomPagedOf(key: RoomTableKey): RoomRow[] {
  const p = Math.min(roomPage[key], roomPageCountOf(key));
  return roomFilteredOf(key).slice((p - 1) * pageSize.value, p * pageSize.value);
}
function visibleRoomColumns(key: RoomTableKey): RoomColumnDef[] {
  return ROOM_TABLE_DEFS[key].columns.filter((c) => roomVisible[key].includes(c.key));
}
function roomCellClass(align?: RoomColumnDef['align']): string {
  return align === 'num' ? 'cell-num' : align === 'dict' ? 'cell-dict' : 'cell-text';
}
/** 房间附件文件图标：与楼宇附件一致，按扩展名区分图片/文档 */
function roomAttachIconType(row: RoomRow): 'img' | 'file' {
  const ext = String(row.format ?? '').toLowerCase();
  return ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'].includes(ext) ? 'img' : 'file';
}
function roomCellText(row: RoomRow, col: RoomColumnDef, index: number, key: RoomTableKey, withSymbol = true): string {
  if (col.key === 'index' || col.key === 'idx') return String((Math.min(roomPage[key], roomPageCountOf(key)) - 1) * pageSize.value + index + 1);
  const v = String(row[col.key] ?? '');
  return withSymbol && key === 'roomAsset' && MONEY_FIELD_KEYS.has(col.key) ? moneyText(v) : v;
}
function roomFilterOptions(key: RoomTableKey): string[] {
  const fk = roomViewOf(key).filterKey;
  return [...new Set(roomRawRowsOf(key).map((r) => String(r[fk] ?? '').trim()).filter(Boolean))];
}
function resetRoomQuery(key: RoomTableKey): void {
  roomQuery[key].keyword = '';
  roomQuery[key].filter = '';
  roomPage[key] = 1;
}
watch(() => ROOM_TABLE_KEYS.map((k) => roomFilteredOf(k).length), () => {
  for (const k of ROOM_TABLE_KEYS) roomPage[k] = 1;
});
watch(pageSize, () => { for (const k of ROOM_TABLE_KEYS) roomPage[k] = 1; });

/** 房间表格导出：导出当前筛选结果的可见列，零依赖 SpreadsheetML .xls */
function exportRoomExcel(key: RoomTableKey): void {
  const room = selectedRoom.value;
  if (!room) return;
  const view = roomViewOf(key);
  // 操作列是按钮、勾选列是控件，均不导出为数据列
  const cols = visibleRoomColumns(key).filter((c) => c.key !== 'op' && c.key !== 'check');
  const rows = roomFilteredOf(key);
  const esc = xmlEscape;
  const headerRow = `<Row>${cols.map((c) => `<Cell><Data ss:Type="String">${esc(c.label)}</Data></Cell>`).join('')}</Row>`;
  const dataRows = rows.map((r, i) => `<Row>${cols.map((c) => `<Cell><Data ss:Type="String">${esc(roomCellText(r, c, i, key, false))}</Data></Cell>`).join('')}</Row>`).join('');
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Worksheet ss:Name="${esc(view.title)}"><Table>
<Row><Cell><Data ss:Type="String">${esc(`${room.building} · ${room.roomNo} · ${view.title}`)}</Data></Cell><Cell><Data ss:Type="String">导出时间：${esc(stamp)}</Data></Cell></Row>
${headerRow}
${dataRows}
</Table></Worksheet>
</Workbook>`;
  const blob = new Blob(['\ufeff', xml], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${room.roomNo}_${view.tab}.xls`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  ElMessage.success(`${view.tab}已导出（${rows.length} 条）`);
}

function colOn(cols: string[], key: string): boolean { return cols.includes(key); }
function toggleColumn(defs: ColumnDef[], cols: string[], key: string): void {
  const def = defs.find((d) => d.key === key);
  if (!def || def.fixed) return;
  cols.splice(0, cols.length, ...(cols.includes(key) ? cols.filter((k) => k !== key) : defs.filter((d) => d.key === key || cols.includes(d.key)).map((d) => d.key)));
}
function selectAllColumns(defs: ColumnDef[], cols: string[]): void {
  cols.splice(0, cols.length, ...defs.map((d) => d.key));
}
function resetColumns(defs: ColumnDef[], cols: string[], storageKey: string): void {
  try { localStorage.removeItem(storageKey); } catch { /* 忽略存储不可用 */ }
  cols.splice(0, cols.length, ...defs.map((d) => d.key));
}
watch(attachVisibleCols, (v) => { try { localStorage.setItem(ATTACH_COLS_KEY, JSON.stringify(v)); } catch { /* 忽略 */ } }, { deep: true });
watch(assetVisibleCols, (v) => { try { localStorage.setItem(ASSET_COLS_KEY, JSON.stringify(v)); } catch { /* 忽略 */ } }, { deep: true });
watch(floorVisibleCols, (v) => { try { localStorage.setItem(FLOOR_COLS_KEY, JSON.stringify(v)); } catch { /* 忽略 */ } }, { deep: true });
watch(changeVisibleCols, (v) => { try { localStorage.setItem(CHANGE_COLS_KEY, JSON.stringify(v)); } catch { /* 忽略 */ } }, { deep: true });
// 点击面板外部关闭
function onDocClickForColPanel(e: MouseEvent): void {
  if (!(e.target as HTMLElement)?.closest?.('.col-picker, .col-picker__panel')) colPanel.value = null;
}


// ---- 附件查询：文件名关键词 + 附件分类筛选 ----
const attachKeyword = ref('');
const attachTypeFilter = ref('');
const attachTypeOptions = ['图片', 'CAD 图纸', '文档', '表格'];
const filteredAttachments = computed<AttachmentItem[]>(() => {
  const kw = attachKeyword.value.trim().toLowerCase();
  const tf = attachTypeFilter.value;
  return attachmentList.value.filter((a) =>
    (!kw || a.name.toLowerCase().includes(kw)) && (!tf || a.typeLabel === tf)
  );
});
/** 附件分页：筛选结果按每页条数切片，筛选/删除变化后回到第一页 */
const attachPage = ref(1);
const attachPageCount = computed(() => Math.max(1, Math.ceil(filteredAttachments.value.length / pageSize.value)));
const pagedAttachments = computed(() => filteredAttachments.value.slice(
  (attachPage.value - 1) * pageSize.value, attachPage.value * pageSize.value,
));
watch(filteredAttachments, () => { attachPage.value = 1; });

/** 重置查询：清空关键词与类型筛选 */
function resetAttachQuery(): void {
  attachKeyword.value = '';
  attachTypeFilter.value = '';
}

// ---- 附件勾选 / 删除（示例数据：仅本次页面生效，刷新还原） ----
/** 全选框：只针对当前页，且保持其他页/其他筛选结果的勾选不变 */
const allPageSelected = computed(() => {
  const rows = pagedAttachments.value;
  return rows.length > 0 && rows.every((a) => selectedAttachNames.value.includes(a.name));
});
function onSelectAll(e: Event): void {
  const checked = (e.target as HTMLInputElement).checked;
  const names = pagedAttachments.value.map((a) => a.name);
  selectedAttachNames.value = checked
    ? [...new Set([...selectedAttachNames.value, ...names])]
    : selectedAttachNames.value.filter((n) => !names.includes(n));
}
function onSelectOne(e: Event, name: string): void {
  const checked = (e.target as HTMLInputElement).checked;
  selectedAttachNames.value = checked
    ? [...new Set([...selectedAttachNames.value, name])]
    : selectedAttachNames.value.filter((n) => n !== name);
}
async function deleteAttachments(names: string[]): Promise<void> {
  const targets = names.filter((n) => attachmentList.value.some((a) => a.name === n));
  if (!targets.length) return;
  try {
    await ElMessageBox.confirm(
      `确定删除 ${targets.length} 个附件吗？\n\n示例附件的删除仅在本次页面生效，刷新后还原；不会删除服务器上的任何文件。`,
      targets.length > 1 ? '批量删除附件 - 二次确认' : '删除附件 - 二次确认',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    );
  } catch {
    return; // 用户取消，不删除
  }
  const removed = new Set(targets);
  attachmentList.value = attachmentList.value.filter((a) => !removed.has(a.name));
  selectedAttachNames.value = selectedAttachNames.value.filter((n) => !removed.has(n));
  ElMessage.success(`已删除 ${targets.length} 个附件（本次页面生效，刷新后还原）`);
}

/** 资产信息：按建筑面积测算的示例资产卡片（抽成函数供首页全局资产索引复用同一口径） */
function makeAssetSummary(p: BuildingProps) {
  const area = Number(p.buildingArea) || 0;
  const unitPrice = 8000; // 元/㎡（示例）
  const original = area * unitPrice;
  const codeSeed = p.name ? [...p.name].reduce((s, c) => s + c.charCodeAt(0), 0) : 0;
  return {
    code: 'GD-' + String(codeSeed).padStart(6, '0'),
    category: '房屋构筑物',
    original,
    net: Math.round(original * 0.82),
    life: 50,
    status: '在用',
  };
}
const assetSummary = computed(() => makeAssetSummary(selectedProps.value));

/** 资产信息：指定楼栋的资产明细清单（示例测算，按资产大类拆成多条） */
interface AssetDetailRow {
  code: string;
  name: string;
  category: string;
  spec: string;
  count: number;
  original: number;
  net: number;
  status: string;
  date: string;
  // 弹窗扩展字段（表格未展示，供查看/修改弹窗使用）
  brand: string;
  unit: string;
  method: string;
  supplier: string;
  warranty: string;
  dept: string;
  keeper: string;
  location: string;
  remark: string;
}
/** 改为可变列表，支持操作列/批量删除；切换楼宇重建，刷新还原 */
const selectedAssetCodes = ref<string[]>([]);
function buildAssetDetailRows(p: BuildingProps, summary = makeAssetSummary(p)): AssetDetailRow[] {
  const total = summary.original;
  const completed = String(p.completionDate || '2015-09-18');
  const year = Number(completed.slice(0, 4)) || 2015;
  const dept = String(p.managementDept || '资产管理处');
  const keeper = String(p.department || dept);
  // 专用设备按楼栋业务类型派生：实验室配仪器、图书馆配书架、训练馆配器材，避免所有楼一套模板
  const equipByBiz: Record<string, { name: string; spec: string; count: number; brand: string; supplier: string; warranty: string; remark: string }> = {
    teaching: { name: '多媒体教学设备', spec: '投影/智慧屏', count: 18, brand: '希沃', supplier: '教育装备有限公司', warranty: '3 年', remark: '按教室数量配置，支持智慧教学。' },
    lab: { name: '实验实训设备', spec: '教学仪器', count: 24, brand: '国产', supplier: '教学仪器供应中心', warranty: '3 年', remark: '按专业实训课程配置。' },
    library: { name: '图书阅览设备', spec: '书架/阅览桌椅', count: 36, brand: '国产', supplier: '图书馆设备供应中心', warranty: '8 年', remark: '与馆藏及阅览座位数量匹配。' },
    sports: { name: '体育训练器材', spec: '训练器械成套', count: 16, brand: '国产', supplier: '体育器材供应中心', warranty: '5 年', remark: '按训练项目配置。' },
    life: { name: '生活服务设备', spec: '床柜/厨房设备', count: 28, brand: '国产', supplier: '省直机关物资供应中心', warranty: '5 年', remark: '按住宿或供餐规模配置。' },
    other: { name: '通用设备', spec: '办公设备成套', count: 12, brand: '国产', supplier: '信息技术有限公司', warranty: '3 年', remark: '按日常办公需要配置。' },
  };
  const equip = equipByBiz[resolveBizCategory(p).id] ?? equipByBiz.other;
  const defs = [
    { name: `${p.name} 主体建筑`, category: '房屋建筑物', spec: String(p.structureType || '框架结构'), count: 1, ratio: 0.86, netRatio: 0.82, status: '在用', date: completed,
      brand: '不适用', unit: '栋', method: '自建', supplier: '不适用', warranty: '设计使用年限 50 年', dept, keeper, location: p.name, remark: '主体建筑，含土建及安装工程。' },
    { name: `${p.name} 配电设备`, category: '通用设备', spec: '低压配电柜', count: 4, ratio: 0.07, netRatio: 0.65, status: '在用', date: `${year + 2}-05-20`,
      brand: '正泰', unit: '台', method: '公开招标', supplier: '电气设备有限公司', warranty: '5 年', dept, keeper: `${dept} 水电管理岗`, location: `${p.name} 配电室`, remark: '含配电柜及配套设施。' },
    { name: `${p.name} ${equip.name}`, category: '专用设备', spec: equip.spec, count: equip.count, ratio: 0.05, netRatio: 0.58, status: '在用', date: `${year + 4}-11-03`,
      brand: equip.brand, unit: '套', method: '协议供货', supplier: equip.supplier, warranty: equip.warranty, dept, keeper, location: p.name, remark: equip.remark },
    { name: `${p.name} 办公家具`, category: '家具用具', spec: '桌椅/柜类', count: 30, ratio: 0.02, netRatio: 0.35, status: '部分闲置', date: `${year + 1}-08-15`,
      brand: '国产', unit: '套', method: '询价采购', supplier: '办公家具有限公司', warranty: '5 年', dept, keeper, location: p.name, remark: '部分办公桌椅闲置待调配。' },
  ];
  let used = 0;
  return defs.map((d, i) => {
    // 最后一条取余额，保证明细原值合计=汇总原值（避免四舍五入尾差）
    const original = i === defs.length - 1 ? Math.max(0, total - used) : Math.round(total * d.ratio);
    used += original;
    return {
      code: `${summary.code}-${String(i + 1).padStart(2, '0')}`,
      name: d.name, category: d.category, spec: d.spec, count: d.count,
      original, net: Math.round(original * d.netRatio), status: d.status, date: d.date,
      brand: d.brand, unit: d.unit, method: d.method, supplier: d.supplier, warranty: d.warranty,
      dept: d.dept, keeper: d.keeper, location: d.location, remark: d.remark,
    };
  });
}
const assetDetailRows = ref<AssetDetailRow[]>([]);

watch(
  () => selectedProps.value.name,
  () => {
    assetDetailRows.value = buildAssetDetailRows(selectedProps.value);
    selectedAssetCodes.value = [];
  },
  { immediate: true },
);

// ---- 资产信息查询：名称/编码关键词 + 类别筛选 + 分页 ----
const assetKeyword = ref('');
const assetCategoryFilter = ref('');
const assetCategoryOptions = ['房屋建筑物', '通用设备', '专用设备', '家具用具'];
const filteredAssetRows = computed<AssetDetailRow[]>(() => {
  const kw = assetKeyword.value.trim().toLowerCase();
  const cf = assetCategoryFilter.value;
  return assetDetailRows.value.filter((r) =>
    (!kw || r.name.toLowerCase().includes(kw) || r.code.toLowerCase().includes(kw)) &&
    (!cf || r.category === cf)
  );
});
const assetPage = ref(1);
const assetPageCount = computed(() => Math.max(1, Math.ceil(filteredAssetRows.value.length / pageSize.value)));
const pagedAssetRows = computed(() => filteredAssetRows.value.slice(
  (assetPage.value - 1) * pageSize.value, assetPage.value * pageSize.value,
));
watch(filteredAssetRows, () => { assetPage.value = 1; });
function resetAssetQuery(): void {
  assetKeyword.value = '';
  assetCategoryFilter.value = '';
  assetPage.value = 1;
}

// ---- 弹窗顶部资产查询：同时检索楼宇资产与当前楼栋全部房间资产 ----
interface AssetQueryHit {
  code: string;
  name: string;
  category: string;
  location: string;
  net: number;
  source: 'room' | 'building';
  room: Room | null;
  row: RoomAssetRow | AssetDetailRow;
}
const assetQueryKeyword = ref('');
const assetQueryHits = computed<AssetQueryHit[]>(() => {
  const kw = assetQueryKeyword.value.trim().toLowerCase();
  if (!kw) return [];
  const hit = (fields: unknown[]) => fields.some((v) => String(v ?? '').toLowerCase().includes(kw));
  const hits: AssetQueryHit[] = [];
  for (const row of assetDetailRows.value) {
    if (hit([row.code, row.name, row.category, row.spec, row.dept, row.keeper, row.location])) {
      hits.push({ code: row.code, name: row.name, category: row.category, location: row.location, net: row.net, source: 'building', room: null, row });
    }
  }
  for (const r of roomMgmtAllRooms.value) {
    for (const a of buildRoomAssets(r)) {
      if (hit([a.code, a.name, a.category, a.model, a.dept, a.keeper, a.location, r.roomNo, r.roomName])) {
        hits.push({ code: a.code, name: a.name, category: a.category, location: `${r.roomNo} ${a.location}`.trim(), net: parseAssetAmount(a.net), source: 'room', room: r, row: a });
      }
    }
  }
  return hits;
});
const assetQueryShown = computed(() => assetQueryHits.value.slice(0, 8));
/** 命中结果直接打开对应资产详情；房间资产同时把房间上下文切过去 */
function openAssetQueryHit(h: AssetQueryHit): void {
  if (h.source === 'room' && h.room) {
    cancelRoomTabEdit();
    selectedRoom.value = h.room;
    roomDetailAssets.value = buildRoomAssets(h.room);
    activeBuildingTab.value = '房间管理';
    openAssetDetail(h.row as RoomRow, 'view', 'room');
  } else {
    // 楼宇资产：打开独立资产详情弹窗（与房间资产同款）
    activeBuildingTab.value = '楼宇详情';
    detailTab.value = '资产信息';
    openAssetDetail(h.row as RoomRow, 'view', 'building');
  }
}
function openFirstAssetQueryHit(): void {
  const first = assetQueryShown.value[0];
  if (first) openAssetQueryHit(first);
}

// ---- 资产勾选 / 删除（与附件一致：全选当前页，跨页勾选保留） ----
const allAssetPageSelected = computed(() => {
  const rows = pagedAssetRows.value;
  return rows.length > 0 && rows.every((r) => selectedAssetCodes.value.includes(r.code));
});
function onSelectAllAsset(e: Event): void {
  const checked = (e.target as HTMLInputElement).checked;
  const codes = pagedAssetRows.value.map((r) => r.code);
  selectedAssetCodes.value = checked
    ? [...new Set([...selectedAssetCodes.value, ...codes])]
    : selectedAssetCodes.value.filter((c) => !codes.includes(c));
}
function onSelectOneAsset(e: Event, code: string): void {
  const checked = (e.target as HTMLInputElement).checked;
  selectedAssetCodes.value = checked
    ? [...new Set([...selectedAssetCodes.value, code])]
    : selectedAssetCodes.value.filter((c) => c !== code);
}

/** 楼宇资产「查看」：打开独立资产详情弹窗，避免表格内展开造成拥挤 */
function viewAsset(row: AssetDetailRow): void {
  openAssetDetail(row as unknown as RoomRow, 'view', 'building');
}
function editAsset(row: AssetDetailRow): void {
  openAssetDetail(row as unknown as RoomRow, 'edit', 'building');
}

/** 资产删除：支持单条（操作列）与多条（批量），示例数据仅本次页面生效，带二次确认 */
async function deleteAssets(codes: string[]): Promise<void> {
  const targets = codes.filter((c) => assetDetailRows.value.some((r) => r.code === c));
  if (!targets.length) return;
  try {
    await ElMessageBox.confirm(
      `确定删除 ${targets.length} 条资产吗？\n\n示例数据的删除仅在当前页面生效，刷新后还原；不会删除资产系统中的任何记录。`,
      targets.length > 1 ? '批量删除资产 - 二次确认' : '删除资产 - 二次确认',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    );
  } catch {
    return;
  }
  const removed = new Set(targets);
  assetDetailRows.value = assetDetailRows.value.filter((r) => !removed.has(r.code));
  selectedAssetCodes.value = selectedAssetCodes.value.filter((c) => !removed.has(c));
  // 若删除的正是当前弹窗里查看的楼宇资产，顺手关掉弹窗，避免展示已删数据
  if (assetModalOpen.value && assetModalSource.value === 'building' && assetModalRow.value && removed.has(String(assetModalRow.value.code ?? ''))) {
    closeRoomAssetDetail();
  }
  ElMessage.success(`已删除 ${targets.length} 条资产（本次页面生效，刷新后还原）`);
}

/** 楼栋资产：按字段分块展示（示例数据，按楼宇信息派生） */
const buildingAssetForm = computed(() => {
  const p = selectedProps.value;
  const a = assetSummary.value;
  const code = a.code;
  const seed = Number(code.replace(/\D/g, '')) || 1;
  const pad = (n: number) => String(n).padStart(2, '0');
  const builtYear = 2010 + (seed % 12);
  const fields = [
    { label: '资产编号', value: code },
    { label: '资产名称', value: `${p.name} 房产` },
    { label: '数量', value: '1 处' },
    { label: '总价', value: `${moneyText(a.original.toLocaleString())} 元` },
    { label: '购置日期', value: `${builtYear}-${pad(seed % 12 + 1)}-${pad(seed % 27 + 1)}` },
    { label: '使用单位', value: p.managementDept || p.department || '—' },
    { label: '使用人', value: `${p.name}管理部门` },
    { label: '存放地点', value: `${p.campus || '校本部'} · ${p.name}` },
    { label: '二级国标分类', value: '0101' },
    { label: '二级国标分类名称', value: '房屋及构筑物' },
    { label: '采购组织形式', value: '政府集中采购' },
    { label: '设备来源', value: '财政拨款' },
    { label: '房间面积', value: `${(Number(p.usableArea) || Number(p.buildingArea) || 0).toLocaleString()} ㎡` },
    { label: '权属证号', value: `房权证字第 ${code} 号` },
    { label: '建成年份', value: String(builtYear) },
    { label: '竣工日期', value: `${builtYear}-${pad(seed % 12 + 1)}-${pad(seed % 27 + 1)}` },
    { label: '取得日期', value: `${builtYear + 1}-${pad(seed % 12 + 1)}-${pad(seed % 27 + 1)}` },
    { label: '验收日期', value: `${builtYear + 1}-${pad(seed % 12 + 1)}-${pad(seed % 27 + 2)}` },
    { label: '投入使用日期', value: `${builtYear + 1}-${pad(seed % 12 + 2)}-${pad(seed % 27 + 1)}` },
    { label: '入账形式', value: '直接入账' },
  ];
  // 按语义分块，保持用户给出的字段顺序不变
  const groups = [
    { title: '资产基本信息', labels: ['资产编号', '资产名称', '数量', '总价', '购置日期'] },
    { title: '使用与存放', labels: ['使用单位', '使用人', '存放地点'] },
    { title: '分类与来源', labels: ['二级国标分类', '二级国标分类名称', '采购组织形式', '设备来源'] },
    { title: '面积与权属', labels: ['房间面积', '权属证号'] },
    { title: '日期与入账', labels: ['建成年份', '竣工日期', '取得日期', '验收日期', '投入使用日期', '入账形式'] },
  ];
  return groups.map((g) => ({
    title: g.title,
    fields: fields.filter((f) => g.labels.includes(f.label)),
  }));
});

/** 原「楼栋资产」独有字段并入主体建筑详情；竣工日期/面积/建成年份/产权/部门等已见于基础信息，不再重复 */
const buildingAssetExtraFields = computed(() => {
  const keep = ['二级国标分类', '二级国标分类名称', '采购组织形式', '设备来源', '权属证号', '入账形式'];
  return buildingAssetForm.value.flatMap((s) => s.fields).filter((f) => keep.includes(f.label));
});

interface FloorRow {
  /** 楼栋名称（不可修改） */
  buildingName: string;
  /** 楼层名称 */
  floorName: string;
  /** 编码 */
  code: string;
  /** 图形标识 */
  graphicMark: string;
  /** 楼层号 */
  floorNo: number;
  /** 楼层CAD文件名 */
  cadFile: string;
  /** CAD上传时间 */
  cadTime: string;
}

/** 楼层信息：按总层数生成示例数据；改为可变列表支持新增/修改/删除，切换楼宇重建 */
const floorRows = ref<FloorRow[]>([]);
function buildFloorRows(p: BuildingProps): FloorRow[] {
  const total = p.totalFloors || 0;
  if (!total) return [];
  const seed = [...p.name].reduce((s, c) => s + c.charCodeAt(0), 0);
  const prefix = String(seed).padStart(6, '0');
  const year = Number(String(p.completionDate || '').slice(0, 4)) || 2015;
  const floorLabels: Record<string, string> = {
    教学用房: '教学层', 办公用房: '办公层', 实验实训用房: '实验层',
    图书阅览用房: '阅览层', 体育训练用房: '训练层',
    生活服务用房: '生活层', 餐饮服务用房: '餐饮层',
  };
  return Array.from({ length: total }, (_, i) => {
    const no = i + 1;
    // 图形标识取该层实际房间的主流用途，并带上真实房间数，和房间管理列表可对上
    const rooms = roomsOf(p.name).filter((r) => r.floor === no);
    const counts: Record<string, number> = {};
    for (const r of rooms) counts[String(r.purpose || '')] = (counts[String(r.purpose || '')] || 0) + 1;
    const main = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
    const mark = rooms.length ? `${floorLabels[main] || '综合层'}(${rooms.length}间)` : '待启用';
    return {
      buildingName: p.name,
      floorName: `${no}F`,
      code: `FL-${prefix}-${String(no).padStart(2, '0')}`,
      graphicMark: mark,
      floorNo: no,
      cadFile: `${p.name}${no}层平面图.dwg`,
      cadTime: `${year + 2}-${String((no % 12) + 1).padStart(2, '0')}-${String((no % 27) + 1).padStart(2, '0')}`,
    };
  });
}
watch(
  () => selectedProps.value.name,
  () => {
    floorRows.value = buildFloorRows(selectedProps.value);
    floorPage.value = 1;
    selectedFloorCodes.value = [];
    // 切换楼宇时退出行内编辑，避免草稿与数据错行
    floorEditingRow.value = null;
    floorEditingIsNew.value = false;
    floorEditError.value = '';
  },
);

// ---- 楼层查询：楼层名称/编码/楼栋关键词 + 图形标识筛选 ----
const floorKeyword = ref('');
const floorMarkFilter = ref('');
const floorMarkOptions = computed(() => [...new Set(floorRows.value.map((r) => r.graphicMark).filter(Boolean))]);
const filteredFloorRows = computed<FloorRow[]>(() => {
  const kw = floorKeyword.value.trim().toLowerCase();
  const mark = floorMarkFilter.value;
  return floorRows.value.filter((r) =>
    (!kw || [r.buildingName, r.floorName, r.code, r.cadFile].some((v) => v.toLowerCase().includes(kw))) &&
    (!mark || r.graphicMark === mark)
  );
});
function resetFloorQuery(): void {
  floorKeyword.value = '';
  floorMarkFilter.value = '';
  floorPage.value = 1;
}

// ---- 楼层分页 ----
const floorPage = ref(1);
const floorPageCount = computed(() => Math.max(1, Math.ceil(filteredFloorRows.value.length / pageSize.value)));
const pagedFloorRows = computed(() => filteredFloorRows.value.slice(
  (floorPage.value - 1) * pageSize.value, floorPage.value * pageSize.value,
));
// ---- 楼层勾选（全选当前页，跨页保留），与附件/资产一致 ----
const selectedFloorCodes = ref<string[]>([]);
const allFloorPageSelected = computed(() => {
  const rows = pagedFloorRows.value;
  return rows.length > 0 && rows.every((r) => selectedFloorCodes.value.includes(r.code));
});
function onSelectAllFloor(e: Event): void {
  const checked = (e.target as HTMLInputElement).checked;
  const codes = pagedFloorRows.value.map((r) => r.code);
  selectedFloorCodes.value = checked
    ? [...new Set([...selectedFloorCodes.value, ...codes])]
    : selectedFloorCodes.value.filter((c) => !codes.includes(c));
}
function onSelectOneFloor(e: Event, code: string): void {
  const checked = (e.target as HTMLInputElement).checked;
  selectedFloorCodes.value = checked
    ? [...new Set([...selectedFloorCodes.value, code])]
    : selectedFloorCodes.value.filter((c) => c !== code);
}
/** 行数变化后把当前页收敛到有效范围（新增跳末页、删除防空页） */
function clampFloorPage(): void {
  const max = Math.max(1, Math.ceil(filteredFloorRows.value.length / pageSize.value));
  if (floorPage.value > max) floorPage.value = max;
}

/** 切换每页条数时，各表格都回到第 1 页，避免停在不存在的页码 */
watch(pageSize, () => {
  attachPage.value = 1;
  assetPage.value = 1;
  floorPage.value = 1;
  changePage.value = 1;
});

// ---- 楼层行内新增 / 修改（不打开弹窗，直接在表格里改） ----
const floorEditingRow = ref<FloorRow | null>(null); // 正在编辑的行（null=无）
const floorEditingIsNew = ref(false);               // 该行是否为「新增」产生的临时行
const floorDraft = reactive({ floorName: '', code: '', graphicMark: '', floorNo: 0 });
const floorEditError = ref('');

function openFloorCreate(): void {
  if (floorEditingRow.value) cancelFloorEdit(); // 先收起上一行
  resetFloorQuery(); // 清空筛选，保证新增行立刻可见
  floorEditError.value = '';
  const p = selectedProps.value;
  const row: FloorRow = {
    buildingName: p.name,
    floorName: '',
    code: `FL-${String([...p.name].reduce((s, c) => s + c.charCodeAt(0), 0)).padStart(6, '0')}-${String(floorRows.value.length + 1).padStart(2, '0')}`,
    graphicMark: '标准层',
    floorNo: floorRows.value.length + 1,
    cadFile: '',
    cadTime: '',
  };
  floorRows.value.push(row);
  floorEditingRow.value = row;
  floorEditingIsNew.value = true;
  Object.assign(floorDraft, { floorName: '', code: row.code, graphicMark: row.graphicMark, floorNo: row.floorNo });
  // 跳到新增行所在页，保证用户能立刻看到
  floorPage.value = Math.max(1, Math.ceil(floorRows.value.length / pageSize.value));
}

function editFloor(row: FloorRow): void {
  if (floorEditingRow.value && floorEditingRow.value !== row) cancelFloorEdit();
  floorEditError.value = '';
  floorEditingRow.value = row;
  floorEditingIsNew.value = false;
  Object.assign(floorDraft, {
    floorName: row.floorName, code: row.code,
    graphicMark: row.graphicMark, floorNo: row.floorNo,
  });
}

/** 取消编辑：新增行直接移除，修改行丢弃草稿（原数据从未改动） */
function cancelFloorEdit(): void {
  const row = floorEditingRow.value;
  const wasNew = floorEditingIsNew.value;
  floorEditingRow.value = null;
  floorEditingIsNew.value = false;
  floorEditError.value = '';
  if (wasNew && row) {
    floorRows.value = floorRows.value.filter((r) => r !== row);
    clampFloorPage();
  }
}

/** 保存编辑：校验后把草稿写回该行，操作列恢复为「上传CAD/修改/删除」 */
function saveFloorEdit(): void {
  const row = floorEditingRow.value;
  if (!row) return;
  if (!floorDraft.floorName.trim()) { floorEditError.value = '楼层名称不能为空'; return; }
  if (!floorDraft.code.trim()) { floorEditError.value = '编码不能为空'; return; }
  if (floorRows.value.some((r) => r !== row && r.code === floorDraft.code.trim())) {
    floorEditError.value = '编码已存在，请更换'; return;
  }
  const wasNew = floorEditingIsNew.value;
  row.floorName = floorDraft.floorName.trim();
  row.code = floorDraft.code.trim();
  row.graphicMark = floorDraft.graphicMark;
  row.floorNo = Number(floorDraft.floorNo) || row.floorNo;
  floorEditingRow.value = null;
  floorEditingIsNew.value = false;
  floorEditError.value = '';
  ElMessage.success(wasNew ? '已新增楼层（本次页面生效，刷新后还原）' : '已保存修改（本次页面生效，刷新后还原）');
}

/**
 * 导入图纸：打开真实的 DXF 导入向导（DxfImport），并预填当前行所属楼栋。
 * 不再用文件输入取假文件名——真正的文件上传、编码/单位推断、配准、匹配、入库
 * 全部由 DxfImport 完成，避免"点了上传却什么都没存"的误导。
 */
function uploadFloorCad(row: FloorRow): void {
  floorPlanBuilding.value = row.buildingName || selectedKey.value;
  dxfImportVisible.value = true;
}

/**
 * DxfImport 入库成功回调：把真实 DXF 文件名与导入日期回写到楼层表格对应行，
 * 使"CAD文件/上传时间"列反映真实导入结果（仅当前页面示例数据生效，刷新后以 store 为准）。
 */
function onImportImported(payload: { buildingName: string; floorIds: string[] }): void {
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  for (const fid of payload.floorIds) {
    // floors 以 floorKey(楼栋#层号) 为键，而事件给的是 floorId(楼栋-F层号)，按 floor.id 反查
    const floor = Object.values(buildingStore.floors).find((f) => f.id === fid);
    if (!floor) continue;
    const row = floorRows.value.find(
      (r) => r.buildingName === floor.buildingName && r.floorNo === floor.floorNo,
    );
    if (!row) continue;
    row.cadFile = floor.dxfFile || row.cadFile;
    row.cadTime = today;
  }
}

/** 删除楼层：带二次确认，示例数据仅本次页面生效 */
async function deleteFloor(row: FloorRow): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `确定删除楼层「${row.floorName}」吗？\n\n示例数据的删除仅在当前页面生效，刷新后还原。`,
      '删除楼层 - 二次确认',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    );
  } catch { return; }
  floorRows.value = floorRows.value.filter((r) => r !== row);
  if (floorEditingRow.value === row) {
    floorEditingRow.value = null;
    floorEditingIsNew.value = false;
  }
  clampFloorPage();
  ElMessage.success('已删除楼层（本次页面生效，刷新后还原）');
}

/** 批量删除楼层：一次确认，移除所有勾选行并清空勾选态 */
async function deleteFloors(codes: string[]): Promise<void> {
  if (!codes.length) return;
  try {
    await ElMessageBox.confirm(
      `确定删除勾选的 ${codes.length} 个楼层吗？\n\n示例数据的删除仅在当前页面生效，刷新后还原。`,
      '批量删除楼层 - 二次确认',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    );
  } catch { return; }
  const removed = new Set(codes);
  floorRows.value = floorRows.value.filter((r) => !removed.has(r.code));
  selectedFloorCodes.value = [];
  if (floorEditingRow.value && removed.has(floorEditingRow.value.code)) {
    floorEditingRow.value = null;
    floorEditingIsNew.value = false;
  }
  clampFloorPage();
  ElMessage.success(`已删除 ${codes.length} 个楼层（本次页面生效，刷新后还原）`);
}

/** 变更记录（示例）：按楼宇信息派生字段，变更时间为普通列（位于变更人之后） */
interface ChangeRecordRow {
  date: string;   // 年月日（仅用于示例数据 key）
  time: string;   // 时分秒（仅用于示例数据 key）
  changeTime: string; // 变更时间 = 年月日 时分秒
  buildingName: string; campus: string; land: string; structure: string;
  buildingArea: string; usableArea: string; sharedArea: string; usableRatio: string;
  cost: string; aboveFloors: string; totalFloors: string; certNo: string;
  builtYear: string; use: string; totalValue: string; propertyNature: string;
  propertyType: string; dangerLevel: string; currentStatus: string; certArea: string;
  certDate: string; activeDate: string; completeDate: string; operator: string;
  operation: string; remark: string;
}
const changeRecords = computed<ChangeRecordRow[]>(() => {
  const p = selectedProps.value;
  const area = Number(p.buildingArea) || 12800;
  const usable = Number(p.usableArea) || Math.round(area * 0.72);
  const floors = p.totalFloors || 6;
  const seed = [...p.name].reduce((s, c) => s + c.charCodeAt(0), 0) || 76508;
  const certNo = `粤房权证字第${String(seed).padStart(6, '0')}号`;
  const cost = Math.round(area * 8000);
  const completed = String(p.completionDate || '2015-09-18');
  const year = Number(completed.slice(0, 4)) || 2015;
  const useLabel: Record<string, string> = {
    teaching: '教学办公', lab: '实验实训', library: '图书阅览',
    sports: '体育训练', life: '生活服务', other: '综合办公',
  };
  // 每条记录共用同一份楼宇快照，但快照值全部来自当前楼栋档案，时间与变更人也随竣工年份派生
  const base = {
    buildingName: p.name,
    campus: p.campus || '主校区',
    land: '教育科研用地',
    structure: String(p.structureType || '框架结构'),
    buildingArea: area.toLocaleString(),
    usableArea: usable.toLocaleString(),
    sharedArea: Math.round(area * 0.06).toLocaleString(),
    usableRatio: '0.72',
    cost: cost.toLocaleString(),
    aboveFloors: String(floors),
    totalFloors: String(floors),
    certNo,
    builtYear: String(year),
    use: useLabel[resolveBizCategory(p).id] ?? '综合办公',
    totalValue: Math.round(cost * 0.94).toLocaleString(),
    propertyNature: '国有',
    propertyType: '自建',
    dangerLevel: 'A级',
    currentStatus: '在用',
    certArea: area.toLocaleString(),
    certDate: completed,
    activeDate: completed,
    completeDate: completed,
  };
  const logs = [
    { date: completed.slice(0, 10), time: '10:30:00', operator: '基建处', operation: '竣工验收', remark: `${p.name} 通过竣工验收并交付 ${p.department || '使用部门'} 使用` },
    { date: `${year}-11-08`, time: '14:20:00', operator: '资产管理处', operation: '资产入账', remark: '完成固定资产入账，建立楼宇资产卡片' },
    { date: `${year + 1}-03-12`, time: '09:15:00', operator: String(p.managementDept || '后勤保障处'), operation: '维修改造', remark: '外立面及屋面防水维修改造' },
    { date: `${year + 2}-06-01`, time: '16:40:00', operator: String(p.department || '教务处'), operation: '用途调整', remark: `部分楼层用途按 ${useLabel[resolveBizCategory(p).id] ?? '综合办公'} 定位重新调整` },
  ];
  return logs.map((l) => ({ ...l, changeTime: `${l.date} ${l.time}`, ...base }));
});

// ---- 变更记录查询：楼栋/变更人/操作/备注关键词 + 操作内容筛选 ----
const changeKeyword = ref('');
const changeOperationFilter = ref('');
const changeOperationOptions = computed(() => [...new Set(changeRecords.value.map((r) => r.operation))]);
const filteredChangeRecords = computed<ChangeRecordRow[]>(() => {
  const kw = changeKeyword.value.trim().toLowerCase();
  const op = changeOperationFilter.value;
  return changeRecords.value.filter((r) =>
    (!kw || [r.buildingName, r.operator, r.operation, r.remark, r.changeTime].some((v) => v.toLowerCase().includes(kw))) &&
    (!op || r.operation === op)
  );
});
function resetChangeQuery(): void {
  changeKeyword.value = '';
  changeOperationFilter.value = '';
  changePage.value = 1;
}

/** 变更记录分页（与其他页共用 pageSize） */
const changePage = ref(1);
const changePageCount = computed(() => Math.max(1, Math.ceil(filteredChangeRecords.value.length / pageSize.value)));
const pagedChangeRecords = computed(() => filteredChangeRecords.value.slice(
  (changePage.value - 1) * pageSize.value, changePage.value * pageSize.value,
));
watch(changeRecords, () => { changePage.value = 1; });

/* 变更记录单元格：沿用「纯数字居右 / 字典值居中 / 字符串居左」口径 */
const CHANGE_NUM_KEYS = new Set([
  'buildingArea', 'usableArea', 'sharedArea', 'usableRatio', 'cost',
  'aboveFloors', 'totalFloors', 'builtYear', 'totalValue', 'certArea',
]);
const CHANGE_DICT_KEYS = new Set([
  'campus', 'land', 'structure', 'use', 'propertyNature', 'propertyType', 'dangerLevel', 'currentStatus',
]);
function changeCellClass(key: string): string {
  if (CHANGE_NUM_KEYS.has(key)) return 'cell-num';
  if (CHANGE_DICT_KEYS.has(key)) return 'cell-dict';
  return 'cell-text';
}
function changeCellText(row: ChangeRecordRow, key: string): string {
  const v = String((row as unknown as Record<string, string>)[key] ?? '');
  return MONEY_FIELD_KEYS.has(key) ? moneyText(v) : v;
}
/** 变更记录固定列：楼栋名称/所在校区靠左，操作列靠右（横向滚动时查看按钮始终可见） */
function changeStickyClass(key: string): Record<string, boolean> {
  return {
    'change-sticky-left': key === 'buildingName' || key === 'campus',
    'change-sticky-right': key === 'op',
  };
}

// ---- 楼宇变更详情弹窗：27 个字段分块只读展示（与房间变更弹窗同款最大化/拖拽） ----
const BUILDING_CHANGE_SECTIONS: RoomChangeSectionDef[] = [
  {
    title: '基本信息',
    fields: [
      { key: 'buildingName', label: '楼栋名称' }, { key: 'campus', label: '所在校区' },
      { key: 'land', label: '所属土地' }, { key: 'structure', label: '楼栋结构' },
      { key: 'use', label: '楼栋用途' }, { key: 'currentStatus', label: '现状' },
      { key: 'builtYear', label: '建成年份' },
    ],
  },
  {
    title: '面积与楼层',
    fields: [
      { key: 'buildingArea', label: '建筑面积(m²)' }, { key: 'usableArea', label: '使用面积(m²)' },
      { key: 'sharedArea', label: '分摊面积(m²)' }, { key: 'usableRatio', label: '使用面积系数' },
      { key: 'certArea', label: '证书载明面积(m²)' }, { key: 'aboveFloors', label: '地上层数' },
      { key: 'totalFloors', label: '总层数' }, { key: 'completeDate', label: '竣工日期' },
      { key: 'activeDate', label: '启用日期' },
    ],
  },
  {
    title: '产权与价值',
    fields: [
      { key: 'certNo', label: '所有权证号' }, { key: 'certDate', label: '办证时间' },
      { key: 'propertyNature', label: '产权性质' }, { key: 'propertyType', label: '产权类型' },
      { key: 'cost', label: '楼栋造价' }, { key: 'totalValue', label: '累计价值(元)' },
      { key: 'dangerLevel', label: '楼栋危险等级' },
    ],
  },
  {
    title: '变更信息',
    fields: [
      { key: 'operator', label: '变更人' }, { key: 'changeTime', label: '变更时间' },
      { key: 'operation', label: '操作内容' }, { key: 'remark', label: '备注', wide: true },
    ],
  },
];
const buildingChangeModalOpen = ref(false);
const buildingChangeModalRow = ref<ChangeRecordRow | null>(null);
const buildingChangeModalMaximized = ref(false);
const buildingChangeModalPos = reactive({ x: 0, y: 0 });
let buildingChangeDrag: { startX: number; startY: number; originX: number; originY: number } | null = null;
function buildingChangeDragReset(): void {
  buildingChangeModalPos.x = 0;
  buildingChangeModalPos.y = 0;
}
function toggleBuildingChangeMax(): void {
  buildingChangeModalMaximized.value = !buildingChangeModalMaximized.value;
  if (buildingChangeModalMaximized.value) buildingChangeDragReset();
}
function onBuildingChangeDragStart(e: MouseEvent): void {
  if (buildingChangeModalMaximized.value || (e.target as HTMLElement)?.closest('button')) return;
  buildingChangeDrag = { startX: e.clientX, startY: e.clientY, originX: buildingChangeModalPos.x, originY: buildingChangeModalPos.y };
  window.addEventListener('mousemove', onBuildingChangeDragMove);
  window.addEventListener('mouseup', onBuildingChangeDragEnd);
}
function onBuildingChangeDragMove(e: MouseEvent): void {
  if (!buildingChangeDrag) return;
  buildingChangeModalPos.x = buildingChangeDrag.originX + (e.clientX - buildingChangeDrag.startX);
  buildingChangeModalPos.y = buildingChangeDrag.originY + (e.clientY - buildingChangeDrag.startY);
}
function onBuildingChangeDragEnd(): void {
  buildingChangeDrag = null;
  window.removeEventListener('mousemove', onBuildingChangeDragMove);
  window.removeEventListener('mouseup', onBuildingChangeDragEnd);
}
function buildingChangeModalDisplay(f: RoomChangeFieldDef): string {
  const row = buildingChangeModalRow.value;
  if (!row) return '—';
  const v = String((row as unknown as Record<string, unknown>)[f.key] ?? '').trim();
  return v ? (MONEY_FIELD_KEYS.has(f.key) ? moneyText(v) : v) : '—';
}
function openBuildingChangeDetail(row: ChangeRecordRow): void {
  buildingChangeModalRow.value = row;
  buildingChangeModalMaximized.value = false;
  buildingChangeDragReset();
  buildingChangeModalOpen.value = true;
}
function closeBuildingChangeDetail(): void {
  buildingChangeModalOpen.value = false;
}

/** 预览：当前均为示例文档，诚实提示（无真实附件接口） */
function previewAttachment(a: AttachmentItem): void {
  ElMessage.warning(a.sample ? '该附件为示例数据，暂无真实文件可预览' : '暂无可预览的文件');
}

/** 下载：当前均为示例文档，诚实提示（无真实附件接口） */
function downloadAttachment(a: AttachmentItem): void {
  ElMessage.warning(a.sample ? '该附件为示例数据，暂无真实文件可下载' : '暂无可下载的文件');
}

/** 导出附件清单：零依赖 SpreadsheetML .xls，导出当前筛选结果 */
function exportAttachmentsExcel(): void {
  const p = selectedProps.value;
  if (!p.name) return;
  const esc = xmlEscape;
  const exportName = shownBuildingName() || p.name;
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const headers = ['序号', '文件名称', '附件分类', '格式', '大小', '上传时间', '是否示例'];
  const headerRow = `<Row>${headers.map((h) => `<Cell><Data ss:Type="String">${esc(h)}</Data></Cell>`).join('')}</Row>`;
  const rows = filteredAttachments.value.map((a, i) => {
    const cells = [String(i + 1), a.name, a.typeLabel, a.format, a.size, a.time, a.sample ? '示例' : '真实'];
    return `<Row>${cells.map((c) => `<Cell><Data ss:Type="String">${esc(c)}</Data></Cell>`).join('')}</Row>`;
  }).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Worksheet ss:Name="附件清单"><Table>
<Row><Cell><Data ss:Type="String">${esc(exportName)} · 附件清单</Data></Cell><Cell><Data ss:Type="String">导出时间：${esc(stamp)}</Data></Cell></Row>
${headerRow}
${rows}
</Table></Worksheet>
</Workbook>`;
  const blob = new Blob(['\ufeff', xml], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${exportName}_附件清单.xls`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  ElMessage.success(`附件清单已导出（${filteredAttachments.value.length} 条）`);
}

/** 导出资产信息：零依赖 SpreadsheetML .xls，导出当前筛选结果 */
function exportAssetInfoExcel(): void {
  const p = selectedProps.value;
  if (!p.name) return;
  const esc = xmlEscape;
  const exportName = shownBuildingName() || p.name;
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const headers = ['资产编号', '资产名称', '资产类别', '规格型号', '数量', '原值（元）', '净值（元）', '使用状态', '取得日期'];
  const headerRow = `<Row>${headers.map((h) => `<Cell><Data ss:Type="String">${esc(h)}</Data></Cell>`).join('')}</Row>`;
  const rows = filteredAssetRows.value.map((r) => {
    const cells = [r.code, r.name, r.category, r.spec, String(r.count), String(r.original), String(r.net), r.status, r.date];
    return `<Row>${cells.map((c) => `<Cell><Data ss:Type="String">${esc(c)}</Data></Cell>`).join('')}</Row>`;
  }).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Worksheet ss:Name="资产信息"><Table>
<Row><Cell><Data ss:Type="String">${esc(exportName)} · 资产信息</Data></Cell><Cell><Data ss:Type="String">导出时间：${esc(stamp)}</Data></Cell></Row>
${headerRow}
${rows}
</Table></Worksheet>
</Workbook>`;
  const blob = new Blob(['\ufeff', xml], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${exportName}_资产信息.xls`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  ElMessage.success(`资产信息已导出（${filteredAssetRows.value.length} 条）`);
}

/** 导出楼栋资产：按分块表单的 20 个字段，每块一个工作表（字段/值两列） */
function exportBuildingAssetExcel(): void {
  const p = selectedProps.value;
  if (!p.name) return;
  const esc = xmlEscape;
  const exportName = shownBuildingName() || p.name;
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const sheets = buildingAssetForm.value.map((sec) => {
    const rows = sec.fields.map((f) => {
      const label = esc(f.label);
      const value = esc(f.value);
      return `<Row><Cell><Data ss:Type="String">${label}</Data></Cell><Cell><Data ss:Type="String">${value}</Data></Cell></Row>`;
    }).join('');
    return `<Worksheet ss:Name="${esc(sec.title)}"><Table>
      <Row><Cell><Data ss:Type="String">${esc(exportName)} · ${esc(sec.title)}</Data></Cell><Cell><Data ss:Type="String">导出时间：${esc(stamp)}</Data></Cell></Row>
      <Row><Cell><Data ss:Type="String">字段</Data></Cell><Cell><Data ss:Type="String">值</Data></Cell></Row>
      ${rows}
      </Table></Worksheet>`;
  }).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
${sheets}
</Workbook>`;
  const blob = new Blob(['\ufeff', xml], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${exportName}_楼栋资产.xls`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  ElMessage.success('楼栋资产已导出为 Excel');
}

// ---------------------------------------------------------------------------
// 楼盘表模式
// ---------------------------------------------------------------------------
function enterRoomMode() {
  if (!selected.value || selected.value.isRoom) return;
  const { name, target } = selected.value;
  const rooms = roomsOf(name);
  scene?.showRooms(target, rooms);
  roomBuilding.value = { name, object: target };
  roomFloors.value = scene?.getRoomFloors() ?? [];
  currentFloor.value = roomFloors.value[0] ?? 1;
  selectedRoom.value = null;
  selected.value = null;
  scene?.clearHighlight();
  viewMode.value = 'room';
}

function exitRoomMode() {
  scene?.clearRooms();
  scene?.highlightRoom(null, 0);
  viewMode.value = 'scene';
  roomBuilding.value = null;
  roomFloors.value = [];
  selectedRoom.value = null;
}

function switchFloor(floor: number) {
  currentFloor.value = floor;
  scene?.setRoomFloor(floor);
  if (viewMode.value === 'allocate') {
    // 分配模式：保留已选房间的高亮
    scene?.setSelectedRooms(new Set(selectedRooms.value.map((r) => r.id)));
  } else {
    selectedRoom.value = null;
    scene?.highlightRoom(null, 0);
  }
}

// ---------------------------------------------------------------------------
// 室内视角
// ---------------------------------------------------------------------------
/** 【待开发·已注释】双击建筑进入室内视角（忽略房间格子/空白）。
 * 恢复室内功能：取消下方函数体注释，并恢复 callbacks 里的 onDoubleClick 注册。 */
function handleDoubleClick(result: PickResult | null) {
  void result; // 入口已关闭，参数保留便于恢复
  // if (!result || result.isRoom) return;
  // selected.value = null;
  // scene?.clearHighlight();
  // scene?.enterIndoorView(result.target);
  // isIndoorView.value = true;
}

function handleEscKey(e: KeyboardEvent) {
  // 测量中按 Enter = 完成（与「完成测量」按钮等效）；输入框内不劫持回车
  if (e.key === 'Enter' && measureActive.value) {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    e.preventDefault();
    completeMeasure();
    return;
  }
  if (e.key === 'Escape') {
    if (orbitMode.value) {
      exitOrbit();
      return;
    }
    if (measureTool.value !== 'none' || measureResult.value) {
      stopMeasure();
      return;
    }
    // 室内视角待开发：以下分支整体注释，保留 else-if 链结构（恢复时取消注释并把 if 改回联用）
    // if (isIndoorView.value) {
    //   scene?.exitIndoorView();
    //   isIndoorView.value = false;
    // } else
    if (buildingChangeModalOpen.value) {
      closeBuildingChangeDetail(); // 楼宇变更详情弹窗在最上层，Esc 先关它
    } else if (changeModalOpen.value) {
      closeRoomChangeDetail(); // 房间变更详情弹窗，Esc 先关它
    } else if (assetModalOpen.value) {
      if (assetModalMode.value === 'edit') {
        assetModalMode.value = 'view'; // 编辑中按 Esc 先退出编辑，不关闭弹窗
      } else {
        closeRoomAssetDetail(); // 资产详情弹窗在最上层，Esc 先关它
      }
    } else if (roomTabOpen.value) {
      if (roomTabEditing.value) {
        cancelRoomTabEdit(); // 编辑中按 Esc 先退出编辑，不关闭弹窗
      } else {
        closeRoomTabDetail(); // 房间详情弹窗在最上层，Esc 先关它
      }
    } else if (viewMode.value === 'allocate') {
      exitAllocationMode();
    } else if (detailEditing.value) {
      cancelDetailEdit(); // 编辑中按 Esc 先退出编辑，不关闭弹窗
    } else if (detailOpen.value) {
      closeUnified(); // 统一弹窗：Esc 关掉整个窗口，三个 Tab 一起退出
    }
  }
}

// ---------------------------------------------------------------------------
// 视图切换 & 量算
// ---------------------------------------------------------------------------
function setView(mode: '2.5d' | '3d') {
  // 暂无 2.5D 图/素材：暂时禁用 2.5D 切换（代码保留，素材就绪后即可恢复）。
  // 恢复：删除下面的 if，并按上方待开发占位条注释把 2.5D 按钮接回「视图」组。
  if (mode === '2.5d') return;
  currentView.value = mode;
  isIndoorView.value = false;
  scene?.setMapView(mode); // 内部会处理退出室内；中心/缩放保持不变（定位不丢失）
}

/** 【待开发·已注释】工具栏「室内」按钮原入口。
 * 按钮已置灰不可点，双击进入室内视角的入口也已注释（功能整体关闭，代码保留）。
 * 恢复：取消下方函数体注释，并把按钮接回 @click="toggleIndoor"。 */
function toggleIndoor() {
  // if (isIndoorView.value) {
  //   scene?.exitIndoorView();
  //   isIndoorView.value = false;
  //   currentView.value = '3d';
  //   return;
  // }
  // let target: THREE.Object3D | null =
  //   selected.value && !selected.value.isRoom ? (selected.value.target as THREE.Object3D) : null;
  // if (!target && objectList.value.length) target = objectList.value[0].object;
  // if (!target) {
  //   window.alert('请先在场景中点击选中一栋建筑，再进入室内视角');
  //   return;
  // }
  // scene?.enterIndoorView(target);
  // isIndoorView.value = true;
}

// ---------------------------------------------------------------------------
// 视角交互：工具栏「视角」按钮（左右旋转 + 上下俯仰）+ 右下角罗盘
// ---------------------------------------------------------------------------
/** 工具栏「视角」按钮：进入后左键拖动同时旋转与俯仰；与量算互斥（进入会先清掉量算） */
function toggleOrbit(): void {
  const next = !orbitMode.value;
  if (next && (measureTool.value !== 'none' || measureResult.value)) stopMeasure();
  orbitMode.value = next;
  scene?.setOrbitMode(next);
}

/** 退出视角模式（供 Esc / 引导条调用） */
function exitOrbit(): void {
  if (!orbitMode.value) return;
  orbitMode.value = false;
  scene?.setOrbitMode(false);
}

/** 罗盘拖动：以罗盘中心为轴，指针跟随鼠标方位角；地图 bearing 与指针同向 */
let compassDragStart = 0; // 按下时鼠标相对罗盘中心的角度（度）
let compassDragRot = 0; // 按下时的地图 bearing
let compassMoved = false; // 区分「拖动」与「单击回正北」

function compassAngle(e: PointerEvent, el: HTMLElement): number {
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  // 屏幕坐标 y 向下：atan2(dy,dx) 顺时针为正；罗盘 0° 朝上，故 +90
  return (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI + 90;
}

function onCompassDown(e: PointerEvent): void {
  const el = e.currentTarget as HTMLElement;
  compassDragStart = compassAngle(e, el);
  compassDragRot = scene?.getRotation() ?? 0;
  compassMoved = false;
  compassDragging.value = true;
  el.setPointerCapture?.(e.pointerId);
  e.preventDefault();
}

function onCompassMove(e: PointerEvent): void {
  if (!compassDragging.value) return;
  const el = e.currentTarget as HTMLElement;
  let delta = compassAngle(e, el) - compassDragStart;
  // 走最短路径，避免跨 ±180° 时瞬间跳转一整圈
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  if (Math.abs(delta) > 2) compassMoved = true;
  scene?.setRotation(compassDragRot + delta); // 罗盘指针顺时针转 = 北朝右 = bearing 增大
  compassRotation.value = scene?.getRotation() ?? compassDragRot;
}

function onCompassUp(e: PointerEvent): void {
  if (!compassDragging.value) return;
  const el = e.currentTarget as HTMLElement;
  el.releasePointerCapture?.(e.pointerId);
  compassDragging.value = false;
}

/** 罗盘单击（未拖动）：回到初始朝向，和常见地图罗盘「点一下回正北」一致 */
function onCompassClick(): void {
  if (compassMoved) { compassMoved = false; return; }
  scene?.resetRotation();
  compassRotation.value = scene?.getRotation() ?? 0;
}

function startMeasure(mode: 'distance' | 'area') {
  if (orbitMode.value) exitOrbit(); // 量算与视角模式互斥
  measureTool.value = mode; // 高亮保持，直到点击「清除」
  scene?.startMeasure(mode);
}

function completeMeasure() {
  scene?.completeMeasure(); // 结束本次测量，但保持工具高亮（measureTool 不变）
}

function stopMeasure() {
  measureTool.value = 'none';
  scene?.stopMeasure();
}

function formatMeters(m: number): string {
  if (!isFinite(m)) return '0.0 m';
  return `${m.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} m`;
}

function formatArea(s: number): string {
  if (!isFinite(s)) return '0.0 ㎡';
  return `${s.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} ㎡`;
}

// ---------------------------------------------------------------------------
// 分配模式
// ---------------------------------------------------------------------------
const totalArea = computed(() => computeTotalArea(selectedRooms.value));

function enterAllocationMode() {
  if (viewMode.value !== 'room' || !roomBuilding.value) return;
  viewMode.value = 'allocate';
  selectedRoom.value = null;
  selectedRooms.value = [];
  allocResultMessage.value = null;
  allocResultType.value = null;
  scene?.setSelectedRooms(new Set());
}

function exitAllocationMode() {
  viewMode.value = 'room';
  selectedRooms.value = [];
  allocResultMessage.value = null;
  allocResultType.value = null;
  scene?.setSelectedRooms(new Set());
}

function toggleRoomSelection(room: Room) {
  const idx = selectedRooms.value.findIndex((r) => r.id === room.id);
  if (idx >= 0) selectedRooms.value.splice(idx, 1);
  else selectedRooms.value.push(room);
  scene?.setSelectedRooms(new Set(selectedRooms.value.map((r) => r.id)));
}

function removeSelectedRoom(roomId: string) {
  selectedRooms.value = selectedRooms.value.filter((r) => r.id !== roomId);
  scene?.setSelectedRooms(new Set(selectedRooms.value.map((r) => r.id)));
}

async function confirmAllocation(payload: { requestedArea: number; applicant: string }) {
  allocating.value = true;
  allocResultMessage.value = null;
  try {
    const result = await submitAllocation(
      {
        roomIds: selectedRooms.value.map((r) => r.id),
        roomNos: selectedRooms.value.map((r) => r.roomNo),
        totalArea: totalArea.value,
        requestedArea: payload.requestedArea,
        applicant: payload.applicant || undefined,
      },
      config.allocationApiUrl,
    );
    allocResultType.value = result.success ? 'success' : 'error';
    allocResultMessage.value = result.message;

    if (result.success) {
      // 本地更新房间状态为「占用」并刷新格子颜色
      for (const room of selectedRooms.value) {
        room.status = 'occupied';
        scene?.updateRoomStatus(room.id, 'occupied');
      }
      selectedRooms.value = [];
      scene?.setSelectedRooms(new Set());
    }
  } finally {
    allocating.value = false;
  }
}

// ---------------------------------------------------------------------------
// 搜索
// ---------------------------------------------------------------------------
/** silent=true：统计下钻专用——只取楼栋数据给房间管理，地图上任何可见变化都不产生。
 *  不回填搜索框、不飞行、不清高亮；属性面板由 statsDrillIntoRooms 标记在模板里屏蔽。
 *  keepQuery=true：资产路径——定位楼栋但保留用户输入的资产编号/名称，不把搜索框改写成楼名。 */
function selectByName(name: string, silent = false, keepQuery = false) {
  if (!silent) statsDrillIntoRooms.value = false; // 搜索/下拉主动选楼属正常路径，关闭时保留选中态
  clearSearchError(); // 成功选中楼栋即撤销无结果提示
  if (viewMode.value === 'allocate') exitAllocationMode();
  if (viewMode.value === 'room') exitRoomMode();
  const found = objectList.value.find((o) => o.name === name);
  if (!found) return;
  // 回填真实楼名而不是 GLB 数字节点名（如 20 → 搏击馆）。
  // 下拉列表 / 常驻标签 / 属性面板用的都是 displayName，输入框必须保持一致，
  // 否则搜「搏击馆」定位成功后框里会莫名其妙变成「20」。
  // 统计下钻（silent）与资产路径（keepQuery）不回填：前者蒙层背后应为空，
  // 后者用户搜的是资产编号/名称，框里应保留原查询词而不是变成所在楼栋名。
  if (!silent && !keepQuery) searchQuery.value = displayName(name);
  searchFocused.value = false;
  const wp = new THREE.Vector3();
  found.object.getWorldPosition(wp);
  // 用「包围盒中心」作为锚点（约在建筑半高处），避免直接拿对象原点（地面/角落）
  // 导致浮层钉在楼栋基底而非可见楼体上；飞行同样飞到该中心，二者一致。
  const bbox = new THREE.Box3().setFromObject(found.object);
  const anchorPoint = bbox.isEmpty() ? wp : bbox.getCenter(new THREE.Vector3());
  const result: PickResult = {
    object: found.object,
    target: found.object,
    name: found.name,
    point: anchorPoint,
    lngLat: found.lngLat,
    screenX: 0,
    screenY: 0,
    isRoom: false,
  };
  // 注意：保留 result.name 为模型里的「数字节点名」（如 15）；
  // 真实楼栋主键（用于查楼层图 / 属性数据）由 selectedKey 另行归并，避免显示名被改写。
  selected.value = result;
  detailOpen.value = false;
  // 先清空锚点（用兜底位），待相机飞行真正落位（moveend）后再用最新相机重算，
  // 避免用「飞行前旧相机」算出的过期坐标把浮层钉在错误位置。
  panelAnchor.value = null;
  debugAnchor(`搜索定位「${found.name}」`);
  // 统计下钻（silent）：地图上任何可见变化都不应有——搜索路径那套飞行定位与清高亮全部跳过。
  // selected 仍设置（房间管理取数用），但视角/高亮纹丝不动，蒙层背后看不出在定位哪栋楼。
  if (silent) return;
  // 选中不再整栋高亮（用户要求），清掉可能残留的 hover/旧高亮
  scene?.clearHighlight();
  scene?.flyToObjectCenter(found.object, () => {
    // 飞行结束：用落位后的相机重新投影楼栋世界坐标，浮层精准钉在该楼栋旁
    updateAnchors();
    panel.measure();
    debugAnchor(`搜索定位完成「${found.name}」`);
  });
}

/** 首页下拉点资产：先飞到所属楼栋并打开统一弹窗的房间管理，再打开该资产详情 */
function selectGlobalAsset(h: GlobalAssetHit): void {
  clearSearchError();
  const obj = objectList.value.find((o) => o.name === h.objectName);
  if (!obj) return;
  // 先定位楼栋：切换楼宇会重建资产明细并收起旧详情，所以展开必须放在这之后。
  // keepQuery：保留用户搜的资产编号/名称，关掉弹窗后搜索框不会被改写成楼栋名。
  selectByName(obj.name, false, true);
  if (h.source === 'room' && h.room) {
    openUnified('房间管理');
    cancelRoomTabEdit();
    selectedRoom.value = h.room;
    roomDetailAssets.value = buildRoomAssets(h.room);
    openAssetDetail(h.row as RoomRow, 'view', 'room');
  } else {
    // 楼宇资产：打开独立资产详情弹窗（与房间资产同款）
    openUnified('楼宇详情');
    detailTab.value = '资产信息';
    openAssetDetail(h.row as RoomRow, 'view', 'building');
  }
  searchFocused.value = false;
}

function clearSearchError() {
  searchError.value = null;
  searchAlertDismissed.value = false;
}

/** 手动关闭：连即时中性提示一起压住，否则关掉红色错误态后提示会立刻弹回来 */
function dismissSearchAlert() {
  searchError.value = null;
  searchAlertDismissed.value = true;
}

function onSearchInput() {
  // 由 computed 自动过滤；一改动关键词就撤销上一次的错误态 / 关闭状态
  clearSearchError();
  // 选中结果后 searchFocused 会被置 false，但输入框仍保留焦点；
  // 此时继续键入不会再次触发 focus，必须在这里恢复，否则下拉结果不出现。
  searchFocused.value = true;
}

function resetSearch() {
  searchQuery.value = '';
  clearSearchError();
  searchFocused.value = true;
  searchInputRef.value?.focus();
}

function onSearchEnter() {
  const q = searchQuery.value.trim();
  clearSearchError(); // 本次提交重新判定，撤销上一次的错误 / 关闭状态
  if (!filteredObjects.value.length) {
    // 没有楼栋命中但资产命中：回车直接打开第一条资产，和点下拉结果同效
    if (globalAssetHits.value.length) {
      selectGlobalAsset(globalAssetHits.value[0]);
      return;
    }
    // 原来只弹一个 3 秒即消失的轻提示，白色底图上很容易被忽略。
    // 现在改为：搜索框转红色错误态 + 下方红色实底常驻提示（带推荐楼名，可点可关闭）。
    if (q) {
      searchError.value = q;
      searchAlertKey.value += 1;
    }
    return;
  }
  // 优先精确匹配输入；否则取下拉列表首项（已按精确 / 前缀排序）
  const lower = q.toLowerCase();
  // 精确匹配同时认「节点号」和「真实楼名」：框里回填楼名后再按回车不会选错楼
  const exact = filteredObjects.value.find(
    (o) => o.name.toLowerCase() === lower || displayName(o.name).toLowerCase() === lower,
  );
  selectByName((exact ?? filteredObjects.value[0]).name);
}

// ---------------------------------------------------------------------------
// 数据加载
// ---------------------------------------------------------------------------
/** 返回是否成功加载到真实业务数据（首页概览据此标注数据源，避免把示例数据当真实值） */
async function loadBuildingData(): Promise<boolean> {
  const url = config.dataUrl;
  if (!url) return false;
  try {
    const fetched = await fetchBuildingData(url);
    // 演示校区模式：真实 geojson 只覆盖演示楼栋中同名的档案，不引入新楼栋
    //（否则旧的 6 栋业务名会混进来，主校区从 36 变成 42）。
    const merged: BuildingDataMap = { ...DEMO_CAMPUS.buildings };
    for (const [name, props] of Object.entries(fetched)) {
      if (merged[name]) merged[name] = { ...merged[name], ...props, name };
    }
    buildingData.value = applyStoredDetailEdits(merged);
    return true;
  } catch (err) {
    console.warn('[建筑数据] 加载失败，回退示例数据：', err);
    return false;
  }
}

async function loadRoomData(): Promise<boolean> {
  const url = config.roomDataUrl;
  if (!url) return false;
  try {
    const fetched = await fetchRoomData(url);
    // 演示校区模式：真实房间台账只覆盖演示楼栋中同名的房间，不引入新楼栋。
    roomData.value = applyStoredRoomEdits({ ...DEMO_CAMPUS.rooms, ...pickKnownRooms(fetched) });
    return true;
  } catch (err) {
    console.warn('[房间数据] 加载失败，回退演示数据：', err);
    roomData.value = applyStoredRoomEdits(DEMO_CAMPUS.rooms);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------
onMounted(async () => {
  // 浮层定位依赖容器尺寸，必须尽早读取（否则尺寸为 0 会把弹窗夹到页面左上角）
  observeContainer();

  // 并行加载建筑/房间属性数据（不阻塞地图初始化）；两者都成功才标记为真实业务数据源
  Promise.all([loadBuildingData(), loadRoomData()]).then(([b, r]) => {
    businessReady.value = b && r;
  });

  window.addEventListener('keydown', handleEscKey);
  document.addEventListener('click', onDocClickForColPanel);

  const key = import.meta.env.VITE_AMAP_KEY;
  const securityCode = import.meta.env.VITE_AMAP_SECURITY_CODE;

  if (!key || key.includes('填写')) {
    status.value = 'error';
    keyConfigured.value = false;
    errorMessage.value = '未配置高德地图 key';
    return;
  }
  keyConfigured.value = true;

  try {
    status.value = 'loading-amap';
    // 提前发起模型下载（与 await loadAMap 并行），缩短首屏：下载完成后存入缓冲，
    // 高德 GL 就绪后由 MapScene 直接 parse，无需再等网络。
    const modelFetch = fetch(config.modelUrl);
    const AMap = await loadAMap({ key, securityJsCode: securityCode });

    if (!mapContainer.value) return;
    // 自动取景（fitToBuildings + 迭代微调）期间视角会跳变，加载遮罩必须
    // 保持到「模型就绪 && 取景收敛」双条件齐备后才揭开，用户看到的第一个
    // 画面就是最终稳定视角（否则会看到底图 / 模型先跳几下再稳定）。
    let modelReady = false;
    let fitDone = false;
    const tryReveal = (): void => {
      if (modelReady && fitDone && status.value === 'loading-model') {
        status.value = 'ready';
      }
    };
    scene = new MapScene(mapContainer.value, config, {
      onModelProgress: (p) => (modelProgress.value = p),
      onModelStage: (label, done, total) => {
        modelStage.value = label;
        modelStageDone.value = done ?? 0;
        modelStageTotal.value = total ?? 0;
      },
      onModelReady: () => {
        modelReady = true;
        objectList.value = scene?.listObjects() ?? [];
        // 模型概览：从当前 GLB 实时统计（几何/材质/贴图/体积/耗时）
        modelStats.value = scene?.getModelStats() ?? null;
        // 首帧渲染后再刷新一次，renderer.info 的 draw call 才有真实值
        window.setTimeout(() => {
          if (scene) modelStats.value = scene.getModelStats();
        }, 1200);
        // 把 GLB 里真实存在的建筑节点名（0–25）登记进楼栋表，
        // 否则 DXF 第 6 步「确认归属」候选列表里找不到当前选中的建筑。
        buildingStore.registerBuildings(objectList.value.map((o) => o.name));
        tryReveal();
      },
      onFitComplete: () => {
        fitDone = true;
        tryReveal();
      },
      onModelError: () => {
        status.value = 'error';
        errorMessage.value = `GLB 模型加载失败：${config.modelUrl}`;
      },
      onMapError: (err) => {
        status.value = 'error';
        errorMessage.value = `地图初始化失败：${String(err)}`;
      },
      onHover: (result) => {
        hovered.value = result;
        if (viewMode.value === 'allocate') return; // 分配模式仅显示 tooltip
        if (viewMode.value === 'room') {
          // 房间模式：悬停房间格子
          if (result?.isRoom && result.room) scene?.highlightRoom(result.room.id, 0.5);
          else scene?.highlightRoom(null, 0);
          return;
        }
        // 场景模式：悬停建筑（未选中时才应用）。悬停只高亮该楼的楼顶，不改整栋外观。
        // 已有选中楼栋时保留其整栋高亮，不被 hover 覆盖；取消选中后 hover 恢复。
        if (!selected.value) {
          if (result && !result.isRoom) scene?.highlight(result.target, config.hoverColor, true, 0.45);
          else scene?.clearHighlight();
        }
      },
      onSelect: (result) => {
        if (viewMode.value === 'allocate') {
          // 分配模式：点击房间切换选中（跨楼层）
          if (result?.isRoom && result.room) toggleRoomSelection(result.room);
          return;
        }
        if (viewMode.value === 'room') {
          // 房间模式：点击房间 → 详情（浮层锚定到该房间格子）
          if (result?.isRoom && result.room) {
            selectedRoom.value = result.room;
            roomAnchor.value =
              scene?.getRoomScreenPos(result.room.id) ?? { x: result.screenX, y: result.screenY };
            roomDetail.measure();
            scene?.highlightRoom(result.room.id, 0.7);
          } else {
            selectedRoom.value = null;
            roomAnchor.value = null;
            scene?.highlightRoom(null, 0);
          }
          return;
        }
        // 场景模式：点击建筑 → 属性面板（浮层锚定到点击的节点位置）
        if (result && !result.isRoom) {
          statsDrillIntoRooms.value = false; // 用户主动点了楼栋：正常路径，选中的楼栋/搜索框要保留
          // 保留 result.name 为模型「数字节点名」；真实楼栋主键由 selectedKey 另行归并
          selected.value = result;
          detailOpen.value = false;
          // 切换/点击建筑时，关闭可能残留的房间管理面板（避免与属性面板同时出现）
          roomMgmtOpen.value = false;
          panelAnchor.value =
            scene?.projectToScreen(result.point) ?? { x: result.screenX, y: result.screenY };
          panel.measure();
          debugAnchor(`点击「${result.name}」`);
          // 点击选中：整栋柔和高亮（低强度，只叠加发光、保留原贴图细节，避免过曝发白）
          scene?.highlight(result.target, config.highlightColor, false, 0.7);
          scene?.setSelectedBuilding(result.name);
        } else {
          selected.value = null;
          panelAnchor.value = null;
          scene?.clearHighlight();
          scene?.setSelectedBuilding('');
        }
      },
      // 【待开发·已注释】双击进入室内视角：恢复室内功能时取消下行注释
      // onDoubleClick: (result) => handleDoubleClick(result),
      // 量算结果回调：null 表示清除；finished（measuringMode==='none'）时仅保留结果、取消按钮高亮
      onMeasureUpdate: (data) => {
        measureResult.value = data;
        // 打点 / 结束时视角没变，onViewChange 不会触发，这里主动重算一次锚点
        updateAnchors();
      },
      onMeasureActive: (active: boolean) => {
        measureActive.value = active;
      },
      // 地图平移/缩放/旋转/飞行时，让锚定浮层跟随节点，并同步罗盘指针
      onViewChange: () => {
        updateAnchors();
        if (!compassDragging.value) compassRotation.value = scene?.getRotation() ?? 0;
      },
    });

    status.value = 'loading-model';
    // 关键优化：把「下载中的 fetch」直接交给 MapScene，并立即初始化地图。
    // 这样「模型下载」与「高德 WebGL 初始化（软件光栅下最慢的一段）」完全并行，
    // 不再互相等待；MapScene 在 GL 就绪后复用本次下载，不会重复拉取。
    // （旧写法在 scene.init 之前 await modelFetch，等于等模型下完才建地图，串行浪费数秒。）
    scene.setPrefetchFetch(modelFetch.then((r) => r.arrayBuffer()));
    scene.init(AMap);
  } catch (err) {
    status.value = 'error';
    errorMessage.value = `初始化失败：${(err as Error).message}`;
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleEscKey);
  document.removeEventListener('click', onDocClickForColPanel);
  onDetailDragEnd(); // 清理详情弹窗拖拽的全局监听
  onRoomTabDragEnd(); // 清理房间详情弹窗拖拽的全局监听
  unobserveContainer();
  scene?.destroy();
  scene = null;
});
</script>

<style scoped>
.scene-shell {
  position: relative;
  width: 100%;
  height: 100dvh;
  min-height: 480px;
  overflow: hidden;
  background: #0e1420;
}

.scene-map {
  position: absolute;
  inset: 0;
  /* 高德 .amap-container 自带 #f2f2f2 浅灰白底，而 GL 画布是透明的。
     按需渲染时若某帧画布没被完整重绘，纯白底会透出来形成「背景白光闪一下」。
     用与天空/地面接近的渐变兜底，即使出现空帧也不会刺眼地发白。 */
  background: linear-gradient(180deg, #a9c9e6 0%, #c9dded 30%, #e9eef1 58%, #e7e7e5 100%) !important;
}

.scene-overlay {
  position: absolute;
  z-index: 300;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: #dce6f5;
  /* 近不透明：遮罩后面自动取景的视角跳变（缩放/俯仰/平移）完全不可见，
     揭开遮罩时直接呈现最终稳定视角 */
  background: rgba(14, 20, 32, 0.97);
  backdrop-filter: blur(6px);
}
.scene-overlay strong { font-size: 15px; font-weight: 500; }
.scene-overlay .err { color: #f87171; }
.scene-overlay small { color: #8a97ad; font-size: 12px; }

.err-hint {
  max-width: 420px;
  padding: 12px 16px;
  border: 1px solid #33415c;
  border-radius: 6px;
  color: #a7b4c8;
  background: rgba(20, 27, 43, 0.6);
  font-size: 12px;
  line-height: 1.9;
  text-align: left;
}
.err-hint code {
  padding: 1px 6px;
  border-radius: 3px;
  color: #eaf2ff;
  background: #1a2335;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}

.spinner {
  width: 30px;
  height: 30px;
  border: 2px solid #24324a;
  border-top-color: #38bdf8;
  border-radius: 50%;
  animation: spin 0.9s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #34d399;
  box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.15);
}

/* 统计概览触发按钮：占据原标题徽标位置（左上角 top:16px），点击打开校区数据统计弹窗 */
.stats-trigger {
  position: absolute;
  z-index: 120;
  top: 16px;
  left: 16px;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 38px;
  padding: 0 13px;
  border: 1px solid #2d4260;
  border-radius: 20px;
  background: rgba(16, 24, 40, 0.92);
  box-shadow: 0 8px 24px rgba(2, 6, 23, 0.3);
  backdrop-filter: blur(10px);
  color: #e2e8f0;
  font-size: 12.5px;
  cursor: pointer;
  transition: border-color .15s, background .15s, transform .12s;
}
.stats-trigger:hover { border-color: #3d82c4; background: rgba(20, 38, 64, 0.96); transform: translateY(-1px); }
.stats-trigger strong { font-weight: 600; }
.stats-trigger__dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: #34d399; box-shadow: 0 0 0 4px rgba(52, 211, 153, 0.16);
  flex-shrink: 0;
}
.stats-trigger__brief { color: #93a4bd; font-size: 11.5px; }
.stats-trigger__arrow { color: #56b0f0; font-size: 14px; margin-left: 2px; }

/* 首页模型数据概览：左上角、标题徽标下方，可收起 */
.model-stats {
  position: absolute;
  z-index: 120;
  top: 60px;
  left: 16px;
  width: 272px;
  border: 1px solid #24324a;
  border-radius: 10px;
  background: rgba(16, 24, 40, 0.9);
  box-shadow: 0 12px 32px rgba(2, 6, 23, 0.28);
  backdrop-filter: blur(10px);
  overflow: hidden;
}
.model-stats--collapsed { width: auto; }
.model-stats__head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 36px;
  padding: 0 10px;
  border: 0;
  background: transparent;
  color: #e2e8f0;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.model-stats__head:hover { background: rgba(56, 189, 248, 0.08); }
.model-stats__dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #34d399;
  box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.15);
}
.model-stats__brief {
  margin-left: auto;
  color: #94a3b8;
  font-size: 11px;
  white-space: nowrap;
}
.model-stats__caret {
  width: 12px;
  color: #94a3b8;
  font-size: 15px;
  line-height: 1;
  text-align: center;
}
.model-stats__grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 1px;
  background: #24324a;
  border-top: 1px solid #24324a;
}
.model-stats__cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 9px;
  background: rgba(16, 24, 40, 0.94);
}
.model-stats__cell span { color: #94a3b8; font-size: 10px; line-height: 1.25; }
.model-stats__cell b {
  color: #eaf2ff;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
}
.model-stats__warn {
  padding: 6px 10px;
  border-top: 1px solid #f59e0b;
  color: #fcd34d;
  background: rgba(245, 158, 11, 0.12);
  font-size: 10.5px;
}
.model-stats__section {
  padding: 5px 10px 4px;
  border-top: 1px solid #24324a;
}
.model-stats__section-title {
  display: flex;
  align-items: baseline;
  gap: 6px;
  color: #cbd5e1;
  font-size: 11px;
  font-weight: 600;
}
.model-stats__section-title small {
  color: #64748b;
  font-size: 10px;
  font-weight: 400;
}
.model-stats__bars {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  height: 46px;
  margin-top: 4px;
}
.model-stats__bar {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  height: 100%;
}
.model-stats__bar b { color: #eaf2ff; font-size: 10px; font-weight: 600; }
.model-stats__bar i {
  display: block;
  width: 100%;
  max-width: 22px;
  border-radius: 2px 2px 0 0;
  background: linear-gradient(180deg, #38bdf8, #2563eb);
}
.model-stats__bar span { color: #94a3b8; font-size: 9.5px; }
.model-stats__legend {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
}
.model-stats__legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: #b6c4da;
  font-size: 10.5px;
}
.model-stats__legend-item i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}
.model-stats__legend-item b { color: #eaf2ff; font-variant-numeric: tabular-nums; }
.model-stats__actions {
  display: flex;
  border-top: 1px solid #24324a;
}
.model-stats__more,
.model-stats__tech-toggle {
  flex: 1;
  display: block;
  padding: 5px 8px;
  border: 0;
  background: transparent;
  color: #7dd3fc;
  font-size: 10px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}
.model-stats__tech-toggle {
  flex: 0 0 84px;
  border-left: 1px solid #24324a;
  color: #64748b;
  text-align: center;
}
.model-stats__more:hover,
.model-stats__tech-toggle:hover { background: rgba(56, 189, 248, 0.08); }
.model-stats__list {
  max-height: 150px;
  overflow-y: auto;
  border-top: 1px solid #24324a;
  background: rgba(10, 17, 30, 0.5);
}
.model-stats__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid rgba(36, 50, 74, 0.6);
}
.model-stats__row strong { color: #e2e8f0; font-size: 11px; font-weight: 600; }
.model-stats__row span { color: #94a3b8; font-size: 10px; white-space: nowrap; }
.model-stats__types {
  padding: 7px 10px;
  color: #94a3b8;
  font-size: 10px;
  line-height: 1.5;
}
.model-stats__foot {
  padding: 5px 10px;
  border-top: 1px solid #24324a;
  color: #64748b;
  font-size: 10px;
}
.model-stats__tech {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  padding: 8px 10px;
  border-top: 1px solid #24324a;
  color: #94a3b8;
  font-size: 10px;
}

/* 工具栏 */
.toolbar {
  position: absolute;
  z-index: 120;
  top: 16px;
  right: 16px;
}
.toolbar__btn {
  height: 34px;
  padding: 0 14px;
  border: 1px solid #33415c;
  border-radius: 6px;
  color: #c3d0e5;
  background: rgba(20, 27, 43, 0.9);
  font-size: 13px;
  cursor: pointer;
  backdrop-filter: blur(8px);
}
.toolbar__btn:hover { border-color: #38bdf8; color: #eaf2ff; }

/* 室内视角提示 */
.indoor-badge {
  position: absolute;
  z-index: 120;
  top: 60px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 14px;
  border: 1px solid #f59e0b;
  border-radius: 20px;
  color: #ffe7c2;
  background: rgba(20, 27, 43, 0.9);
  font-size: 12px;
  pointer-events: none;
  backdrop-filter: blur(8px);
}
.indoor-badge__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #f59e0b;
  box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.15);
}

/* 搜索框 */
.search-box {
  position: absolute;
  z-index: 140;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  width: 320px;
  max-width: calc(100% - 200px);
}
.search-box input {
  width: 100%;
  height: 38px;
  padding: 0 14px;
  border: 1px solid #24324a;
  border-radius: 6px;
  color: #dce6f5;
  background: rgba(20, 27, 43, 0.92);
  font-size: 13px;
  outline: none;
  backdrop-filter: blur(8px);
  transition: border-color 0.15s ease;
}
.search-box input:focus { border-color: #38bdf8; }
.search-box input::placeholder { color: #6b7890; }
/* 未找到楼栋：输入框本身转成红色错误态，白色底图上也一眼可见 */
.search-box input.is-error,
.search-box input.is-error:focus {
  border-color: #fb7185;
  background: rgba(74, 16, 28, 0.97);
  color: #fff1f2;
  box-shadow: 0 0 0 3px rgba(248, 113, 113, 0.24);
}

/* 搜索无结果提示：紧贴搜索框、实底常驻，替代原来 3 秒即消失的轻提示 */
.search-alert {
  position: absolute;
  z-index: 175; /* 高于测量引导条(165)，两卡同屏时提示不被压住 */
  top: 44px;
  left: 0;
  right: 0;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 10px 10px 12px;
  border: 1px solid #f59e0b;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.98);
  box-shadow: 0 14px 36px rgba(2, 6, 23, 0.45);
  color: #eaf2ff;
  animation: search-alert-in 0.2s ease-out;
}
.search-alert--error {
  border: 1px solid #fb7185;
  border-top: 3px solid #fb7185;
  background: #4a101c;
  box-shadow: 0 0 0 3px rgba(248, 113, 113, 0.18), 0 16px 40px rgba(2, 6, 23, 0.5);
  animation: search-alert-in 0.2s ease-out, search-alert-glow 1s ease-out 1;
}
/* 测量引导条固定在 y64、高约 82px；两卡同屏时提示/下拉整体下移，留约 18px 间隙 */
.search-alert--below-guide,
.search-dropdown--below-guide { top: 148px; }
.search-alert__icon {
  flex: 0 0 22px;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #f59e0b;
  color: #0b1220;
  font-size: 14px;
  font-weight: 800;
  line-height: 22px;
  text-align: center;
}
.search-alert--error .search-alert__icon { background: #fb7185; color: #3b0712; }
.search-alert__body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.search-alert__body strong { font-size: 13px; font-weight: 700; color: #fff1f2; }
.search-alert__body > span { font-size: 11.5px; line-height: 1.5; color: #fecaca; }
.search-alert:not(.search-alert--error) .search-alert__body strong { color: #eaf2ff; }
.search-alert:not(.search-alert--error) .search-alert__body > span { color: #b6c4da; }
.search-alert__suggest { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin-top: 5px; }
.search-alert__suggest > span { font-size: 11px; color: #fda4af; }
.search-alert__suggest button {
  padding: 3px 8px;
  border: 1px solid rgba(251, 113, 133, 0.55);
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.55);
  color: #fff1f2;
  font-size: 11px;
  cursor: pointer;
}
.search-alert__suggest button:hover { background: #fb7185; border-color: #fb7185; color: #3b0712; }
.search-alert__reset {
  align-self: flex-start;
  margin-top: 6px;
  padding: 0;
  border: 0;
  background: transparent;
  color: #7dd3fc;
  font-size: 11px;
  text-decoration: underline;
  cursor: pointer;
}
.search-alert__reset:hover { color: #bae6fd; }
.search-alert__close {
  flex: 0 0 20px;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #fecaca;
  font-size: 18px;
  line-height: 18px;
  cursor: pointer;
}
.search-alert__close:hover { background: rgba(251, 113, 133, 0.25); color: #ffffff; }
@keyframes search-alert-in {
  from { opacity: 0; transform: translateY(-7px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes search-alert-glow {
  from { box-shadow: 0 0 0 3px rgba(248, 113, 113, 0.6), 0 16px 40px rgba(2, 6, 23, 0.5); }
  to { box-shadow: 0 0 0 3px rgba(248, 113, 113, 0.18), 0 16px 40px rgba(2, 6, 23, 0.5); }
}

.search-dropdown {
  position: absolute;
  top: 44px;
  left: 0;
  right: 0;
  margin: 0;
  padding: 4px;
  list-style: none;
  border: 1px solid #24324a;
  border-radius: 6px;
  background: rgba(20, 27, 43, 0.97);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
  backdrop-filter: blur(10px);
  max-height: 420px;
  overflow-y: auto;
}
.search-dropdown li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 13px;
  color: #dce6f5;
}
.search-dropdown li:hover { background: #22314a; }
.search-dropdown__coord { color: #6b7890; font-size: 11px; font-family: ui-monospace, monospace; }
/* 楼栋 + 资产分组下拉：资产条目信息更多，整体加宽；分组标题不可点 */
.search-dropdown--grouped { width: 430px; max-width: calc(100vw - 32px); right: auto; }
.search-dropdown__group { cursor: default !important; padding: 6px 12px 4px !important; color: #7e8ba3; font-size: 11px; letter-spacing: 1px; border-bottom: 1px solid #2b3951; margin-bottom: 2px; }
.search-dropdown__group:hover { background: transparent !important; }
.search-dropdown__group-note { color: #9fb0c9; font-size: 10.5px; letter-spacing: 0; margin-left: 6px; }
.search-dropdown__asset-main { display: flex; flex: 1 1 auto; min-width: 0; flex-direction: column; gap: 2px; }
.search-dropdown__asset-main b { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.search-dropdown__asset-main small { color: #6b7890; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.search-dropdown__value { flex: none; color: #fbbf24; font-size: 12px; font-weight: 700; }
.search-dropdown__hint { cursor: default !important; padding: 6px 12px !important; color: #6b7890; font-size: 11px; }
.search-dropdown__hint:hover { background: transparent !important; }

/* tooltip */
.tooltip {
  position: absolute;
  z-index: 150;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid #38bdf8;
  border-radius: 4px;
  color: #e6f4ff;
  background: rgba(13, 22, 38, 0.94);
  font-size: 12px;
  white-space: nowrap;
  pointer-events: none;
}
.tooltip__status { font-size: 11px; }

/* 节点锚点标记：指示浮层指向的模型节点 */
.anchor-dot {
  position: absolute;
  z-index: 125;
  width: 10px;
  height: 10px;
  margin: -5px 0 0 -5px;
  border: 2px solid #38bdf8;
  border-radius: 50%;
  background: rgba(56, 189, 248, 0.28);
  pointer-events: none;
  animation: anchor-pulse 1.8s ease-out infinite;
}
@keyframes anchor-pulse {
  0% { box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.3); }
  70% { box-shadow: 0 0 0 11px rgba(56, 189, 248, 0); }
  100% { box-shadow: 0 0 0 11px rgba(56, 189, 248, 0); }
}

/* 属性面板（位置由 JS 按被点击节点动态计算） */
.property-panel {
  position: absolute;
  z-index: 130;
  width: 322px;
  max-width: calc(100% - 24px);
  border: 1px solid #e2e8f1;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 16px 48px rgba(23, 43, 77, 0.22), 0 2px 8px rgba(23, 43, 77, 0.08);
  overflow: hidden;
}
.property-panel__head {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 13px 15px;
  color: #16233a;
  border-bottom: 1px solid #eef1f6;
}
/* 标题栏可拖拽：move 光标提示；拖动时禁止选中文字（按钮自身的 pointer 光标不受影响） */
.property-panel__head--movable { cursor: move; user-select: none; }
.property-panel__head .dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: #1a8f5a; box-shadow: 0 0 0 4px rgba(26, 143, 90, 0.13);
  flex-shrink: 0;
}
.property-panel__head strong {
  min-width: 0; max-width: 170px; font-size: 16px; font-weight: 700; letter-spacing: .2px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
/* 类别小标签：内联在标题行，替代原先占高 108px 的图片横幅 */
.property-panel__badge {
  flex-shrink: 0;
  padding: 2px 8px; border-radius: 5px;
  background: #eaf3fb; color: #1b6fa8;
  font-size: 10.5px; font-weight: 700; letter-spacing: .3px;
  white-space: nowrap;
}
.property-panel__close {
  width: 26px; height: 26px; border: 0; border-radius: 6px;
  color: #8a97ad; background: transparent; font-size: 20px; line-height: 1; cursor: pointer;
}
.property-panel__close:hover { color: #c0392b; background: #eef1f6; }
.property-panel .property-panel__close { color: #7c8798; }
.property-panel .property-panel__close:hover { color: #c0392b; background: #f2e9e9; }

/* 分区标题 */
.property-panel__section { padding: 13px 15px 3px; }
.property-panel__head + .property-panel__section { padding-top: 14px; }
.property-panel__section + .property-panel__section { padding-top: 6px; }
.property-panel__section-title {
  display: flex; align-items: baseline; gap: 6px;
  font-size: 11px; font-weight: 700; color: #8492a6;
  letter-spacing: 1px; margin-bottom: 10px;
}
.property-panel__section-title::before {
  content: ''; width: 3px; height: 11px; border-radius: 2px;
  background: #1a8f5a; margin-right: 2px;
}
.property-panel__section-title small { font-size: 10px; font-weight: 500; color: #aab4c2; letter-spacing: 0; }

/* 基本属性：两列网格 */
.pp-facts { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.pp-fact {
  display: flex; align-items: center; gap: 9px;
  padding: 9px 10px; border-radius: 8px;
  background: #f6f8fb; border: 1px solid #eef2f7;
}
.pp-fact__ico {
  width: 28px; height: 28px; border-radius: 8px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  font-size: 12px; font-weight: 700; color: #fff;
}
.pp-fact__ico--campus { background: #4a7fc1; }
.pp-fact__ico--dept   { background: #8a6bb5; }
.pp-fact__ico--floor  { background: #d98b3a; }
.pp-fact__ico--room   { background: #2f9e78; }
.pp-fact__body { display: flex; flex-direction: column; min-width: 0; }
.pp-fact__body label { font-size: 10.5px; color: #8b96a8; line-height: 1.5; }
.pp-fact__body b {
  font-size: 13px; color: #1f2a3a; font-weight: 700; line-height: 1.4;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}

/* 面积大数字卡片 */
.pp-area { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.pp-area__card {
  position: relative; padding: 11px 12px; border-radius: 8px;
  background: linear-gradient(140deg, #eef4fb, #e4eef9);
  border: 1px solid #d9e7f5;
}
.pp-area__card--use { background: linear-gradient(140deg, #eaf7f1, #ddf0e6); border-color: #cfe9dc; }
.pp-area__card label { display: block; font-size: 10.5px; color: #6c7b90; margin-bottom: 3px; }
.pp-area__card b { font-size: 21px; font-weight: 800; color: #1b4e72; letter-spacing: -.5px; }
.pp-area__card--use b { color: #1a7a52; }
.pp-area__card span { font-size: 11px; color: #7c8a9c; margin-left: 3px; }

.property-panel__desc {
  margin: 0; padding: 4px 15px 12px;
  color: #3a4456; font-size: 12px; line-height: 1.7;
}
.property-panel__locate {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; border: 0; border-radius: 6px;
  color: #0b6fb8; background: transparent; cursor: pointer;
  margin-left: auto;
}
.property-panel__locate:hover { background: rgba(11, 111, 184, 0.1); }

.property-panel__actions {
  display: flex; gap: 7px;
  padding: 13px 15px 15px; border-top: 1px solid #eef1f6; margin-top: 8px;
}
.property-panel__btn {
  flex: 1; height: 34px; border: 1px solid #d5dde8; border-radius: 7px;
  color: #46536a; background: #fff; font-size: 12.5px; font-weight: 600;
  cursor: pointer; white-space: nowrap; transition: all .15s;
}
.property-panel__btn:hover { border-color: #0b6fb8; color: #0b4f8a; background: #f0f7fc; }
.property-panel__btn--primary {
  border-color: #0b6fb8; color: #fff;
  background: linear-gradient(180deg, #1a86cf, #0b6fb8);
  box-shadow: 0 2px 6px rgba(11, 111, 184, .28);
}
.property-panel__btn--primary:hover { background: linear-gradient(180deg, #0b6fb8, #095a99); color: #fff; }

/* 楼宇详情弹窗 */
.detail-modal {
  position: absolute;
  inset: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(30, 41, 59, 0.42);
  backdrop-filter: blur(3px);
}
.detail-modal__card {
  display: flex;
  flex-direction: column;
  width: 62vw;
  max-width: 62vw;
  height: 80vh;
  max-height: 80vh;
  overflow: hidden; /* 整体不滚动，仅 body 滚动，footer 永远固定底部 */
  border: 1px solid #d5dfea;
  border-radius: 10px;
  /* 浅色主题：白到浅蓝灰渐变，深色文字 */
  color: #1e293b;
  background: linear-gradient(180deg, #ffffff 0%, #f4f7fb 100%);
  box-shadow: 0 24px 70px rgba(15, 35, 70, 0.22);
  will-change: transform;
  transition: width 0.2s, height 0.2s, max-width 0.2s, max-height 0.2s;
}
.detail-modal__card--max {
  width: calc(100vw - 40px);
  max-width: calc(100vw - 40px);
  height: calc(100vh - 40px);
  max-height: calc(100vh - 40px);
  border-radius: 8px;
}
.detail-modal__head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 16px;
  border-bottom: 1px solid #e2e8f0;
  color: #1e293b;
  cursor: move;
  user-select: none;
  position: sticky;
  top: 0;
  z-index: 3;
  background: #f8fafc;
}
.detail-modal__head:active { cursor: grabbing; }
.detail-modal__head strong { flex: 1; font-size: 15px; font-weight: 600; }
.detail-modal__head .property-panel__close { color: #64748b; border-radius: 5px; }
.detail-modal__head .property-panel__close:hover { color: #c0392b; background: #fee2e2; }
.detail-modal__drag-hint {
  font-size: 10px; color: #64748b; font-weight: 400;
  letter-spacing: .5px; padding: 2px 7px;
  border: 1px dashed #cbd5e1; border-radius: 4px;
}
.detail-modal__maxbtn {
  appearance: none; cursor: pointer; flex: none;
  width: 22px; height: 22px; line-height: 20px; text-align: center;
  font-size: 15px; color: #475569;
  border: 1px solid transparent; border-radius: 5px; background: transparent;
}
.detail-modal__maxbtn:hover { color: #0b6fb8; border-color: #cbd5e1; background: #eaf2fb; }
.detail-modal__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: 28px;
  margin: 0;
  padding: 10px 16px 12px;
}
/* 每个字段：固定标签列 + 自适应值列，保证两列输入框等宽对齐 */
.detail-modal__grid .detail-field {
  display: grid;
  grid-template-columns: 80px minmax(0, 1fr);
  align-items: center;
  column-gap: 8px;
  min-width: 0;
  padding: 7px 0;
  font-size: 13px;
  border-bottom: 1px dashed #e2e8f0;
}
.detail-modal__grid dt {
  color: #64748b;
  white-space: nowrap;
  line-height: 1.9;
}
.detail-modal__grid dd {
  margin: 0;
  color: #1e293b;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.detail-modal__desc {
  margin: 0;
  padding: 4px 16px 16px;
  color: #475569;
  font-size: 12px;
  line-height: 1.7;
}

/* 楼宇详情 Tab */
/* 层级面包屑：楼栋 › 楼层/房间 › 资产，表达业务归属 */
.detail-crumb {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 6px 14px 2px;
  font-size: 12px;
  background: #f8fafc;
}
.detail-crumb__sep { color: #94a3b8; }
.detail-crumb__item {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  font-size: 12px;
  color: #0b6fb8;
  cursor: pointer;
}
.detail-crumb__item:hover { text-decoration: underline; }
.detail-crumb__item--current { color: #64748b; cursor: default; }

.detail-modal__tabs {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 8px 12px 0;
  border-bottom: 1px solid #dbe3ed;
  position: sticky;
  top: 0;
  background: #f8fafc;
  z-index: 2;
}
.detail-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: #5b6b82;
  font-size: 12.5px;
  padding: 7px 11px;
  border-radius: 7px 7px 0 0;
  cursor: pointer;
  transition: color 0.15s, background 0.15s, border-color 0.15s;
}
.detail-tab:hover { color: #0b6fb8; background: #eaf2fb; }
.detail-tab.active {
  color: #0b6fb8;
  background: #ffffff;
  border-color: #dbe3ed;
  border-bottom-color: transparent;
  font-weight: 600;
}
.detail-modal__body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0 0 8px; }

/* ---- 统一弹窗：一级 Tab + 三个内容面板（v-show 保留各自内部状态与滚动位置） ---- */
.detail-modal__tabs--primary { padding: 8px 14px 0; background: #eef3f9; }
.detail-modal__tabs--primary .detail-tab { font-size: 13px; padding: 8px 16px; }
.detail-modal__tabs--secondary { background: #f8fafc; }
.unified-pane { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; width: 100%; }
/* 房间管理沿用原来的米色视觉，嵌进统一弹窗后不突兀 */
.unified-pane--rooms { background: #f7f2e7; }

/* ---- 房间管理 Tab 内的资产查询（跨楼宇资产 + 全部房间资产） ---- */
.unified-asset-query { position: relative; z-index: 5; flex: none; padding: 10px 14px; border-bottom: 1px solid #e3d9c4; background: #fbf7ec; }
.uaq-row { display: flex; align-items: center; gap: 8px; }
.uaq-label { flex: none; font-size: 12px; font-weight: 600; color: #475569; white-space: nowrap; }
.uaq-input { flex: 1 1 auto; min-width: 0; height: 30px; padding: 0 10px; border: 1px solid #cbd5e1; border-radius: 5px; outline: none; font-size: 12.5px; color: #1e293b; background: #fff; }
.uaq-input:focus { border-color: #0b6fb8; box-shadow: 0 0 0 2px rgba(11, 111, 184, 0.12); }
.uaq-clear { flex: none; height: 28px; padding: 0 10px; border: 1px solid #cbd5e1; border-radius: 5px; background: #fff; color: #475569; font-size: 12px; cursor: pointer; }
.uaq-clear:hover { color: #0b6fb8; border-color: #0b6fb8; }
.uaq-count { flex: none; font-size: 12px; color: #64748b; white-space: nowrap; }
.uaq-results { position: absolute; top: calc(100% - 1px); left: 14px; right: 14px; z-index: 30; max-height: 330px; overflow-y: auto; border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; box-shadow: 0 14px 34px rgba(15, 35, 70, 0.2); }
.uaq-hit { display: flex; align-items: center; gap: 10px; width: 100%; padding: 9px 12px; border: 0; border-bottom: 1px solid #eef2f7; background: #fff; color: #1e293b; text-align: left; cursor: pointer; }
.uaq-hit:hover { background: #eef5fc; }
.uaq-hit__tag { flex: none; padding: 2px 7px; border-radius: 4px; background: #e0f2fe; color: #0369a1; font-size: 11px; }
.uaq-hit__tag--building { background: #fef3c7; color: #92400e; }
.uaq-hit__main { display: flex; flex: 1 1 auto; min-width: 0; flex-direction: column; gap: 2px; }
.uaq-hit__main b { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.uaq-hit__main small { font-size: 11px; color: #64748b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.uaq-hit__net { flex: none; font-size: 12.5px; font-weight: 700; color: #b45309; }
.uaq-empty, .uaq-more { margin: 0; padding: 12px; font-size: 12px; color: #64748b; text-align: center; }
.unified-pane--plan { overflow: hidden; padding: 8px; background: #eef2f7; }
.detail-modal__card--plan.detail-modal__card--max .unified-pane--plan { padding: 0; }
.plan-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  height: 100%; background: #fff; border-radius: 6px;
}
/* FloorPlan2D 内联：铺平 el-dialog 外壳，工作区直接占满 Tab 内容区 */
.unified-pane--plan :deep(.el-overlay),
.unified-pane--plan :deep(.el-overlay-dialog),
.unified-pane--plan :deep(.el-modal-dialog) {
  /* Element Plus 这两层默认 fixed + z-index:2003，会盖住弹窗标题栏和一级 Tab */
  position: static !important; inset: auto !important;
  display: block !important; height: 100% !important; max-height: 100% !important;
  z-index: auto !important;
}
.unified-pane--plan :deep(.el-dialog) {
  position: static !important; margin: 0 !important;
  width: 100% !important; height: 100% !important; max-height: none !important;
  transform: none !important; box-shadow: none !important; border-radius: 6px;
}
.unified-pane--plan :deep(.el-dialog__header) { display: none !important; }
.unified-pane--plan :deep(.el-dialog__body) { padding: 0 !important; height: 100%; overflow: hidden; }
.unified-pane--plan :deep(.fpv--ws),
.unified-pane--plan :deep(.fpv--ws .fpv-main) { height: 100%; }
.unified-pane--plan :deep(.fpv--ws .fpv-stage) { height: 100%; max-height: none; }

.detail-tabpane {
  padding-top: 4px;
  /* 表格数据行统一浅色底；表头透明、无边框 */
  --grid-cell-bg: #f3f7fb;
  --grid-cell-hover: #e7f1fb;
  --grid-cell-selected: #dbeafe;
}

/* 楼宇详情 · 基础信息分块 */
.detail-block {
  margin: 10px 12px 0;
  border: 1px solid #dbe3ed;
  border-radius: 8px;
  background: #ffffff;
  overflow: hidden;
}
.detail-block__title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  padding: 9px 12px;
  font-size: 13px;
  font-weight: 600;
  color: #1e293b;
  border-bottom: 1px solid #e2e8f0;
}
.detail-block__bar { width: 3px; height: 13px; border-radius: 2px; background: #0284c7; }
.detail-modal__grid--edit { padding-top: 6px; }
/* 楼栋资产表单：字段标签较长，加宽标签列避免挤压 */
.detail-modal__grid--asset .detail-field { grid-template-columns: 104px minmax(0, 1fr); }
.detail-modal__grid .detail-field--wide { grid-column: 1 / -1; grid-template-columns: 80px minmax(0, 1fr); }
.detail-field dt { display: flex; align-items: center; gap: 3px; }
.detail-req { color: #dc2626; font-style: normal; font-weight: 700; }
.detail-field dd { display: flex; align-items: center; justify-content: flex-start; gap: 6px; min-width: 0; }
.detail-value--locked { color: #64748b; }
.detail-field-tag {
  flex: none; font-size: 10px; line-height: 1; color: #64748b;
  border: 1px solid #cbd5e1; border-radius: 3px; padding: 2px 4px;
}
/* 所有输入控件占满值列，宽度完全一致 */
.detail-input {
  display: block; width: 100%; min-width: 0; box-sizing: border-box;
  padding: 5px 8px; font-size: 12.5px;
  color: #1e293b; background: #ffffff;
  border: 1px solid #cbd5e1; border-radius: 5px; outline: none;
}
.detail-input:focus { border-color: #0284c7; box-shadow: 0 0 0 2px rgba(2, 132, 199, 0.15); }
.detail-input--error { border-color: #dc2626 !important; }
/* 日期框：浅色主题让日历图标/占位文字可见，整框可点击 */
.detail-input--date { color-scheme: light; cursor: pointer; }
.detail-input--date::-webkit-calendar-picker-indicator {
  cursor: pointer; opacity: .75;
}
.detail-input--date::-webkit-datetime-edit { color: #1e293b; }
.detail-input--date::-webkit-datetime-edit-fields-wrapper { color: #1e293b; }
.detail-textarea { resize: vertical; }
select.detail-input { cursor: pointer; }
select.detail-input option { background: #ffffff; color: #1e293b; }
/* 导出 Excel：贴在底部横线上方，固定在内容区与操作栏之间 */
.detail-export-row {
  flex: none;
  display: flex; justify-content: flex-start; gap: 10px;
  padding: 4px 16px 8px;
  background: #ffffff;
}
/* 底部操作栏：关闭 / 修改居中，按钮间留间隔 */
.detail-modal__footer {
  flex: none; z-index: 3;
  display: flex; align-items: center; justify-content: center;
  padding: 10px 16px 12px;
  border-top: 1px solid #dbe3ed;
  background: #ffffff;
}
.detail-footer-actions { display: flex; align-items: center; justify-content: center; gap: 18px; }
.detail-footer-btn {
  appearance: none; cursor: pointer; font-size: 12.5px;
  padding: 7px 18px; border-radius: 6px;
  border: 1px solid #cbd5e1; background: #ffffff; color: #334155;
}
.detail-footer-btn:hover { border-color: #0b6fb8; color: #0b6fb8; }
.detail-footer-btn--primary {
  border-color: #0b6fb8; color: #fff;
  background: linear-gradient(180deg, #1a86cf, #0b6fb8);
  box-shadow: 0 2px 6px rgba(11, 111, 184, 0.22);
}
.detail-footer-btn--primary:hover { background: linear-gradient(180deg, #0b6fb8, #095a99); color: #fff; }
.detail-footer-btn--close {
  border-color: #dc2626; color: #fff; font-weight: 600;
  background: linear-gradient(180deg, #e34d5f, #c6283f);
  box-shadow: 0 2px 6px rgba(198, 40, 63, 0.22);
}
.detail-footer-btn--close:hover { background: linear-gradient(180deg, #c6283f, #a51e32); color: #fff; }
.detail-footer-btn--export {
  border-color: #0f9d80; color: #fff;
  background: linear-gradient(180deg, #20a588, #0f8268);
}
.detail-footer-btn--export:hover:not(:disabled) { background: linear-gradient(180deg, #0f8268, #0b6b55); color: #fff; }
.detail-footer-btn--export:disabled { cursor: not-allowed; opacity: .45; filter: grayscale(.4); }
.detail-error { color: #dc2626; font-size: 12px; }
.detail-footer-hint { color: #64748b; font-size: 11.5px; }

/* 房间管理面板：右侧停靠，宽 20%，无遮罩层 */
.room-mgmt-modal {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 30vw;
  z-index: 210;
  display: block;
}
.room-mgmt__card {
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  display: flex;
  flex-direction: column;
  border: 1px solid #e3d9c4;
  border-right: none;
  border-radius: 0;
  background: #f7f2e7;
  box-shadow: -8px 0 30px rgba(0, 0, 0, 0.18);
}
.room-mgmt__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 16px;
  border-bottom: 1px solid #e3d9c4;
  color: #2a241a;
  position: sticky;
  top: 0;
  background: #f7f2e7;
  z-index: 2;
}
.room-mgmt__head strong { flex: 1; font-size: 15px; font-weight: 600; }
/* 米色面板内的关闭按钮（深色，保证在米底上可见） */
.room-mgmt__head .property-panel__close { color: #6b5d44; }
.room-mgmt__head .property-panel__close:hover { color: #c0392b; background: #ece2cf; }
.room-mgmt__summary {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid #e3d9c4;
}
.room-mgmt__pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border: 1px solid #e3d9c4;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.03);
  color: #4a4436;
  font-size: 13px;
}
.room-mgmt__pill i { width: 9px; height: 9px; border-radius: 50%; display: inline-block; border: 1.5px solid transparent; }
.room-mgmt__pill b { color: var(--cd, var(--c)); font-size: 14px; }
.room-mgmt__asset-total { margin-left: auto; font-size: 12.5px; color: #6d5c43; white-space: nowrap; }
.room-mgmt__asset-total b { color: #8b5a2b; }
.room-mgmt__body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 0 18px;
}
.room-mgmt__floor-section {
  border-bottom: 1px dashed #a8714a;
  padding: 12px 16px 14px;
}
.room-mgmt__floor-section:last-child { border-bottom: none; }
.room-mgmt__floor-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  font-size: 12.5px;
  color: #6d5c43;
  margin-bottom: 10px;
}
.room-mgmt__floor-title b { font-size: 14px; color: #8b5a2b; letter-spacing: 0.5px; }
.room-mgmt__floor-net { margin-left: auto; color: #8b5a2b; font-weight: 700; }
.room-mgmt__grid {
  display: grid;
  /* auto-fit：轨道数随实际房间数收敛，房间卡片铺满弹窗宽度（auto-fill 会留空轨道） */
  grid-template-columns: repeat(auto-fit, minmax(168px, 1fr));
  gap: 10px;
  align-content: start;
}
.room-mgmt__cell {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  min-height: 74px;
  padding: 10px 10px 9px;
  border: 1px solid #e3d9c4;
  border-left: 5px solid var(--cd, var(--c));
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.03);
  background: color-mix(in srgb, var(--c) 18%, #f3ecdb);
  cursor: default;
  transition: transform 0.12s, background 0.12s, border-color 0.12s;
}
.room-mgmt__cell:hover {
  transform: translateY(-2px);
  background: color-mix(in srgb, var(--c) 28%, #f3ecdb);
}
/* 统计明细跳进来的目标房间：关掉房间详情后仍保留高亮，便于确认是哪间 */
.room-mgmt__cell--focused {
  outline: 2px solid #38bdf8;
  outline-offset: 2px;
  box-shadow: 0 0 0 5px rgba(56, 189, 248, 0.22);
}
.room-mgmt__cell-top { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
.room-mgmt__no { font-size: 16px; font-weight: 700; color: #2a241a; letter-spacing: 0.5px; }
.room-mgmt__cell-count { font-size: 11px; color: #7a6b52; white-space: nowrap; }
.room-mgmt__room-name { font-size: 11.5px; color: #7a6b52; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.room-mgmt__asset-line { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; margin-top: 4px; padding-top: 4px; border-top: 1px dashed rgba(120, 90, 50, 0.22); font-size: 11px; color: #7a6b52; }
.room-mgmt__asset-line b { font-size: 12px; color: #8b5a2b; white-space: nowrap; }
/* 房间详情弹窗盖在房间管理抽屉之上（抽屉 z-index:210） */
.room-detail-modal { z-index: 220; }
/* 房间资产详情弹窗：盖在房间详情之上，卡片稍窄（最大化时由通用 --max 类接管宽高） */
.asset-modal { z-index: 240; }
.asset-modal__card:not(.detail-modal__card--max) { width: 760px; max-width: 92vw; height: 82vh; max-height: 82vh; }
.asset-modal .detail-modal__grid--asset .detail-field { grid-template-columns: 104px minmax(0, 1fr); }
/* 备注等长文本字段跨整行，值允许换行，避免被省略号截断 */
.asset-modal .detail-modal__grid--asset .detail-field--wide { grid-template-columns: 104px minmax(0, 1fr); }
.asset-modal .detail-value--wrap {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.7;
  word-break: break-word;
}
/* 房间变更详情弹窗：盖在房间详情与资产弹窗之上，完整展示 22 字段 */
.change-modal { z-index: 250; }
.change-modal__card:not(.detail-modal__card--max) { width: 820px; max-width: 92vw; height: 86vh; max-height: 86vh; }
.change-modal .detail-modal__grid--change .detail-field,
.change-modal .detail-modal__grid--change .detail-field--wide { grid-template-columns: 132px minmax(0, 1fr); }
.change-modal .detail-modal__grid--change dd { white-space: normal; overflow: visible; text-overflow: clip; line-height: 1.8; word-break: break-word; }
/* 变更详情弹窗：纯数字值右对齐（dd 为 flex，margin-left:auto 把值推到值列右缘） */
.change-modal .detail-value--num { margin-left: auto; text-align: right; }
/* 楼宇变更详情弹窗：字段更多，卡片与标签列略宽 */
.building-change-modal__card:not(.detail-modal__card--max) { width: 880px; max-width: 92vw; height: 88vh; max-height: 88vh; }
.building-change-modal .detail-modal__grid--change .detail-field,
.building-change-modal .detail-modal__grid--change .detail-field--wide { grid-template-columns: 150px minmax(0, 1fr); }
.room-mgmt__cell { cursor: pointer; }
/* 使用状态表格状态文字：字体与其他单元格完全一致，仅保留颜色 */
.room-state-badge { font: inherit; }

/* 房间详情各页签通用表格：沿用弹窗浅色口径 */
.room-table {
  width: calc(100% - 24px); min-width: calc(100% - 24px); margin: 10px 12px;
  border-collapse: separate; border-spacing: 0; font-size: 13px;
  border: 1px solid #d5dfea;
}
.room-table--wide { min-width: max(860px, calc(100% - 24px)); }
.room-table th, .room-table td {
  padding: 8px; white-space: nowrap;
  border: 0; border-right: 1px solid #d5dfea; border-bottom: 1px solid #d5dfea;
}
.room-table th {
  text-align: center; color: #334155; font-weight: 600; font-size: 12.5px;
  background: transparent;
}
.room-table td { color: #1e293b; background: var(--grid-cell-bg, #f3f7fb); }
.room-table tbody tr:hover td { background: var(--grid-cell-hover, #e7f1fb); }
.room-table tbody tr.room-attach-row--selected td { background: var(--grid-cell-selected, #dbeafe); }
/* 房间附件页签：字体/表头/单元格对齐与楼宇附件表保持一致 */
.room-table--attach th { padding: 8px 8px; }
.room-table--attach td { vertical-align: middle; }
.room-table--attach td.attach-name-cell { display: flex; align-items: center; gap: 7px; justify-content: flex-start; min-width: 0; }
/* 房间表格操作列固定在右侧，横向滚动时「查看/修改/删除」始终可见 */
.room-table th.room-col-fixed-right, .room-table td.room-col-fixed-right {
  position: sticky; right: 0; z-index: 2;
  box-shadow: -2px 0 4px rgba(15, 35, 70, 0.07);
}
.room-table th.room-col-fixed-right { z-index: 3; background: #eaf0f7; }
.room-table td.room-col-fixed-right { background: var(--grid-cell-bg, #f3f7fb); }
.room-table tbody tr:hover td.room-col-fixed-right { background: var(--grid-cell-hover, #e7f1fb); }
.room-table tbody tr.room-attach-row--selected td.room-col-fixed-right { background: var(--grid-cell-selected, #dbeafe); }
/* 房间附件操作列：td 必须保持 table-cell（全局 .attach-ops 的 display:flex 会让单元格脱离表格布局，
   导致列宽被撑大、边框错位）；按钮间距改用 margin，保持与楼宇附件一致的 10px 间隔。 */
.room-attach-ops { white-space: nowrap; }
.room-table td.room-attach-ops { display: table-cell; text-align: center; vertical-align: middle; }
.room-table td.room-attach-ops .attach-op + .attach-op { margin-left: 10px; }
/* 附件信息：查询区 + 字段表格 */
.attach-toolbar {
  display: flex; align-items: center; gap: 8px;
  padding: 10px 12px 6px;
}
.attach-search, .attach-filter {
  appearance: none; outline: none;
  height: 30px; padding: 0 9px; font-size: 12.5px;
  color: #1e293b; background: #ffffff;
  border: 1px solid #cbd5e1; border-radius: 5px;
}
.attach-search { width: 260px; flex: none; }
.attach-search::placeholder { color: #94a3b8; }
.attach-search:focus, .attach-filter:focus { border-color: #0284c7; box-shadow: 0 0 0 2px rgba(2, 132, 199, 0.15); }
.attach-filter { width: 110px; cursor: pointer; }
.attach-filter option { background: #ffffff; color: #1e293b; }
.attach-reset {
  appearance: none; cursor: pointer; font-size: 12px;
  height: 30px; padding: 0 12px; border-radius: 5px;
  border: 1px solid #cbd5e1; background: #ffffff; color: #475569;
}
.attach-reset:hover { border-color: #0284c7; color: #0284c7; }
.attach-export {
  appearance: none; cursor: pointer; font-size: 12px; white-space: nowrap;
  height: 30px; padding: 0 12px; border-radius: 5px;
  margin-left: auto; /* 靠右对齐 */
  border: 1px solid #0b6fb8; color: #fff;
  background: linear-gradient(180deg, #1583c6, #0b6fb8);
}
.attach-export:hover { filter: brightness(1.15); }

/* 列显示/隐藏：入口按钮固定贴工具栏最右侧（附件页导出清单已靠右，列显示紧跟其后） */
.col-picker { position: relative; margin-left: auto; }
.attach-export + .col-picker { margin-left: 0; }
.col-picker__btn {
  appearance: none; cursor: pointer; font-size: 12px; white-space: nowrap;
  height: 30px; padding: 0 12px; border-radius: 5px;
  border: 1px solid #0b6fb8; color: #0b6fb8; background: #ffffff;
}
.col-picker__btn:hover { background: #eaf2fb; }
/* 面板挂到 body 并用 fixed 定位，统一在按钮右侧展开，不被弹窗 overflow 裁切 */
.col-picker__panel {
  position: fixed; left: 0; top: 0; z-index: 300;
  width: 290px; padding: 12px; border: 1px solid #d5dfea; border-radius: 8px;
  background: #ffffff; box-shadow: 0 12px 32px rgba(15, 35, 70, 0.16);
}
/* 变更记录字段多，面板内部滚动，避免遮住整张表 */
.col-picker__panel--scroll { max-height: 420px; overflow-y: auto; }
.col-picker__title { font-size: 13px; font-weight: 600; color: #1e293b; margin-bottom: 4px; }
.col-picker__hint { font-size: 11.5px; color: #64748b; line-height: 1.5; margin-bottom: 8px; }
.col-picker__item {
  display: flex; align-items: center; gap: 8px; padding: 5px 2px;
  font-size: 12px; color: #334155; cursor: pointer; border-bottom: 1px dashed #eef2f7;
}
.col-picker__item em { margin-left: auto; font-style: normal; font-size: 10px; color: #94a3b8; }
.col-picker__item--fixed { cursor: default; color: #64748b; }
.col-picker__check {
  appearance: none; position: relative; margin: 0; flex: none;
  width: 14px; height: 14px; cursor: pointer;
  border: 1px solid #94a3b8; border-radius: 3px; background: #ffffff;
}
.col-picker__check:checked { border-color: #0b6fb8; background: #0b6fb8; }
.col-picker__check:checked::after {
  content: ''; position: absolute; left: 3px; top: 0;
  width: 4px; height: 8px; border: solid #fff; border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.col-picker__check:disabled { opacity: .6; cursor: default; }
.col-picker__foot {
  display: flex; align-items: center; gap: 8px; margin-top: 10px; padding-top: 10px;
  border-top: 1px solid #e2e8f0; font-size: 11.5px; color: #64748b;
}
.col-picker__foot > span { margin-right: auto; }
.col-picker__foot button {
  appearance: none; cursor: pointer; font-size: 11.5px; padding: 3px 8px;
  border: 1px solid #cbd5e1; border-radius: 4px; background: #ffffff; color: #475569;
}
.col-picker__foot button:hover { border-color: #0b6fb8; color: #0b6fb8; }

.attach-table-wrap { overflow-x: auto; }
/* 表头吸附：wrap 同时是横向/纵向滚动容器，表头 sticky 到顶部；限高只在数据多时生效 */
.attach-table-wrap, .asset-table-wrap { max-height: 58vh; overflow-y: auto; overscroll-behavior: contain; }
.attach-table {
  width: calc(100% - 24px); min-width: 100%; border-collapse: collapse;
  margin: 0 12px; font-size: 13px;
  border: 1px solid #d5dfea;
}
.attach-table th {
  text-align: center; padding: 8px 8px; white-space: nowrap;
  color: #334155; font-weight: 600; font-size: 12.5px;
  background: transparent;
  border: 1px solid #d5dfea;
}
.attach-table td {
  padding: 8px; color: #1e293b; vertical-align: middle;
  background: var(--grid-cell-bg, #f3f7fb);
  border: 1px solid #d5dfea;
}
.attach-table tbody tr:hover td { background: var(--grid-cell-hover, #e7f1fb); }
.attach-table tbody tr.attach-row--selected td { background: var(--grid-cell-selected, #dbeafe); }
.attach-col-check { width: 34px; }
.attach-check {
  appearance: none; position: relative; margin: 0;
  width: 14px; height: 14px; cursor: pointer;
  border: 1px solid #94a3b8; border-radius: 3px; background: #ffffff;
}
.attach-check:checked { border-color: #0b6fb8; background: #0b6fb8; }
.attach-check:checked::after {
  content: ''; position: absolute; left: 3px; top: 0;
  width: 4px; height: 8px; border: solid #fff; border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.attach-check:disabled { opacity: .4; cursor: default; }
.attach-col-idx { width: 42px; }
.attach-col-type { width: 88px; }
.attach-col-fmt { width: 55px; }
.attach-col-size { width: 74px; }
.attach-col-time { width: 100px; }
.attach-col-op { width: 152px; }
/* 操作列固定右侧：横向滚动时不随内容移动 */
.attach-table .attach-col-op, .attach-table td.attach-ops {
  position: sticky; right: 0; z-index: 1;
  background: var(--grid-cell-bg, #f3f7fb);
}
.attach-table tr:hover td.attach-ops { background: var(--grid-cell-hover, #e7f1fb); }
.attach-table tr.attach-row--selected td.attach-ops { background: var(--grid-cell-selected, #dbeafe); }
.attach-table thead .attach-col-op { z-index: 2; background: transparent; }
.attach-idx { color: #64748b; }
/* 序号列数字居中：需带 detail-tabpane 前缀提高权重，否则被后置的同权重 .detail-tabpane td.cell-num 右对齐覆盖 */
.detail-tabpane .attach-table td.attach-idx { text-align: center; }
/* 操作列恢复标准表格单元格：display:flex 会让 td 脱离表格布局，导致边框与行高错位 */
.attach-table td.attach-ops {
  display: table-cell; justify-content: initial;
  text-align: center; white-space: nowrap;
}
.attach-table td.attach-ops .attach-op + .attach-op { margin-left: 10px; }
.attach-name-cell { display: flex; align-items: center; gap: 7px; min-width: 0; }
.attach-icon {
  flex: none; width: 26px; height: 26px; border-radius: 6px;
  display: flex; align-items: center; justify-content: center;
  font-size: 11px; font-weight: 700; color: #fff; background: #64748b;
}
.attach-icon--img { background: #0f9d80; }
.attach-name { color: #1e293b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag-sample {
  flex: none; font-style: normal; font-size: 10px;
  color: #b45309; border: 1px solid #fcd34d;
  background: #fef3c7;
  border-radius: 4px; padding: 0 5px;
}
/* 操作列：纯文字按钮，无边框无背景 */
.attach-ops { display: flex; gap: 10px; }
.attach-op, .asset-op {
  appearance: none; cursor: pointer; font-size: 12.5px;
  padding: 2px 1px; border: 0; background: transparent;
  color: #0b6fb8; line-height: 1.4;
}
.attach-op:hover, .asset-op:hover { color: #095a99; text-decoration: underline; }
.attach-op--primary { color: #0b6fb8; }
.attach-op--danger, .asset-op--danger { color: #dc2626; }
.attach-op--danger:hover, .asset-op--danger:hover { color: #b91c1c; text-decoration: underline; }

/* 资产明细 / 资产大类 / 楼层表格 */
.asset-table-wrap { overflow-x: auto; }
.asset-table--detail { table-layout: fixed; font-size: 13px; }
/* 表头绝不省略；单元格内容过长才省略（有 title 可看全） */
.asset-table--detail th {
  position: relative;
  padding: 6px; white-space: nowrap; overflow: visible; color: #334155; background: transparent;
}
.asset-table--detail td {
  padding: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  background: var(--grid-cell-bg, #f3f7fb);
}
.asset-table--detail tbody tr:hover td { background: var(--grid-cell-hover, #e7f1fb); }
/* 操作列固定右侧 */
.asset-table--detail th:last-child, .asset-table--detail td.asset-ops {
  position: sticky; right: 0; z-index: 1;
  background: var(--grid-cell-bg, #f3f7fb);
}
.asset-table--detail tbody tr:hover td.asset-ops { background: var(--grid-cell-hover, #e7f1fb); }
.asset-table--detail tbody tr.asset-row--selected td { background: var(--grid-cell-selected, #dbeafe); }
.asset-table--detail tbody tr.asset-row--selected td.asset-ops { background: var(--grid-cell-selected, #dbeafe); }
.asset-table--detail thead th:last-child { z-index: 2; background: transparent; }
.asset-code { color: #0369a1; }
.asset-status {
  font-size: 12px; padding: 2px 6px; border-radius: 4px;
  color: #047857; background: #d1fae5;
}
.asset-status--idle { color: #b45309; background: #fef3c7; }
.asset-ops { display: flex; gap: 10px; }

.asset-table {
  width: calc(100% - 24px); min-width: 100%;
  margin: 10px 12px;
  border-collapse: collapse;
  font-size: 13px;
  border: 1px solid #d5dfea;
}
/* 表头比正文略小一档，与附件表/房间表保持一致 */
.asset-table th { font-size: 12.5px; }
.asset-table th, .asset-table td {
  padding: 8px 10px;
  border: 1px solid #d5dfea;
}
.asset-table th { text-align: center; }
.asset-table td { text-align: left; }
.asset-table th { color: #334155; font-weight: 600; background: transparent; }
.asset-table td { color: #1e293b; background: var(--grid-cell-bg, #f3f7fb); }
.asset-table tbody tr:hover td { background: var(--grid-cell-hover, #e7f1fb); }

/* 楼层信息表格 */
.floor-add-btn {
  appearance: none; cursor: pointer; font-size: 12px;
  height: 30px; padding: 0 14px; border-radius: 5px;
  border: 1px solid #0284c7; color: #ffffff; background: #0284c7;
}
.floor-add-btn:hover { background: #0369a1; }
.asset-table--floor { table-layout: fixed; min-width: max(900px, 100%); }
.asset-table--floor th, .asset-table--floor td {
  padding: 7px 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.asset-table--floor th.floor-op-head, .asset-table--floor td.floor-ops {
  position: sticky; right: 0; z-index: 1;
  background: var(--grid-cell-bg, #f3f7fb);
}
.asset-table--floor thead th.floor-op-head { z-index: 2; background: transparent; }
.asset-table--floor tbody tr:hover td.floor-ops { background: var(--grid-cell-hover, #e7f1fb); }
.floor-ops { display: flex; gap: 10px; justify-content: center; }

/* 楼层行内编辑（不弹窗，直接在表格上改） */
.floor-edit-error { margin: 0 12px 8px; color: #dc2626; font-size: 12px; }
.asset-table--floor tbody tr.floor-row--editing td { background: #eff6ff; }
.asset-table--floor tbody tr.floor-row--editing td.floor-ops { background: #eff6ff; }
.floor-cell-input {
  width: 100%; box-sizing: border-box; height: 28px;
  padding: 2px 6px; font-size: 12px;
  color: #0f172a; background: #ffffff;
  border: 1px solid #93c5fd; border-radius: 4px; outline: none;
}
.floor-cell-input:focus { border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.14); }
.floor-cell-input--center { text-align: center; }
.floor-cell-input--right { text-align: right; }

/* sticky 操作列必须保持标准表格单元格（display:flex 会让单元格脱离表格布局，边框与行高错位） */
.attach-table td.attach-ops,
.asset-table--detail td.asset-ops,
.asset-table--floor td.floor-ops {
  position: sticky; right: 0;
  display: table-cell; justify-content: initial; text-align: center; vertical-align: middle;
}
/* flex 改 table-cell 后，用相邻按钮 margin 保持原 10px 间隔 */
.attach-table td.attach-ops .attach-op + .attach-op,
.asset-table--detail td.asset-ops .asset-op + .asset-op,
.asset-table--floor td.floor-ops .asset-op + .asset-op { margin-left: 10px; }

/* 数据单元格对齐：字符串居左 / 纯数字居右 / 枚举字典值居中（表头仍统一居中） */
.detail-tabpane td.cell-text { text-align: left; }
.detail-tabpane td.cell-num { text-align: right; }
.detail-tabpane td.cell-dict { text-align: center; }
/* 序号列数字居中（资产信息 / 楼层信息），独立于 cell-num 的右对齐 */
.detail-tabpane td.cell-idx { text-align: center; color: #64748b; }
/* 楼层勾选行背景，与资产/附件选中态一致 */
.asset-table--floor tbody tr.floor-row--selected td { background: var(--grid-cell-selected, #dbeafe); }
.asset-table--floor tbody tr.floor-row--selected:hover td { background: var(--grid-cell-hover, #e7f1fb); }
/* flex 单元格需改用 justify-content 才能生效 */
.attach-table td.attach-name-cell { justify-content: flex-start; }
.attach-table td.attach-ops, .asset-table--detail td.asset-ops { justify-content: center; }
/* 金额列沿用数字居右规则 */
.asset-num { text-align: right; font-variant-numeric: tabular-nums; }

/* ===== sticky 操作列边框根治：附件 / 资产 / 楼层 =====
   根因 1：表格 min-width:100% 加上左右各 12px 外边距，使表格总比滚动容器宽约 24px，
           默认就产生横向滚动，sticky 列被左移，边框却留在原网格位置 → 表头与数据行错位。
   根因 2：border-collapse:collapse 下边框归表格网格所有，不随 sticky 单元格移动。
   修法：min-width 扣掉外边距消除虚假溢出；改用 separate+0 间距让边框随单元格一起移动。
   变更记录表格 (.asset-table--change) 已有独立外框机制，不参与此处改动。 */
.attach-table,
.asset-table:not(.asset-table--change) { border-collapse: separate; border-spacing: 0; }
.attach-table { min-width: calc(100% - 24px); }
.asset-table:not(.asset-table--change) { min-width: calc(100% - 24px); }
.asset-table--floor { min-width: max(900px, calc(100% - 24px)); }

.attach-table th, .attach-table td,
.asset-table--detail th, .asset-table--detail td,
.asset-table--floor th, .asset-table--floor td {
  border: 0;
  border-right: 1px solid #d5dfea;
  border-bottom: 1px solid #d5dfea;
}
/* sticky 操作列自带左边框，滚动时随列移动；前一列去掉右边框，避免两线叠成 2px */
.attach-table .attach-col-op, .attach-table td.attach-ops,
.asset-table--detail th:last-child, .asset-table--detail td.asset-ops,
.asset-table--floor th.floor-op-head, .asset-table--floor td.floor-ops {
  border-left: 1px solid #d5dfea;
}
.attach-table thead th:nth-last-child(2), .attach-table tbody td:nth-last-child(2),
.asset-table--detail thead th:nth-last-child(2), .asset-table--detail tbody td:nth-last-child(2),
.asset-table--floor thead th:nth-last-child(2), .asset-table--floor tbody td:nth-last-child(2) {
  border-right: 0;
}

/* 房间详情表格同样处理：sticky 操作列自带左边框，只有它的前一个单元格去掉右边框避免双线。
   这里必须用「+ 相邻兄弟」精确定位，不能用 nth-last-child(2)：使用记录/使用状态的最后一列不是操作列，
   用 nth-last-child(2) 会误删「说明」「结束时间」等列之间的边框线。 */
.room-table th.room-col-fixed-right, .room-table td.room-col-fixed-right { border-left: 1px solid #d5dfea; }
.room-table thead th:has(+ th.room-col-fixed-right),
.room-table tbody td:has(+ td.room-col-fixed-right) { border-right: 0; }

/* 操作列按钮不允许被 text-overflow 省略：列宽已由拖拽指令按内容撑足 */
.attach-table td.attach-ops,
.asset-table--detail td.asset-ops,
.asset-table--floor td.floor-ops,
.room-table td.room-col-fixed-right {
  overflow: visible; text-overflow: clip;
}

/* 变更记录表格 margin 为 0：最外列遮边与列宽拖拽把手各伸出 2~3px，会制造无谓横向滚动条。
   外框线已由 frame 绘制，遮边可去掉；末列拖拽把手收回单元格内。 */
.asset-table--change .change-outer-left::before,
.asset-table--change .change-outer-right::after { display: none; }
.asset-table--change thead th:last-child .col-resize-handle { right: 0; width: 4px; }
.asset-table--change thead th:last-child .col-resize-handle::after { left: 2px; }

/* 通用分页条（附件信息 / 资产信息） */
.table-pager {
  display: flex; align-items: center; justify-content: flex-end; gap: 5px;
  padding: 4px 12px 8px; color: #64748b; font-size: 11.5px;
}
.table-pager__total { white-space: nowrap; }
.table-pager__count { margin-right: 4px; white-space: nowrap; color: #334155; }
.table-pager button {
  appearance: none; cursor: pointer; min-width: 26px; height: 24px;
  padding: 0 6px; font-size: 11.5px; border-radius: 4px;
  border: 1px solid #cbd5e1; background: #ffffff; color: #475569;
}
.table-pager button:hover:not(:disabled) { border-color: #0284c7; color: #0284c7; }
.table-pager button.active {
  border-color: #0b6fb8; color: #fff; background: #0b6fb8;
}
.table-pager button:disabled { cursor: not-allowed; opacity: .45; }
.table-pager__size {
  appearance: none; cursor: pointer; outline: none;
  margin-left: 6px; height: 24px; padding: 0 4px;
  font-size: 11.5px; border-radius: 4px;
  border: 1px solid #cbd5e1; background: #ffffff; color: #475569;
}
.table-pager__size:hover, .table-pager__size:focus { border-color: #0284c7; color: #0284c7; }

.tab-note { margin: 4px 16px 14px; color: #64748b; font-size: 11px; line-height: 1.6; }
.room-source-note { margin: -8px 16px 14px; color: #475569; font-size: 11px; line-height: 1.6; }
.room-source-note b { color: #0f172a; font-weight: 500; }
.tab-empty { margin: 18px 16px; color: #64748b; font-size: 13px; text-align: center; }

/* 表头列宽拖拽把手 */
.col-resize-handle {
  position: absolute; right: -3px; top: 0; bottom: 0; width: 7px;
  cursor: col-resize; z-index: 4; touch-action: none;
}
.col-resize-handle::after {
  content: ''; position: absolute; left: 3px; top: 22%; bottom: 22%;
  width: 2px; border-radius: 1px; background: transparent;
}
.col-resize-handle:hover::after, .col-resize-handle--active::after { background: #0284c7; }

/* 变更记录：普通宽表（变更时间为常规字段，无时间线），可勾选列显示 */
/* 外框不参与滚动：最左/最右边线固定在 12px 间距处，表格横向滚动时不会被带走或被裁切 */
.change-table-frame { position: relative; margin: 10px 0; }
.change-table-frame::before,
.change-table-frame::after {
  content: ''; position: absolute; top: 0;
  height: var(--change-line-height, 100%); bottom: auto;
  width: 1px; background: #d5dfea; z-index: 5; pointer-events: none;
}
.change-table-frame::before { left: 12px; }
/* 右边线落在滚动容器内容右缘内侧 1px：放在 right:12px 会伸进滚动区产生 1px 假滚动条 */
.change-table-frame::after { right: 13px; }
/* 透明左右边框当作裁切边界：横向滚动时表格内容不会侵入弹窗两侧间距，固定列贴在 padding 边缘 */
.asset-table-wrap--change { border-left: 12px solid transparent; border-right: 12px solid transparent; }
/* 表格本体不带外框（会随滚动移动）；左右外边线由不滚动的外框绘制 */
/* 列宽合计小于容器时撑满内容区，保证外框右边线与表格右缘重合（否则右边线会悬在表格外侧） */
.asset-table--change { table-layout: fixed; width: max-content; min-width: 100%; font-size: 13px; margin: 0; border: 0; }
.asset-table--change th, .asset-table--change td {
  padding: 7px 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  border: 1px solid #d5dfea;
}
/* 表头完整显示、无背景色 */
.asset-table--change th { overflow: visible; text-overflow: clip; background: transparent; }
.asset-table--change td { background: var(--grid-cell-bg, #f3f7fb); }
.asset-table--change tbody tr:hover td { background: var(--grid-cell-hover, #e7f1fb); }
/* 固定列：楼栋名称/所在校区靠左，备注/操作内容靠右，横向滚动时不随内容移动 */
.asset-table--change .change-sticky-left { position: sticky; left: var(--sticky-left, 0px); z-index: 2; background: var(--grid-cell-bg, #f3f7fb); }
.asset-table--change .change-sticky-right { position: sticky; right: var(--sticky-right, 0px); z-index: 2; background: var(--grid-cell-bg, #f3f7fb); }
/* 固定表头需不透明底色遮挡滚动内容（其余表头仍无背景色） */
.asset-table--change thead th.change-sticky-left,
.asset-table--change thead th.change-sticky-right { z-index: 3; background: #ffffff; }
.asset-table--change tbody tr:hover td.change-sticky-left,
.asset-table--change tbody tr:hover td.change-sticky-right { background: var(--grid-cell-hover, #e7f1fb); }
/* 固定列边缘补 3px 不透明遮边（向内 2px、向外 1px）：彻底盖住滚动时从 1px 缝隙划过的文字，
   并在固定列边缘画出竖线。背景继承单元格（普通行浅色、悬停行变色、表头白色），滚动时不会闪烁。 */
.asset-table--change .change-sticky-left,
.asset-table--change .change-sticky-right { overflow: visible; }
.asset-table--change .change-seam-left::before,
.asset-table--change .change-seam-right::after {
  content: ''; position: absolute; top: 0; bottom: 0;
  width: 3px; background-color: inherit; pointer-events: none; z-index: 1;
}
.asset-table--change .change-seam-left::before { left: -1px; border-left: 1px solid #d5dfea; }
.asset-table--change .change-seam-right::after { right: -1px; border-right: 1px solid #d5dfea; }
/* 最外列自身边框与外框线重复，滚动到边缘时会多出一根线，直接去掉 */
.asset-table--change .change-outer-left { border-left: 0 !important; }
.asset-table--change .change-outer-right { border-right: 0 !important; }

/* ===== 表头吸附（附件/资产/楼层/变更/房间详情通用）=====
   滚动容器是各 .asset-table-wrap（已加 max-height + overflow-y:auto），表头 sticky 到其顶部。
   z-index 分层：数据行 sticky 列 1/2 < 普通表头 4 < 表头上的 sticky 列 5，保证交叉处表头盖住一切。
   所有表头统一给不透明底色，否则 transparent 表头会透出下方滚动的数据行。 */
.attach-table thead th,
.asset-table thead th,
.room-table thead th { position: sticky; top: 0; z-index: 4; background: #eaf0f7; }
/* 表头行里同时是右侧/左侧 sticky 列的单元格：层级再抬高，且给不透明底色 */
.attach-table thead th.attach-col-op,
.asset-table--detail thead th:last-child,
.asset-table--floor thead th.floor-op-head,
.room-table thead th.room-col-fixed-right,
.asset-table--change thead th.change-sticky-left,
.asset-table--change thead th.change-sticky-right { z-index: 5; background: #eaf0f7; }
/* 变更表表头原本白色，保持一致 */
.asset-table--change thead th.change-sticky-left,
.asset-table--change thead th.change-sticky-right { background: #ffffff; }


/* 楼盘表面板 */
.room-panel {
  position: absolute;
  z-index: 130;
  left: 16px;
  top: 64px;
  width: 220px;
  border: 1px solid #24324a;
  border-radius: 8px;
  background: rgba(20, 27, 43, 0.95);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(12px);
  overflow: hidden;
}
.room-panel__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 14px;
  border-bottom: 1px solid #24324a;
  color: #eaf2ff;
}
.room-panel__head strong { flex: 1; font-size: 14px; font-weight: 600; }
.room-panel__exit {
  height: 26px;
  padding: 0 10px;
  border: 1px solid #f87171;
  border-radius: 4px;
  color: #fca5a5;
  background: transparent;
  font-size: 12px;
  cursor: pointer;
}
.room-panel__exit:hover { background: rgba(248, 113, 113, 0.15); }

.room-panel__alloc {
  height: 26px;
  padding: 0 10px;
  margin-right: 6px;
  border: 1px solid #22d3ee;
  border-radius: 4px;
  color: #a5f3fc;
  background: rgba(34, 211, 238, 0.12);
  font-size: 12px;
  cursor: pointer;
}
.room-panel__alloc:hover { background: rgba(34, 211, 238, 0.24); }

.floor-switch {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 12px 14px 8px;
}
.floor-switch__btn {
  min-width: 40px;
  height: 30px;
  border: 1px solid #33415c;
  border-radius: 4px;
  color: #a7b4c8;
  background: #1a2335;
  font-size: 12px;
  cursor: pointer;
}
.floor-switch__btn:hover { border-color: #38bdf8; color: #eaf2ff; }
.floor-switch__btn.active {
  border-color: #38bdf8;
  color: #0b1220;
  background: #38bdf8;
  font-weight: 600;
}

.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  padding: 6px 14px 12px;
}
.legend span {
  display: flex;
  align-items: center;
  gap: 5px;
  color: #a7b4c8;
  font-size: 11px;
}
.legend i {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  border: 1.5px solid transparent; /* 描边色由内联样式按状态传入（deep），浅色底点在浅背景上仍有边界 */
}

/* 房间详情（位置由 JS 按被点击的房间格子动态计算） */
.room-detail {
  position: absolute;
  z-index: 130;
  width: 280px;
  max-width: calc(100% - 24px);
  border: 1px solid #24324a;
  border-radius: 8px;
  background: rgba(20, 27, 43, 0.95);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(12px);
  overflow: hidden;
}
.room-detail__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid #24324a;
  color: #eaf2ff;
}
.room-detail__head strong { flex: 1; font-size: 15px; font-weight: 600; }
.room-detail__status { font-size: 12px; }
.room-detail__close {
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 4px;
  color: #8a97ad;
  background: transparent;
  font-size: 18px;
  cursor: pointer;
}
.room-detail__close:hover { color: #f87171; background: #22314a; }

.room-detail dl { margin: 0; padding: 6px 14px 12px; }
.room-detail dl div {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 0;
  font-size: 13px;
  border-bottom: 1px dashed #1e2a40;
}
.room-detail dl div:last-child { border-bottom: 0; }
.room-detail dt { color: #8a97ad; }
.room-detail dd {
  margin: 0;
  color: #eaf2ff;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  text-align: right;
}
.room-detail__desc {
  margin: 0;
  padding: 0 14px 14px;
  color: #a7b4c8;
  font-size: 12px;
  line-height: 1.7;
}

.hint-bar {
  position: absolute;
  z-index: 120;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  padding: 6px 14px;
  border: 1px solid #24324a;
  border-radius: 20px;
  color: #7d8aa3;
  background: rgba(20, 27, 43, 0.82);
  font-size: 11px;
  pointer-events: none;
  backdrop-filter: blur(8px);
}

/* 工具栏分组 */
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  max-width: calc(100% - 32px);
  justify-content: flex-end;
}
.toolbar__group {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border: 1px solid #24324a;
  border-radius: 8px;
  background: rgba(20, 27, 43, 0.9);
  backdrop-filter: blur(8px);
}
.toolbar__label {
  padding: 0 6px 0 4px;
  color: #94a3b8;
  font-size: 11px;
  white-space: nowrap;
}
.toolbar__btn {
  height: 30px;
  padding: 0 12px;
  border: 1px solid #33415c;
  border-radius: 6px;
  color: #c3d0e5;
  background: transparent;
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s ease;
}
.toolbar__btn:hover { border-color: #38bdf8; color: #eaf2ff; }
.toolbar__btn.active {
  border-color: #38bdf8;
  color: #06121f;
  background: #38bdf8;
  font-weight: 600;
}
.toolbar__btn--ghost { border-style: dashed; color: #f87171; }
.toolbar__btn--ghost:hover { border-color: #f87171; background: rgba(248, 113, 113, 0.12); color: #fca5a5; }

/* 待开发功能占位条：单独占右上角第二行，避免加宽主工具栏压住居中的搜索框。
   按钮置灰 + 虚线边框 + not-allowed，明确「有此规划、暂不可点」。 */
.toolbar-pending {
  position: absolute;
  z-index: 120;
  top: 64px;
  right: 16px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border: 1px solid #24324a;
  border-radius: 8px;
  background: rgba(20, 27, 43, 0.9);
  backdrop-filter: blur(8px);
}
.toolbar-pending .toolbar__label {
  padding: 0 4px;
  color: #64748b;
}
.toolbar__btn--pending,
.toolbar__btn--pending:hover {
  border-color: #3b475c;
  border-style: dashed;
  color: #8492a8;
  background: rgba(30, 41, 59, 0.45);
  font-weight: 400;
  cursor: not-allowed;
  opacity: 0.78;
}
.toolbar__btn__tag {
  margin-left: 2px;
  font-size: 10px;
  color: #7b8aa1;
}

/* 视角操作引导条：视角模式时常驻在画面上方，明确告知如何操作/退出 */
.rotate-guide {
  position: absolute;
  z-index: 165;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: calc(100% - 32px);
  padding: 10px 14px;
  border: 1px solid #a78bfa;
  border-radius: 12px;
  background: rgba(16, 24, 40, 0.95);
  box-shadow: 0 16px 44px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(10px);
}
.rotate-guide__dot {
  flex: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #a78bfa;
  box-shadow: 0 0 0 4px rgba(167, 139, 250, 0.18);
}
.rotate-guide__text { display: flex; flex-direction: column; gap: 2px; }
.rotate-guide__text strong { font-size: 13px; font-weight: 700; color: #eaf2ff; }
.rotate-guide__text span { font-size: 12px; color: #b6c4da; }
.rotate-guide__exit {
  flex: none;
  height: 28px;
  padding: 0 10px;
  border: 1px solid #475569;
  border-radius: 6px;
  color: #eaf2ff;
  background: rgba(71, 85, 105, 0.5);
  font-size: 12px;
  cursor: pointer;
}
.rotate-guide__exit:hover { border-color: #a78bfa; background: rgba(167, 139, 250, 0.2); }
.rotate-guide__exit kbd,
.measure-guide__cancel kbd {
  margin-left: 4px;
  padding: 1px 4px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  border-radius: 3px;
  font-size: 10px;
  font-family: inherit;
  opacity: 0.8;
}

/* 右下角罗盘：N 指向正北，拖动旋转 / 单击复位。避开底部中间的 hint-bar。 */
.compass {
  position: absolute;
  z-index: 140;
  right: 18px;
  bottom: 58px;
  width: 62px;
  height: 62px;
  border-radius: 50%;
  border: 1px solid #475569;
  background: rgba(16, 24, 40, 0.88);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  backdrop-filter: blur(8px);
  cursor: grab;
  touch-action: none;
  user-select: none;
}
.compass--dragging { cursor: grabbing; }
.compass:hover { border-color: #a78bfa; }
.compass__face { position: relative; width: 100%; height: 100%; border-radius: 50%; }
.compass__n {
  position: absolute;
  top: 3px;
  left: 50%;
  transform: translateX(-50%);
  color: #f87171;
  font-size: 11px;
  font-weight: 800;
  line-height: 1;
}
.compass__needle {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 4px;
  height: 38px;
  transform-origin: 50% 50%;
}
.compass__tip {
  position: absolute;
  left: 50%;
  width: 0;
  height: 0;
  transform: translateX(-50%);
  border-left: 3px solid transparent;
  border-right: 3px solid transparent;
}
.compass__tip--n {
  top: 0;
  border-bottom: 18px solid #ef4444;
}
.compass__tip--s {
  bottom: 0;
  border-top: 18px solid #94a3b8;
}
.compass__center {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 8px;
  height: 8px;
  transform: translate(-50%, -50%);
  border-radius: 50%;
  background: #e2e8f0;
  box-shadow: 0 0 0 2px rgba(15, 23, 42, 0.7);
}

/* 量算操作引导条：测量进行时常驻在画面上方，明确告知如何结束 */
.measure-guide {
  position: absolute;
  z-index: 165;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  max-width: calc(100% - 32px);
  padding: 10px 14px 8px;
  border: 1px solid #38bdf8;
  border-radius: 12px;
  background: rgba(16, 24, 40, 0.95);
  box-shadow: 0 16px 44px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(10px);
}
.measure-guide--area { border-color: #f59e0b; }
.measure-guide__dot {
  flex: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #38bdf8;
  box-shadow: 0 0 0 4px rgba(56, 189, 248, 0.18);
}
.measure-guide--area .measure-guide__dot { background: #f59e0b; box-shadow: 0 0 0 4px rgba(245, 158, 11, 0.18); }
.measure-guide__text { display: flex; flex-direction: column; gap: 2px; min-width: 210px; }
.measure-guide__text strong { font-size: 13px; font-weight: 700; color: #eaf2ff; }
.measure-guide__text span { font-size: 12px; color: #b6c4da; }
.measure-guide__cancel {
  border: 1px solid #3a4a63;
  border-radius: 8px;
  padding: 8px 12px;
  background: transparent;
  color: #a7b4c8;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.measure-guide__cancel:hover { border-color: #f87171; color: #fca5a5; }
.measure-guide__sub { flex-basis: 100%; text-align: center; font-size: 11px; color: #8a97ad; }
.measure-guide kbd {
  display: inline-block;
  margin-left: 4px;
  padding: 1px 5px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  border-radius: 4px;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 10px;
  font-weight: 600;
  opacity: 0.85;
}

/* 量算结果面板 */
/* 结果卡片现在锚定在测绘范围内（left/top 由 measurePanelStyle 计算），不再是固定右下角 */
.measure-panel {
  position: absolute;
  z-index: 150;
  width: 236px;
  max-width: calc(100% - 24px);
  border: 1px solid #38bdf8;
  border-radius: 10px;
  background: rgba(16, 24, 40, 0.94);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(10px);
  overflow: hidden;
  /* 卡片浮在地图中间：只让「关闭按钮 / 分段列表」接收指针事件，
     其余部分点击穿透到地图，不挡继续打点或重新测量 */
  pointer-events: none;
}
.measure-panel--area { border-color: #f59e0b; }
.measure-panel__close, .measure-panel__segs { pointer-events: auto; }

/* 锚点小圆点：标出这张结果卡片对应的是哪一处测绘图形 */
.measure-anchor {
  position: absolute;
  z-index: 149;
  width: 12px;
  height: 12px;
  margin: -6px 0 0 -6px;
  border: 2px solid #38bdf8;
  border-radius: 50%;
  background: rgba(56, 189, 248, 0.25);
  box-shadow: 0 0 0 5px rgba(56, 189, 248, 0.18), 0 0 12px rgba(56, 189, 248, 0.6);
  pointer-events: none;
}
.measure-anchor--area {
  border-color: #f59e0b;
  background: rgba(245, 158, 11, 0.25);
  box-shadow: 0 0 0 5px rgba(245, 158, 11, 0.18), 0 0 12px rgba(245, 158, 11, 0.6);
}
.measure-panel__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid #24324a;
  color: #eaf2ff;
}
.measure-panel__head strong { flex: 1; font-size: 13px; font-weight: 600; }
.measure-panel__state {
  flex: none;
  padding: 2px 7px;
  border-radius: 10px;
  font-size: 11px;
  color: #8a97ad;
  background: rgba(138, 151, 173, 0.12);
}
.measure-panel__state--live {
  color: #86efac;
  background: rgba(34, 197, 94, 0.16);
  border: 1px solid rgba(34, 197, 94, 0.35);
}
.measure-panel__close {
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 4px;
  color: #8a97ad;
  background: transparent;
  font-size: 17px;
  cursor: pointer;
}
.measure-panel__close:hover { color: #f87171; background: #22314a; }
.measure-panel__body { padding: 10px 12px; }
.measure-panel__total { font-size: 13px; color: #a7b4c8; }
.measure-panel__total b {
  color: #38bdf8;
  font-size: 16px;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}
.measure-panel--area .measure-panel__total b { color: #f59e0b; }
.measure-panel__segs {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
  max-height: 96px;
  overflow-y: auto;
}
.measure-panel__segs li {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 8px;
  border-radius: 4px;
  margin-bottom: 4px;
  font-size: 12px;
  color: #c3d0e5;
  background: rgba(56, 189, 248, 0.08);
}
.measure-panel--area .measure-panel__segs li { background: rgba(245, 158, 11, 0.1); }
.measure-panel__segs li span:last-child { font-family: ui-monospace, monospace; color: #eaf2ff; }
.measure-panel__meta { margin-top: 6px; font-size: 12px; color: #8a97ad; }
.measure-panel__check {
  margin-top: 8px;
  padding: 7px 8px;
  border: 1px solid #33455f;
  border-radius: 5px;
  background: rgba(148, 163, 184, 0.08);
  font-size: 11px;
  line-height: 1.6;
  color: #b6c4da;
}
.measure-panel__check-title { color: #7dd3fc; font-weight: 600; margin-bottom: 2px; }
.measure-panel__check b { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
.measure-panel__check b.is-ok { color: #6ee7b7; }
.measure-panel__check b.is-warn { color: #fca5a5; }
.measure-panel__check-ratio { color: #94a3b8; }
.measure-panel__check-warn { margin-top: 4px; color: #fca5a5; }
.measure-panel__tip {
  padding: 7px 10px;
  border-top: 1px solid #24324a;
  color: #b6c4da;
  font-size: 11px;
  line-height: 1.5;
}

</style>
