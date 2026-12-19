/**
 * MapScene —— 高德地图 + Three.js 融合核心
 *
 * 技术要点：
 * 1. 高德地图作为底图（viewMode: '3D'）。
 * 2. 通过 AMap.GLCustomLayer 将 Three.js 场景叠加到地图上，共享同一个 WebGL 上下文。
 * 3. 每帧用 map.customCoords.getCameraParams() 同步地图相机到 Three.js 相机。
 * 4. renderer.autoClear = false 保留底图；renderer.resetState() 重置 GL 状态。
 * 5. 模型放置：WGS84 锚点 → GCJ-02 → customCoords.lngLatToCoord() → 世界坐标。
 * 6. 交互：Raycaster 拾取 Mesh，高亮、悬停、点击、按名称飞行定位。
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { wgs84ToGcj02, gcj02ToWgs84 } from '../utils/coordTransform';
import { haversineDistance, polygonArea } from '../utils/measureMath';
import { installGroundProbe } from '../debug/groundProbe';
import type { SceneConfig } from '../config/mapConfig';
import { ROOM_STATUS_CONFIG, type Room } from '../data/roomData';
import {
  buildSafeViewPanBounds,
  clampLngLatToRect,
  clampToSafeViewPanBounds,
  isPushingOutward,
  expandRectToInclude,
  expandRectByMeters,
  insetRectByZoom,
  isLngLatInRect,
  type LngLatRect,
  type SafeViewPanBounds,
  type WorldRect,
} from '../utils/panLimit';

/** 首屏性能量算基准：模块脚本执行时刻（≈页面交互起点），用于把各阶段耗时统一到「距页面加载」 */
const SCENE_T0 = performance.now();

/**
 * 地图缩放级别范围。上限维持 20（高德最大值，室内视角放宽到 20）；
 * 全校视角由 overviewZoomCap 硬限在「取景 zoom + 0.5」（实测约 18.66）。
 * 下限：s649 按用户反馈「缩到最小后模型太小」由 17.2 提高到 17.9
 * （减 mapZoomOut 0.5 后实际下限 17.4，比取景 18.16 仅低约 0.76 级，
 *  模型最小约为取景时的 59%，不会再缩成小点）。
 * 可用 URL ?minzoom= 覆盖下限（排查/自定义时用）。
 */
const MIN_ZOOM_DEFAULT = 17.9;
const MAX_ZOOM = 20;

/**
 * 地图拖拽平移开关。默认允许拖拽（dragEnable=true），用「自管理软边界」把地图中心
 * 限制在「模型实际占地的经纬度矩形（外扩 PAN_MARGIN_METERS）」内：不论放大缩小，
 * 可拖范围都在模型边缘位置；到边界逐轴停住（撞墙感），不沿连线回拽圆心、无回弹。
 *
 * 边界固定、与缩放无关：旧版曾按 zoom 收紧半径（放大后缩到 ~200m），导致模型边缘还在
 * 600m 外就被硬拽回，用户感觉"在边界处回弹/卡住"——已废弃。
 *
 * 为什么不用高德 setLimitBounds：实测在 3D 斜视（pitch=73）下它会在松手后把中心硬拉回
 * （诊断：松手后回弹 ~580m），无法用。
 *
 * viewNudge 把初始取景中心推到模型外约 270m，首次建边界时扩展矩形包含它，避免加载即贴边。
 * 模型校准/缩放改变几何时，边界在 applyPanLimit 里按最新 bbox 重算。
 *
 * 实现：监听地图 move 事件，中心超出矩形时用 setCenter 逐轴钳到边界（防重入）；
 * flyTo / 室内 / 测量等程序化定位期间先 disablePanGuard，落位后再恢复钳制。
 * URL ?drag=0 完全禁用拖拽（回退到锁死居中）；?panrange=<米> 显式指定半径，0 = 不限制。
 */
const DRAG_ENABLE_DEFAULT = true;
/** 默认拖动半径兜底值（米）：模型 bbox 未算出前的临时值；正常运行时被模型外接圆+PAN_MARGIN 覆盖 */
const PAN_LIMIT_METERS_DEFAULT = 80;
/** 拖动边界相对模型外接圆的外扩余量（米）：用户要求"边界在模型外轮廓之外约 10 米" */
const PAN_MARGIN_METERS = 10;
/** s661 抬手后惯性兜底的迟滞阈值（米）：小于此越界量不动，避免逐帧微调抖动 */
const PAN_SETTLE_EPS_METERS = 1.2;
/** 惯性纠偏的落点再往边界内侧收一点，避免刚钳回就被下一帧惯性推出、反复微调 */
const PAN_SETTLE_INSET_METERS = 0.6;

/**
 * 地图视野扩张：把模型 scale 乘 2^n 放大（n=MAP_ZOOM_OUT_DEFAULT）。
 * 自适应取景会以放大后的模型重算——取景距离变大（实测 686→954m）、zoom 自动减小约 n 级，
 * 于是"地图瓦片覆盖范围变大、模型屏幕大小不变"，四周露出更多真实地图（省道、空地），
 * 远景不再"模型直接顶到天际线"，解决"地图显示区域很小"的视觉错觉。
 * pitch=73 的天际线位置由俯仰角决定、与 zoom 无关，单纯缩地图不改变天际线位置；
 * 此方案是在保持模型主体大小不变的前提下拉开地图视野。
 *
 * ⚠️ 不要在 finalZoom 里再手动减 n：模型放大已令取景自动拉远，重复会双重拉远让模型变小。
 * 配套：地图 zooms 下限放宽 n 级（MIN_ZOOM_DEFAULT - n），否则自动算出的 zoom 被 clamp 回下限。
 * URL ?mapzoomout=<n> 覆盖（0=关闭，回到取景即贴天际线的旧观感）。
 */
const MAP_ZOOM_OUT_DEFAULT = 0.5;

/**
 * 建筑外墙 / 窗格贴图的 mipmap LOD bias（负值）。
 * 远糊主因是拉远时引擎自动切到低清 mip 层，窗格纹理被压成几像素；负 bias 强制多用一层更高清的 mip，
 * 远看墙面立刻清楚一档。各向异性(8x)只救斜视发虚、救不了正对远看的窗格粘连，故需要 bias 补这一刀。
 *
 * three r162 的 Texture 没有 bias 属性（设了无效），真正落地方式是改 shader：
 * 对目标材质的 map 采样从 texture2D(map,vMapUv) 改成 texture2D(map,vMapUv,uMipBias)。
 * WebGL1 下三参数采样是 GLSL ES 1.00 标准；WebGL2 下 three 会把 texture2D 宏替换成 texture，
 * texture(map,uv,bias) 同样合法，故两端通用。
 *
 * 默认 -1（加强档，拉远时外墙更清楚）。取值范围 -1.5~0，不要 < -1.5（远处会出噪点和闪烁）。
 *
 * 手动调试（URL ?mipbias=<值> 强制覆盖默认值）：
 *   ?mipbias=-0.5  回到保守档（高分屏或拉远后出现噪点/闪烁时用）
 *   ?mipbias=-0.7  折中档
 *   ?mipbias=0     彻底关闭
 *
 * 仅作用于建筑外墙/窗格材质（BK_Facade_* / M_GymWall / M_TeachBase / 食堂 / *Porch*），
 * 不动地面/道路/树木/水面/天空等（这些锐化会放大噪点或产生摩尔纹）。
 */
const MIP_BIAS_DEFAULT = -1;

/**
 * 淡雾（大气透视）配置：让远处楼栋略微发白、融入灰白底图，弱化"贴纸感"。
 * - FOG_COLOR 取浅灰白，与 whitesmoke 底图同色系，远处才自然衔接而非蒙一层雾蓝；
 * - 雾的 near/far 不写死：模型尺度 ~700m，而相机随缩放/俯仰在 200~2300m 间大幅变化，
 *   固定值会"拉近没雾、拉远全白"。故每帧按相机到模型包围盒的实际距离自适应（见 refreshFog）。
 * - 强度按「最远角点处的雾因子」控制：0.45 = 最远处混入约 45% 雾色，远处明显发白但楼体仍清晰可辨
 *   （实测 0.34 太淡几乎看不出、0.60 偏浓会糊掉远处楼栋，0.45 是"轻微淡雾"平衡点）。
 *   默认关闭（用户要求去掉迷雾）；需要时 URL ?fog=1 重新开启，?fogamount=0.5 调强度（0~1）。
 */
const FOG_COLOR = '#e9ecee';
const FOG_AMOUNT_DEFAULT = 0.45;

/** 常驻楼栋名称标签的数据结构 */
interface BuildingLabel {
  node: string; // GLB 节点名（数字主键，0–25）
  display: string; // 显示名（真实楼名，来自 buildingNameAliases）
  obj: THREE.Object3D; // 对应建筑节点（用于按校准后的世界矩阵重算锚点）
  anchor: THREE.Vector3; // 楼栋世界坐标顶端中心（缓存，校准后重建）
  el: HTMLDivElement;
}

/** 拾取结果 */
export interface PickResult {
  /** 被射线命中的 Mesh */
  object: THREE.Object3D;
  /** 可选择的父对象（命名分组，通常是「建筑/道路/水系」） */
  target: THREE.Object3D;
  /** 对象名称 */
  name: string;
  /** 命中点的世界坐标 */
  point: THREE.Vector3;
  /** 命中点对应的 WGS84 经纬度 */
  lngLat: [number, number];
  /** 屏幕坐标（用于 tooltip 定位） */
  screenX: number;
  screenY: number;
  /** 是否命中了房间格子（楼盘表模式） */
  isRoom: boolean;
  /** 命中的房间数据（isRoom 为 true 时有效） */
  room?: Room;
}

/** 测量结果（测距 / 测面） */
export interface MeasureResult {
  mode: 'distance' | 'area';
  /** 测距：各分段长度（米） */
  segments?: number[];
  /** 测距总长度（米）或测面面积（㎡） */
  value: number;
  /** 已打点数 */
  points: number;
}

/**
 * 模型校准（微调对齐）参数。在 config 的基础定位之上叠加，
 * 全部为「增量」，默认 0/1 表示与 config 一致：
 * - offsetX / offsetY：东向 / 北向平移（米），叠加在 config.anchorOffset 之上；
 * - rotationZ：绕竖直轴的朝向微调（度），叠加在 config.modelRotation[2] 之上；
 * - elevation：海拔高度微调（米），叠加在 config.modelElevation 之上；
 * - scale：缩放倍率（1 = 不变），最终缩放 = config.modelScale × scale。
 */
export interface ModelCalibration {
  offsetX: number;
  offsetY: number;
  rotationZ: number;
  elevation: number;
  scale: number;
}

/** 校准参数默认值（与 config 完全一致，未做任何微调） */
export const DEFAULT_CALIBRATION: ModelCalibration = {
  offsetX: 0,
  offsetY: 0,
  rotationZ: 0,
  elevation: 0,
  scale: 1,
};

export interface MapSceneCallbacks {
  onModelProgress?: (percent: number) => void;
  /** 模型加载后处理阶段进度（贴图解码 / 优化 / 检测等），用于在加载遮罩上显示当前步骤，避免「卡在 100%」的观感 */
  onModelStage?: (label: string, done?: number, total?: number) => void;
  onModelReady?: () => void;
  /**
   * 取景收敛 + 模型首帧真正渲染完成（shader 编译/贴图上传已就绪）后才触发。
   * 加载遮罩应保持到本回调之后才揭开：初始取景跳变、首帧渲染的耗时都发生在遮罩后面，
   * 用户看到的第一个画面就是「模型已画出 + 楼栋标签已定位」的稳定画面，
   * 避免「先看到孤零零的楼栋标注、停一下才出模型」的观感。
   */
  onFitComplete?: () => void;
  onModelError?: (err: unknown) => void;
  onMapError?: (err: unknown) => void;
  /** 悬停（未命中时为 null） */
  onHover?: (result: PickResult | null) => void;
  /** 点击选中（未命中时为 null） */
  onSelect?: (result: PickResult | null) => void;
  /** 双击（未命中时为 null），用于进入室内视角 */
  onDoubleClick?: (result: PickResult | null) => void;
  /**
   * 地图视角变化时触发（平移 / 缩放 / 旋转 / 俯仰 / 飞行）。
   * 用于让锚定在模型节点上的浮层（属性面板、房间详情）跟随节点移动。
   */
  onViewChange?: () => void;
  /** 测量结果更新回调（测距 / 测面；传 null 表示清除） */
  onMeasureUpdate?: (data: MeasureResult | null) => void;
  /** 测量进行中状态变化（true=正在打点，false=已完成/已清除），用于「完成」按钮显隐 */
  onMeasureActive?: (active: boolean) => void;
}

/** 模型数据概览：全部由运行时遍历当前已加载的 GLB 统计得出，不含任何写死/示例数值。
 *  上层在 onModelReady 之后调用 getModelStats() 取用。 */
export interface ModelStats {
  /** 可拾取/可搜索的楼栋节点数（listObjects 口径） */
  buildings: number;
  /** glTF 场景节点总数 */
  nodes: number;
  /** 实际可见的网格数（父级被过滤隐藏的不计入） */
  meshes: number;
  /** 可见网格的顶点总数 */
  vertices: number;
  /** 可见网格的三角面总数 */
  triangles: number;
  /** 去重后的材质数 */
  materials: number;
  /** 去重后的贴图数 */
  textures: number;
  /** GLB 文件字节数（优先取实际下载缓冲长度，退化取 Content-Length） */
  bytes: number;
  /** 下载+解析耗时 ms */
  parseMs: number;
  /** 下载+解析+后处理+挂载总耗时 ms */
  loadMs: number;
  /** 上一帧的 draw call 数（renderer.info，可能为 0） */
  drawCalls: number;
  /** 模型 URL 上的版本号，如 20261112l */
  version: string;
}

const R_METERS_PER_DEG = 111319.49; // 墨卡托经度方向 米/度

export class MapScene {
  private container: HTMLDivElement;
  private config: SceneConfig;
  private callbacks: MapSceneCallbacks;

  private map: any = null;
  private customCoords: any = null;
  private glLayer: any = null;
  /** 是否允许拖拽平移地图；默认 true（小范围拖动），URL ?drag=0 可禁用（锁死居中） */
  private dragEnable = DRAG_ENABLE_DEFAULT;
  /** 拖动范围半幅（米）；URL ?panrange= 可覆盖，0 = 不限制 */
  private panRangeMeters = PAN_LIMIT_METERS_DEFAULT;
  /** 地图视野扩张：取景 zoom 再减多少级、模型 scale 乘 2^n 补偿；URL ?mapzoomout= 可覆盖，0=关闭 */
  private mapZoomOut = MAP_ZOOM_OUT_DEFAULT;
  /** 建筑外墙贴图 mipmap LOD bias（负值=拉远时多用高清 mip）；默认 -1，URL ?mipbias= 可覆盖（调试值见文件头注释） */
  private mipBias = MIP_BIAS_DEFAULT;
  /**
   * s649「拖拽临时降质消闪」：交互期动态施加的**正向** mip bias（+值=强制用更模糊的 mip 层）。
   * 原理：直绘零 MSAA 下，墙面线/女儿墙/水面/树冠等高频纹理在斜视拖拽时欠采样 → 时域闪烁。
   * 正 bias 把采样推向低清 mip（低通消闪），代价是拖动中贴图细节糊——这是此前「拖动模糊」的主因。
   *
   * 🔴 默认 0（关闭）：WebGL1 下 sRGB 贴图已保住 mipmap，缩放频闪从源头根治，不再需要靠推低清 mip
   * 来消闪；保留这层降质只会让楼栋糊。实测 ?dragq=1&dragmip=0 = 流畅 + 不糊 + 不闪，故固化。
   * 高分屏的卡顿交给 dragQuality 的 0.85x 降采样解决（省像素，不动贴图清晰度）。
   * URL ?dragmip= 可覆盖（0~3）；需要旧「拖拽降质消闪」行为时用 ?dragmip=1.5。
   */
  private dragMipBias = 0;
  /** 所有已注入 mip bias 的材质 uniform，供交互期动态改写 value（避免重编译 shader） */
  private mipBiasUniforms: Array<{ value: number }> = [];
  /** 诊断开关（?msaa=0/1/4）：强制全程（含拖拽）走离屏 RT + blit，采样数由参数指定。
   *  用于验证「拖拽时墙面/女儿墙/水面/树冠闪烁」是否来自高德共享 context 下直绘零抗锯齿。
   *  默认 false，不改变线上行为。
   *  ?msaa=0 → 无 MSAA 纯 RT+blit（验证「闪烁消失是否只靠 RT 路径而非 MSAA 本身」）
   *  ?msaa=1 → 2x（默认档）；?msaa=4 → 4x 对照。 */
  private forceMsaa = false;
  /**
   * 交互期高质量渲染（默认开）：让拖拽/缩放帧也走「离屏 RT + downsample + 锐化」blit 路径，
   * 与静止帧画质完全一致，消除 WebGL1 下「移动糊、停止清晰」的落差。
   * 代价：移动帧从 1 趟直绘变成 RT 渲染 + 全屏 blit 2 趟；高分屏有硬件 MSAA 时由
   * canInteractHq() 自动跳过（那里走 0.85x 降采样支路已够清晰），仅 WebGL1/低分屏需要。
   * ?ihq=0 可关闭回到裸直绘做 A/B 对比。
   */
  private interactHq = true;
  /** forceMsaa 下的 MSAA 采样数：?msaa=0 → 0（无采样），1 → 2，4 → 4 */
  private msaaSamples = 2;
  /** forceMsaa 下离屏 RT 相对 drawingBuffer 的分辨率倍率：默认 1（全分辨率保抗锯齿）；?msaascale= 可覆盖 */
  private msaascale = 1;
  /**
   * ?fxaa=1：用 FXAA 后处理抗锯齿替代 MSAA（架构性方案）。
   * MSAA 成本 = 模型占屏像素 × 采样数，放大模型时填充率暴涨 → 卡；
   * FXAA 成本 = 全屏固定 1 趟 5 点采样，与模型占屏无关，且能抹平高频纹理走样（闪烁根因）。
   * 走全分辨率 RT + 0 MSAA，blit 时注入 FXAA。?fxaastrong= 可调强度。
   */
  private fxaaMode = false;
  private fxaastrong = 0.5;
  /** 当前拖动边界锚点中心 [lng, lat]（仅 ?panrange 显式模式的兼容字段） */
  private panAnchor: [number, number] | null = null;
  /** panrange 是否被 URL 显式指定（显式时锚点仍用取景中心/模型中心由调用方决定，半径直接用指定值） */
  private panRangeExplicit = false;
  /** 模型实际占地的经纬度矩形（GCJ-02）+ 外扩余量（基准，不随缩放变）；
   *  实际钳制用 insetRectByZoom(panRectBase, panFitZoom, zoom) 得到随缩放温和内缩的矩形。
   *  模型几何/校准变化后置 null 重算。 */
  private panRectBase: LngLatRect | null = null;
  /** 取景 zoom：内缩基准（模型填满屏幕时的级别）。仅取景时记录，flyTo 定位不改。 */
  private panFitZoom: number | null = null;
  /** 缓存的模型 bbox 原始矩形（未外扩、未含取景中心）；模型几何/校准变化后置 null 重算 */
  private modelPanBounds: LngLatRect | null = null;
  /** 模型 bbox 的世界坐标版（米）：旋转边界用四角投影构建，与经纬度矩形一起缓存 */
  private modelPanBoundsWorld: WorldRect | null = null;
  /** 定位动画落位后重建边界的防抖定时器：连续定位只以最后一次的中心为准 */
  private panLimitTimer: number | null = null;
  /** 软边界钳制：程序化定位动画期间暂停，避免逐帧钳回把定位截断 */
  private panGuardSuspended = false;
  /** 软边界钳制重入锁：setCenter 会派发 move 事件，钳回期间屏蔽重复处理 */
  private panGuardBusy = false;
  /** 地图缩放下限（阻止模型被缩成小点消失）；URL ?minzoom= 可覆盖，默认 MIN_ZOOM_DEFAULT */
  private minZoom = MIN_ZOOM_DEFAULT;
  /** 全校 3D 视角相对取景 zoom 允许放大的级数（见 config.overviewZoomCap） */
  private overviewZoomCap = 0.5;
  /** 当前生效的缩放上限：全校 = 取景 zoom + cap；室内楼层视角临时放宽到 20。 */
  private overviewZoomMax = MAX_ZOOM;
  /** 取景完成后地图画布上移裁掉天空：视口高度比例（0=不裁）。见 config.skyClipFrac。 */
  private skyClipFrac = 0;

  private renderer: THREE.WebGLRenderer | null = null;
  private lowEnd = false; // 低配设备标记：用于降低渲染负载（关阴影 / 跳过 PMREM / 像素比封顶）
  /** 画质增强档（默认开）：高配下保留 2048 贴图 / 离屏 RT MSAA / 抬升像素比。
   *  ?q=low 关闭 → 回退到老的省 CPU 路径。低配机的像素比已默认封顶 1（见 lowEndPrCap），
   *  其余增强（sRGB 保 mipmap / 贴图精度）仍保留。 */
  private qualityBoost = true;
  /** 低配机渲染像素比上限：默认 1（固化 ?q=low 的省填充率收益，弱机拖动不卡）。
   *  ?lowpr=1.35 可恢复旧的抬升行为（画面更细但弱机更卡）；高配机不受此值影响。 */
  private lowEndPrCap = 1;
  /** 均匀光照档（默认开）：加大环境/半球光、压低主方向光，让背光面不再掉一档。
   *  贴图是 DIFFUSE 烘焙（自带明暗），叠加固定方向的主光会把「迎光/背光」差放大；
   *  改成环境光主导后各朝向亮度接近，代价是立体感/阴影变淡。
   *  ?flatlight=0 可切回旧的方向性光照做 A/B 对比。 */
  private flatLight = true;
  private loadStartTs = 0; // 模型下载+解析发起时刻（prefetchModel 或 startModelLoad 入口），用于量「下载+解析」耗时
  private onLoadEntryTs = 0; // 模型解析完成的入口时刻（下载+解析完成后），用于把耗时拆分为「下载/解析」与「后处理」两段
  private modelReadyTs = 0;  // 模型挂载完成（onModelReady 触发前）时刻，用于统计总加载耗时
  private modelBytes = 0;    // GLB 字节数，来自预取缓冲或下载进度事件的 Content-Length
  private modelPrefetchGltf: any = null;   // 已解析完成的 GLTF（来源：预取缓冲或即时 load）
  private modelPrefetchStarted = false;    // 预取是否已发起（防止重复下载同一模型）
  private modelOnLoadRan = false;          // runModelOnLoad 是否已执行（防止重复后处理/挂载）
  private ready = false;                   // initThree 完成（renderer/scene/customCoords 均就绪）标记
  private prefetchStartTs = 0;             // 模型预取发起时刻，用于日志
  private prefetchedBuffer: ArrayBuffer | null = null; // 提前并行下载的 GLB 二进制（await loadAMap 期间），就绪后直接 parse
  private prefetchedUrl = '';              // 与 prefetchedBuffer 对应的模型地址
  private prefetchFetch: Promise<ArrayBuffer> | null = null; // 下载「进行中」的 fetch promise：组件层在 await loadAMap 期间发起，直接交给我们复用，使「模型下载」与「高德 WebGL 初始化」完全并行且不重复拉取
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private modelRoot: THREE.Object3D | null = null;
  private raycaster = new THREE.Raycaster();
  /** 已应用的渲染视口（CSS 像素，three 会再乘 pixelRatio）。尺寸变化时重设，保证模型铺满整块高德画布 */
  private appliedVpW = -1;
  private appliedVpH = -1;
  /** 上一帧的地图视角签名，用于检测视角变化 */
  private lastViewSig = '';
  /** 上一帧用于同步相机的视角签名；与 lastViewSig 一致时说明视角未变，可复用相机、跳过 getCameraParams 重算 */
  private lastCamSyncSig = '';
  /**
   * fitToBuildings 取景后的迭代微调数据。
   * 「距离→缩放」换算依赖高德内部相机模型，可能与实际有偏差（偏近/偏远），
   * 故取景后在 render() 里用真实相机逐帧复核：按实测「出画倍率」比例修正 zoom，
   * 直到全部建筑角点都落在屏幕安全区（收敛于「刚好能看到全部建筑」的最大缩放）。
   * startedAt 超时后放弃（避免与用户操作打架）。
   */
  private fitRefine: {
    corners: THREE.Vector3[];
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    /** 取景中心（GCJ-02 [lng, lat]，= 建筑群实际中心，保证模型居中于屏幕） */
    center: [number, number];
    /** 取景俯仰角（自适应搜索所得，微调全程保持不变） */
    pitch: number;
    /** 上一次我们主动设置的 zoom / center（识别相机是否已生效 / 是否被用户改动） */
    lastZoom: number;
    lastCenter: [number, number];
    /** 剩余迭代次数 */
    tries: number;
    /** 开始时间戳（ms），超时放弃 */
    startedAt: number;
  } | null = null;

  private gcjCenter: [number, number];
  private gcjAnchor: [number, number];
  /** 锚点（含微调偏移）在 customCoords 空间的坐标 */
  private anchorWorld = new THREE.Vector3();

  /** 当前高亮对象（用于 clearHighlight 还原） */
  private highlightedObject: THREE.Object3D | null = null;
  /** 当前高亮是否为「仅楼顶」模式（悬停用）：幂等判断需带上，避免从整栋高亮切到仅楼顶时被误跳过 */
  private highlightRoofOnly = false;
  /** 当前高亮的本色混合比例（0~1）：幂等/缓存键都要带，避免 hover 楼顶与选中整栋串用 */
  private highlightIntensity = 0;

  // —— 悬停拾取节流相关字段 ——
  /** 由 mousemove 写入的最新待拾取坐标。
   *  拾取必须「随鼠标移动立即触发」，不能依赖 render() 每帧消费——
   *  AMap 自定义图层在地图静止时未必每帧回调 render，若把拾取挂到 render 里，
   *  鼠标在静止地图上移动就不会触发高亮（这正是高亮失效的根因）。 */
  private hoverLatest: { x: number; y: number } | null = null;
  /** 当前帧是否已排程一次拾取（合并一帧内多次 mousemove，保证每帧至多一次 raycast） */
  private hoverRafScheduled = false;
  /** 上一次实际执行拾取的坐标（位移 < 1px 视为同位置跳过，避免原地抖动重复拾取） */
  private lastHoverPos: { x: number; y: number } | null = null;
  /** 各建筑的世界轴对齐包围盒（AABB），用于 raycast 前做廉价粗筛，避免对整模型全量求交 */
  private buildingBoxes: { obj: THREE.Object3D; box: THREE.Box3 }[] = [];
  /** 校准拖拽时阴影重算的防抖定时器（避免每次 setCalibration 都重算阴影图） */
  private shadowUpdateTimer: number | null = null;
  /** 重绘排程标志：将分散在各处的 map.render() 合并为「每动画帧至多一次」，消除重绘风暴（悬停扫楼/拖拽/量算时 CPU 尖峰的主因） */
  private renderScheduled = false;
  /** 悬停用浏览器原生 pointermove（capture）：绕开高德 map.on('mousemove') 的内部事件代理与按需渲染周期 */
  private hoverDomHandler: ((e: PointerEvent) => void) | null = null;
  /** 上一次上报的悬停结果指纹：鼠标在同一栋楼内移动时不重复触发 Vue 更新 / 高亮 / 底图重绘 */
  private lastHoverKey: string | null = null;
  /** 悬停拾取排程的 rAF id（destroy 时取消，避免跨实例泄漏） */
  private hoverRafId: number | null = null;
  /** 原生指针是否按下：部分输入方式下拖动时 pointermove.buttons 会是 0，不能只靠 buttons 判断 */
  private pointerIsDown = false;
  /** 抬手后的边界复查定时器：高德可能在 pointerup 后异步派发最后一段惯性位移（无 mapmove 事件），
   *  这里延迟复查一次兜底，避免中心残留界外几十米。 */
  private panSettleTimer: number | null = null;
  /** 最近一次视角变化时间戳：拖动/缩放/飞行期间一律不做悬停拾取（停下 90ms 再恢复） */
  private lastViewChangeAt = 0;
  private pointerDownHandler: ((e: PointerEvent) => void) | null = null;
  private pointerUpHandler: ((e: PointerEvent) => void) | null = null;
  /** s648：手势层边界拦截。在 window 的 mousemove 捕获阶段检测越界，整把回退到上一界内中心，
   *  底图与模型一起停住；不再用 setCenter 逐帧跟高德手势对抗（那是回弹闪烁的根源）。 */
  private panPointerGuardHandler: ((e: Event) => void) | null = null;
  private panGuardLastCenter: [number, number] | null = null;
  /** s661 贴墙粘滞：一旦撞墙就锁在该边界点，只有鼠标明确往回拖才放行。
   *  没有它时中心恰好落在 clamp 容差内会放行一帧，高德立刻推出界，下一帧再钳回，
   *  两个边界点逐帧交替 → 底图和模型一起闪烁。 */
  private panGuardWall: {
    world: [number, number];
    pointerX: number;
    pointerY: number;
    outX: number;
    outY: number;
    ux: number; uy: number; vx: number; vy: number;
    bounds: SafeViewPanBounds;
  } | null = null;
  /** s668 垂直轴向拖动：pitch=73 下从屏幕右侧垂直下拖时，高德的「抓取点透视」会把中心
   *  往右推几十米（u 漂移），叠加安全右墙随 v 收窄 → 撞墙被钉死、模型先右跳再卡住，
   *  用户感觉「无法垂直往下拖」。检测到垂直主导手势后锁定 u=起点值，只按实测曲线算 v，
   *  保证从任意横坐标起拖都是干净的垂直下移。水平/斜向手势仍走原粘墙逻辑。 */
  private panVerticalDrag: {
    startX: number; startY: number;
    world: [number, number]; // 起拖瞬间的中心世界坐标（米）
    u: number; v: number;    // 起拖瞬间中心的屏幕轴分量
    ux: number; uy: number; vx: number; vy: number; // 屏幕轴基
  } | null = null;
  /** true=使用手势拦截；false=回退到旧 setCenter 钳制（对比用） */
  private panUseGestureGuard = true;

  /**
   * 视角模式（工具栏「视角」按钮）：旋转与俯仰合并为一次左键拖动——左右分量改 bearing，
   * 上下分量改 pitch（上拖更俯视、下拖更平视），像 3D 软件的 orbit 操作。
   * 开启后禁用高德原生拖拽/旋转手势，避免同一次拖动既改视角又平移；滚轮缩放保留。
   * 与量算模式互斥；退出后恢复原来的拖拽状态。
   */
  private orbitMode = false;
  private orbitDrag: {
    startX: number; startY: number;
    startRotation: number; startPitch: number;
  } | null = null;
  private orbitDownHandler: ((e: PointerEvent) => void) | null = null;
  private orbitMoveHandler: ((e: PointerEvent) => void) | null = null;
  private orbitUpHandler: (() => void) | null = null;
  /** 旋转灵敏度（度/像素）：拖动约 300px 转 90°，与高德原生 Ctrl 拖动手感接近 */
  private static readonly ROTATE_DEG_PER_PX = 0.3;
  /** 俯仰灵敏度（度/像素）：拖动 300px 覆盖 pitch 0~75 的半程，兼顾可控与手感 */
  private static readonly PITCH_DEG_PER_PX = 0.12;

  /** 内容变更后「同步直绘」的时间戳：防止同一帧内多次 markDirty 重复全场景重绘 */
  private lastImmediateDrawAt = 0;
  /** 被 12ms 节流跳过的直绘请求排程标记：保证最后一次内容变更一定上屏（不能丢弃） */
  private immediateDrawScheduled = false;

  /** 楼盘表：房间格子可视化 */
  private roomGroup: THREE.Group | null = null;
  private roomCellMeshes = new Map<string, THREE.Mesh>();
  private roomFloors: number[] = [];
  private currentRoomFloor = 1;
  private hoveredRoomId: string | null = null;

  /** 室内视图状态 */
  private indoorView = false;
  private indoorTarget: THREE.Object3D | null = null;
  private savedCamera: { zoom: number; center: [number, number]; pitch: number; rotation: number } | null = null;
  /** 测量前保存的视角（与室内 savedCamera 分离，避免两者互相覆盖）。进入测量时切俯视、清除测量时恢复。 */
  private savedCameraForMeasure: { zoom: number; center: [number, number]; pitch: number; rotation: number } | null = null;
  /** 初始水平朝向（度）：init 时由 config.initialRotation / ?rot= 解析，供 2D→3D 切换后复原 */
  private initialRotation = 0;
  /** 加载取景的额外屏幕平移 [往左, 往远处]（占屏幕宽/高比例）：init 时由 config.viewNudge / ?nx=&ny= 解析 */
  private viewNudge: [number, number] = [0, 0];

  /** 截图捕获请求 */
  private captureResolve: ((dataUrl: string) => void) | null = null;

  /**
   * 渲染策略：AMap 的 GL 自定义图层每帧都会清掉本层帧缓冲后回调 render()，
   * 因此每帧都必须重新叠加绘制模型（不可整帧跳过，否则模型会闪烁/隐藏）。
   *
   * 直接渲染（每帧只画一次场景，无离屏 RT / 全屏贴图）：
   *  - 模型仅 3644 三角面，逐帧直绘开销可忽略；
   *  - 视图静止时，相机同步已节流（见 render() 内 lastViewSig 判断）只跳过「相机重算」，仍每帧直绘；
   *  - 不用离屏 RT 缓存，从根本上杜绝 RT 缓存与直绘两路视觉不一致导致的整模型闪烁
   *    （悬停高亮切换、拖拽起止等场景尤其明显）。
   * 真正的降载来自：相机同步节流、锚点投影防抖、GLB 并行预取，而非帧缓存。
   */
  private disposed = false;

  /** 低配帧缓存：整场景的离屏渲染结果（视角/内容未变的帧直接贴这张图） */
  private frameRt: THREE.WebGLRenderTarget | null = null;
  /** 帧缓存对应的画布尺寸 key，尺寸变化时重建 */
  private frameRtKey = '';
  /** 全屏贴图用的最小场景（正交相机 + 一个 quad） */
  private blitScene: THREE.Scene | null = null;
  private blitCam: THREE.OrthographicCamera | null = null;
  /**
   * s809 静止帧预烘焙 FXAA：FXAA 后处理原本在「每帧把 frameRt 贴到屏幕」时逐像素跑
   * （每像素最多 9 次纹理采样）。无显卡机器上，全屏 140 万像素 × 15fps 的软光栅足以让 CPU 满载。
   * 现改为：仅在画面变化（renderToRt 刷 frameRt）时跑一次 FXAA，把结果烘焙进 fxaaRt；
   * 之后静止帧只用纯 1 采样贴 fxaaRt。静止画面像素级不变（FXAA 结果相同），静止 CPU 大幅降。
   * 默认开启，?fxbake=0 回退到原来的「每帧 FXAA blit」路径。
   */
  private fxBake = true;
  private fxaaRt: THREE.WebGLRenderTarget | null = null;
  private fxaaRtKey = '';
  /** 烘焙用场景：全屏 quad + 带 FXAA 注入的材质，输出到 fxaaRt（线性空间，不做 sRGB 编码） */
  private fxaaBakeScene: THREE.Scene | null = null;
  private fxaaBakeMat: THREE.MeshBasicMaterial | null = null;
  /** 静止帧贴图用场景：全屏 quad + 纯 1 采样材质，把 fxaaRt 贴到屏幕（此处统一做 sRGB 编码） */
  private plainBlitScene: THREE.Scene | null = null;
  private plainBlitMat: THREE.MeshBasicMaterial | null = null;
  /** fxaaRt 是否已含当前 frameRt 的 FXAA 结果；RT 重建/内容刷新时置位 */
  private fxaaBaked = false;
  /** 缓存是否失效（视角变化置真，重绘一次场景；内容变化走 contentDirty 分支） */
  private frameCacheDirty = true;
  /** 场景内容变化（高亮 / 楼盘表 / 房间 / 校准等）：置真时走「RT 渲染 + 全屏贴图」分支，
   *  与空闲帧完全一致，避免「直绘↔贴图」路径切换导致整模型闪烁。内容变化是稀有事件（每次悬停切换），
   *  2 趟开销可忽略；视角变化（拖拽/缩放）则走 frameCacheDirty 直绘分支以保持跟手。 */
  private contentDirty = true;
  /** 离屏缓存是否已过期：活动帧直接渲染到屏幕、跳过了 RT 写入时置真；松手后的首个静止帧再补刷新 */
  private rtStale = false;
  /** 离屏缓存彻底不可用标记：极少数环境下 RT 创建失败，置真后退化直绘，保证模型始终可见 */
  private frameCacheBroken = false;
  /** WebGL 软件渲染标记（SwiftShader/llvmpipe 等）：虚拟机会命中；据此关闭离屏 RT 缓存（软件光栅下空闲 blit 仍全屏 CPU 光栅化，比直绘更费），走直绘兜底 */
  private softwareRender = false;
  /** 离屏 RT 缓存是否启用：仅在「真实弱 GPU（hardwareConcurrency<=4）或用户 ?lowend=1」时启用；
   *  软件渲染/老内核·32位 UA 强制的低配下关闭，改走逐帧直绘兜底，避免 RT 缓存在该类环境反而推高 CPU */
  private rtCacheEnabled = true;
  /** 拖拽/缩放/旋转/飞行「交互中」标记：交互期间用低分辨率 RT 渲染压 CPU，静止后恢复高清 */
  private interacting = false;
  /** 交互静止判定定时器（视角变化后 120ms 无新变化视为静止，退出交互态） */
  private interactTimer: ReturnType<typeof setTimeout> | null = null;
  /** 交互期降分辨率离屏 RT（拖拽/缩放时降填充率压 CPU，静止贴图时拉伸到全屏） */
  private frameRtLow: THREE.WebGLRenderTarget | null = null;
  private lowRtW = 0;
  private lowRtH = 0;
  /** 交互期低分辨率 RT 专用的放大贴图场景/材质（采样 frameRtLow.texture，与空闲全分辨率 blit 分离） */
  private lowBlitScene: THREE.Scene | null = null;
  private lowBlitCam: THREE.OrthographicCamera | null = null;
  private lowBlitMat: THREE.MeshBasicMaterial | null = null;
  /**
   * 交互期渲染分辨率倍率：0.85（填充率 72%）。
   * 0.75 下球场 1px 白线降到 0.75px、落在不同 subpixel 位置时亮度不均，放大后呈断续虚线；
   * 提到 0.85 保留更多细线信息。配合**默认关闭**交互期 unsharp 锐化（见 dragSharp），
   * 消除拖拽时白线虚线 / 模型"分散"闪烁感。仍省 28% 填充率维持流畅。
   */
  private static readonly INTERACT_SCALE = 0.85;
  /**
   * 交互期放大时的 unsharp 锐化强度：**默认关闭（0）**。
   * 锐化会把 subpixel 采样造成的亮度差推向两极，拖拽时线宽微变即产生"虚线 / 分散"闪烁；
   * 0.85x LinearFilter 放大后细线略灰但连续稳定。需要更多锐度可 ?dragsharp=0.2~0.4 自行试。
   */
  private dragSharp = 0;
  /**
   * 交互期降采样是否启用：**默认开启**（高分屏与低配机拖动都走 0.85x 省填充率，避免放大后横向拖卡顿）。
   * 低配机不受 INTERACT_DOWNSCALE_MIN_PIXELS 阈值保护（弱 GPU 更需要降载，像素比已封顶 1 后 buffer
   * 约 144 万，低于阈值但全分辨率直绘仍卡，故强制走 0.85x）；非低配的低分屏仍由该阈值保护直绘全清。
   * 糊的另一来源 dragMipBias 已默认 0（贴图不推低清 mip），故开降采样也不再明显发糊。
   * ?dragq=0 可强制关闭（全分辨率直绘，最清晰但高分屏/低配可能卡）。
   */
  private dragQuality = true;
  /**
   * s796 交互期限帧：拖动/缩放时「重画整个场景」的最高频率（fps）。0=不限帧（每帧重画，原行为）。
   * 放大到铺满屏时每帧重画所有半透明大平面是填充率/CPU 瓶颈；限成 ~30fps 后，中间帧只把上一帧
   * 的 RT 缓存贴到屏幕（2 三角形，几乎零成本），重活频率减半 → 明显降 CPU。静止画质完全不变。
   * 🔴 只作用于 frameRtLow 交互分支的 renderToRt；不碰 mipmap/透明度/遮罩/分辨率，故不影响已修的频闪糊边。
   * 代价：拖动中画面更新率上限 = 此值（快速拖可能有轻微跟手延迟）；URL ?dragfps= 覆盖，0 关闭回退。
   */
  private dragFps = 30;
  /** 上一次交互期真正 renderToRt 的时间戳（performance.now），用于限帧间隔判定 */
  private lastInteractDrawAt = 0;
  /**
   * s813 标签与画面同步：交互期限帧的中间帧只把上一帧 RT 缓存贴回屏幕（画面是旧相机），
   * 而 DOM 楼栋标签原本每帧按新相机投影 → 标签跑在楼栋前面，拖动时表现为「标识晃动」。
   * 本标志记录本帧模型画面是否真的重画过；未重画的帧跳过标签定位（复用上一帧位置），
   * 使标签与画面严格同步。🔴 只影响标签 DOM 写入时机，不改任何渲染/限帧/降采样/FXAA 逻辑。
   */
  private interactFrameDidRedraw = true;
  /**
   * s797 高配普通屏限帧覆盖：高配 + 低分屏（dpr=1、buffer<150万）本来走全分辨率直绘（最底那条分支），
   * 完全绕开了 s796 加在交互 RT 分支的限帧 → 用户实测「加了限帧高配还是卡」。
   * 开启后这类机器拖动也走 frameRtLow，但 buildLowRt 里 canInteractDownscale=false → scale=1（全分辨率 RT，不降采样不糊），
   * 只是借这条路径吃到 s796 的限帧（重画频率 ≤ dragFps，中间帧贴缓存）。默认开；?hqrt=0 关闭回退原直绘。
   */
  private hqDragRt = true;
  /**
   * s799 拖动分辨率倍率：拖动中的场景先渲染到 0.7x 的 frameRtLow 再放大到屏幕，
   * 像素量降到 49%（约一半），直接削减填充率这个已确认的瓶颈。
   * 🔴 只作用于交互帧的 frameRtLow；静止帧/松手后走全分辨率 frameRt 或直绘，画质完全不变。
   * 默认 0.7；?dragres=1 回退到 s797 原行为（低配 0.85 / 高配普通屏 1 全分辨率）；0.85 折中。
   */
  private dragRes = 0.7;
  /**
   * s801 决定性修复：三台机器 stats 路径全是「RT(MSAA诊断)」= forceMsaa=true（FXAA 默认开）。
   * 此前 s796 限帧 / s797 高配纳入 / s799 降采样全带 `!forceMsaa` 条件，被整段挡住从未生效——
   * 这就是「什么都不加 / hqrt=0 / dragfps / dragres 改了全没用」的终极原因。
   * 开启后 forceMsaa 机器拖动也走交互低分辨率 RT(0.7x)+限帧；默认开，?fxdrag=0 回退原全分辨率拖动。
   */
  private fxaaDragLow = true;
  /**
   * s798 诊断开关：?probe=nomodel —— 拖动时不绘制模型（高德每帧清屏 → 模型消失）。
   * 用于一次性定位卡顿归属：模型消失后仍卡=瓶颈在高德底图/共享画布；不卡=瓶颈在模型渲染。
   * 仅诊断用，默认 false，正常访问零影响。
   */
  private probeNoModel = false;
  /**
   * s800 诊断面板：?probe=stats 在页面左上角显示每帧耗时/瓶颈分布，用于定位三台机器走的不同渲染路径。
   * 纯观测、默认关闭，正常访问零影响。
   */
  private probeStats = false;
  private statsEl: HTMLDivElement | null = null;
  private statsLastT = 0;
  private statsFrames = 0;
  private statsAccum = 0;
  private statsWorst = 0;
  private statsPath = '';
  // s802 静止 CPU 定位：整帧 render() 回调耗时 + 相邻两次回调间隔（判断 CPU 到底花在回调内还是回调外）
  private statsLastCbAt = 0;
  private statsCbAccum = 0;
  private statsCbWorst = 0;
  private statsGapAccum = 0;
  private statsDrawMs = 0;
  private statsDrawAccum = 0;
  /**
   * 设备真实 DPR（未经画质增强抬升前的 window.devicePixelRatio），用于按屏幕分策略判定交互降采样。
   * 画质增强会把 dpr=1 的渲染像素比抬到 1.35，若据此判断 buffer 会误把低分屏当高分屏而触发降采样糊。
   */
  private deviceDpr = 1;
  /** ?lowds=1 可让低分屏也恢复交互降采样（旧行为），用于 A/B 对比；默认 0：低分屏全分辨率直绘不糊 */
  private lowScreenDownscale = false;
  /**
   * 交互期降采样的像素数下限：仅对非低配机生效；低配机无视此阈值一律降采样。
   * 非低配：buffer 低于此值仍不降（低分屏直绘全清）；1080p(≈234万) 及以上才降。
   */
  private static readonly INTERACT_DOWNSCALE_MIN_PIXELS = 1_500_000;
  /** 画质增强档下、WebGL1 机器的离屏超采样倍率：放大 RT 渲染再 downsample 到屏幕，替代不可用的 MSAA */
  private static readonly QUALITY_SS = 1.35;
  /** 画质增强档的轻度锐化强度（unsharp mask 系数）：抵消 downsample 与低 PPI 带来的发糊 */
  private static readonly QUALITY_SHARP = 0.25;
  /** 全屏贴图材质引用（RT 重建后需指向新纹理） */
  private blitMat: THREE.MeshBasicMaterial | null = null;
  /** 全屏贴图 shader 的 uniforms（超采样 RT 尺寸变化后需更新锐化的 texel）；只声明用到的字段，避免依赖 three 内部未导出的类型 */
  private blitSharpUniforms: { uTexel: { value: THREE.Vector2 }; uSharp: { value: number } } | null = null;
  /** 页面不可见时暂停渲染，彻底 0 占用 */
  private paused = false;
  /** visibilitychange 处理器引用，用于 destroy 时移除，避免监听器泄漏 */
  private visibilityHandler: (() => void) | null = null;
  /** 地图创建时间戳，用于量算「AMap 初始化 → GL 上下文就绪」耗时，定位首屏 35s 卡顿归属 */
  private mapCreateTs = 0;
  /** 高亮材质缓存（key: `颜色|原材质uuid`），跨悬停复用克隆材质，避免扫过楼群时反复克隆 */
  private highlightMatCache = new Map<string, THREE.Material>();
  /** 主方向光引用（用于模型放置后按包围盒拟合阴影视锥） */
  private dirLight: THREE.DirectionalLight | null = null;

  /**
   * 白板接地处理：缩小自带白砖地皮 + 白砖调浅灰 + 边缘做不透明渐变（伪羽化），
   * 消除「模型浮在地图上」的硬切浮板感。全部在 Web 端完成，不改 GLB、不烘焙。
   * URL ?groundfx=0 可关闭做 A/B 对比。
   */
  private groundBaseMesh: THREE.Mesh | null = null;
  /** 校园轮廓遮罩纹理（透明裁剪白板用，dispose 时释放） */
  private groundMaskTexture: THREE.Texture | null = null;
  /** 地面几何裁剪专用遮罩（与白板不同 URL 时单独持有，dispose 时释放） */
  private groundClipMaskTexture: THREE.Texture | null = null;
  /** s709 地面几何裁剪：modelRoot 世界矩阵之逆（每帧更新，供 shader 把顶点换回模型局部 CAD 坐标算遮罩 UV） */
  private groundClipRootInv: THREE.Matrix4 | null = null;
  /** 是否启用地面几何裁剪（?groundclip=0 关闭做 A/B） */
  private groundClipEnabled = true;
  /** s727 交互标注工具是否已启动（?annotate=1，等两张遮罩就绪后惰性加载一次） */
  private annotatorStarted = false;

  // —— 淡雾（大气透视）——
  /** 是否启用淡雾；默认关闭（用户要求去掉迷雾），URL ?fog=1 可重新开启 */
  private fogEnabled = false;
  /** 雾强度（最远角点处雾因子），URL ?fogamount= 覆盖 */
  private fogAmount = FOG_AMOUNT_DEFAULT;
  /** 模型包围盒（8 个世界角点，缓存），用于按相机距离自适应雾 near/far */
  private fogCorners: THREE.Vector3[] | null = null;

  // 量算（测距 / 测面）状态
  private AMap: any = null;
  private measureMode: 'none' | 'distance' | 'area' = 'none';
  private measureReportMode: 'distance' | 'area' = 'distance';
  /** 量算顶点（GCJ-02 经纬度） */
  private measurePts: [number, number][] = [];
  /** 量算图形独立渲染场景：主场景渲染完再 clearDepth 叠加，保证永远压在 3D 模型之上 */
  private measureScene: THREE.Scene | null = null;
  /** 量算图形容器（挂在 measureScene，不在主 scene 里） */
  private measureGroup: THREE.Group | null = null;
  /** 预览增量更新用的常驻对象引用（避免每次 pointermove 全量 dispose/重建几何） */
  private measureLineObj: THREE.Line | null = null;
  private measureFillObj: THREE.Mesh | null = null;
  /** 是否处于「测量进行中」（已打点、尚未完成） */
  private measuring = false;
  /** pointermove 跟随预览的 rAF 合并：一帧最多一次几何更新 */
  private measurePreviewRaf = 0;
  private measurePreviewPt: [number, number] | null = null;
  /** 测量期间是否已通知上层清除悬停高亮（避免每次 mousemove 都触发一次回调） */
  private measureHoverCleared = false;
  // 容器级 DOM 监听：避免事件被 GLCustomLayer 画布吞掉，且可点在 3D 模型上
  private measureDownHandler: ((e: PointerEvent) => void) | null = null;
  private measureMoveDomHandler: ((e: PointerEvent) => void) | null = null;
  private measureDblDomHandler: ((e: MouseEvent) => void) | null = null;
  private measureClickDomHandler: ((e: MouseEvent) => void) | null = null;
  private measureDownPos: { x: number; y: number; t: number } | null = null;

  /** 视为「建筑（可点击 / 可选中）」的 GLB 节点名白名单（来自 config.buildingNodeNames） */
  private buildingNames = new Set<string>();

  // —— 常驻楼栋名称标签（无需悬停即显示，钉在每栋楼顶端）——
  private labelLayer: HTMLDivElement | null = null;
  private buildingLabels: BuildingLabel[] = [];
  private selectedBuildingName = '';
  private labelsDirty = true;
  private lastLabelSig = '';
  private labelStyleInjected = false;
  /**
   * 首帧门控：模型第一次真正渲染上屏（着色器编译 + 贴图上传完成）之前，标签层保持隐藏。
   * 标签是 DOM、模型是 WebGL 两条独立通道——若不门控，遮罩揭开瞬间标签立刻可见、
   * 而模型要等下一次 render 现编译 shader 才画出，表现为「先标注、停顿、后模型」。
   * 首帧渲染完成后一次性显示标签层并通知上层揭开遮罩，二者同帧出现。
   */
  private labelsPendingFirstFrame = false;
  private firstFrameNotified = false;
  /** 取景已收敛，等待首帧渲染完成后再通知上层揭遮罩（onFitComplete 的实际触发点后移到 render 首帧） */
  private fitReadyPending = false;

  /** 模型校准（微调对齐）增量参数，叠加在 config 基础定位之上 */
  private calibration: ModelCalibration = { ...DEFAULT_CALIBRATION };
  /**
   * 俯仰角锁定（防止地图被「翻过来」）。
   * 地图旋转（绕竖直轴的 bearing）始终允许，但俯仰角（pitch）被钳制在
   * [minPitch, maxPitch] 区间内——拖动旋转时只做水平 / 俯视旋转，不会掀翻地图。
   * suppressPitchEvent 用于避免 setPitch 拉回俯仰时触发递归相机事件。
   */
  private suppressPitchEvent = false;

  /** 校准持久化的 localStorage key（按模型文件区分，避免不同模型互相串扰） */
  private get calibrationKey(): string {
    return `hnjcxy-calib::${this.config.modelUrl}`;
  }

  constructor(container: HTMLDivElement, config: SceneConfig, callbacks: MapSceneCallbacks = {}) {
    this.container = container;
    this.config = config;
    this.callbacks = callbacks;
    this.buildingNames = new Set(config.buildingNodeNames || []);

    this.gcjCenter = wgs84ToGcj02(config.center[0], config.center[1]);
    const anchor = config.anchor ?? config.center;
    this.gcjAnchor = wgs84ToGcj02(anchor[0], anchor[1]);
  }

  /**
   * 是否隐藏高德 logo / 版权（防呆护栏：只由「链接参数 + 访问环境」决定，不留持久开关）。
   *
   * 背景：免费版高德 key 按服务条款必须保留 logo 与版权信息。用户有两轮公网部署：
   *   ① 演示版 → 要隐藏；② 正式版 → 要显示（合规）。担心正式部署时忘记把隐藏开关改回来。
   *
   * 判定优先级（从高到低）：
   *   1. ?showattribution=1 → 强制显示（本地临时预览正式版样子）
   *   2. ?hideattribution=1 → 强制隐藏（演示版链接专用，公网也能生效）
   *   3. 本机 / 内网环境 → 默认隐藏（local开发习惯，localhost 打开就是干净的）
   *   4. 公网域名 / 公网 IP → 默认显示（正式版干净链接天然合规，无需"放开"操作）
   *
   * 为什么不会"忘记放开"：隐藏能力不写入部署产物 / localStorage，公网默认就是显示；
   * 演示版只靠链接上的 ?hideattribution=1 开启，正式部署换一条干净链接即自动恢复合规。
   */
  private shouldHideAttribution(): boolean {
    try {
      const params = new URLSearchParams(window.location.search);
      // ① 强制显示优先级最高（本地预览正式版样子）
      const forceShow = params.get('showattribution');
      if (forceShow === '1' || forceShow === 'true') return false;
      // ② 强制隐藏（演示版链接，公网也生效）
      const forceHide = params.get('hideattribution');
      if (forceHide === '1' || forceHide === 'true') return true;
      // ③/④ 无参数时按环境：本机/内网默认隐藏，公网默认显示
      const h = (window.location.hostname || '').toLowerCase();
      if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '') return true;
      if (/^10\./.test(h)) return true;
      if (/^192\.168\./.test(h)) return true;
      const m172 = h.match(/^172\.(\d+)\./);
      if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
      return false; // 公网：默认显示
    } catch {
      return false; // 取不到信息时按公网处理，保守显示
    }
  }

  get centerGcj02(): [number, number] {
    return this.gcjCenter;
  }

  get anchorGcj02(): [number, number] {
    return this.gcjAnchor;
  }

  // -------------------------------------------------------------------------
  // 初始化
  // -------------------------------------------------------------------------
  init(AMap: any): void {
    this.AMap = AMap;
    this.mapCreateTs = performance.now();
    // 低配判定需在建图前完成：低配要据此减少底图要素（去 3D 楼块/标注），削减高德每帧开销。
    this.resolveLowEnd();
    // 初始方位：在【创建地图时就把朝向定死】，页面第一帧显示的就是目标方位，
    // 全程不存在「先正北、加载后再转过去」的旋转动作。
    // 注意取景仍在 fitToBuildings() 里按「正北朝向的等效相机」解析计算，
    // 所以 zoom / center / pitch 与默认朝向时期完全一致（见该方法内的 FIXED_BEARING）。
    // URL 参数 ?rot=<角度> 可临时覆盖配置值，方便不重新构建就试角度。
    const urlRot = new URLSearchParams(window.location.search).get('rot');
    const initialRotation = urlRot !== null && Number.isFinite(Number(urlRot))
      ? Number(urlRot)
      : (this.config.initialRotation ?? 0);
    this.initialRotation = initialRotation;
    // 额外屏幕平移：只改取景中心，模型本身、zoom / pitch / rotation 都不动。
    // URL ?nx=&ny= 可临时覆盖，方便不重新构建就把「往左 / 往远处」的量试到位。
    const urlParams = new URLSearchParams(window.location.search);
    // s600 底图降噪 A/B 开关：默认值在 mapConfig（已精简为只有 bg + 无文字注记）。
    // ?basemap=full 临时恢复旧的 ['bg','road'] + showLabel=true，仅用于对比验证/回退，不改产物默认。
    // 校外透出的底图瓦片拖动时逐帧重载、路网/路名反复重绘 → 忽明忽暗；精简后只剩稳定纯色区域面。
    // 只在 AMap 底图层，不碰 Three 渲染（FXAA/RT/mipBias/白板遮罩/降采样全不动）。
    const basemapMode = urlParams.get('basemap');
    if (basemapMode === 'full') {
      this.config.mapFeatures = ['bg', 'road'];
      this.config.showLabel = true;
    }
    const cfgNudge = this.config.viewNudge ?? [0, 0];
    const nx = urlParams.get('nx');
    const ny = urlParams.get('ny');
    this.viewNudge = [
      nx !== null && Number.isFinite(Number(nx)) ? Number(nx) : cfgNudge[0],
      ny !== null && Number.isFinite(Number(ny)) ? Number(ny) : cfgNudge[1],
    ];
    // 地图视野扩张：?mapzoomout=<n> 取景 zoom 再减 n 级、模型 scale ×2^n 补偿（保持屏幕大小）。
    // 需在缩放下限之前解析：因为取景 zoom 减小后，下限也要相应放宽，否则被 clamp 回下限而失效。
    const mzoRaw = urlParams.get('mapzoomout');
    if (mzoRaw !== null && Number.isFinite(Number(mzoRaw))) {
      this.mapZoomOut = Math.max(0, Math.min(2, Number(mzoRaw)));
    }
    // 外墙贴图 mipmap LOD bias：默认 -1；?mipbias=<值> 强制覆盖（-0.5 保守 / -0.7 折中 / 0 关闭）；
    // 不要 < -1.5（远处噪点/闪烁）。
    const mibRaw = urlParams.get('mipbias');
    if (mibRaw !== null && Number.isFinite(Number(mibRaw))) {
      this.mipBias = Math.max(-1.5, Math.min(0, Number(mibRaw)));
    }
    // s649：?dragmip= 交互期正向 mip bias（0~3，默认 1.5）；0 关闭「拖拽降质消闪」优化
    const dmRaw = urlParams.get('dragmip');
    if (dmRaw !== null && Number.isFinite(Number(dmRaw))) {
      this.dragMipBias = Math.max(0, Math.min(3, Number(dmRaw)));
    }
    // 诊断：?msaa=0/1/4 强制全帧走离屏 RT + blit（含拖拽帧），分别对应 0x/2x/4x 采样
    const ms = urlParams.get('msaa');
    if (ms === '0' || ms === '1' || ms === '4') {
      this.forceMsaa = true;
      this.msaaSamples = ms === '4' ? 4 : ms === '0' ? 0 : 2;
    }
    // ?msaascale= 覆盖 MSAA 离屏 RT 分辨率倍率（0.5~1），验证横向拖拽卡顿是否来自填充率
    const msScale = urlParams.get('msaascale');
    if (msScale !== null && Number.isFinite(Number(msScale))) {
      this.msaascale = Math.max(0.5, Math.min(1, Number(msScale)));
    }
    // FXAA 后处理抗锯齿：默认开启，在 WebGL1 上替代 1.35x 超采样。
    // 实测 1.35x 超采样在本机（AMD 610M）拖拽仅 9FPS（填充率 1.8x），是「2K 卡顿 + 低分屏 downsample 发糊」的根因；
    // FXAA 用全分辨率 RT（无超采样/downsample → 不糊）+ 固定成本后处理（不随分辨率暴涨 → 不卡），同机实测 224FPS。
    // ?fxaa=0 关闭回退到超采样做 A/B；显式 ?msaa= 诊断时让位给 MSAA；?fxaa=1 等价默认。
    const fxaaRaw = urlParams.get('fxaa');
    const msExplicit = ms === '0' || ms === '1' || ms === '4';
    if (fxaaRaw === '1' || (fxaaRaw === null && !msExplicit)) {
      this.fxaaMode = true;
      this.forceMsaa = true;   // 复用 RT+blit 全帧路径（含拖拽帧），动/停同一路径不跳变
      this.msaaSamples = 0;    // 不采样 MSAA，改用 blit 阶段的 FXAA
      this.msaascale = 1;      // 全分辨率，避免降采样破坏细线
    }
    const fs = urlParams.get('fxaastrong');
    if (fs !== null && Number.isFinite(Number(fs))) {
      this.fxaastrong = Math.max(0.1, Math.min(1, Number(fs)));
    }
    // s809：?fxbake=0 关闭「静止帧预烘焙 FXAA」，回到每帧跑 FXAA blit 的旧路径做 A/B 对比
    if (urlParams.get('fxbake') === '0') this.fxBake = false;
    // 缩放下限：URL ?minzoom= 可临时覆盖（须 < MAX_ZOOM），防止模型被缩成小点消失。
    // 减去 mapZoomOut：取景 zoom 被主动降低了 n 级，下限同步放宽 n 级才不会把取景 clamp 回去。
    // 视觉上模型 scale 也放大了 2^n，故最小缩放时模型的视觉大小与调整前一致。
    const mz = urlParams.get('minzoom');
    this.minZoom = mz !== null && Number.isFinite(Number(mz))
      ? Math.min(MAX_ZOOM - 0.5, Math.max(1, Number(mz)))
      : MIN_ZOOM_DEFAULT;
    this.minZoom = Math.max(1, this.minZoom - this.mapZoomOut);
    // 缩放上限：全校视角用「取景 zoom + cap」硬限制，避免放大后模型出视野；室内临时放宽到 20。
    const zcRaw = urlParams.get('zoomcap');
    const cap = zcRaw !== null && Number.isFinite(Number(zcRaw))
      ? Math.max(0, Number(zcRaw))
      : (this.config.overviewZoomCap ?? 0.5);
    this.overviewZoomCap = cap;
    // 天空裁剪：取景后把地图画布上移，让 pitch 斜视的天空区落到可视区外（不动 pitch）。
    const scRaw = urlParams.get('skyclip');
    this.skyClipFrac = scRaw !== null && Number.isFinite(Number(scRaw))
      ? Math.max(0, Math.min(0.3, Number(scRaw)))
      : (this.config.skyClipFrac ?? 0);
    // 拖拽平移：默认允许（小范围拖动）；URL ?drag=0 禁用（锁死居中），?drag=1 显式允许。
    const dragRaw = urlParams.get('drag');
    if (dragRaw === '1') this.dragEnable = true;
    else if (dragRaw === '0') this.dragEnable = false;
    // 拖动范围半幅（米）：默认由模型 bbox 自动算（外接圆+10m，见 applyPanLimit）；
    // ?panrange=120 显式放宽、?panrange=40 收紧、?panrange=0 不限制。
    const prRaw = urlParams.get('panrange');
    if (prRaw !== null && Number.isFinite(Number(prRaw))) {
      this.panRangeMeters = Math.max(0, Number(prRaw));
      this.panRangeExplicit = true;
    }
    // 底图样式：URL ?mapstyle=normal|light|grey|whitesmoke|dark 可临时覆盖，方便不重新构建就对比。
    // 默认已切 whitesmoke(远山黛) 浅灰白：低饱和、素雅，与模型白砖地皮衔接；
    // 配上 mapFeatures 只留 bg+road，POI(民宿等) 与周边白模不再出现，正是当前要求的"只保留道路和水系"。
    const urlStyle = urlParams.get('mapstyle');
    const STYLE_ALIAS: Record<string, string> = {
      normal: 'normal', light: 'light', grey: 'grey', whitesmoke: 'whitesmoke',
      dark: 'dark', darkblue: 'darkblue', fresh: 'fresh', macaron: 'macaron',
    };
    const mapStyle = urlStyle && STYLE_ALIAS[urlStyle]
      ? `amap://styles/${STYLE_ALIAS[urlStyle]}`
      : (this.config.mapStyle || 'amap://styles/dark');
    // s648 手势层边界拦截：必须抢在 new AMap.Map 注册 window mousemove(capture) 之前挂上，
    // 否则高德先处理位移、我们再拦就晚了。中心越界且本次仍朝外时掐断事件 → 底图与 Three
    // 相机读同一中心，天然同步、零回弹；往回拖放行，下一把立即恢复。
    if (this.panUseGestureGuard && this.dragEnable && this.panRangeMeters > 0) {
      this.panPointerGuardHandler = (e: Event) => {
        if (e.type !== 'mousemove' && e.type !== 'touchmove') return;
        if (!this.pointerIsDown || !this.map || !this.panRectBase || !this.customCoords) return;
        if (this.orbitMode || this.panGuardSuspended) return;
        const me = e as MouseEvent;
        // s675：Ctrl/Meta + 左键是高德原生的「旋转+俯仰」手势，边界守卫必须整把放行。
        // 否则下方 driveVerticalDrag 会把垂直分量当成平移接管并 stopPropagation，
        // 导致上下拖动改不了 pitch（左右因不满足垂直主导阈值而侥幸正常）。
        if (e.type === 'mousemove' && (me.ctrlKey || me.metaKey)) return;
        if (e.type === 'mousemove' && me.buttons !== 1) return;
        const te = e as TouchEvent;
        const px = e.type === 'touchmove' ? (te.touches?.[0]?.clientX ?? 0) : me.clientX;
        const py = e.type === 'touchmove' ? (te.touches?.[0]?.clientY ?? 0) : me.clientY;

        // s668：垂直主导手势优先——锁 u 只走 v，消除从右侧下拖时的横向漂移+撞墙卡死。
        // 水平/斜向手势或尚未越界的小幅移动返回 false，继续走下方原粘墙逻辑。
        if (this.driveVerticalDrag(px, py, e)) return;

        // s667 粘墙：墙激活期间仍由我们自己驱动中心（掐断事件），避免与高德逐帧对抗闪烁。
        // 🔴 s662 用固定 Web Mercator 分辨率（0.356 m/px）算位移，但高德 pitch=73 下
        // 灵敏度随屏幕 y 剧烈变化：曲线实测 m/px ≈ 260/(y-65)，从 y=100 的 7.8 到 y=800 的 0.34。
        // 固定值导致贴右墙后自驱动比高德慢 4 倍，用户感觉「拖不动」。
        // 现在按当前鼠标 y 实时算灵敏度，位移手感与高德原生一致。
        const wall = this.panGuardWall;
        if (wall) {
          // 垂直位移用沿路径积分 ∫260/(y-65)dy = 260·ln(...)，水平位移用终点瞬时灵敏度。
          // 曲线本身已含 pitch/zoom 影响，无需再叠 Web Mercator 分辨率。
          const scale = this.perspectiveZoomScale();
          const rect = this.container?.getBoundingClientRect();
          const top = rect?.top ?? 0;
          const y0 = Math.max(20, wall.pointerY - top - 65);
          const y1 = Math.max(20, py - top - 65);
          const dyMeters = -260 * Math.log(y1 / y0) * scale; // 鼠标下移(py增大)→中心沿屏幕上(v+)移动
          const dxp = px - wall.pointerX;
          const mppX = (260 / y1) * scale;
          const dxMeters = dxp * mppX;
          let wx = wall.world[0] - (dxMeters * wall.ux + dyMeters * wall.vx);
          let wy = wall.world[1] - (dxMeters * wall.uy + dyMeters * wall.vy);
          // 只有「明确朝外」才钉死；沿墙切向（点积≈0）与朝内都交给钳制函数沿墙滑动。
          if (isPushingOutward(wx - wall.world[0], wy - wall.world[1], wall.outX, wall.outY)) {
            wx = wall.world[0]; wy = wall.world[1];
          } else {
            const p = clampToSafeViewPanBounds(wx, wy, wall.bounds);
            if (p) { wx = p[0]; wy = p[1]; }
          }
          const cc = this.map.getCenter();
          const cur = this.customCoords.lngLatToCoord([cc.getLng(), cc.getLat()]) as [number, number];
          if (Math.hypot(wx - cur[0], wy - cur[1]) > 0.3) {
            try { this.map.setCenter(this.worldToGcjFast([wx, wy]), true); } catch { /* ignore */ }
          }
          e.preventDefault?.();
          e.stopPropagation?.();
          return;
        }

        // 尚未贴墙：中心确实越界时才建墙并一次性钉到墙点
        let c: any;
        try { c = this.map.getCenter(); } catch { return; }
        if (!c) return;
        const info = this.clampCenterDetailed(c.getLng() as number, c.getLat() as number);
        if (!info) {
          this.panGuardLastCenter = [c.getLng() as number, c.getLat() as number];
          return;
        }
        const ox = info.rawWorld[0] - info.world[0];
        const oy = info.rawWorld[1] - info.world[1];
        const olen = Math.hypot(ox, oy) || 1;
        this.panGuardWall = {
          world: info.world, pointerX: px, pointerY: py,
          outX: ox / olen, outY: oy / olen,
          ux: info.b.ux, uy: info.b.uy, vx: info.b.vx, vy: info.b.vy,
          bounds: info.b,
        };
        try { this.map.setCenter(info.lngLat, true); } catch { /* ignore */ }
        e.preventDefault?.();
        e.stopPropagation?.();
        this.panGuardLastCenter = info.lngLat;
      };
      const gh = this.panPointerGuardHandler;
      window.addEventListener('mousemove', gh, { capture: true });
      window.addEventListener('touchmove', gh, { capture: true, passive: false });
    }
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 底图样式: ${mapStyle}`);
    this.map = new AMap.Map(this.container, {
      center: this.gcjCenter,
      zoom: this.config.zoom,
      pitch: this.config.pitch,
      rotation: initialRotation,
      viewMode: '3D',
      mapStyle,
      zooms: [this.minZoom, MAX_ZOOM],
      showLabel: this.config.showLabel,
      rotationEnable: true,
      // 拖拽平移默认允许，但中心被软边界限制在取景锚点 panRange 米半径内（见 onMapMoveGuard）：
      // 可小幅上下左右移动、模型基本居中；滚轮缩放 / 右键旋转 / 点击楼栋 flyTo 不受影响。
      dragEnable: this.dragEnable,
    });
    // 自管理软边界：地图移动（拖拽/惯性）时钳回中心到锚点半径内。
    // 高德 setLimitBounds 在 3D 斜视下会硬锁中心，故不能用它；改用事件监听自己钳。
    if (this.dragEnable && this.panRangeMeters > 0) {
      try {
        this.map.on('mapmove', this.onMapMoveGuard);
        // 缩放结束也钳一次：放大后有效半径变小，需立即把可能已偏离的中心拉回边界内
        this.map.on('zoomend', this.onZoomEndGuard);
        // 拖拽/惯性彻底停下后再钳一次并恢复拖拽：抬手后若仍有惯性越界，可在动画结束后收敛。
        this.map.on('moveend', this.onMoveEndGuard);
      } catch { /* ignore */ }
    }
    // 仅当个别高德版本不认构造参数时才补设一次；发生在地图刚创建、加载遮罩尚未揭开时，
    // 用户看不到任何方位变化。构造参数已生效时不会再调用 setRotation。
    if (initialRotation !== 0 && Math.abs(Number(this.map.getRotation?.()) - initialRotation) > 0.01) {
      try { this.map.setRotation(initialRotation); } catch { /* ignore */ }
    }
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 地图创建即 rotation=${Number(this.map.getRotation?.()).toFixed(1)}°（首帧就是目标方位，无加载后旋转）`);

    // 底图要素白名单：高德只支持 bg / point / road / building 四种；文字由 showLabel 控制。
    try {
      this.map.setFeatures(this.config.mapFeatures);
      // eslint-disable-next-line no-console
      console.info(`[MapScene] 底图要素: [${(this.config.mapFeatures || []).join(', ')}]，showLabel=${this.config.showLabel}`);
    } catch {
      /* 个别版本不支持 setFeatures，可忽略 */
    }

    // 低配优化：进一步去掉 3D 楼块与标注，只留背景+道路。
    // 平移/缩放时高德每帧都要重绘这些矢量要素与 DOM 标注，是弱机 CPU 的主要消耗之一；
    // 去掉后底图更轻，而我们的 3D 校园模型（GLCustomLayer）完全不受影响、照常显示。
    // forceShowMapFeatures=true 时跳过二次剔除：周边建筑/POI/文字是"与地图融合"的核心诉求，
    // 不能被低配策略悄悄关掉（否则低配机上看不到任何周边要素，又回到光秃秃的地图）。
    if (this.lowEnd && !this.config.forceShowMapFeatures) {
      try {
        const reduced = (this.config.mapFeatures && this.config.mapFeatures.length
          ? this.config.mapFeatures
          : ['bg', 'road', 'building', 'label', 'point'])
          .filter((f: string) => f !== 'building' && f !== 'label');
        this.map.setFeatures(reduced);
        // eslint-disable-next-line no-console
        console.info(`[MapScene] 低配：底图要素已精简为 [${reduced.join(', ')}]，降低每帧渲染开销`);
      } catch {
        /* 个别版本不支持 setFeatures，可忽略 */
      }
    }

    // 左下角 logo / 版权：本机/内网默认隐藏、公网默认显示；?hideattribution=1 可在公网演示时强制隐藏，
    // ?showattribution=1 可强制显示。隐藏不写入产物/配置，正式版干净链接天然合规，无「忘记放开」风险。
    if (this.shouldHideAttribution()) {
      this.container.classList.add('hide-amap-attribution');
      // eslint-disable-next-line no-console
      console.info('[MapScene] 已隐藏高德 logo/版权（本地环境或 ?hideattribution=1 演示链接；公网干净链接会自动显示）');
    }

    this.customCoords = this.map.customCoords;
    this.customCoords.setCenter(this.gcjCenter);

    // 计算锚点世界坐标（含微调偏移）
    const [ax, ay] = this.customCoords.lngLatToCoord(this.gcjAnchor);
    this.anchorWorld.set(
      ax + this.config.anchorOffset[0],
      ay + this.config.anchorOffset[1],
      this.config.modelElevation,
    );

    // 读取上次保存的校准微调（若有），模型加载时会自动叠加到锚点之上
    this.loadSavedCalibration();

    this.glLayer = new AMap.GLCustomLayer({
      zIndex: 110,
      visible: true,
      init: (gl: WebGLRenderingContext) => this.initThree(gl),
      render: () => this.render(),
    });
    this.map.add(this.glLayer);

    // 交互事件（点击仍用高德事件，悬停改用原生指针事件）
    // 悬停拾取改绑浏览器原生 pointermove（capture）：高德 map.on('mousemove') 需经过其内部事件代理，
    // 而 GLCustomLayer 是「按需渲染」——地图静止时 AMap 可能整秒不回调 render()，仅靠 map.render()
    // 唤醒会把高亮推迟到下一个渲染周期（弱机上表现为接近 1 秒的延迟）。原生事件在捕获阶段即可拿到，
    // 配合 rAF 合帧做到「移动即拾取」，且拖动地图时直接跳过以省 CPU。
    this.hoverDomHandler = (e: PointerEvent) => {
      if (this.disposed) return;
      // ⚠️ 拖动地图时绝不能做悬停拾取：一次拾取会连锁触发 Vue 更新 → 材质克隆/还原
      // → markDirty 同步重绘整场景，拖动每帧再叠加一次全场景渲染就是「移动模型卡顿」的主因。
      // 三重门控：
      //  1) buttons（标准鼠标按下）
      //  2) 自维护的 pointerdown 标志（某些浏览器/触控/合成事件下拖动时 buttons 恒为 0）
      //  3) 视角变化后 90ms 冷却（覆盖滚轮缩放、地图飞行、惯性滑动等无按键的视角变化）
      const now = typeof performance !== 'undefined' ? performance.now() : 0;
      if (e.buttons !== 0 || this.pointerIsDown || now - this.lastViewChangeAt < 90) return;
      this.queueHover(e.clientX, e.clientY);
    };
    this.container.addEventListener('pointermove', this.hoverDomHandler, { capture: true, passive: true });
    this.pointerDownHandler = (e: PointerEvent) => {
      if (e.button === 0 || e.buttons !== 0) {
        this.pointerIsDown = true;
        // 新手势：清空上一把的界内基准和粘墙状态，避免新方向拖拽仍被旧墙钉住。
        this.panGuardLastCenter = null;
        this.panGuardWall = null;
        // s675：Ctrl/Meta+左键交给高德原生做旋转/俯仰，不建立平移用的垂直拖动锚点。
        this.panVerticalDrag = (e.ctrlKey || e.metaKey)
          ? null
          : this.createVerticalDragAnchor(e.clientX, e.clientY);
        this.applyContainerCursor();
      }
    };
    this.pointerUpHandler = () => {
      this.pointerIsDown = false;
      this.panGuardWall = null;
      this.panVerticalDrag = null;
      this.applyContainerCursor();
      // 覆盖「moveend 早于 pointerup 到达」的时序：抬手瞬间若中心已越界（惯性残留），
      // 立即收敛一次，避免越界状态留到下一把拖拽导致边界外扩。
      this.settlePanAfterInertia();
      // s664：高德可能在 pointerup 之后才异步派发最后几段惯性位移（实测右侧起拖时
      // 中心会再被推出边界 18m）。单次 140ms 复查会抢在惯性结束前，导致越界残留。
      // 改为 140/420/800ms 三阶段复查：每阶段只在越界超过迟滞时 setCenter 一次，
      // 已收敛则后续阶段直接跳过，不会逐帧纠偏引发闪烁。
      this.schedulePanSettle(140, 0);
    };
    this.container.addEventListener('pointerdown', this.pointerDownHandler, { capture: true, passive: true });
    // 手势层边界拦截的监听器已在 new AMap.Map 之前注册到 window capture（见 initMap 开头），
    // 这样才能抢在高德的 mousemove 监听之前执行。此处不再重复注册。
    // pointerup 可能落在容器外，绑到 window 才能保证标志复位
    window.addEventListener('pointerup', this.pointerUpHandler, { capture: true, passive: true });
    window.addEventListener('pointercancel', this.pointerUpHandler, { capture: true, passive: true });
    // 初始光标：可拖拽即手形（grab），量算/禁用态由统一方法判定
    this.applyContainerCursor();

    // ===== DIAG（?diag=1）：拖拽失效诊断。默认关闭，仅加参数时挂载 =====
    // 记录一次「按住左键拖动」全过程的原始指针事件 + 中心坐标 + 守卫状态，抬手后打印一行日志。
    // 目的：定位低分屏「按住拖不动」到底是事件未到达 / 边界守卫钉死 / 垂直拖动接管。
    try {
      if (new URLSearchParams(location.search).get('diag') === '1') {
        const D: any = {
          flags: null, down: null, moves: 0, mousedown: 0, mousemove: 0,
          centers: [] as any[], guardMoves: 0, guardWall: 0, vdrag: 0,
        };
        (window as any).__dragDiag = D;
        const self = this;
        const snap = (tag: string, e: MouseEvent | PointerEvent) => {
          const c = self.map?.getCenter?.();
          const cc = c ? [+(c.getLng?.() ?? 0).toFixed(6), +(c.getLat?.() ?? 0).toFixed(6)] : null;
          D.centers.push({
            tag, btn: (e as MouseEvent).buttons,
            c: cc,
            down: self.pointerIsDown,
            wall: !!self.panGuardWall,
            vdrag: !!self.panVerticalDrag,
            orbit: self.orbitMode,
            interact: self.interacting,
          });
        };
        window.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          D.flags = { dpr: window.devicePixelRatio, lowEnd: self.lowEnd, lowScreenDownscale: self.lowScreenDownscale };
          D.down = [e.clientX, e.clientY];
          D.moves = 0; D.centers = []; D.guardMoves = 0; D.guardWall = 0; D.vdrag = 0;
          snap('pdown', e);
        }, { capture: true });
        window.addEventListener('mousedown', (e) => { if (e.button === 0) { D.mousedown++; snap('mdown', e); } }, { capture: true });
        window.addEventListener('mousemove', (e) => {
          if (D.down === null) return;
          D.mousemove++;
          if (self.pointerIsDown && self.panGuardWall) D.guardWall++;
          if (self.pointerIsDown && self.panVerticalDrag) D.vdrag++;
          if (D.moves < 40) { D.moves++; snap('mmove', e); }
        }, { capture: true });
        // 守卫掐断计数：在 window 冒泡阶段再看是否被 stopPropagation（capture 已过意味着被拦）
        window.addEventListener('pointerup', (e) => {
          if (D.down === null) return;
          snap('pup', e);
          const first = D.centers.find((x: any) => x.c)?.c;
          const last = [...D.centers].reverse().find((x: any) => x.c)?.c;
          const moved = first && last ? (Math.abs(last[0] - first[0]) + Math.abs(last[1] - first[1])) > 1e-6 : false;
          // eslint-disable-next-line no-console
          console.info('[DRAG_DIAG] ' + JSON.stringify({
            flags: D.flags, down: D.down,
            mousedown: D.mousedown, mousemove: D.mousemove, sampledMoves: D.moves,
            guardWallMoves: D.guardWall, vdragMoves: D.vdrag,
            centerMoved: moved, first, last,
            trace: D.centers,
          }));
          D.down = null;
        }, { capture: true });
      }
    } catch { /* 诊断挂载失败不影响功能 */ }

    this.map.on('click', (e: any) => this.handleClick(e));
    this.map.on('dblclick', (e: any) => this.handleDoubleClick(e));
    // 俯仰角锁定：拖动旋转地图时不允许把地图「翻过来」
    this.map.on('camerachange', this.clampPitch);

    // 页面不可见时暂停渲染，彻底 0 占用；回到前台立即补一帧，避免切回时模型缺帧
    if (typeof document !== 'undefined') {
      this.visibilityHandler = () => {
        if (document.hidden) {
          this.paused = true;
        } else {
          this.paused = false;
          // 切回前台时底图缓冲可能已失效，需要高德重绘整帧（并把自定义层一起回调）
          this.markDirty(true);
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
  }

  /**
   * 统一判定低配设备：CPU 核心数少 / 设备内存小视为低配。
   * 可用 URL 参数 ?lowend=1 / ?lowend=0 强制覆盖（排查性能问题时用）。
   * 必须在 init() 建图前调用，因为低配要据此精简底图要素。
   */
  private resolveLowEnd(): void {
    let lowEnd =
      (navigator.hardwareConcurrency || 4) <= 4 ||
      (((navigator as unknown as { deviceMemory?: number }).deviceMemory ?? 8) <= 4);

    // 软件渲染探测：虚拟机/远程桌面常报「够用」的硬件参数，实则走 SwiftShader/llvmpipe 软件光栅，
    // 任何 WebGL 调用都是纯 CPU 开销，降质无效、必须靠「按需渲染」来救。
    // 用一次性临时上下文读取 UNMASKED_RENDERER，命中即强制低配（?lowend=0 可强制关闭）。
    try {
      const tmp = document.createElement('canvas');
      const tgl = (tmp.getContext('webgl2') || tmp.getContext('webgl')) as WebGLRenderingContext | null;
      if (tgl) {
        // 优先用调试扩展拿到真实渲染器名（部分浏览器会屏蔽，返回空 → 退而取标准 RENDERER）
        const dbg = tgl.getExtension('WEBGL_debug_renderer_info');
        let r = dbg ? String(tgl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
        if (!r && (tgl as WebGL2RenderingContext).RENDERER) {
          r = String(tgl.getParameter((tgl as WebGL2RenderingContext).RENDERER));
        }
        // eslint-disable-next-line no-console
        console.info('[MapScene] WebGL 渲染器 =', r);
        const rs = r.toLowerCase();
        this.softwareRender = /swiftshader|llvmpipe|software|microsoft basic render|mesa|apple paravirtual|virtualbox|angle \(software/.test(rs);
        if (this.softwareRender) lowEnd = true;
        // 释放临时上下文，避免占用浏览器有限的 WebGL 上下文配额
        tgl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    } catch { /* ignore */ }

    // 32 位 / 老旧 Chromium 内核（如 360极速浏览器 Chromium 86）识别：
    // 这类浏览器进程地址空间受限、GPU 能力弱，即便 hardwareConcurrency/deviceMemory 报“够用”，
    // 持续渲染下 CPU 仍会打满。UA 命中“Chromium 主版本 < 100”或“32 位构建”即强制低配，
    // 复用下方已有的全部低配降级（关 AA、像素比 1、关阴影、跳过 PMREM、贴图≤512、RT 空闲只贴图）。
    try {
      const ua = navigator.userAgent || '';
      const m = ua.match(/Chrom(?:e|ium)\/(\d+)/);
      const major = m ? parseInt(m[1], 10) : NaN;
      const is32Bit = /WOW64|Win32|i686|i386/i.test(ua) && !/x86_64|aarch64/.test(ua);
      if ((!Number.isNaN(major) && major < 100) || is32Bit) {
        lowEnd = true;
      }
    } catch { /* ignore */ }

    try {
      const forced = new URLSearchParams(location.search).get('lowend');
      if (forced === '1') lowEnd = true;
      else if (forced === '0') lowEnd = false;
      // 画质增强档：?q=low 关闭回退到老的低配降质路径；其余情况（含缺省）默认开启。
      const q = new URLSearchParams(location.search).get('q');
      if (q === 'low') this.qualityBoost = false;
      // 交互期降分辨率：默认开启（高分屏 0.85x 省填充率防卡，低分屏按阈值自动跳过）；
      // ?dragq=0 关闭（全分辨率直绘，最清晰但高分屏可能卡）。
      const params = new URLSearchParams(location.search);
      const dq = params.get('dragq');
      if (dq === '0') this.dragQuality = false;
      else if (dq === '1') this.dragQuality = true;
      // s796 交互期限帧：?dragfps=0 关闭（每帧重画，回到原行为）；?dragfps=24 更省；默认 30。
      const df = params.get('dragfps');
      if (df !== null) {
        const v = Number(df);
        if (Number.isFinite(v) && v >= 0 && v <= 120) this.dragFps = v;
      }
      // s797 高配普通屏也走交互 RT 吃限帧：?hqrt=0 关闭回退原直绘；默认开。
      const hqrt = params.get('hqrt');
      if (hqrt === '0') this.hqDragRt = false;
      // s798 诊断：?probe=nomodel 拖动时隐藏模型定位卡顿归属。
      const probeMode = params.get('probe');
      if (probeMode === 'nomodel') this.probeNoModel = true;
      // s800 诊断：?probe=stats 显示每帧耗时面板。
      if (probeMode === 'stats') this.probeStats = true;
      // s799 拖动分辨率倍率：?dragres= 覆盖；1=回退原行为，0.85 折中，默认 0.7（像素量减半）。
      const dres = params.get('dragres');
      if (dres !== null) {
        const dr = Number(dres);
        if (Number.isFinite(dr) && dr >= 0.3 && dr <= 1) this.dragRes = dr;
      }
      // s801: ?fxdrag=0 关闭「forceMsaa 机器拖动也降采样+限帧」，回退原全分辨率拖动路径做 A/B 对比。
      const fxdrag = params.get('fxdrag');
      if (fxdrag === '0') this.fxaaDragLow = false;
      // 低配机像素比上限：默认 1（弱机拖动不卡）；?lowpr=1.35 恢复旧的抬升做 A/B 对比。
      const lpr = new URLSearchParams(location.search).get('lowpr');
      if (lpr !== null) {
        const v = Number(lpr);
        if (Number.isFinite(v) && v >= 1 && v <= 3) this.lowEndPrCap = v;
      }
      // 均匀光照：默认开；?flatlight=0 切回旧的方向性光照做 A/B 对比。
      const fl = new URLSearchParams(location.search).get('flatlight');
      if (fl === '0') this.flatLight = false;
      else if (fl === '1') this.flatLight = true;
      // 交互期锐化：默认关闭（锐化会把 subpixel 白线推向两极产生虚线/分散闪烁）；
      // ?dragsharp=0.3 可手动开启找回锐度（0~1，越大越锐但细线越易断）。
      const ds = new URLSearchParams(location.search).get('dragsharp');
      if (ds !== null) {
        const v = Number(ds);
        if (Number.isFinite(v) && v >= 0 && v <= 1) this.dragSharp = v;
      }
      // 低分屏交互降采样：默认 0（跳过 → 移动不糊）；?lowds=1 恢复旧行为做 A/B 对比。
      const lds = new URLSearchParams(location.search).get('lowds');
      if (lds === '1') this.lowScreenDownscale = true;
      else if (lds === '0') this.lowScreenDownscale = false;
      // 交互期高质量 blit：默认 0（开，消除移动糊）；?ihq=0 关闭回到裸直绘做 A/B 对比。
      const ihq = new URLSearchParams(location.search).get('ihq');
      if (ihq === '0') this.interactHq = false;
      else if (ihq === '1') this.interactHq = true;
    } catch { /* ignore */ }
    this.lowEnd = lowEnd;
    if (this.lowEnd) {
      // eslint-disable-next-line no-console
      console.info(
        `[MapScene] 低配模式生效（software=${this.softwareRender}，画质增强=${this.qualityBoost ? '开' : '关/?q=low'}）：`
        + `启用离屏 RT 合成，空闲帧仅全屏贴图，压低 CPU`,
      );
    }
  }

  private initThree(gl: WebGLRenderingContext): void {
    const width = this.container.clientWidth || 1;
    const height = this.container.clientHeight || 1;
    // eslint-disable-next-line no-console
    console.info(
      `[MapScene] GL 上下文就绪：距地图创建 ${Math.round(performance.now() - this.mapCreateTs)}ms，` +
        `距页面加载 ${Math.round(performance.now() - SCENE_T0)}ms`,
    );

    // 低配设备探测：CPU 核心数少 / 设备内存小 → 关闭抗锯齿、像素比封顶为 1，
    // 否则弱机平移/缩放地图时每帧渲染开销过大，CPU 瞬间 100%。
    // 可用 URL 参数 ?lowend=1 / ?lowend=0 强制覆盖（用于测试/排查性能问题）。
    // 注意：判定逻辑已抽到 resolveLowEnd() 并在 init() 建图前执行，这里直接复用，避免重复实现。
    const lowEnd = this.lowEnd;
    // antialias 对「高德共享 context」实际不生效（context 由其创建时即定型）；真正生效的边缘平滑
    // 是下方离屏 RT 的 MSAA samples。这里保留语义一致性：画质增强档下低配也置 true（无副作用）。
    const wantAntialias = !lowEnd || this.qualityBoost;
    try {
      this.renderer = new THREE.WebGLRenderer({
        context: gl,
        antialias: wantAntialias,
        alpha: true,
        powerPreference: lowEnd && !this.qualityBoost ? 'low-power' : 'high-performance',
      });
    } catch (err) {
      // WebGL 上下文不兼容（如 three r163+ 不再支持 WebGL 1）时，把错误抛给上层
      this.callbacks.onMapError?.(err);
      return;
    }
    // 像素比策略（画质增强档默认开）：
    // - 老写法 min(dpr, cap) 是「只降不升」：retina 屏 dpr=2/3 压到 1.5 没问题，
    //   但低端显示器 dpr=1 时 min(1,1.5)=1，drawingBuffer 被死死钉在 1:1 物理像素，
    //   模型细线 / 砖纹 / 窗框只占几个像素 → 这才是「低端显示器下模糊」的主因。
    // - 高配机对低 DPI 屏主动抬到 1.35x：更大的 drawingBuffer 缩回屏幕 = 全屏 SSAA，
    //   低 PPI 屏也能拿到接近高 DPI 的细节与平滑边缘；高 DPI 仍封顶 1.5 控填充率。
    // - 🔴 低配机不再抬升：像素比封顶 lowEndPrCap（默认 1），避免弱机上 1.35x 抬升让每帧像素
    //   暴涨 82%（1.35²）拖垮拖动；?lowpr=1.35 可恢复旧抬升做 A/B 对比。
    // - ?q=low 关闭画质增强 → 完全回到老的 min(dpr, cap) 回退路径，不改变老行为。
    const deviceDpr = window.devicePixelRatio || 1;
    this.deviceDpr = deviceDpr;
    const pixelCap = lowEnd ? this.lowEndPrCap : 1.5;
    const effPr = this.qualityBoost && !lowEnd
      ? Math.min(Math.max(deviceDpr, MapScene.QUALITY_SS), pixelCap)
      : Math.min(deviceDpr, pixelCap);
    this.renderer.setPixelRatio(effPr);
    this.renderer.setSize(width, height, false);
    this.renderer.autoClear = false;
    // 场景内全部材质均为不透明（已在加载时把半透明/透射玻璃降级为 opaque），
    // 关闭逐对象排序可省掉每帧一次的 draw call 排序开销（弱机每帧一笔纯 CPU 浪费）。
    this.renderer.sortObjects = false;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    // 阴影策略（低配 CPU 100% 的首要根因）：
    // 校园场景是静态的，阴影图只需在模型放置后计算一次。three 的 shadowMap.autoUpdate 默认为 true，
    // 会令 AMap 自定义图层每帧回调 render() 时都把整张阴影图从光源视角重绘一遍（≈整场景双倍绘制），
    // 取景动画期间持续渲染 → 低配机器 CPU 瞬间打满。这里改为「自动更新关闭 + needsUpdate 单次触发」，
    // 阴影只在模型就绪后渲染一次，之后每帧复用缓存，负载骤降。
    // 低配机器则直接关闭阴影（由环境光/半球光/主补光兜底），换取流畅加载。
    this.renderer.shadowMap.enabled = !this.lowEnd;
    this.renderer.shadowMap.type = this.lowEnd ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false;

    this.scene = new THREE.Scene();
    // 淡雾：near/far 先给占位值，模型就绪后由 refreshFog() 按相机实际距离自适应。
    // three 的雾在片元着色器里把颜色 mix 向雾色，对透明像素只改 rgb 不改 alpha，
    // 故不会破坏白板遮罩的透明裁剪（轮廓外仍透出底图）。
    // URL 调试开关：默认无雾；?fog=1 重新开启，?fogamount=0.5 调强度。
    try {
      const qs = new URLSearchParams(location.search);
      if (qs.get('fog') === '1') this.fogEnabled = true;
      const fa = Number(qs.get('fogamount'));
      if (Number.isFinite(fa) && qs.get('fogamount') !== null) {
        this.fogAmount = Math.max(0, Math.min(1, fa));
      }
    } catch { /* ignore */ }
    if (this.fogEnabled) {
      this.scene.fog = new THREE.Fog(FOG_COLOR, 1, 1 << 20);
    }
    this.camera = new THREE.PerspectiveCamera(60, width / height, 1, 1 << 30);

    // 色调映射：
    // - WebGL2 下保留 ACESFilmic：配合 IBL 环境贴图，PBR 质感真实。
    // - WebGL1（高德 GLCustomLayer 多数环境）下 PMREM/IBL 必然失败，场景无任何环境光，
    //   若再用 ACES 会把 LDR 立面贴图整体压暗、去饱和，观感即「材质丢失 / 发灰」。
    //   故 WebGL1 改用 LinearToneMapping（不压暗），保留贴图原始色，材质清晰可见。
    const isWebGL2 = !!this.renderer?.capabilities?.isWebGL2;
    this.renderer.toneMapping = isWebGL2 ? THREE.ACESFilmicToneMapping : THREE.LinearToneMapping;
    // 曝光略微下调：WebGL1 走 LinearToneMapping（不做高光压缩），原 1.12 会把
    // 烘焙立面的浅色（底图 0.65/墙 0.7~0.9）直接放大到 1.0 溢出成纯白，
    // 砖纹/门窗的色彩对比被洗掉，观感即「光线过白、颜色不明显」。(s470)
    this.renderer.toneMappingExposure = isWebGL2 ? 0.95 : 1.0;

    // 环境贴图（IBL）：PBR 材质需要环境光照才能呈现正确质感（尤其是金属度/粗糙度与边缘反射）。
    // 缺少 scene.environment 时，很多外立面材质会因为没有环境反射而显得「发灰、发暗、像没贴图」，
    // 这正是「GLB 材质丢失」最常见的原因（下方 setupLights 的环境/半球/主补光仅作兜底，无法替代 IBL 反射）。
    // 故「始终」生成环境贴图——它决定了材质正确观感，不能因 lowEnd 跳过；代价仅是加载时一次性的
    // PMREM 渲染（位于加载遮罩之后、模型挂载之前，不进入逐帧循环，对运行期 CPU/帧率无影响）。
    // 历史坑：早先实现在 lowEnd 下跳过 PMREM，导致 360极速等被强制低配的环境里楼栋整体发灰/发暗、观感像材质丢失；
    //       现改为始终生成，材质恢复正确，且 CPU 优化旋钮（像素比/阴影/RT缓存/抗锯齿）仍由 lowEnd 独立控制。
    try {
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
      this.scene.environment = envTex;
      pmrem.dispose();
    } catch {
      /* 极少数 WebGL 环境下 PMREM 不可用，退化为基础灯光照明（不影响几何显示） */
    }

    // 量算图层：独立于模型，始终绘制在模型之上
    // 量算图形放在独立 scene：renderer.sortObjects=false 会让 renderOrder 失效，
    // 且 measureGroup 比 modelRoot 更早加入主 scene，导致线/面被后画的建筑盖住。
    // 改为「主场景渲染完 → clearDepth → 单独渲 measureScene」的 overlay pass，
    // 既不依赖对象排序，也保持贴地坐标（z=0.5）不产生视差偏移。
    this.measureScene = new THREE.Scene();
    this.measureGroup = new THREE.Group();
    this.measureScene.add(this.measureGroup);

    this.setupLights();
    this.ready = true;
    this.startModelLoad(this.config.modelUrl);
  }

  /**
   * 启动模型加载（由 initThree 在 GL 上下文就绪后调用）：
   * - 若组件层已并行预取好 GLB 缓冲（setPrefetchedBuffer），则直接 parse，跳过网络等待；
   * - 否则退回普通下载（仅一次，与预取互斥，避免重复拉取）。
   * 与「等高德 GL 就绪」解耦：模型下载+解析可与地图初始化期间重叠，首屏不再被串行卡住。
   */
  private startModelLoad(url: string): void {
    if (this.modelOnLoadRan) return;  
    if (this.modelPrefetchGltf) {
      this.runModelOnLoad(this.modelPrefetchGltf);
      return;
    }
    if (this.prefetchFetch) {
      // 组件层已把「下载中的 fetch」交给我们：复用该次网络请求，避免重复拉取；
      // 不在此阻塞——fetch 完成（通常已与高德 WebGL 初始化并行）后直接 parse。
      this.modelPrefetchStarted = true;
      this.prefetchStartTs = this.loadStartTs || performance.now();
      if (!this.loadStartTs) this.loadStartTs = this.prefetchStartTs;
      this.prefetchFetch
        .then((buf: ArrayBuffer) => {
          if (this.modelOnLoadRan || this.disposed) return;
          this.prefetchedBuffer = buf;
          this.prefetchedUrl = url;
          this.prefetchFetch = null;
          this.parsePrefetched(url);
        })
        .catch(() => {
          // 预取失败：退回自行下载
          this.modelPrefetchStarted = false;
          this.prefetchFetch = null;
          this.startModelLoad(url);
        });
      return;
    }
    if (this.prefetchedBuffer) {
      this.parsePrefetched(url);
      return;
    }
    if (this.modelPrefetchStarted) return; // 预取已在进行，runModelOnLoad 会在其完成时触发
    this.modelPrefetchStarted = true;
    this.prefetchStartTs = this.loadStartTs || performance.now();
    if (!this.loadStartTs) this.loadStartTs = this.prefetchStartTs;
    const loader = new GLTFLoader();
    loader.load(
      url,
      (gltf) => {
        this.modelPrefetchGltf = gltf;
        this.onLoadEntryTs = performance.now();
        if (this.ready) this.runModelOnLoad(gltf);
      },
      (event: ProgressEvent) => {
        if (event.lengthComputable) {
          this.modelBytes = event.total; // 无预取缓冲时，用 Content-Length 兜底
          this.callbacks.onModelProgress?.(Math.round((event.loaded / event.total) * 100));
        }
      },
      (err) => {
        this.callbacks.onModelError?.(err);
      },
    );
  }

  /**
   * 接收组件层在 await loadAMap 期间提前下载好的 GLB 二进制（与高德脚本加载并行）。
   * 高德 GL 上下文就绪后，initThree 会走 parsePrefetched 直接解析这份缓冲，
   * 从而把「等高德」与「下模型」两段串行等待重叠，缩短首屏。
   */
  setPrefetchedBuffer(buf: ArrayBuffer, url: string): void {
    if (this.modelPrefetchStarted || this.modelOnLoadRan) return;
    this.modelPrefetchStarted = true;
    this.prefetchedBuffer = buf;
    this.prefetchedUrl = url;
    this.prefetchStartTs = performance.now();
    if (!this.loadStartTs) this.loadStartTs = this.prefetchStartTs;
    // eslint-disable-next-line no-console
    console.info(
      `[MapScene] 收到并行预取缓冲：距页面加载 ${Math.round(performance.now() - SCENE_T0)}ms，` +
        `距地图创建 ${Math.round(performance.now() - this.mapCreateTs)}ms，大小 ${Math.round(buf.byteLength / 1024)}KB`,
    );
    if (this.ready && !this.modelOnLoadRan) this.parsePrefetched(url);
  }

  /**
   * 接管组件层在 await loadAMap 期间已发起、尚在进行中的 GLB 下载（fetch in flight）。
   * 与「等高德 GL 就绪后再下载」不同，这里把 fetch promise 直接交给我们，
   * 使「模型下载」与「高德 WebGL 初始化（软件光栅下最慢的一段）」完全并行，
   * 且不会触发重复下载（startModelLoad 检测到 prefetchFetch 即复用本次请求）。
   */
  setPrefetchFetch(p: Promise<ArrayBuffer>): void {
    if (this.modelPrefetchStarted || this.modelOnLoadRan) return;
    this.modelPrefetchStarted = true;
    this.prefetchFetch = p;
    this.prefetchStartTs = performance.now();
    if (!this.loadStartTs) this.loadStartTs = this.prefetchStartTs;
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 接管并行预取（fetch in flight）：距页面加载 ${Math.round(performance.now() - SCENE_T0)}ms`);
  }

  /** 用提前下载的缓冲直接解析 GLB（不再经网络），触发后处理与挂载 */
  private parsePrefetched(url: string): void {
    if (this.modelOnLoadRan || !this.prefetchedBuffer) {
      // 缓冲未就绪：退回普通下载
      this.startModelLoad(url);
      return;
    }
    if (this.modelPrefetchGltf) {
      this.runModelOnLoad(this.modelPrefetchGltf);
      return;
    }
    const buf = this.prefetchedBuffer;
    this.modelBytes = buf.byteLength; // 记录体积后再释放缓冲
    this.prefetchedBuffer = null; // 释放，避免长期持有大块内存
    const loader = new GLTFLoader();
    const path = url.substring(0, url.lastIndexOf('/') + 1);
    this.onLoadEntryTs = performance.now();
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 预取缓冲开始解析：距页面加载 ${Math.round(performance.now() - SCENE_T0)}ms`);
    loader.parse(
      buf,
      path,
      (gltf) => {
        this.modelPrefetchGltf = gltf;
        this.onLoadEntryTs = performance.now();
        // eslint-disable-next-line no-console
        console.info(
          `[MapScene] 模型下载+解析完成：${Math.round(this.onLoadEntryTs - this.loadStartTs)}ms，` +
            `距页面加载 ${Math.round(this.onLoadEntryTs - SCENE_T0)}ms`,
        );
        if (this.ready) this.runModelOnLoad(gltf);
      },
      (err) => {
        this.callbacks.onModelError?.(err);
      },
    );
  }

  private setupLights(): void {
    if (!this.scene) return;
    // ⚠️ s470 过曝修复：下面四盏灯的强度原先合计 4.75（0.7+1.15+2.0+0.9），
    // 是历史上「WebGL1 无 IBL → 楼栋发灰发暗」时逐步调高的兜底值。但后来
    // initThree() 已改为「始终生成 scene.environment（RoomEnvironment PMREM）」，
    // IBL 现在恒定生效，于是 IBL + 4.75 强光叠加 → 严重过曝：烘焙出来的浅色立面
    // 与底图被推向纯白、砖纹与门窗的色彩对比被洗掉，即用户反馈的「光线过于白、
    // 建筑原先的色彩不明显」。s470 把直接光总量降到 2.15（约原值 45%）后用户又反馈
    // 「有点像早上6点的光亮」偏暗；s471 回调到 3.04（≈原值 64%、s470 的 1.4 倍），
    // 位于「过曝 4.75」与「偏暗 2.15」之间，配合 exposure 0.95/1.0 让色彩可读又不过亮。
    // 🔴 均匀光照档（flatLight，默认开）：贴图是 DIFFUSE 烘焙、本身已带一层明暗，
    // 再叠加固定方向的主光会把「迎光/背光」差放大（实测反向看掉一档）。改法是让无方向性的
    // 环境光/半球光主导（1.22→2.0），把两盏方向光压低且拉近（1.4/0.42→0.7/0.45），
    // 使迎光面≈背光面（比值 0.63→0.91），代价是立体感/阴影变淡。总亮度 3.04→3.15 基本不变，
    // 不会引入过曝。?flatlight=0 回退到旧的方向性光照做 A/B 对比。
    const ambI = this.flatLight ? 0.95 : 0.5;
    const hemiI = this.flatLight ? 1.05 : 0.72;
    const dirI = this.flatLight ? 0.7 : 1.4;
    const fillI = this.flatLight ? 0.45 : 0.42;

    // 环境光：保证背光面/底面也有基础照明，避免模型在深色地图底图上糊成一片暗灰。
    const amb = new THREE.AmbientLight('#ffffff', ambI);
    this.scene.add(amb);

    // 半球光：天空白、地面浅灰蓝，让朝上的立面与底面过渡自然、不发灰发暗。
    const hemi = new THREE.HemisphereLight('#ffffff', '#b3bcc9', hemiI);
    this.scene.add(hemi);

    // 主光（带阴影）
    const dir = new THREE.DirectionalLight('#ffffff', dirI);
    dir.position.set(-200, 400, 150);
    dir.castShadow = true;
    // 阴影相机：默认 ±5 的正交视锥对 300+ 单位的大场景太小，会把楼栋错误压暗成暗斑；
    // 放宽到足以覆盖整片校园，并加 normalBias 抑制自阴影锯齿(acne)造成的黑斑。视锥中心在
    // 光源 target（默认原点），模型放置后会在 fitShadowToModel() 里按实际位置再对齐一次。
    // s483：normalBias 0.6→1.0。±500m 视锥/2048² 阴影图下每 texel≈0.5m，0.6 不足以
    // 抑制大平面（地面/幕墙）自阴影波纹（实测开阔地被压暗最多 -70/255）；1.0 实测
    // acne std 17.7→1.2（波纹彻底消失），且残留最小、贴地阴影脱节风险最低。
    dir.shadow.mapSize.set(2048, 2048);
    dir.shadow.camera.near = 1;
    dir.shadow.camera.far = 1600;
    dir.shadow.camera.left = -500;
    dir.shadow.camera.right = 500;
    dir.shadow.camera.top = 500;
    dir.shadow.camera.bottom = -500;
    dir.shadow.bias = -0.0006;
    dir.shadow.normalBias = 1.0;
    this.dirLight = dir;
    this.scene.add(dir);

    // 补光：从主光对侧打一盏弱光，照亮背光面，使材质细节（贴图、纹理）清晰可辨
    const fill = new THREE.DirectionalLight('#dfe7f0', fillI);
    fill.position.set(220, 180, -160);
    fill.castShadow = false;
    this.scene.add(fill);
  }

  // -------------------------------------------------------------------------
  // 模型加载与地理对齐放置
  // -------------------------------------------------------------------------
  /**
   * s562: 把量化压缩的 POSITION 还原为真实世界坐标。
   * GLB 里 POSITION 存成 Int16(normalized=true)，three 只会把它归一化到 [-1,1]，
   * 若不在渲染/居中前还原，模型会缩成约 1 米、居中与拾取全部错位。
   * 每个节点 extras.quantPos={offset:[x,y,z],scale} 记录「原始 = q*scale+offset」。
   * 同一 geometry 可能被多节点共享（如 EaveC），用 Set 去重避免重复还原。
   */
  private dequantizePositions(root: THREE.Object3D, quant: { offset: number[]; scale: number } | null): number {
    if (!quant || !Array.isArray(quant.offset) || !Number.isFinite(quant.scale)) return 0;
    let count = 0;
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!pos || !(pos.array instanceof Int16Array)) return;
      const src = pos.array as Int16Array;
      const out = new Float32Array(src.length);
      const [ox, oy, oz] = quant.offset;
      for (let i = 0; i < src.length; i += 3) {
        out[i] = src[i] * quant.scale + ox;
        out[i + 1] = src[i + 1] * quant.scale + oy;
        out[i + 2] = src[i + 2] * quant.scale + oz;
      }
      mesh.geometry.setAttribute('position', new THREE.BufferAttribute(out, 3));
      mesh.geometry.boundingBox = null;
      mesh.geometry.boundingSphere = null;
      count++;
    });
    return count;
  }

  /**
   * 模型下载+解析完成后的统一后处理与挂载（原 loadModel 的 onLoad 主体）。
   * 不论模型来自「组件层并行预取缓冲（setPrefetchedBuffer）」还是「initThree 内 startModelLoad 自行下载」，
   * 都走这里。入口前的 onLoadEntryTs 已由发起下载处记录（= 解析完成时刻）。
   */
  private async runModelOnLoad(gltf: any): Promise<void> {
    if (this.disposed) return;
    this.modelRoot = gltf.scene as THREE.Object3D;

        // s562: 模型几何采用 KHR_mesh_quantization 压缩——POSITION 存为 Int16，
        // 全局还原参数 {offset,scale} 写在 glTF 的 asset.extras.quant.position。
        // three 对 normalized Int16 只做 [-1,1] 归一化，直接渲染会让模型缩成约 1 米；
        // 且后续 recenter 的 geometry.translate()/mergeGeometries() 都在归一化空间算，
        // 必须先还原成真实 Float32 坐标。NORMAL(int8)/UV(uint16) 由 WebGL normalized
        // 属性自动还原到 [-1,1]/[0,1]，无需处理。
        const qj = (gltf?.parser?.json?.asset?.extras as Record<string, unknown> | undefined)?.quant as
          { position?: { offset: number[]; scale: number } } | undefined;
        const dequantCount = this.dequantizePositions(this.modelRoot, qj?.position ?? null);

        // 按配置过滤节点：隐藏 Blender 一并导出的辅助几何（屋顶棚/女儿墙/大门/廊架/骨架/空物体等），
        // 只保留楼本体，避免地图上出现无关网格。需在居中/命名解析前执行。
        this.applyNodeFilter();

        if (dequantCount) console.info(`[MapScene] s562 反量化 POSITION: ${dequantCount} 个网格`);

        this.modelRoot.traverse((child) => {
          if ((child as THREE.Mesh).isMesh) {
            child.castShadow = true;
            child.receiveShadow = true;

            // ⚠️ 屋面类材质（Roof_*）用在「无顶棚」楼栋的平屋面上。
            // 根因：平屋面是半光泽材质(rough≈0.8) + 强制 DoubleSide + IBL(envMapIntensity=0.7)，
            // 会随相机角度出现「一块亮一块暗」的镜面/环境反射斑（有顶棚的楼被盖板遮挡看不见）。
            // 关掉「接收阴影」可顺手消除设备自投影硬边，但真正消除角度相关斑块的办法是
            // 把屋面改成纯漫反射（下方在材质遍历里把 rough=1 / metal=0 / envMapIntensity=0）。
            // 这里保留 castShadow（屋面在地面投下的阴影不受影响）。
            const _mats = Array.isArray((child as THREE.Mesh).material)
              ? (child as THREE.Mesh).material as THREE.Material[]
              : [(child as THREE.Mesh).material as THREE.Material];
            const _isRoof = _mats.some((m) => !!m && /Roof/i.test(m.name));
            if (_isRoof) child.receiveShadow = false;

            // ⚠️ AMap GLCustomLayer 提供的是 WebGL1 上下文，而 three r162 中
            // MeshPhysicalMaterial 的 transmission（透射/玻璃）着色器会生成
            // textureLod / textureSize / isinf 等 GLSL3 专属代码，在 WebGL1 下
            // 编译失败（Shader Error 1282），导致窗户等材质损坏并拖累整体渲染。
            // 这里把带 transmission 的材质降级为普通半透明材质：保留玻璃观感，
            // 但不再走 WebGL2-only 的透射路径。
            const mats = Array.isArray((child as THREE.Mesh).material)
              ? (child as THREE.Mesh).material as THREE.Material[]
              : [(child as THREE.Mesh).material as THREE.Material];
            for (const mat of mats) {
              const pm = mat as THREE.MeshPhysicalMaterial;
              if (pm && (pm as any).isMeshPhysicalMaterial && (pm.transmission ?? 0) > 0) {
                pm.transmission = 0;
                pm.thickness = 0;
                // opaque: the transmission-glass fallback was semi-transparent and got double-blended against the
                // offscreen RT's transparent black background, causing shimmer between direct-draw and blit paths.
                pm.transparent = false;
                pm.opacity = 1;
                pm.roughness = Math.max(pm.roughness ?? 0.1, 0.12);
                pm.metalness = pm.metalness ?? 0;
                pm.depthWrite = true;
                pm.needsUpdate = true;
              }
              // 抗黑面加固：真实建筑立面在「WebGL1 无环境贴图」或「部分面法线朝内」时，从某些角度会发黑。
              // 1) 金属度异常的立面（如图书馆被误设为 metalness=1.0）在无 IBL 时会渲染成纯黑 → 压到非反光范围；
              // 2) 双面渲染，避免单面剔除导致「从外侧看到内侧空洞/背景」而显黑（某些角度黑面最常见根因）。
              const sm = mat as THREE.MeshStandardMaterial;
              if (sm && (sm as any).isMeshStandardMaterial) {
                if ((sm.metalness ?? 0) > 0.5) sm.metalness = 0.1;
                if (sm.side !== THREE.DoubleSide) sm.side = THREE.DoubleSide;
                // s470：RoomEnvironment IBL 默认强度 1.0 会把漫反射基色整体提亮泛白，
                // 与已下调的直接光配合收敛到 0.7 —— 环境反射仍在（金属/粗糙度、背光面
                // 不发灰），但烘焙贴图里的砖纹/门窗/底图浅灰能重新显出层次。
                sm.envMapIntensity = 0.7;
                // s480 屋面反光斑修复：屋面(Roof_*)、屋顶太阳能板(Solar_Panel/RT_Solar)
                // 及其它屋顶设备(RT_*)改为纯漫反射。根因：这些材质 roughness 0.15~0.8 半光泽，
                // 在 RoomEnvironment IBL 下产生随相机角度移动的「一块亮一块暗」反射斑
                //（无顶棚楼栋的裸屋面/板阵尤其明显，有顶棚的被盖板遮挡看不见）。
                // s481 扩展：BK_Facade_*（烘焙立面/窗带贴图，窗户图案在贴图里）
                // 同样半光泽(0.32~0.5)，其反光斑贴着楼顶边缘出现（用户仍见
                // 「楼顶一块亮一块暗」）；一并哑光，观感由烘焙贴图保证。
                // 池塘水面(BK_M_Pond_Water)的反光是自然现象，保留不动。
                if (/Roof|^RT_|Solar_Panel|^BK_Facade|Canopy/i.test(mat.name)) {
                  sm.roughness = 1.0;
                  sm.metalness = 0.0;
                  // 注意：envMapIntensity 必须保留 0.7，不能归零——
                  // roughness=1 时 IBL 反射是完全模糊的半球均匀值（无任何随视角
                  // 移动的斑块），但仍是屋面的重要环境亮度来源；归零会让
                  // 屋面/顶棚发灰发暗（s481 教训）。
                }
                // s484 z-fighting 修复（楼顶「一块亮一块暗随角度移动」的真正根因）：
                // 每栋楼的檐口盖板(EaveC_*，材质 Roof_Edge)是一块 0.4m 厚的板，
                // 其底面与屋面板(Roof_Tier_*，本楼 mesh)的顶面【完全共面 dz=0】
                // （琴剑楼实测 dz=+0.0000，底面积 2602m² 甚至比屋面 2478m² 还大）。
                // 双面渲染下，从上方看「檐口底面的背面」与「屋面顶面」逐像素抢深度，
                // 胜者随相机角度翻转 → 整片屋顶游走花斑。与材质反光(s480)、
                // 阴影痤疮(s483)相互独立，所以前几轮修复后仍残留。
                // ① 恢复单面渲染：底面背面从上方被剔除（从下方看檐口悬挑底面仍是
                //    正面，不受影响）；
                // ② polygonOffset 把檐口面推后，琴剑楼那种「与屋面同高的上翻檐口
                //    平台」等残余共面也确定由屋面获胜。
                if (/Roof_Edge/i.test(mat.name)) {
                  sm.side = THREE.FrontSide;
                  sm.polygonOffset = true;
                  sm.polygonOffsetFactor = 2;
                  sm.polygonOffsetUnits = 2;
                }
                // s484 地面同理：Lawn_GapFill（草地补丁层）顶面与 Lawn_Campus_Fill
                // 顶面共面 z=0.0000，也是游走花斑源；推后让主草地层稳定获胜。
                if (/^Lawn_GapFill/i.test(child.name)) {
                  sm.polygonOffset = true;
                  sm.polygonOffsetFactor = 1;
                  sm.polygonOffsetUnits = 1;
                }
                // s691 撤销 s690 的池塘水面负 polygonOffset：
                // factor=-1 在 pitch73 斜视下按深度斜率放大，把水面深度前移过头，
                // 盖过比它高 7cm 的黑色道路 → 水漫上路面、边缘呈锯齿（用户实测反馈）。
                // 实测关闭后：道路完整、水面边缘正常，且池内斑块/白边/露底并未回归
                // （pitch 55/73/82、zoom 17.2/18.1/19 多视角验证），故直接回退到 s688 状态。
                // 水面材质保持默认深度（polygonOffset=false），不做任何偏移。
                // s700：两张水面贴图的黑边已在 GLB 本体烘焙阶段填成水面蓝（不再依赖运行时 canvas 处理），
                // 这样硬件/软件渲染、任何加载时机都能读到填蓝后的贴图，彻底消除斜视白边。
                // s703 误改主池边界、s704 误补第二处池塘——均已撤回。
                // s706：在 GLB 中给主池右上角、天水南路与右侧竖直路之间的三角白砖楔形增加一块水面补片
                // （MainPond_WedgeFix，沿 1m 垂直射线测得的道路内侧边界，高 0.04），补齐露出的白砖；
                // 道路(0.14)高于水面不受影响，其他水面、草地、Ground_Base 与格子砖广场均不动。
                sm.needsUpdate = true;
              }
            }
          }
        });

        this.placeModelAtAnchor();
        // 白板接地处理必须在 recenter（placeModelAtAnchor 内）之后：白板是最大对象、主导包围盒，
        // 提前改 scale 会牵动全模型居中偏移。此处改 scale 只影响白板自身。
        this.applyGroundFinish();
        this.fitShadowToModel();
        // 淡雾：缓存模型包围盒角点（首帧相机可能还没同步，near/far 会在 render 里继续刷新）
        this.fogCorners = null;
        this.refreshFog();

        // —— 后处理整体重构为「分片 + 阶段进度」——
        // 旧实现虽有 yield，但每段本身仍是一个整块同步循环（108 张贴图逐张处理），
        // 低配机器上表现为「进度到 100% 后界面卡死近 30 秒才出模型」。
        // 现在每段拆成 ~14ms 小片、片间让出一帧并回报阶段（onModelStage），
        // 加载遮罩全程显示「正在做什么 / 做到第几张」，主线程也不再被一次性打满。
        await this.yieldToEventLoop();
        if (this.disposed) return;

        // 一次性收集去重贴图（避免每段各 traverse 一遍），后续各段都基于这张列表分片执行
        const textures = this.collectTextures(this.modelRoot);
        const mapPairs = this.collectMatMapPairs(this.modelRoot);
        this.facadeCache.clear();
        // s649：模型重载时清空动态 mip bias uniform 集合，避免与旧材质引用串台
        this.mipBiasUniforms.length = 0;
        this.restBiasList.length = 0;
        this.noDragList.length = 0;

        // 并行预解码：ImageBitmap 路径（现代浏览器 GLTFLoader 默认）在解析阶段已完成解码，
        // 此处为空操作；若回落到 HTMLImageElement 路径，则并行触发浏览器解码——
        // 旧流程解码发生在首次 drawImage 时逐张串行触发，108 张在低配 CPU 上是十几秒的串行开销。
        this.callbacks.onModelStage?.('解码贴图', 0, textures.length);
        await this.predecodeTextures(textures);
        if (this.disposed) return;

        let clampedCount = 0;
        let npotFixed = 0;
        let materialFixed = 0;
        let textureReduced = 0;
        // 两种模式共用「安全的贴图适配」流程，保证材质观感一致，避免低配下楼栋发灰 / 贴图被改 / 非楼栋材质被误伤：
        //  - 缩放超大贴图：防止 WebGL1 的 MAX_TEXTURE_SIZE 超限导致材质回退为白/灰平面（=「材质丢失」）。
        //  - NPOT 适配：WebGL1 下「NPOT 尺寸 + mipmap」会被驱动丢弃，导致黑/空白；改为无 mipmap+线性+钳制（WebGL2 跳过）。
        //  - 检测并替换均匀黑损坏贴图：修复 GLB 导出/烘焙失败的黑墙（此修复经用户确认有效）。
        // 注：早期实现在低配分支用「缩到 ≤256 + 关 mipmap」处理所有贴图（含非建筑对象），会令材质发灰/变糊、观感像丢失；现已弃用该路径。
        await this.runChunked(textures, '缩放超大贴图', (tex) => {
          if (this.clampTextureToMaxSize(tex)) clampedCount++;
        });
        if (this.disposed) return;
        await this.runChunked(textures, '适配 WebGL1 贴图', (tex) => {
          if (this.makeTextureWebGL1Safe(tex)) npotFixed++;
        });
        if (this.disposed) return;
        // 仅当确为「软件光栅(SwiftShader)且贴图极大」时，再温和降一次尺寸以压低逐帧填充率；
        // 保留 mipmap 与过滤方式，不伤观感。32 位/老内核 UA 强制的低配（如 360极速）不在此列——
        // 其瓶颈在 AMap 自身逐帧重绘，降纹理无效且会改观感，故跳过。
        // 画质增强档：跳过这次降级、保留 2048 原图（细节不减半），代价是填充率上升；?q=low 可回退。
        if (this.lowEnd && this.softwareRender && !this.qualityBoost) {
          await this.runChunked(textures, '优化贴图', (tex) => {
            if (this.reduceTextureForLowEnd(tex)) textureReduced++;
          });
          if (this.disposed) return;
        }
        await this.runChunked(mapPairs, '检测损坏贴图', (pair) => {
          if (this.fixMatMapIfBlack(pair)) materialFixed++;
        });
        if (this.disposed) return;

        // ---- WebGL1 sRGB 贴图保 mipmap：治「缩放推拉时楼栋窗格/砖缝的倾斜条纹频闪」----
        // 必须在黑图检测之后（转 linear 会压暗像素，提前会误判黑图）、anisotropy/mipBias 之前
        // （这两者只对有 mipmap 的贴图生效）。详见 preserveMipmapForWebGL1 注释。
        // WebGL2 原生支持 sRGB+mipmap，整段跳过（进度条也不再显示这个阶段）。
        // 进度阶段的 done/total 表示「已遍历张数」，不是成功张数；成功数看日志 sRGB保mipmap=N。
        let mipKept = 0;
        if (!this.renderer?.capabilities?.isWebGL2) {
          await this.runChunked(textures, '转换 sRGB 贴图(保mipmap)', (tex) => {
            if (this.preserveMipmapForWebGL1(tex)) mipKept++;
          });
          if (this.disposed) return;
        }

        // ---- 各向异性过滤：斜视角清晰度（近零成本的纯画质提升）----
        // GLTFLoader 给模型贴图的默认 anisotropy = 1（各方向同样采样）。本场景是俯视角看校园，
        // 地面 / 道路 / 屋顶这类大面积水平贴图是「斜着」映入相机的：各向同性采样会把斜向细节
        // 压扁、糊成一片——这正是「web 端模型发糊」的主因（模型本身贴图分辨率是够的）。
        // 开到硬件上限（封顶 8）后，沿斜向多采样，斜视清晰度大幅提升；只改采样方式，
        // 不增贴图体积 / 显存 / 加载耗时，也不改变模型颜色。three 上传时会再次 clamp 到设备支持上限，
        // 老旧设备（无 EXT_texture_filter_anisotropic，getMaxAnisotropy=1）自动退化、无副作用。
        // 注：仅对仍启用 mipmap 的贴图有效——NPOT 降级为 LinearFilter 的贴图设了也无意义。
        const maxAniso = this.renderer?.capabilities?.getMaxAnisotropy?.() ?? 1;
        const anisoLevel = Math.min(8, maxAniso);
        let anisoCount = 0;
        if (anisoLevel > 1) {
          for (const tex of textures) {
            const mf = tex.minFilter;
            const hasMipmap = mf === THREE.LinearMipmapLinearFilter || mf === THREE.LinearMipmapNearestFilter
              || mf === THREE.NearestMipmapLinearFilter || mf === THREE.NearestMipmapNearestFilter;
            if (hasMipmap && (tex.anisotropy ?? 1) < anisoLevel) {
              tex.anisotropy = anisoLevel;
              tex.needsUpdate = true;
              anisoCount++;
            }
          }
        }

        // ---- 建筑外墙 / 窗格贴图 mipmap LOD bias：治「拉远后墙面/窗格糊」----
        // 远糊主因是 mip 自动切低清层，负 bias 强制多用一层高清 mip。three r162 无 Texture.bias
        // 属性，故走 shader 注入（见 applyMipBiasToBuildings）。仅命中建筑材质，不动地面/树木等。
        const mipBiasCount = this.applyMipBiasToBuildings(mapPairs);

        // 所有贴图处理完成后再挂入场景：避免在「让出帧」期间 AMap 提前渲染、把全分辨率贴图先上传一遍 GPU
        // （那样低配机器仍会先承受一次 450MB 上传峰值）。挂入后 AMap 第一次渲染拿到的就是已降级的贴图。
        this.scene!.add(this.modelRoot);
        // 合并同材质重复网格（削减 draw call / 拖动卡顿）：在取景、楼栋 AABB、标签之前完成，
        // 使后续包围盒 / 拾取基于合并后的几何。
        this.simplifyDrawCalls();
        const caps = this.renderer?.capabilities;
        const shadowState = this.renderer?.shadowMap?.enabled ? '单次(静态缓存)' : '关(低配)';
        // eslint-disable-next-line no-console
        console.info(
          `[MapScene] GLB 加载完成：isWebGL2=${caps?.isWebGL2 ?? '?'}，MAX_TEXTURE_SIZE=${caps?.maxTextureSize ?? '?'}，` +
            `低配=${this.lowEnd}，画质增强=${this.qualityBoost ? '开' : '关/?q=low'}，均匀光照=${this.flatLight ? '开' : '关/?flatlight=0'}，低配像素比上限=${this.lowEndPrCap}${this.lowEnd ? '(生效)' : '(未生效)'}，设备DPR=${window.devicePixelRatio || 1}→渲染像素比=${this.renderer?.getPixelRatio() ?? '?'}，阴影=${shadowState}，`
            + `超限缩放=${clampedCount} 张，NPOT 材质降级=${npotFixed} 张，sRGB保mipmap=${mipKept} 张，黑图替换=${materialFixed} 张，低配贴图降级=${textureReduced} 张，`
            + `各向异性=${anisoLevel}x（${anisoCount} 张贴图），`
            + `mipBias=静止${this.mipBias.toFixed(2)}/拖拽+${this.dragMipBias.toFixed(2)}（${mipBiasCount} 个材质动态），`
            + `离屏超采样=${this.needsRtPath() ? this.supersampleFactor().toFixed(2) + 'x(相对屏幕)' : '关'}，`
            + `锐化=${this.qualityBoost ? this.effectiveSharp().toFixed(2) : '关'}` + (this.qualityBoost && this.supersampleFactor() <= 1 ? '(无downsample自动关)' : ''),
        );

        this.callbacks.onModelStage?.('准备渲染');
        // 加载阶段 GL 画布/底图刚就绪，需要一次完整的高德整帧
        this.markDirty(true);
        // 取景前先构建各建筑世界 AABB，供后续悬停拾取做粗筛（避免全模型 raycast）。
        this.refreshBuildingBoxes();
        // 构建常驻楼栋名称标签（钉在每栋楼顶端，无需悬停即显示）。
        this.buildBuildingLabels();
        // 取景：按当前屏幕把缩放精确推到「刚好能看到全部建筑」的最大级别。
        // 取景挂了迭代微调时，onFitComplete 由 endFitRefine() 在收敛后触发；
        // 未挂微调（fitToBuildings 内部提前返回）时在这里同步补一次，
        // 保证上层（加载遮罩）总能等到「取景完成」。
        this.fitToBuildings();
        // 阴影只算一次：模型已放置/取景完毕，唤醒一次阴影图渲染（shadowMap.autoUpdate=false 时
        // 需靠 needsUpdate 触发；渲染后 three 会自清零，后续帧复用缓存，不再每帧重绘）。
        if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
        if (!this.fitRefine) {
          if (this.loadStartTs && this.onLoadEntryTs) {
            const parseMs = Math.round(this.onLoadEntryTs - this.loadStartTs);
            const postMs = Math.round(performance.now() - this.onLoadEntryTs);
            // eslint-disable-next-line no-console
            console.info(
              `[MapScene] 取景完成：下载+解析=${parseMs}ms，后处理=${postMs}ms，` +
                `距页面加载合计=${Math.round(performance.now() - SCENE_T0)}ms，` +
                `距地图创建合计=${Math.round(performance.now() - this.mapCreateTs)}ms`,
            );
          }
          // 不直接揭遮罩：低配/固定朝向路径模型已可见，但仍需等 render() 画出首帧后再揭
          this.armFirstFrameGate();
        }
        this.modelReadyTs = performance.now();
        this.callbacks.onModelReady?.();
        // 首屏主动补帧：确保 GLCustomLayer 第一时间被绘制，不依赖高德按需渲染在「无视角变化」时
        // 主动重绘——否则首帧可能不绘制，表现为「遮罩揭开后模型仍不显示 / 需开控制台才出现」。
        this.requestRender();
        setTimeout(() => this.requestRender(), 250);
  }

  /**
   * 模型就绪后自动取景：以「建筑群实际中心」为可见区中心（模型居中），
   * 把缩放推到最大——建筑角点刚好触及可见区边缘，即「模型刚好填满整个屏幕」。
   * 可见区 = 屏幕 − 顶部/底部悬浮 UI（标题徽标/搜索框/工具栏、操作提示胶囊）
   * − 左右 8px 防裁边。
   *
   * 做法：
   * 1. 取全部「建筑节点」（buildingNodeNames）的逐楼栋角点（模型没有命名建筑节点时
   *    退化为整模型包围盒），并求建筑群中心 → 相机中心（而非配置的 center，
   *    因为道路/地形等非建筑网格会让模型整体中心偏离建筑群中心，导致「模型不在屏幕中间」）；
   * 2. 俯仰角自适应：单一俯仰角下投影高宽比 ≠ 屏幕高宽比时，最大放大只能贴满
   *    横或竖一边（另一边留白）。二分搜索使「投影高宽比 == 可见区高宽比」的俯仰角
   *    （保持正面斜视观感，夹在 [35°, 75°]），使最大放大同时贴满四边；
   * 3. 沿视线方向二分搜索「能让全部角点都落在可见区内」的最小相机距离（透视投影
   *    逐角点精确计算），再按实测屏幕偏移平移取景中心（双向居中）并重新收紧距离；
   * 4. 由「相机到视中心距离 ∝ 2^(-zoom)」关系（以当前实测 zoom/距离为基准）换算出
   *    目标缩放级别并立即应用，从而在任意分辨率屏幕上都刚好框住全部建筑；
   *    残余偏差由 refineFitStep 在 render() 里用真实相机逐帧收敛（居中 + 填满）。
   */
  private fitToBuildings(): void {
    if (!this.map || !this.customCoords || !this.modelRoot) return;
    const params = this.customCoords.getCameraParams?.();
    if (!params?.position || !params?.lookAt || !params?.up) return;
    if (!(params.fov > 0 && params.fov < 180)) return;

    // 1) 全部建筑的世界包围盒与角点。逐楼栋（逐 mesh）取角点而非只取整体包围盒的
    //    8 个角：校园呈 L 形 / 凹形 / 斜向布局时更贴身，能在「全部建筑都可见」的
    //    前提下放得更大（整体包围盒的空白角会把取景无谓地推远）。
    //    同时按「建筑节点」归并各自的包围盒，用于诊断最外侧节点（检查是否有远离
    //    主楼群的小构筑物把取景范围撑大）。
    const box = new THREE.Box3();
    const corners: THREE.Vector3[] = [];
    const nodeBoxes = new Map<string, THREE.Box3>();
    const pushCorners = (b: THREE.Box3): void => {
      for (const x of [b.min.x, b.max.x]) {
        for (const y of [b.min.y, b.max.y]) {
          for (const z of [b.min.z, b.max.z]) corners.push(new THREE.Vector3(x, y, z));
        }
      }
    };
    let hasBuilding = false;
    this.modelRoot.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.visible) return;
      const owner = this.owningBuildingOf(mesh);
      if (!owner) return;
      hasBuilding = true;
      const meshBox = new THREE.Box3().setFromObject(mesh);
      box.union(meshBox);
      pushCorners(meshBox);
      const known = nodeBoxes.get(owner.name);
      if (known) known.union(meshBox);
      else nodeBoxes.set(owner.name, meshBox.clone());
    });
    if (!hasBuilding) {
      box.setFromObject(this.modelRoot);
      pushCorners(box);
    }
    if (box.isEmpty()) return;

    // 诊断：水平/深度方向最外侧的建筑节点名（发现「远离主楼群的小构筑物撑大取景」时便于排查）
    const extremeNodes = (): string => {
      let minXn = '', maxXn = '', minYn = '', maxYn = '';
      nodeBoxes.forEach((b, n) => {
        if (!minXn || b.min.x < (nodeBoxes.get(minXn)?.min.x ?? Infinity)) minXn = n;
        if (!maxXn || b.max.x > (nodeBoxes.get(maxXn)?.max.x ?? -Infinity)) maxXn = n;
        if (!minYn || b.min.y < (nodeBoxes.get(minYn)?.min.y ?? Infinity)) minYn = n;
        if (!maxYn || b.max.y > (nodeBoxes.get(maxYn)?.max.y ?? -Infinity)) maxYn = n;
      });
      return `x[${minXn}~${maxXn}] y[${minYn}~${maxYn}]`;
    };

    // 2) 当前相机基准（customCoords 世界坐标，z 为高度）：
    //    - bearing：相机方位（视中心→相机的水平单位向量），取景全程保持当前朝向不变；
    //    - (zoom0, dist0)：实测「缩放级别 ↔ 相机到视中心距离」基准，用于距离→zoom 换算。
    //    视中心 look 取「建筑群中心在地面上的投影」（高德 lookAt 即地面中心点）。
    const centerWorld = box.getCenter(new THREE.Vector3());
    let look = new THREE.Vector3(centerWorld.x, centerWorld.y, 0);
    const camPos = new THREE.Vector3(params.position[0], params.position[1], params.position[2]);
    const oldLook = new THREE.Vector3(params.lookAt[0], params.lookAt[1], params.lookAt[2]);
    const dist0 = camPos.distanceTo(oldLook);
    const zoom0 = Number(this.map.getZoom?.());
    if (!(dist0 > 0) || !Number.isFinite(zoom0)) return;
    // FIXED_BEARING：地图初始方位已在 init 用 rotation 定死。取景解析一律使用
    // 「正北朝向」的等效相机方位（rotation=0 时相机在视中心正南、朝北看），
    // 使 zoom / center / pitch 与默认朝向时期完全一致——换朝向不改变模型大小、俯仰与居中。
    // dist0 / zoom0 取自真实相机，与方位无关，故距离→zoom 换算仍然成立。
    const bearing = new THREE.Vector3(0, -1, 0);
    const UP = new THREE.Vector3(0, 0, 1);

    // 屏幕边距（px → NDC）：目标是「模型刚好填满整个屏幕」，但顶 / 底要避开
    // SceneView 的悬浮 UI（顶部 16px 起有标题徽标 / 搜索框 / 工具栏一行，底部有
    // 操作提示胶囊），模型顶 / 底不能藏到这些浮层后面；左右无浮层仅留 8px 防裁边。
    // 注意 NDC y=+1 是屏幕顶部、-1 是底部。
    const padX = 8;
    const padTop = 58;
    const padBottom = 52;
    const W = this.container.clientWidth || 1;
    const H = this.container.clientHeight || 1;
    const minX = -1 + (padX / W) * 2;
    const maxX = 1 - (padX / W) * 2;
    const minY = -1 + (padBottom / H) * 2;
    const maxY = 1 - (padTop / H) * 2;
    /** 可见区（避开顶 / 底悬浮 UI）的屏幕中心（px）——「居中」以它为准 */
    const visCy = (padTop + (H - padBottom)) / 2;

    // 默认取景微调：把模型在屏幕上向左偏移（fr*W 像素），给右侧留出空间，
    // 避免模型永远死板地居中。正值 = 模型偏左。
    // 与 ZOOM_BONUS 的取舍：左移越大、放大越大，左侧越容易被画面边缘裁切；
    // 但用户明确表示「左侧看不见也没关系」，故大幅左移（0.12）：放平（pitch 大）后
    // 横向余量本就很小，左移会切到左侧建筑/树木属可接受范围。
    const MODEL_SHIFT_FRAC = 0.12;
    const shiftPx = MODEL_SHIFT_FRAC * W;
    // 默认取景：把模型在屏幕上向下（朝观察者 / 近处）偏移，让上方多留空间，
    // 视觉上模型「往面前拖」。正值 = 模型偏下（屏幕 y 更大）。
    // 取 0.11：参考图里模型重心约在画面 60% 高度处，且偏前（近处建筑贴近下缘），故较之前 0.08 加大。
    const MODEL_SHIFT_DOWN_FRAC = 0.11;
    const shiftDownPx = MODEL_SHIFT_DOWN_FRAC * H;
    // 默认取景在「刚好填满」基础上额外放大（zoom 等级），让模型显得更大、首屏贴图观感更清晰。
    // 本版 0.45（约在填满基础上再放大 37%）：用户反馈放大后不再糊，但过大又怕裁切，
    // 取中等值——比旧的 0.14 明显更大，仍留出余量。与 refineFitStep 的 done() 中的字面量保持一致。
    // 放大过多会与左移叠加导致左侧被画面边缘裁切，此处已与左移量(0.12)权衡过。
    const ZOOM_BONUS = 0.45;

    // 解析试验相机：在指定俯仰角 pitchDeg（高德约定 0=正上方俯视，越大越平视）、
    // 视中心与距离下透视投影全部角点，检查是否都落在屏幕边距内。
    const testCam = new THREE.PerspectiveCamera(params.fov, W / H, 1, 1e7);
    const tmp = new THREE.Vector3();
    const dirAt = (pitchDeg: number): THREE.Vector3 => {
      const elev = THREE.MathUtils.degToRad(90 - pitchDeg); // 相机仰角（高于地平线）
      const c = Math.cos(elev);
      return new THREE.Vector3(bearing.x * c, bearing.y * c, Math.sin(elev));
    };
    const placeTestCam = (lk: THREE.Vector3, dir: THREE.Vector3, d: number): void => {
      testCam.up.copy(UP);
      testCam.position.copy(lk).addScaledVector(dir, d);
      testCam.lookAt(lk);
      testCam.updateMatrixWorld(true);
    };
    const inMargins = (): boolean =>
      corners.every((c) => {
        const p = tmp.copy(c).project(testCam);
        return p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
      });

    /** 在俯仰角 pitchDeg 下二分搜索「全部角点都在屏幕内」的最小相机距离，并量测此时的角点包围盒 */
    const searchAt = (pitchDeg: number): { d: number; w: number; h: number } => {
      const dir = dirAt(pitchDeg);
      const fitsAt = (d: number): boolean => {
        placeTestCam(look, dir, d);
        return inMargins();
      };
      const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
      let lo = Math.max(radius, 1);
      let hi = dist0 * 4;
      let guard = 0;
      while (!fitsAt(hi) && guard++ < 8) hi *= 2;
      if (!fitsAt(hi)) return { d: Infinity, w: 0, h: 0 };
      for (let i = 0; i < 36 && hi - lo > 1; i++) {
        const mid = (lo + hi) / 2;
        if (fitsAt(mid)) hi = mid;
        else lo = mid;
      }
      placeTestCam(look, dir, hi);
      let bxMin = Infinity, bxMax = -Infinity, byMin = Infinity, byMax = -Infinity;
      for (const c of corners) {
        const p = tmp.copy(c).project(testCam);
        bxMin = Math.min(bxMin, (p.x * 0.5 + 0.5) * W);
        bxMax = Math.max(bxMax, (p.x * 0.5 + 0.5) * W);
        byMin = Math.min(byMin, (-p.y * 0.5 + 0.5) * H);
        byMax = Math.max(byMax, (-p.y * 0.5 + 0.5) * H);
      }
      return { d: hi, w: bxMax - bxMin, h: byMax - byMin };
    };

    // 3) 俯仰角自适应：找一个俯仰角使「最大放大时建筑群投影的高宽比 == 屏幕高宽比」。
    //    PITCH_MIN=PITCH_MAX=config.pitch：把加载视角钉在配置值，fit 不再为"填满屏幕"改俯仰。
    //    默认 pitch 由 config.pitch 提供（见 mapConfig.ts）；调小可减少上方天空留白、让模型更饱满。
    //    手动拖动上限仍由 config.maxPitch=75 控制（可拖到更平/更斜），不影响加载默认值。
    // URL ?pitch=<0~85> 可覆盖加载俯仰角：值越大越接近平视(地皮拉成梯形越明显)，
    // 越小越俯视(更接近效果图那种俯瞰、天空更少)。默认取 config.pitch。
    const pitchOverrideRaw = new URLSearchParams(location.search).get('pitch');
    const pitchOverride = pitchOverrideRaw !== null && Number.isFinite(Number(pitchOverrideRaw))
      ? THREE.MathUtils.clamp(Number(pitchOverrideRaw), 0, 85)
      : this.config.pitch;
    const PITCH_MIN = pitchOverride;
    const PITCH_MAX = pitchOverride;
    // 俯仰角匹配目标：可见区（避开顶 / 底悬浮 UI）的高宽比，而非整屏
    const screenRatio = (H - padTop - padBottom) / Math.max(W - 2 * padX, 1);
    let pitch = THREE.MathUtils.clamp(this.config.pitch, PITCH_MIN, PITCH_MAX);
    let fit = searchAt(pitch);
    if (fit.d === Infinity) return;
    if (Math.abs(fit.h / fit.w - screenRatio) > 0.01) {
      const fa = searchAt(PITCH_MIN);
      const fb = searchAt(PITCH_MAX);
      if (fa.d !== Infinity && fa.h / fa.w <= screenRatio) {
        pitch = PITCH_MIN; // 最俯视一端投影仍偏「扁」：宽度贴满、垂直留白
        fit = fa;
      } else if (fb.d !== Infinity && fb.h / fb.w >= screenRatio) {
        pitch = PITCH_MAX; // 最平视一端投影仍偏「高」：高度贴满、水平留白
        fit = fb;
      } else {
        // 二分逼近「投影高宽比 == 屏幕高宽比」
        let a = PITCH_MIN;
        let b = PITCH_MAX;
        for (let i = 0; i < 14; i++) {
          const mid = (a + b) / 2;
          const fm = searchAt(mid);
          if (fm.d === Infinity) { a = mid; continue; }
          pitch = mid;
          fit = fm;
          if (Math.abs(fm.h / fm.w - screenRatio) < 0.004) break;
          if (fm.h / fm.w > screenRatio) a = mid;
          else b = mid;
        }
      }
    }

    // —— 屏幕双向居中 + 距离收紧 ——
    // 距离二分只保证「全部角点都在屏幕内」，但视中心取包围盒几何中心时，
    // 透视近大远小会让包围盒在屏幕上整体偏侧 / 偏低（模型不在屏幕中间）。
    // 用同一解析相机实测包围盒中心的屏幕偏移，沿「相机右方向 / 前方向」的
    // 地面投影按实测灵敏度（px/米）平移取景中心；平移后再重新二分收紧距离
    // （居中后往往还能放得更大）。「全部建筑可见」优先：收紧失败即回退平移。
    const pxOf = (pt: THREE.Vector3): { x: number; y: number } => {
      const p = pt.clone().project(testCam);
      return { x: (p.x * 0.5 + 0.5) * W, y: (-p.y * 0.5 + 0.5) * H };
    };
    const bboxOffset = (): { offX: number; offY: number } => {
      let bxMin = Infinity, bxMax = -Infinity, byMin = Infinity, byMax = -Infinity;
      for (const c of corners) {
        const s = pxOf(c);
        bxMin = Math.min(bxMin, s.x); bxMax = Math.max(bxMax, s.x);
        byMin = Math.min(byMin, s.y); byMax = Math.max(byMax, s.y);
      }
      // 「居中」目标 = 可见区中心（水平仍取屏幕中心，垂直避开顶 / 底悬浮 UI）。
      // 叠加 shiftDownPx：让模型整体向下（朝观察者）偏移一点点。
      return { offX: (bxMin + bxMax) / 2 - W / 2, offY: (byMin + byMax) / 2 - (visCy + shiftDownPx) };
    };
    for (let iter = 0; iter < 3; iter++) {
      placeTestCam(look, dirAt(pitch), fit.d);
      const { offX, offY } = bboxOffset();
      if (Math.abs(offX) < 1 && Math.abs(offY) < 1) break;
      // 相机右方向 / 前方向在地面（xoy 平面，z 为高度）上的投影，作为平移基向量
      const right = new THREE.Vector3().setFromMatrixColumn(testCam.matrixWorld, 0);
      const fwd = look.clone().sub(testCam.position);
      const rightG = new THREE.Vector3(right.x, right.y, 0);
      const fwdG = new THREE.Vector3(fwd.x, fwd.y, 0);
      if (rightG.lengthSq() < 1e-6 || fwdG.lengthSq() < 1e-6) break;
      rightG.normalize();
      fwdG.normalize();
      // 灵敏度探测：视中心沿基向量走 1 米对应的屏幕位移（px/米）。
      // 方向推导：视中心右移 Δ → 画面内容整体左移 Δ·dx px（内容与相机反向移动），
      // 故居中修正取 +off/d（旧实现取负号，方向反了导致越修越偏、被复核回退）。
      const p0 = pxOf(look);
      const dx = pxOf(look.clone().addScaledVector(rightG, 1)).x - p0.x;
      const dy = pxOf(look.clone().addScaledVector(fwdG, 1)).y - p0.y;
      const look2 = look.clone();
      // 居中目标偏移 shiftPx：让模型在屏幕上偏左一点点（offX 最终收敛到 -shiftPx）
      if (Math.abs(dx) > 1e-6) look2.addScaledVector(rightG, (offX + shiftPx) / dx);
      if (Math.abs(dy) > 1e-6) look2.addScaledVector(fwdG, offY / dy);
      // 平移后重新收紧距离（居中后常可再放大）；放不下 / 距离异常暴涨则回退平移
      const prevLook = look.clone();
      look.copy(look2);
      const fit2 = searchAt(pitch);
      if (fit2.d === Infinity || fit2.d > fit.d * 1.3) {
        look.copy(prevLook); // fit 仍对应 prevLook，无需重算
      } else {
        fit = fit2;
      }
    }

    // 取景中心（建筑群屏幕居中后的地面点）→ GCJ-02 经纬度
    const [wlng, wlat] = this.worldToWgs84(look);
    let fitCenter: [number, number] = wgs84ToGcj02(wlng, wlat);

    // 距离 → 缩放级别：d ∝ 2^(-zoom)，以实测 (zoom0, dist0) 为基准换算；夹在地图缩放范围 [minZoom, MAX_ZOOM] 内
    const zoomFit = Math.min(Math.max(zoom0 + Math.log2(dist0 / fit.d), this.minZoom), MAX_ZOOM);
    // 先应用自适应俯仰角（config.maxPitch 已放宽到与 PITCH_MAX 一致，不会被俯仰钳制拉回）
    this.setPitchSafe(pitch);
    // URL ?zoomout=<级别数>：在自适应取景基础上拉远，让周边地图露出，验证"模型与地图融合"效果。
    // 例 ?zoomout=1.2 约把可视范围放大 2.3 倍。默认 0（保持原有铺满取景）。
    const zuRaw = new URLSearchParams(location.search).get('zoomout');
    const zoomOut = zuRaw !== null && Number.isFinite(Number(zuRaw)) ? Number(zuRaw) : 0;
    // 注意：mapZoomOut 不在这里手动减。模型 scale 已乘 2^mapZoomOut 放大，自适应取景会
    // 自动把 zoom 拉远相应级数（实测放大 1.414× → 取景距离 686→954m → zoom 自动 -0.5），
    // 于是"地图视野变大 + 模型屏幕大小不变"自动成立；这里再减会双重拉远导致模型变小。
    const finalZoom = +Math.min(Math.max(zoomFit + ZOOM_BONUS - zoomOut, this.minZoom), MAX_ZOOM).toFixed(3);
    // 在「刚好填满」基础上额外放大一点点（ZOOM_BONUS），让模型显得更大些
    this.map.setZoomAndCenter(finalZoom, fitCenter, true);

    // —— 额外屏幕平移：模型在画面里再往左 / 往远处（屏幕上）各挪一点 ——
    // 用高德自己的「容器像素 ↔ 经纬度」换算做精确平移。不能用上面解析相机的 px/米
    // 灵敏度：那是「世界点相对固定斜视相机」的投影灵敏度，而平移地图 center 的屏幕
    // 灵敏度由 zoom 决定；斜视下两者差好几倍，直接套用会把几十像素放大成几百像素。
    // 只改取景中心：zoom / pitch / rotation 一律不变，模型世界坐标也不动。
    const [nudgeL, nudgeF] = this.viewNudge;
    if (Math.abs(nudgeL) > 1e-6 || Math.abs(nudgeF) > 1e-6) {
      try {
        // 内容左移 nudgeL*W、上移 nudgeF*H ⟺ 新取景中心 = 当前视图里容器坐标
        // (W/2 + nudgeL*W, H/2 + nudgeF*H) 对应的地面点；设为中心后原中心会显示在
        // (W/2 - nudgeL*W, H/2 - nudgeF*H)，即整体往左、往上（远处）挪。
        const converter = this.map.containerToLngLat || this.map.pixelToLngLat;
        const ll = converter.call(this.map, new this.AMap.Pixel(W / 2 + nudgeL * W, H / 2 + nudgeF * H));
        const nudgedCenter: [number, number] = [ll.getLng(), ll.getLat()];
        this.map.setZoomAndCenter(finalZoom, nudgedCenter, true);
        fitCenter = nudgedCenter; // 低配 / 微调路径也以平移后的中心为准
        // eslint-disable-next-line no-console
        console.info(`[MapScene] 取景平移：左 ${(nudgeL * W).toFixed(0)}px / 远处 ${(nudgeF * H).toFixed(0)}px（zoom/pitch/rotation 不变）`);
      } catch {
        // 个别高德版本没有容器↔经纬度换算：保持原取景，不影响加载
        // eslint-disable-next-line no-console
        console.warn('[MapScene] 取景平移不可用（containerToLngLat 缺失），已跳过');
      }
    }
    // eslint-disable-next-line no-console
    console.info(
      `[MapScene] 自动取景：估算 zoom=${zoomFit.toFixed(2)}、pitch=${pitch.toFixed(1)}（建筑角点 ${corners.length} 个，` +
        `最近取景距离 ${fit.d.toFixed(0)}m / 当前 ${dist0.toFixed(0)}m，投影宽高 ${fit.w.toFixed(0)}×${fit.h.toFixed(0)}px ` +
        `vs 屏幕 ${W}×${H}px，最外侧节点 ${extremeNodes()}）` +
        `，应用 zoom=${(zoomFit + ZOOM_BONUS).toFixed(3)} / rotation=${Number(this.map.getRotation?.()).toFixed(1)}°`,
    );

    // 低配设备：跳过逐帧迭代微调。微调每帧调用 setZoomAndCenter 会反复触发高德底图瓦片重载，
    // 是加载期 CPU 瞬间 100% 且 loading 拖到 5~10s 的主要来源；直接以估算 zoom 取景并立即显示模型，
    // 换取更快的首次加载。取景精度略有下降，但对低配机器利大于弊。
    // 初始方位已定死时也跳过逐帧微调：refineFitStep 用的是「真实相机」（该方位），
    // 会按新方位重新居中 / 收紧缩放，改变上面按正北基准算好的 zoom / center，
    // 破坏「只换朝向、取景不变」。解析取景实测已足够准（不微调时最终 zoom 与收敛值一致）。
    if (this.lowEnd || this.initialRotation !== 0) {
      if (this.modelRoot) this.modelRoot.visible = true;
      // 取景已定型（含 viewNudge 平移）：以模型 bbox 建边界，并记取景 zoom 作放大内缩基准。
      let fitZ = Number.NaN;
      try { fitZ = Number(this.map.getZoom?.()); } catch { /* ignore */ }
      this.applyOverviewZoomCap(fitZ);
      this.applySkyClip();
      this.applyPanLimit(undefined, fitZ);
      return; // 不挂 fitRefine → loadModel 中 `if (!this.fitRefine)` 会 arm 首帧门控揭开遮罩
    }

    // 挂迭代微调：上面的换算若与高德实际相机模型有偏差，会在 render() 里用真实相机
    // 逐帧修正（先居中、再俯仰均衡、最后按「填满倍率」收紧缩放），见 refineFitStep。
    // 微调期间隐藏模型：各步修正都是立即生效的跳变，若模型可见，逐帧摆动会被
    // 看成「加载时模型抖动两下」；底图自身调整无参照物、肉眼几乎无感。
    // 收敛 / 超时 / 异常时由 endFitRefine() 恢复显示（模型出现即在最终稳定位置）。
    this.modelRoot.visible = false;
    this.fitRefine = {
      corners,
      minX,
      maxX,
      minY,
      maxY,
      center: fitCenter,
      pitch,
      lastZoom: +zoomFit.toFixed(3),
      lastCenter: fitCenter,
      tries: 20,
      startedAt: performance.now(),
    };
  }

  /** 结束取景微调：恢复模型显示（微调期间隐藏以避免逐帧修正被看成「加载时抖动」），
   *  并通知上层取景已完成（加载遮罩可以揭开了） */
  private endFitRefine(): void {
    if (!this.fitRefine) return; // 幂等：重复调用不重复回调
    this.fitRefine = null;
    // 逐帧微调结束，中心已收敛到最终值：建立边界并记录收敛 zoom 作为放大内缩基准。
    let fitZ = Number.NaN;
    try { fitZ = Number(this.map.getZoom?.()); } catch { /* ignore */ }
    this.applyOverviewZoomCap(fitZ);
    this.applySkyClip();
    this.applyPanLimit(undefined, fitZ);
    if (this.loadStartTs && this.onLoadEntryTs) {
      const parseMs = Math.round(this.onLoadEntryTs - this.loadStartTs);
      const postMs = Math.round(performance.now() - this.onLoadEntryTs);
      // eslint-disable-next-line no-console
      console.info(`[MapScene] 取景完成：下载+解析=${parseMs}ms，后处理=${postMs}ms，合计=${parseMs + postMs}ms`);
    }
    if (this.modelRoot && !this.modelRoot.visible) {
      this.modelRoot.visible = true;
      // 揭开加载遮罩前补一帧完整底图，避免首帧只有模型没有底图
      this.markDirty(true);
    }
    // 不在这里直接揭遮罩：arm 首帧门控，等 render() 真正画出模型后再通知（见 tryNotifyFirstFrame）
    this.armFirstFrameGate();
  }

  /**
   * 取景完成后的统一出口：不立即揭遮罩，而是等模型首帧真正渲染上屏。
   * 首帧要现编译所有材质 shader + 把贴图上传 GPU（几百 ms 级，高端机离屏超采样路径更重），
   * 若此刻就揭遮罩，用户会先看到 DOM 楼栋标注、停顿一下才看到模型。把揭罩后移到首帧完成后，
   * 这段耗时就留在遮罩后面，用户第一眼即是「模型 + 标注」同帧出现的稳定画面。
   */
  private armFirstFrameGate(): void {
    this.fitReadyPending = true;
    // 模型可能已可见但尚无渲染帧（低配/固定朝向路径），主动唤醒一次确保门控能被 render() 消费
    this.scheduleRender();
  }

  /** 在 render() 画出模型后调用：首帧落地才显示楼栋标签并通知上层揭开遮罩 */
  private tryNotifyFirstFrame(): void {
    if (!this.fitReadyPending || this.firstFrameNotified) return;
    if (!this.modelRoot || !this.modelRoot.visible) return; // 仍在取景微调、模型隐藏中
    this.fitReadyPending = false;
    this.firstFrameNotified = true;
    // 标签与模型同帧出现：此刻模型刚画完，再让隐藏的标签层显示
    if (this.labelsPendingFirstFrame) {
      this.labelsPendingFirstFrame = false;
      if (this.labelLayer) {
        this.labelLayer.style.visibility = 'visible';
        this.labelsDirty = true; // 强制重排一次，确保定位是最终相机的结果
        this.updateBuildingLabels();
      }
    }
    this.callbacks.onFitComplete?.();
  }

  /**
   * 取景迭代微调（在 render() 中相机已与地图同步后调用，每帧最多一步）。
   * 用真实相机投影全部建筑角点得到屏幕包围盒，按优先级逐步收敛到「居中 + 填满」：
   *  1) 包围盒中心偏离可见区中心 → 按实测灵敏度（px/米）平移取景中心（居中优先：
   *     已在屏幕内的包围盒居中后必然仍在屏幕内，收紧缩放不会把它推出屏幕）；
   *  2) 两方向填满率失衡（fX≠fY，解析俯仰角估计与真实相机有系统偏差）→ 微调
   *     俯仰角使投影高宽比贴合可见区高宽比（俯仰角越大越平视、投影越扁）；
   *  3) 填满倍率 f = min(fX, fY) 偏离 1 → 按 log2(f) 修正 zoom（f>1 还能放大、
   *     f<1 出画需拉远；f<1 与居中状态无关，必定成立）。
   * 包围盒居中（±3px）且两方向 |log2(f)| < 0.01、或迭代用尽 / 超时即结束。
   */
  private refineFitStep(): void {
    const v = this.fitRefine;
    if (!v) return;
    if (performance.now() - v.startedAt > 600) {
      this.endFitRefine(); // 超时放弃（如用户已开始操作地图），恢复模型显示；放宽收敛容差后正常几帧即收敛，此处仅为兜底。
      // 微调每帧 setZoomAndCenter 会触发高德底图瓦片重载（见 fitToBuildings 注释），是加载期 CPU 尖峰的主源，
      // 故把上限压到 600ms：解析取景（fitToBuildings）已给出接近满屏的估算，600ms 微调足够收敛到肉眼无感，
      // 既保帧又控加载时长；低配设备本就跳过微调（同注释）。
      return;
    }
    if (!this.map || !this.camera || !this.customCoords) return;
    const zoomNow = Number(this.map.getZoom?.());
    if (!Number.isFinite(zoomNow)) return;
    // 相机还停在旧状态（本次设置的 zoom / center / pitch 尚未生效）或已被外部
    // 改动 → 本帧跳过，等待设置的视角真正落地后再测量
    if (Math.abs(zoomNow - v.lastZoom) > 0.01) return;
    const cNow = this.map.getCenter?.();
    if (cNow) {
      if (Math.abs(Number(cNow.lng) - v.lastCenter[0]) > 1e-6) return;
      if (Math.abs(Number(cNow.lat) - v.lastCenter[1]) > 1e-6) return;
    }
    if (Math.abs(Number(this.map.getPitch?.()) - v.pitch) > 0.2) return;

    // 真实相机投影全部角点 → 屏幕包围盒
    this.camera.updateMatrixWorld(true);
    const W = this.container.clientWidth || 1;
    const H = this.container.clientHeight || 1;
    let lx = Infinity, hx = -Infinity, ly = Infinity, hy = -Infinity;
    for (const c of v.corners) {
      const p = c.clone().project(this.camera);
      lx = Math.min(lx, (p.x * 0.5 + 0.5) * W);
      hx = Math.max(hx, (p.x * 0.5 + 0.5) * W);
      ly = Math.min(ly, (-p.y * 0.5 + 0.5) * H);
      hy = Math.max(hy, (-p.y * 0.5 + 0.5) * H);
    }
    // 可见区（NDC 边距 → px）：左右对称；顶 / 底边距不同（避开悬浮 UI）
    const leftPx = ((1 + v.minX) / 2) * W;
    const rightPx = ((1 + v.maxX) / 2) * W;
    const topPx = ((1 - v.maxY) / 2) * H;
    const bottomPx = ((1 - v.minY) / 2) * H;
    const visCy = (topPx + bottomPx) / 2;
    // 默认取景：让模型在屏幕上向左偏移（与 fitToBuildings 的 shiftPx 一致，用户接受左侧裁切）；
    // 同时向下（朝观察者）偏移 shiftDownPx（与 fitToBuildings 的 shiftDownPx 一致，0.11）
    // 与 fitToBuildings 的默认平移保持一致，再叠加 config.viewNudge 的额外量，
    // 避免低配 / 微调路径与解析取景落在不同位置。
    const shiftPx = (0.12 + this.viewNudge[0]) * W;
    const shiftDownPx = (0.11 - this.viewNudge[1]) * H;
    const offX = (lx + hx) / 2 - (leftPx + rightPx) / 2;
    const offY = (ly + hy) / 2 - (visCy + shiftDownPx);
    // 两方向填满率：包围盒宽 / 高分别占可见区宽 / 高的比例（>1 有富余、<1 出画）
    const availW = Math.max(rightPx - leftPx, 1);
    const availH = Math.max(bottomPx - topPx, 1);
    const fX = availW / Math.max(hx - lx, 1e-6);
    const fY = availH / Math.max(hy - ly, 1e-6);
    const err = Math.log2(Math.min(fX, fY));
    const done = (reason: string): void => {
      // 在「刚好填满」基础上额外放大（与 fitToBuildings 的 ZOOM_BONUS=0.45 保持一致）
      const zEnd = Number(this.map.getZoom?.() ?? zoomNow) + 0.45;
      this.map.setZoomAndCenter(+zEnd.toFixed(3), v.center, true);
      this.endFitRefine(); // 结束微调并恢复模型显示
      // eslint-disable-next-line no-console
      console.info(
        `[MapScene] 取景收敛（${reason}）：zoom=${zEnd.toFixed(2)}、pitch=${v.pitch.toFixed(1)}，` +
          `角点屏幕范围 x[${lx.toFixed(0)}~${hx.toFixed(0)}]/${W}，y[${ly.toFixed(0)}~${hy.toFixed(0)}]/${H}`,
      );
    };
    if (
      Math.abs(offX + shiftPx) <= 6 && Math.abs(offY) <= 6 &&
      Math.abs(Math.log2(fX)) < 0.02 && Math.abs(Math.log2(fY)) < 0.02
    ) {
      done('居中且填满'); // 已收敛：两方向都贴满可见区（容差放宽为 6px / 2%，肉眼无感，避免死循环跑到超时）
      return;
    }
    if (v.tries <= 0) {
      done('迭代用尽'); // 兜底结束并输出诊断
      return;
    }
    v.tries -= 1;

    // 1) 居中优先：平移取景中心（保持 zoom 不变），下一帧再复核 / 收紧缩放
    if (Math.abs(offX) > 3 || Math.abs(offY) > 3) {
      const params = this.customCoords.getCameraParams?.();
      if (!params?.lookAt) return;
      const lookW = new THREE.Vector3(params.lookAt[0], params.lookAt[1], params.lookAt[2]);
      const rightW = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
      const rightG = new THREE.Vector3(rightW.x, rightW.y, 0);
      const fwdG = new THREE.Vector3(
        lookW.x - this.camera.position.x,
        lookW.y - this.camera.position.y,
        0,
      );
      if (rightG.lengthSq() < 1e-6 || fwdG.lengthSq() < 1e-6) {
        done('无法居中'); // 纯俯视等极端情况，放弃居中
        return;
      }
      rightG.normalize();
      fwdG.normalize();
      // 灵敏度探测（真实相机）：视中心沿基向量走 1 米对应的屏幕位移（px/米）
      const cam = this.camera; // 闭包内 TS 不保留 this.camera 的非空收窄，取局部引用
      const prj = (pt: THREE.Vector3): { x: number; y: number } => {
        const q = pt.clone().project(cam);
        return { x: (q.x * 0.5 + 0.5) * W, y: (-q.y * 0.5 + 0.5) * H };
      };
      const p0 = prj(lookW);
      const dx = prj(lookW.clone().addScaledVector(rightG, 1)).x - p0.x;
      const dy = prj(lookW.clone().addScaledVector(fwdG, 1)).y - p0.y;
      // 修正方向：视中心右移 → 内容左移，故取 +off/d；0.9 阻尼防过冲。
      // 叠加 shiftPx：让模型最终在屏幕上偏左一点点（offX 收敛到 -shiftPx）。
      const look2 = lookW.clone();
      if (Math.abs(dx) > 1e-6) look2.addScaledVector(rightG, (0.9 * (offX + shiftPx)) / dx);
      if (Math.abs(dy) > 1e-6) look2.addScaledVector(fwdG, (0.9 * offY) / dy);
      const [wl, wt] = this.worldToWgs84(look2);
      v.center = wgs84ToGcj02(wl, wt);
      v.lastCenter = v.center;
      this.map.setZoomAndCenter(zoomNow, v.center, true);
      return;
    }

    // 2) 俯仰角均衡：两方向填满率失衡（解析估计与真实相机有系统偏差）时，
    //    微调俯仰角把投影高宽比拉到与可见区一致——fY 富余（偏扁）→ 俯仰角调小
    //    （更俯视、投影变高），fX 富余（偏高）→ 俯仰角调大。
    //    高度投影 ln(h) 对俯仰角的灵敏度 ≈ -cot(仰角)（弧度→度换算后每度），
    //    需要的相对高度变化 = fY/fX - 1，据此估算步长；0.8 阻尼防过冲。
    if (Math.abs(Math.log2(fY / fX)) > 0.02) {
      const theta = THREE.MathUtils.degToRad(90 - v.pitch); // 相机仰角
      // |d ln h / d pitch| = cot(仰角)（每弧度）→ 每度；俯视极限下灵敏度趋 0，兜底 0.05
      const sens = Math.max(1 / Math.max(Math.tan(theta), 1e-3), 0.05) * (Math.PI / 180);
      const dp = THREE.MathUtils.clamp(-(Math.log(fY / fX) / sens) * 0.8, -3, 3);
      const pMin = Math.max(this.config.minPitch ?? 0, 5);
      const pMax = Math.min(this.config.maxPitch ?? 75, 80);
      const pNew = THREE.MathUtils.clamp(v.pitch + dp, pMin, pMax);
      if (Math.abs(pNew - v.pitch) >= 0.05) {
        v.pitch = +pNew.toFixed(2);
        this.setPitchSafe(v.pitch);
        return; // 等俯仰角生效后下一帧复测（zoom / center 不动）
      }
      // 已抵俯仰角上下限：不再均衡，退化为只按短板收紧缩放（另一方向留白）
    }

    // 3) 收紧扣缩放：f>1 拉近放大、f<1 拉远保证全部建筑可见；0.9 阻尼防过冲
    const z = Math.min(Math.max(zoomNow + 0.9 * err, 3), 20);
    if (Math.abs(z - zoomNow) < 0.001) {
      done('已抵 zoom 上下限');
      return;
    }
    v.lastZoom = +z.toFixed(3);
    this.map.setZoomAndCenter(v.lastZoom, v.center, true);
  }

  /** 收集模型中所有去重后的贴图（7 个常用贴图槽位），供后处理各段分片执行 */
  private collectTextures(root: THREE.Object3D): THREE.Texture[] {
    const seen = new Set<THREE.Texture>();
    const out: THREE.Texture[] = [];
    root.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const mat = m as THREE.MeshStandardMaterial;
        if (!mat) continue;
        const maps: Array<THREE.Texture | null | undefined> = [
          mat.map,
          mat.roughnessMap,
          mat.metalnessMap,
          mat.normalMap,
          mat.emissiveMap,
          mat.aoMap,
          mat.alphaMap,
        ];
        for (const tex of maps) {
          if (tex && !seen.has(tex)) {
            seen.add(tex);
            out.push(tex);
          }
        }
      }
    });
    return out;
  }

  /** 收集（材质, baseColor 贴图）去重对：黑图检测按纹理去重（同一纹理在楼栋间共享材质时只处理一次） */
  /**
   * 给建筑外墙 / 窗格材质的 map 采样注入 mipmap LOD bias，治「拉远后墙面/窗格糊」。
   *
   * 为什么改 shader 而不是设 texture.bias：three r162 的 Texture 没有 bias 属性（设了被忽略）。
   * 唯一可靠的方式是在 onBeforeCompile 里把 map_fragment 的 texture2D(map,vMapUv)
   * 换成带第三参数 bias 的 texture2D(map,vMapUv,uMipBias)：
   *  - WebGL1：GLSL ES 1.00 的 texture2D(sampler,uv,bias) 是标准写法；
   *  - WebGL2：three 会把 texture2D 宏替换成 texture，texture(sampler,uv,bias) 同样合法。
   * 两端通用。bias 是「采样时额外加到 LOD 上的偏移」，负值→选更高清的 mip 层。
   *
   * 筛选：只对建筑外墙 / 窗格材质生效（BK_Facade_* / M_GymWall / M_TeachBase / 食堂 / *Porch*），
   * 且贴图必须启用了 mipmap（NPOT 降级为 LinearFilter 的贴图没有 mip 层，bias 无意义）。
   * 地面 / 道路 / 树木 / 水面 / 天空 / 家具不动——这些锐化会放大噪点或摩尔纹。
   *
   * @returns 实际注入的材质数量（用于日志确认生效）
   */
  private applyMipBiasToBuildings(
    pairs: Array<{ mat: THREE.MeshStandardMaterial; tex: THREE.Texture }>,
  ): number {
    const facadeBias = Number.isFinite(this.mipBias) ? this.mipBias : 0;
    const dragBias = this.dragMipBias;
    // s649：静止 bias<0 只izu对建筑外墙生效（治远糊）；交互期 dragBias>0 则对**所有**有 mipmap 的
    // 材质生效（墙面线/女儿墙/水面/树冠一起低通消闪）。两者都关闭时完全不注入 shader。
    if (facadeBias >= 0 && dragBias <= 0) return 0;
    // 只命中建筑外墙 / 窗格（立面砖墙、格栅、窗带、门廊墙、体育馆/教学楼墙、中文楼名材质）
    const isFacade = (name: string): boolean =>
      /facade|gymwall|teachbase|食堂|porch/i.test(name);
    // s707-ground：白板砖纹不参与「交互期正向 dragBias」。
    // 原因：白板静止 bias=0，但交互期被 setInteractionMipBias 统一推到 +1.5，
    //   松手又切回 0 → 砖缝在清晰/模糊两级 mip 间反复跳变，正是「纯黑道路外围砖块若隐若现、
    //   拖动忽明忽暗」的动态成因。白板是静态底纹，静止态本就不闪，无需交互期降质消闪。
    // 这里只排除「非 facade 材质的交互期 bias」；白板静止 bias 仍为 0，其他材质行为不变。
    // A/B：?groundmip=1 恢复旧行为（白板也跟随 dragBias）做对比。
    let groundDragExempt = true;
    try {
      groundDragExempt = new URLSearchParams(location.search).get('groundmip') !== '1';
    } catch { /* ignore */ }
    const isGroundBaseMat = (name: string): boolean => /GroundBase|Ground_Base/i.test(name);
    // 贴图是否启用了 mipmap（只有这几种 minFilter 有 mip 层；LinearFilter 是 NPOT 降级后的无 mip）
    const hasMipmap = (tex: THREE.Texture): boolean => {
      const mf = tex.minFilter;
      return mf === THREE.LinearMipmapLinearFilter || mf === THREE.LinearMipmapNearestFilter
        || mf === THREE.NearestMipmapLinearFilter || mf === THREE.NearestMipmapNearestFilter;
    };

    const patched = new Set<THREE.MeshStandardMaterial>();
    for (const { mat, tex } of pairs) {
      if (patched.has(mat) || !hasMipmap(tex)) continue;
      const facade = isFacade(mat.name || '');
      // 静止态：仅建筑外墙用 facadeBias（负值拉高清），其它材质 bias=0（不改默认采样）
      const restBias = facade ? facadeBias : 0;
      if (restBias === 0 && dragBias <= 0) continue;
      patched.add(mat);

      // 白板豁免交互期动态 bias（见上方 s707-ground 注释）：静止值保持不变，
      // 仅把 uniform 标记为「不跟随 drag」，使拖动时砖缝不会在两级 mip 间跳闪。
      const noDrag = groundDragExempt && isGroundBaseMat(mat.name || '');

      // 动态 uniform：初值=静止态；交互期由 setInteractionMipBias() 统一改成 dragBias。
      // 改 uniform.value 不触发 shader 重编译，切换零成本。
      const uMipBias = { value: restBias };
      this.mipBiasUniforms.push(uMipBias);
      this.restBiasList.push(restBias);
      this.noDragList.push(noDrag);
      const prev = mat.onBeforeCompile;
      mat.onBeforeCompile = (shader, renderer) => {
        // 先链式执行已有的 onBeforeCompile（如地面遮罩等），避免覆盖其它注入
        if (prev) prev.call(mat, shader, renderer);
        (shader.uniforms as Record<string, { value: number }>).uMipBias = uMipBias;
        if (!shader.fragmentShader.includes('uniform float uMipBias;')) {
          shader.fragmentShader = 'uniform float uMipBias;\n' + shader.fragmentShader;
        }
        // ⚠️ onBeforeCompile 阶段 #include 尚未展开（three 在之后才 resolveIncludes），
        // 所以必须替换 include 指令本身，而不是展开后的 `vec4 sampledDiffuseColor = ...` 文本。
        // 下面是 three r162 map_fragment.glsl.js 的等价展开（去掉仅 video texture 才用的 DECODE_VIDEO_TEXTURE 分支），
        // 唯一改动是给 texture2D 加第三参数 uMipBias。
        const mapInclude = '#include <map_fragment>';
        if (shader.fragmentShader.includes(mapInclude)) {
          shader.fragmentShader = shader.fragmentShader.replace(
            mapInclude,
            `#ifdef USE_MAP
               vec4 sampledDiffuseColor = texture2D( map, vMapUv, uMipBias );
               diffuseColor *= sampledDiffuseColor;
             #endif`,
          );
        }
      };
      // program 只按「静止态是否外墙」区分两类（uniform 值变化不重编译）；避免与其它注入串台
      mat.customProgramCacheKey = () => 'mipBiasDyn_' + (facade ? 'f' : 'o');
      mat.needsUpdate = true;
    }
    return patched.size;
  }

  /**
   * 是否允许交互期 0.85x 降采样。按屏幕分策略：
   * - 低配机：一律降（弱 GPU 更需省像素，保持原行为）。
   * - 高分屏（deviceDpr > 1）：buffer 达到阈值才降（原行为）。
   * - 低分屏（deviceDpr <= 1）且非低配：不降，交互期走全分辨率直绘 → 消除「移动发糊、停止清晰」。
   *   （画质增强把渲染像素比抬到 1.35 会让 buffer 越过阈值，故必须用真实 deviceDpr 判定。）
   * ?lowds=1 可让低分屏恢复降采样做 A/B 对比。
   */
  private canInteractDownscale(bufW: number, bufH: number): boolean {
    if (this.lowEnd) return true;
    if (this.deviceDpr <= 1 && !this.lowScreenDownscale) return false;
    return bufW * bufH >= MapScene.INTERACT_DOWNSCALE_MIN_PIXELS;
  }

  /**
   * 交互期是否走高质量离屏 blit（与静止帧同画质，消除「动糊停清晰」）。
   * 在 needsRtPath() 分支内调用：WebGL1 无硬件 MSAA，静止帧靠超采样+锐化才清晰，
   * 若移动帧裸直绘就会明显发糊。故默认让移动帧也渲染进同一张 RT 再 blit。
   * ?ihq=0 关闭回到裸直绘（更快但移动糊）做 A/B 对比。
   */
  private canInteractHq(): boolean {
    return this.interactHq;
  }

  /**
   * s649：交互期动态切换 mip bias。active=true 把所有注入材质推向 dragMipBias（更模糊的 mip → 消走样闪烁）；
   * active=false 恢复各自静止值（建筑外墙 facadeBias、其它 0）。仅改 uniform.value，零重编译开销。
   */
  private setInteractionMipBias(active: boolean): void {
    if (this.dragMipBias <= 0 || this.mipBiasUniforms.length === 0) return;
    if (active) {
      // 白板豁免：保持静止值（0），不推到 dragBias，避免砖缝在两级 mip 间跳闪
      for (let i = 0; i < this.mipBiasUniforms.length; i++) {
        this.mipBiasUniforms[i].value = this.noDragList[i]
          ? (this.restBiasList[i] ?? 0)
          : this.dragMipBias;
      }
    } else {
      for (let i = 0; i < this.mipBiasUniforms.length; i++) {
        this.mipBiasUniforms[i].value = this.restBiasList[i] ?? 0;
      }
    }
  }
  /** 与 mipBiasUniforms 一一对应的静止基准值（注入时记录） */
  private restBiasList: number[] = [];
  /** 与 mipBiasUniforms 一一对应：true=交互期保持静止值（白板砖纹豁免降质） */
  private noDragList: boolean[] = [];

  private collectMatMapPairs(
    root: THREE.Object3D,
  ): Array<{ mat: THREE.MeshStandardMaterial; tex: THREE.Texture }> {
    const seen = new Set<THREE.Texture>();
    const out: Array<{ mat: THREE.MeshStandardMaterial; tex: THREE.Texture }> = [];
    root.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const mat = m as THREE.MeshStandardMaterial;
        if (!mat || !mat.map || seen.has(mat.map)) continue;
        seen.add(mat.map);
        out.push({ mat, tex: mat.map });
      }
    });
    return out;
  }

  /**
   * 把单张贴图缩放到 WebGL 上下文 MAX_TEXTURE_SIZE 上限以内（超过才处理，返回是否被缩放）。
   * 高德 GLCustomLayer 在多数环境下提供的是 WebGL1 上下文，其单张贴图尺寸上限
   * （常见 4096 或更低）可能小于建模软件导出的大贴图；超限的贴图上传会失败，
   * 对应材质退化为白色/灰色平面，观感即「材质丢失」。
   * 缩放通过离屏 canvas 重绘实现，不改原始模型文件。
   */
  private clampTextureToMaxSize(tex: THREE.Texture): boolean {
    const hwMax = this.renderer?.capabilities?.maxTextureSize ?? 4096;
    // s486: 解除 s471 的「lowEnd 一律封顶 1024」。s471 时只有 8 张 2048，担忧低端集显显存溢出；
    // 但 s485 起 2048 立面增到 29 张，用户实测低配机上这行把 29 张全部压回 1024
    // （日志「超限缩放=29 张」），把升分辨率带来的清晰度全部抹掉——这正是「低端机仍模糊」的根因。
    // 现改为按设备真实硬件上限自适应：现代设备 hwMax>=16384，2048 完全放得下，保留满分辨率；
    // 只有 hwMax<2048 的极老 GPU 才由硬件上限自动兜底降级。
    // 显存保护仍由其它低配手段承担：关阴影 / 像素比 1 / 离屏 RT 合成 / 阴影缓存；
    // 纯软件光栅(SwiftShader)另有 reduceTextureForLowEnd 二次降质兜底，故这里不再一刀切。
    const maxSize = hwMax;
    if (typeof document === 'undefined') return false; // 非浏览器环境（如测试）跳过
    const img = tex.image as { width?: number; height?: number } | undefined;
    if (!img || !img.width || !img.height) return false;
    const longest = Math.max(img.width, img.height);
    if (longest <= maxSize) return false;
    const scale = maxSize / longest;
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    try {
      ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
    } catch {
      return false; // 极少数 ImageBitmap/跨域情况下 drawImage 可能抛错，保留原贴图
    }
    tex.image = canvas;
    tex.needsUpdate = true;
    return true;
  }

  /**
   * 让单张贴图在 WebGL1 下可安全渲染（修复「部分建筑材质丢失」），返回是否被降级。
   *
   * 根因：高德 GLCustomLayer 多数环境给的是 **WebGL1** 上下文。GLTFLoader 默认给贴图开启
   * `generateMipmaps=true` + 三线性过滤，而 WebGL1 规范**不支持「非 2 的幂(NPOT)尺寸纹理 + mipmap」**——
   * 这类纹理会被驱动直接丢弃，对应材质渲染成黑色/空白，观感即「建筑材质丢失」（仅部分贴图为 NPOT，
   * 故表现为「某些」而非「全部」建筑）。
   *
   * 处理：WebGL1 下对 NPOT 贴图降级为「关闭 mipmap + minFilter 退为 LinearFilter + wrap 退为
   * ClampToEdgeWrapping」，这是 WebGL1 对 NPOT 纹理唯一合法的渲染方式（代价是远处略有锯齿）。
   * WebGL2 原生支持 NPOT + mipmap，调用方直接跳过。且仅对「非 2 的幂(NPOT)」尺寸降级：
   * POT 纹理（无论 wrap 是 Repeat 还是 Clamp）在 WebGL1 中均完全合法，必须原样保留——
   * 否则会破坏本用于平铺(Repeat)的立面贴图：强制 ClampToEdge 后墙面只采样到贴图边缘像素，
   * 整面渲染成纯色，观感即「材质丢失」。
   */
  private makeTextureWebGL1Safe(tex: THREE.Texture): boolean {
    const caps = this.renderer?.capabilities;
    if (!caps || caps.isWebGL2) return false; // WebGL2 原生支持 NPOT，无需降级
    const img = tex.image as { width?: number; height?: number } | undefined;
    const w = img?.width ?? 0;
    const h = img?.height ?? 0;
    const isPOT = w > 0 && h > 0 && (w & (w - 1)) === 0 && (h & (h - 1)) === 0;
    if (isPOT) return false;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    return true;
  }

  /**
   * WebGL1 下保住 sRGB 贴图的 mipmap —— 治「缩放推拉时楼栋窗格/砖缝的倾斜条纹(摩尔纹)频闪」。
   *
   * 根因（three r162 硬编码，实测确认）：WebGL1 + EXT_sRGB + RGBAFormat 的 sRGB 贴图在首次
   * GPU 上传时，WebGLTextures.verifyColorSpace() 会强制 `minFilter=LinearFilter、
   * generateMipmaps=false`。本模型 73 张贴图全是 POT、sRGB，其中 72 张中招（1 张非 sRGB 逃过）。
   * 没有 mipmap 时：缩放推拉改变纹理的屏幕采样密度 → 高频窗格/砖缝逐帧走样 → 倾斜条纹频闪；
   * 平移时采样密度不变 → 不闪。这与用户「缩放闪、平移不闪」的现象完全吻合。
   * 之前的降采样阈值 / 拖动超采样都改不到这个根因，故撤销。
   *
   * 修复：上传前用 256 项 LUT 把 sRGB 贴图的 RGB 像素在 CPU 转成 linear，并把 colorSpace 改成
   * NoColorSpace，使 verifyColorSpace() 不再走 sRGB→EXT_sRGB 降级分支，从而保留 mipmap +
   * 三线性过滤。CPU 转换与 GPU 硬件 sRGB 解码结果等价，颜色不变（实测全图 RGB 均值完全一致）。
   * 已在浏览器端对 73 张贴图验证：minFilter 全为 1008(LinearMipmapLinearFilter)、无颜色失真。
   *
   * 仅在 WebGL1 执行；WebGL2 原生支持 sRGB + mipmap，跳过。已降级为无 mip 的 NPOT 贴图也跳过
   * （这类贴图没有 mip 层，强开会在 WebGL1 被驱动丢弃）；非 sRGB 贴图无需转换。
   */
  /** sRGB→linear 的 256 项查表（避免逐像素 pow，73 张贴图实测 5.7s → 1.3s），首次用时构建 */
  private static srgbToLinearLut: Uint8Array | null = null;

  private preserveMipmapForWebGL1(tex: THREE.Texture): boolean {
    const caps = this.renderer?.capabilities;
    if (!caps || caps.isWebGL2) return false;
    if (tex.colorSpace !== THREE.SRGBColorSpace) return false;
    // 已被 NPOT 降级为 LinearFilter 的贴图：无 mip 层，强开非法，跳过
    if (tex.minFilter !== THREE.LinearMipmapLinearFilter
      && tex.minFilter !== THREE.LinearMipmapNearestFilter) return false;
    const img = tex.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap | undefined;
    if (!img || typeof document === 'undefined') return false;
    if (!MapScene.srgbToLinearLut) {
      const lut = new Uint8Array(256);
      for (let i = 0; i < 256; i++) {
        const c = i / 255;
        lut[i] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 255);
      }
      MapScene.srgbToLinearLut = lut;
    }
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return false;
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const px = data.data, lut = MapScene.srgbToLinearLut;
      // 只转 RGB；alpha 是透明度不参与 sRGB 解码。步长 4，跳过 alpha。
      for (let i = 0; i < px.length; i += 4) {
        px[i] = lut[px[i]];
        px[i + 1] = lut[px[i + 1]];
        px[i + 2] = lut[px[i + 2]];
      }
      ctx.putImageData(data, 0, 0);
      tex.image = canvas;
      tex.colorSpace = THREE.NoColorSpace; // 数据已 linear，避免 three 再做 sRGB→linear 解码
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.anisotropy = Math.min(8, caps.getMaxAnisotropy?.() ?? 1);
      tex.needsUpdate = true;
      return true;
    } catch {
      return false; // 跨域 getImageData 抛错等情况：保留原贴图不动
    }
  }

  /** 黑图检测的 32×32 采样画布上下文（懒创建、跨贴图复用；document 不存在时为 null） */
  private blackSampleCtx: CanvasRenderingContext2D | null | undefined;
  /** 黑图替换生成的立面纹理缓存（按原纹理 uuid），每次模型加载后处理前清空 */
  private facadeCache = new Map<string, THREE.Texture>();

  /**
   * GLB 文件本身存在「渲染后纯黑」的损坏立面贴图（导出或贴图烘焙失败所致，其像素几乎
   * 完全一致、方差≈0），会让对应楼栋渲染成黑墙，观感即「材质丢失」。无法凭空还原真实立面
   * 照片，因此把「整体偏暗且方差极小（均匀黑占位图）」的 baseColor 贴图
   * 自动替换为程序化生成的建筑立面纹理（墙+窗格），让这些楼从「黑盒子」变成正常的墙+窗格外观。
   *
   * 判据刻意使用「方差极小」而非「平均亮/暗」或「贴图尺寸」：
   *  - 偏暗但带真实立面细节的合法贴图（例如食堂深色立面，std 很大）不会被误判；
   *  - 模型里大量 16×16 的小贴图（太阳能板、屋顶、女儿墙、沥青地面等）虽小但属合法材质，
   *    绝不以「尺寸」作为判定，避免把正常楼栋/屋顶/地面的材质误改。
   * 仅此「均匀黑」一类会被启发式替换，其余材质一律原样保留。
   * 返回是否发生了替换。（旧实现 fixMaterialTextures 的逐材质版本，拆出以便分片执行，行为一致。）
   */
  private fixMatMapIfBlack(pair: { mat: THREE.MeshStandardMaterial; tex: THREE.Texture }): boolean {
    if (typeof document === 'undefined') return false; // 非浏览器环境（如测试）跳过
    if (this.blackSampleCtx === undefined) {
      const sampler = document.createElement('canvas');
      sampler.width = 32;
      sampler.height = 32;
      this.blackSampleCtx = sampler.getContext('2d', { willReadFrequently: true });
    }
    const sctx = this.blackSampleCtx;
    if (!sctx) return false;
    const { mat, tex } = pair;
    const img = tex.image as CanvasImageSource | undefined;
    if (!img) return false;
    try {
      // 采样 32×32 算出灰度均值与标准差；仅「均值低且方差极小（均匀黑）」判定为损坏占位图。
      sctx.clearRect(0, 0, 32, 32);
      sctx.drawImage(img, 0, 0, 32, 32);
      const data = sctx.getImageData(0, 0, 32, 32).data;
      const n = data.length / 4;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      }
      const mean = sum / n;
      let varSum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        varSum += (l - mean) * (l - mean);
      }
      const std = Math.sqrt(varSum / n);
      if (mean < 40 && std < 16) {
        mat.map = this.facadeFor(tex);
        mat.needsUpdate = true;
        return true;
      }
    } catch {
      // 采样失败（图片未就绪等）则跳过，不影响其它材质
    }
    return false;
  }

  /** 同一张损坏黑图可能被多个材质复用；按原纹理 uuid 缓存生成的立面纹理，保证复用一致 */
  private facadeFor(tex: THREE.Texture): THREE.Texture {
    let t = this.facadeCache.get(tex.uuid);
    if (!t) {
      // 用原纹理 uuid 派生一个稳定变体，避免所有楼长得一模一样。
      let h = 0;
      for (let i = 0; i < tex.uuid.length; i++) h = (h * 31 + tex.uuid.charCodeAt(i)) >>> 0;
      t = this.makeFacadeTexture(h % 4);
      this.facadeCache.set(tex.uuid, t);
    }
    return t;
  }

  /** 生成一张程序化建筑立面纹理（墙 + 窗格网格），variants 控制配色与窗格密度 */
  private makeFacadeTexture(variant: number): THREE.Texture {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    const palettes = [
      { wall: '#cdd6e0', frame: '#aeb8c4', glass: '#33485f' },
      { wall: '#d8d2c4', frame: '#bdb29c', glass: '#3a4a52' },
      { wall: '#c9d8d2', frame: '#a9bcb2', glass: '#2f4a4a' },
      { wall: '#d3c9d6', frame: '#b6a8bc', glass: '#3b3350' },
    ];
    const p = palettes[variant % palettes.length];
    ctx.fillStyle = p.wall;
    ctx.fillRect(0, 0, 256, 256);
    const cols = 4;
    const rows = 6;
    const mx = 16;
    const my = 14;
    const cw = (256 - mx * 2) / cols;
    const ch = (256 - my * 2) / rows;
    for (let r = 0; r < rows; r++) {
      for (let col = 0; col < cols; col++) {
        const x = mx + col * cw + 4;
        const y = my + r * ch + 4;
        const w = cw - 8;
        const h = ch - 8;
        // 窗框
        ctx.fillStyle = p.frame;
        ctx.fillRect(x - 2, y - 2, w + 4, h + 4);
        // 玻璃
        ctx.fillStyle = p.glass;
        ctx.fillRect(x, y, w, h);
        // 高光
        ctx.fillStyle = 'rgba(255,255,255,0.18)';
        ctx.fillRect(x, y, w, Math.max(2, h * 0.18));
      }
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
  }

  /**
   * 让出主线程一帧（优先 rAF，退化到 setTimeout），避免大段同步处理在低配机器上一次性阻塞、卡死 UI。
   * 用于把「加载时 108 张贴图处理 + 首帧 GPU 上传」拆成多个可被打断的小段，让加载遮罩持续刷新、CPU 不被打满。
   */
  private yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
      else setTimeout(resolve, 0);
    });
  }

  /**
   * 分片执行逐项处理：每片耗时不超过 ~14ms，片间让出一帧并回报阶段进度（onModelStage）。
   * 把原本「整块同步」的贴图循环拆开——低配机器上单段同步循环可达十几秒，表现为
   * 「进度 100% 后遮罩卡死」；拆片后遮罩持续刷新、主线程不再被一次性打满。
   */
  private async runChunked<T>(
    items: readonly T[],
    label: string,
    step: (item: T) => void,
  ): Promise<void> {
    if (items.length === 0) return;
    const t0 = performance.now();
    let sliceStart = t0;
    for (let i = 0; i < items.length; i++) {
      step(items[i]);
      if (performance.now() - sliceStart > 14 && i < items.length - 1) {
        this.callbacks.onModelStage?.(label, i + 1, items.length);
        await this.yieldToEventLoop();
        if (this.disposed) return;
        sliceStart = performance.now();
      }
    }
    this.callbacks.onModelStage?.(label, items.length, items.length);
    // eslint-disable-next-line no-console
    console.info(`[MapScene] ${label}：${items.length} 项，耗时 ${Math.round(performance.now() - t0)}ms`);
  }

  /**
   * 并行触发贴图解码（仅 HTMLImageElement 路径需要；ImageBitmap 路径在 GLB 解析期已解码）。
   * 旧流程里解码发生在首次 drawImage 时逐张串行触发，108 张在低配 CPU 上是十几秒的串行开销；
   * 交给浏览器并行解码（img.decode() 在浏览器内部线程池执行）后墙钟时间大幅缩短。
   */
  private async predecodeTextures(textures: readonly THREE.Texture[]): Promise<void> {
    if (typeof HTMLImageElement === 'undefined') return;
    const imgs: HTMLImageElement[] = [];
    for (const tex of textures) {
      const img = tex.image;
      if (img instanceof HTMLImageElement && typeof img.decode === 'function') imgs.push(img);
    }
    if (!imgs.length) return;
    const t0 = performance.now();
    await Promise.allSettled(imgs.map((img) => img.decode()));
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 贴图并行解码：${imgs.length} 张，耗时 ${Math.round(performance.now() - t0)}ms`);
  }

  /**
   * 软件光栅环境下的温和贴图降尺寸（返回是否实际发生了降尺寸，仅用于计数）。
   * 仅当「lowEnd 且确为软件光栅(SwiftShader)」且贴图最长边 > 1024 时才重绘到较小 canvas：
   *  - 软件光栅下整条 GL 流水线在 CPU 上跑，缩小极大贴图可略降逐帧填充率；
   *  - 但**保留 mipmap 与过滤方式**（不关、不改），否则楼栋/非楼栋材质会发灰、变糊、闪烁，观感像材质丢失；
   *  - 32 位/老内核 UA 强制的低配（如 360极速浏览器）走不到这里：其瓶颈在 AMap 自身逐帧重绘，
   *    降纹理既无效又伤观感，故直接跳过（见 runModelOnLoad 中的调用门控）。
   */
  private reduceTextureForLowEnd(tex: THREE.Texture): boolean {
    if (!this.lowEnd || !this.softwareRender) return false;
    if (typeof document === 'undefined') return false; // 非浏览器环境（如测试）跳过
    const MAX = 1024; // 仅对极大贴图温和降尺寸；保留 mipmap，避免观感退化
    const img = tex.image as { width?: number; height?: number } | undefined;
    const w = img?.width ?? 0;
    const h = img?.height ?? 0;
    if (!w || !h) return false;
    const longest = Math.max(w, h);
    if (longest <= MAX) return false;
    const scale = MAX / longest;
    const nw = Math.max(1, Math.round(w * scale));
    const nh = Math.max(1, Math.round(h * scale));
    try {
      const canvas = document.createElement('canvas');
      canvas.width = nw;
      canvas.height = nh;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        // 不改动 generateMipmaps / minFilter / anisotropy：保留原材质观感，仅缩小像素量
        ctx.drawImage(img as CanvasImageSource, 0, 0, nw, nh);
        tex.image = canvas;
        tex.needsUpdate = true;
        return true;
      }
    } catch {
      /* 个别 ImageBitmap/跨域 drawImage 抛错则保留原图 */
    }
    return false;
  }

  /**
   * 加载后合并「同材质」网格，削减 draw call 数量（CPU 端绘制调用是拖动卡顿主因之一）。
   * 策略（零拾取 / 高亮风险）：
   *  - 非楼栋网格（道路 / 标线 / 球场 / 水面 / 草地 / 树木 / 装饰）：跨全模型按材质合并 → 永不参与拾取；
   *  - 楼栋网格：仅在「同一栋楼内」按材质合并，保留楼栋节点 → 悬停高亮 / 射线拾取仍可逐栋向上回溯；
   *  - 排除：房间格子（需逐层可见性）、被 modelNodeFilter 隐藏的节点子树（合并会解除隐藏并重入包围盒 / 阴影）、
   *    以及依赖 Object 坐标生成 UV 的树木叶 / 干材质（烘焙世界变换会破坏其贴图采样）。
   * 注意：仅当同组网格数 ≥ 2 才真正合并（单网格无收益，保留原样，绝不删除几何）。
   */
  private simplifyDrawCalls(): void {
    if (!this.modelRoot) return;
    const root = this.modelRoot; // 局部 const，供闭包内类型收窄（属性无法跨闭包收窄）
    const isBuildingName = (n: string): boolean => this.buildingNames.has(n);
    const filter = this.config.modelNodeFilter;
    const hidePats = ((filter && filter.patterns) || []).map((p) => p.toLowerCase()).filter(Boolean);

    // 该网格（含任一祖先）是否处于被 modelNodeFilter 隐藏的子树内
    const isHiddenNode = (o: THREE.Object3D): boolean => {
      let p: THREE.Object3D | null = o;
      while (p && p !== root) {
        if (hidePats.some((pat) => (p!.name || '').toLowerCase().includes(pat))) return true;
        p = p.parent;
      }
      return false;
    };
    // 该网格所属楼栋节点（向上找首个名为建筑编号的祖先）
    const buildingAncestorOf = (o: THREE.Object3D): THREE.Object3D | null => {
      let p = o.parent;
      while (p && p !== root) {
        if (isBuildingName(p.name)) return p;
        p = p.parent;
      }
      return null;
    };
    const attrSig = (g: THREE.BufferGeometry): string => {
      const names = Object.keys(g.attributes).sort().join(',');
      return (g.index ? 'I' : 'N') + '|' + names;
    };

    root.updateMatrixWorld(true);
    interface MergeItem { geom: THREE.BufferGeometry; mesh: THREE.Mesh; }
    const groups = new Map<string, { mat: THREE.Material; parent: THREE.Object3D; items: MergeItem[] }>();
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry || !mesh.geometry.attributes.position) return;
      const ud = mesh.userData as Record<string, unknown> | undefined;
      if (ud && (ud.isRoom || ud.room)) return; // 房间格子：逐层可见性，保留
      if (Array.isArray(mesh.material)) return; // 多材质网格：保留
      const mat = mesh.material as THREE.Material | undefined;
      if (!mat) return;
      if (/(^|_)Leaf(_|$)|Trunk|Tree/i.test(mat.name || '')) return; // 树木叶/干：Object 坐标 UV，烘焙会破坏
      if (isHiddenNode(mesh)) return; // 被节点过滤隐藏：合并会解除隐藏并污染包围盒/阴影
      const ancestor = buildingAncestorOf(mesh);
      const targetParent = ancestor ?? root;
      mesh.updateWorldMatrix(true, false);
      const invParent = new THREE.Matrix4().copy(targetParent.matrixWorld).invert();
      const xf = new THREE.Matrix4().multiplyMatrices(invParent, mesh.matrixWorld);
      const g = mesh.geometry.clone();
      g.applyMatrix4(xf);
      const sig = attrSig(g);
      const key = (ancestor ? 'B:' + ancestor.uuid : 'N') + '|' + mat.uuid + '|' + sig;
      let grp = groups.get(key);
      if (!grp) { grp = { mat, parent: targetParent, items: [] }; groups.set(key, grp); }
      grp.items.push({ geom: g, mesh });
    });

    let mergedCount = 0;
    const consumed: THREE.Mesh[] = [];
    for (const grp of groups.values()) {
      if (grp.items.length < 2) continue; // 单网格无收益，保留原样
      let merged: THREE.BufferGeometry | null = null;
      try { merged = mergeGeometries(grp.items.map((i) => i.geom), false); } catch { merged = null; }
      if (!merged) continue; // 属性不兼容等：放弃该组合并，保留原网格
      const m = new THREE.Mesh(merged, grp.mat);
      m.name = (grp.parent === root ? 'MergedNB_' : 'MergedB_') + mergedCount;
      // 保留源网格的阴影标志（源网格统一 cast/receive=true，见 runModelOnLoad 的 traverse）；
      // 合并网格若不设会丢失建筑阴影，故继承首项的标志（同组同类型，结果一致）。
      const src0 = grp.items[0].mesh;
      m.castShadow = src0.castShadow;
      m.receiveShadow = src0.receiveShadow;
      grp.parent.add(m);
      mergedCount++;
      for (const it of grp.items) consumed.push(it.mesh);
      for (const it of grp.items) it.geom.dispose(); // 已并入 merged 的克隆体，安全释放
    }
    for (const mesh of consumed) { if (mesh.parent) mesh.parent.remove(mesh); }

    // eslint-disable-next-line no-console
    console.info(
      `[MapScene] 网格合并：候选同材质组已折叠，新增 ${mergedCount} 个合并网格，` +
        `移除原网格 ${consumed.length} 个；场景 draw call 显著下降（仅同材质重复网格被合并）`,
    );
  }

  /**
   * 按 modelNodeFilter 配置隐藏/保留模型节点。
   * 子串匹配节点名（不区分大小写）；命中后对该节点整棵子树设置 visible=false。
   */
  private applyNodeFilter(): void {
    const filter = this.config.modelNodeFilter;
    if (!filter || !this.modelRoot) return;
    const mode = filter.mode === 'include' ? 'include' : 'exclude';
    const pats = (filter.patterns || []).map((p) => p.toLowerCase());
    if (pats.length === 0) return;

    const matches = (name: string): boolean => {
      const n = (name || '').toLowerCase();
      return pats.some((p) => p !== '' && n.includes(p));
    };

    this.modelRoot.traverse((child) => {
      const hit = matches((child as THREE.Object3D).name);
      if (mode === 'exclude') {
        if (hit) child.visible = false;
      } else {
        // include 模式：只保留命中节点（及其子树）。若节点本身未命中但存在命中的祖先，仍保留。
        let ancestorHit = false;
        let p = child.parent;
        while (p) {
          if (matches(p.name)) {
            ancestorHit = true;
            break;
          }
          p = p.parent;
        }
        if (!hit && !ancestorHit) child.visible = false;
      }
    });
  }

  /**
   * 计算模型「可见部分」的世界包围盒。
   * 与 Box3.setFromObject 的区别：跳过自身或任一祖先 visible=false 的网格 —— 节点过滤
   * 隐藏的辅助几何（大门/廊架/相机靶等，可能被挪到离场景几百上千米外）不应参与包围盒，
   * 否则会把居中/阴影/取景的参考中心整体带偏。
   */
  private visibleModelBox(): THREE.Box3 | null {
    if (!this.modelRoot) return null;
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    let has = false;
    const walk = (o: THREE.Object3D, ancestorVisible: boolean): void => {
      const selfVisible = ancestorVisible && o.visible;
      if (selfVisible) {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh && mesh.geometry) {
          if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
          const bb = mesh.geometry.boundingBox!;
          for (const X of [bb.min.x, bb.max.x]) {
            for (const Y of [bb.min.y, bb.max.y]) {
              for (const Z of [bb.min.z, bb.max.z]) {
                v.set(X, Y, Z).applyMatrix4(mesh.matrixWorld);
                box.expandByPoint(v);
                has = true;
              }
            }
          }
        }
      }
      for (const child of o.children) walk(child, selfVisible);
    };
    walk(this.modelRoot, true);
    return has ? box : null;
  }

  /**
   * 白板接地处理（s488）：解决「模型浮在地图上」的硬切浮板感。
   *
   * 背景：GLB 自带一整块白砖地皮 Ground_Base（736×784m，仅 2 面），而全部可见内容
   * （楼/树/车/道路/草地）只占 664×715m，四周多出一圈白边 + 硬切线 + 偏亮色 → 浮板感。
   * s715 现行方案（草地底色层）：白板不再显示砖纹，改为「草地底色」——用从 GLB 草地几何
   *   光栅化生成的 campus_grass_fill.png 遮罩，只在草地该出现的地方（操场/宿舍/教学楼/
   *   模拟街区/水边，含几何缝隙）显示白板并染成实测草地色 RGB(137,164,59)，填实所有裸露区；
   *   中间大广场在遮罩黑区→白板透明、由独立铺装几何显示。彻底解决「砖纹渗出」与
   *   「裸区清成透明」两个极端，颜色与草地几何一致故无绿光晕。草地几何不再套轮廓裁剪
   *   （它本身就是精确草地范围），铺装也不裁剪，坑洞消失。
   *   A/B 回退：?groundfill=0 白板全透明(裸区露底图)；?groundmask=/models/campus_mask_hybrid.png
   *   &groundbrick=1 回退旧白砖；?groundclip=0 关闭地面几何裁剪做 A/B。
   *   下面的 s488/s708 历史实现保留为回退路径：按 campus_mask.png（校园轮廓）裁剪白板透明度，
   *   轮廓内显示白砖、轮廓外透出高德底图。
   *   - Web 端半透明在离屏 RT 路径会双重混合闪烁，故用 alphaTest + depthWrite=false 规避；
   *   - s708 起默认用紧边遮罩 campus_mask_tight.png + alphaCut=0.20 把边缘半透明砖纹收成干净岸线
   *     （此前 s707 硬边 campus_mask_hard.png + 0.15 仍残留一圈，A/B 可回退）。
   * 历史：曾用「不透明伪羽化」（缩板 + 四边渐变到底图灰），已被遮罩方案取代，注释不再适用。
   * 注：必须在 placeModelAtAnchor()（含 recenter 烘焙几何位移）之后调用——白板是最大对象、
   *     主导包围盒，若在 recenter 前改 scale 会牵动全模型居中偏移。
   */
  private applyGroundFinish(): void {
    if (!this.modelRoot) return;
    // A/B 开关：?groundfx=0 关闭（保留原始白板），便于对比效果
    let enabled = true;
    // s708-tightmask：默认用紧边遮罩 campus_mask_tight.png —— 在 s707 硬边基础上：过渡带整体内移
    // 压窄（a=90~165 → a=118~140，占比 1.77%→0.50%），并沿外轮廓腐蚀 4px≈3m，配合 alphaCut=0.20
    // 把「道路外缘那条砖纹细边」收进校园内（道路外侧直接透出干净底图）。
    // 经浏览器逐层 A/B 确认：该细边是白板 bake_54_c 砖纹从遮罩边界外溢，非底图/标线/树；
    // 腐蚀只作用外轮廓，校园内部建筑与广场完全不动（差异叠加图已核对），闭运算先填内部小洞避免新增洞。
    // 只换遮罩贴图 + alphaTest 阈值，不碰 shader 注入结构 / FXAA / RT / mipBias / 超采样 / 降采样，
    // 与低分屏消闪、高配防卡修复完全隔离。
    // A/B 回退：?groundmask=/models/campus_mask_hard.png&groundalphacut=0.15 回到 s707 硬边；
    //           ?groundmask=/models/campus_mask.png&groundalphacut=0.01 回到最原始软遮罩。
    // s712 几何级精确遮罩：从模型地面几何生成——以校园紧边轮廓为底，
    //   仅把「道路/铺装实体几何真实覆盖」的区域补白（保住广场下缘/路弯铺装，避免坑洞），
    //   纯草地越界区保持黑（裁掉路外绿点）。白板与地面几何统一用这一张，
    //   彻底消除「白板紧/地面松」两层边界错位导致的渗出反复。
    // s715 草地底色层：从 GLB 草地几何光栅化生成 campus_grass_fill.png——
    //   白区=草地该出现的地方（操场/宿舍/教学楼/模拟街区/水边，含几何间缝隙），
    //   黑区=中间大广场/校门广场（有独立铺装几何，不该染绿）。
    // 白板只在这张遮罩内可见并染成实测草地色 RGB(137,164,59)，成为「草地底色」填实所有
    //   裸露区（用户箭头指的教学楼18/19、射击馆、模拟街区22-25、宿舍16周围）；
    //   遮罩外透明露底图。彻底解决「白砖渗出 / 裸区变透明」两个极端，且无绿光晕（颜色与草地几何一致）。
    // A/B：?groundmask=/models/campus_mask_hybrid.png&groundbrick=1 回退旧白砖；?groundfill=0 回退旧全透明。
    // s716 分区材质遮罩：campus_zone.png 为 RGB——
    //   G 通道=草地区（染草地绿），R 通道=砖块区（琴剑楼广场，保留白砖不染色），
    //   黑=轮廓外透明。用整张校园轮廓填实所有「白板裸露」的浅灰空白（用户箭头区），
    //   同时把琴剑楼广场（用户大圆圈）从绿改回白砖。水面/校门格子广场是独立几何盖在白板上，不受影响。
    //   🔴 生成遮罩时 CAD→像素必须垂直翻转(py=(0.5+z/784)*1024)：WebGL 纹理 v=0 在图像底部；
    //      而地面几何裁剪仍用 campus_grass_fill.png（与 clip UV 一致，勿动其方向）。
    //   🔴 染色权重必须在片元里重新 texture2D 采样 G 通道；varying 在 fragment 只读，不能传权重。
    //   A/B：?groundmask=/models/campus_grass_fill.png 回退纯草地层；?groundbrick=1 全砖；?groundfill=0 全透明。
    // s717：遮罩加缓存破坏版本号——campus_zone.png 此前无版本号，浏览器/CDN 长期缓存旧遮罩，
    //   导致「楼栋与琴剑楼之间绿地已改人字砖」的改动刷新后仍显示旧版绿色。改版本号强制重新下载。
    // s719：用户再标注「楼栋与琴剑楼之间绿地全换白砖、以中间白砖为主」。扩大砖区至
    //   center(0,10) rx170/rz120 大椭圆，整体覆盖广场北侧一圈白板染色绿楔；
    //   已验证 ?groundbrick=1 下这些绿楔变砖=白板染色，外围草地是独立几何保留。
    //   砖区严格 &校园轮廓，避免椭圆在轮廓外露白板。版本号升 b 破缓存。
    let maskUrl = '/models/campus_zone.png?v=20261219o';
    let alphaCut = 0.50;      // 硬边遮罩（纯黑白），0.50 即贴着几何边界切割。
    let edgeOnly = false;     // ?groundedge=1：仅边缘羽化、不做轮廓裁剪（回退对比）
    // s713：showGroundBrick=1 时白板不染色、显示原白砖（配合 ?groundmask 回退）。
    let showGroundBrick = false;
    let grassFill = true;     // s715 默认开；?groundfill=0 回退「白板全透明露底图」。
    try { if (new URLSearchParams(location.search).get('groundfill') === '0') grassFill = false; } catch { /* ignore */ }
    // s716：地面几何裁剪遮罩不跟随白板的分区遮罩 campus_zone；
    //   否则 zone 的砖区(R=255,G=0)会把琴剑楼广场的草地补片裁掉。
    // s720：改用专用 campus_grass_clip.png（整图白，仅用户红圈区域为黑）。
    // s721：红圈区域改为「用户截图绿像素 -> SIFT配准 -> CAD 反投影」的精确点集，
    //   只裁掉用户实际圈出的草地，不误裁相邻合法草带。
    //   A/B 用 ?groundclipmask= 覆盖。
    let clipMaskUrl = '/models/campus_grass_clip.png?v=20261219n';
    let clipAlphaCut = alphaCut;
    try {
      const qs = new URLSearchParams(location.search);
      if (qs.get('groundfx') === '0') enabled = false;
      const mu = qs.get('groundmask');
      if (mu) maskUrl = mu;
      const ac = qs.get('groundalphacut');
      if (ac !== null && Number.isFinite(Number(ac))) alphaCut = Math.max(0.0, Math.min(0.5, Number(ac)));
      if (qs.get('groundedge') === '1') edgeOnly = true;
      if (qs.get('groundbrick') === '1') showGroundBrick = true;
      // s714 曾因套校园轮廓遮罩误裁合法草地而默认关闭；s720 改用专用
      //   campus_grass_clip.png（整图白，仅三块红圈区域为黑）后恢复默认开启，
      //   仍可用 ?groundclip=0 关闭做 A/B。
      this.groundClipEnabled = qs.get('groundclip') !== '0';
      // 地面几何专用遮罩/阈值（缺省与白板分离）；A/B 用 ?groundclipmask=&groundclipalphacut=
      const cmu = qs.get('groundclipmask');
      if (cmu) clipMaskUrl = cmu;
      const cac = qs.get('groundclipalphacut');
      if (cac !== null && Number.isFinite(Number(cac))) clipAlphaCut = Math.max(0.0, Math.min(0.5, Number(cac)));
    } catch { /* ignore */ }
    if (!enabled) return;

    // 底图色（轮廓内白板染成底图色，与高德浅绿底图协调）
    // s715 草地底色色值 = 实测用户截图草地几何 RGB 众数(137,164,59)，与草地贴图渲染色一致→无绿光晕。
    // 历史 (180,235,175) 是偏亮的浅绿，与草地几何深绿差一档→琴剑楼底部出现「绿光晕」，已弃。
    let GROUND_RGB = [137, 164, 59];
    // s715 染色强度：草地底色层模式默认 1.0（遮罩内 100% 染成草地色，砖纹不露出）。
    // 只在 campus_grass_fill 遮罩白区内生效；中间大广场在遮罩黑区→白板透明，由独立铺装几何显示。
    // A/B：?groundblend=0.5 让砖纹透出一半；?groundbrick=1 显示原白砖。
    let GROUND_BLEND = grassFill ? 1.0 : 0.0;
    try {
      const qs = new URLSearchParams(location.search);
      const gc = qs.get('groundcolor');
      if (gc) {
        const p = gc.split(',').map(Number);
        if (p.length === 3 && p.every((v) => Number.isFinite(v) && v >= 0 && v <= 255)) GROUND_RGB = p;
      }
      if (showGroundBrick) GROUND_BLEND = 0.0; // ?groundbrick=1：显示原白砖不染色
      const gb = qs.get('groundblend');
      if (gb !== null && Number.isFinite(Number(gb))) GROUND_BLEND = Math.max(0, Math.min(1, Number(gb)));
    } catch { /* ignore */ }
    // sRGB → linear：染色将注入到 <colorspace_fragment> 之前（线性空间），
    // 这样「离屏 RT 贴图帧」与「直绘帧」在同一空间染色，避免两条路径颜色不一致导致闪烁。
    const srgb2lin = (c8: number) => {
      const c = c8 / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const GR = srgb2lin(GROUND_RGB[0]).toFixed(5);
    const GG = srgb2lin(GROUND_RGB[1]).toFixed(5);
    const GB = srgb2lin(GROUND_RGB[2]).toFixed(5);
    // s750 米白区（zone 图 B 通道=255）：门口出入石板路，平滑纯色、不露砖纹。
    //   默认色取用户截图广场石板采样 RGB(226,223,218)；?creamcolor=226,223,218 可微调免重新构建。
    let CREAM_RGB = [226, 223, 218];
    try {
      const cc = new URLSearchParams(location.search).get('creamcolor');
      if (cc) {
        const p = cc.split(',').map(Number);
        if (p.length === 3 && p.every((v) => Number.isFinite(v) && v >= 0 && v <= 255)) CREAM_RGB = p;
      }
    } catch { /* ignore */ }
    const CR = srgb2lin(CREAM_RGB[0]).toFixed(5);
    const CG = srgb2lin(CREAM_RGB[1]).toFixed(5);
    const CB = srgb2lin(CREAM_RGB[2]).toFixed(5);

    // 找白板网格
    const grounds: THREE.Mesh[] = [];
    this.modelRoot.traverse((child) => {
      if (child.name === 'Ground_Base' && (child as THREE.Mesh).isMesh) {
        grounds.push(child as THREE.Mesh);
        this.groundBaseMesh = child as THREE.Mesh;
      }
    });
    if (!grounds.length) {
      console.warn('[MapScene] 白板接地处理：未找到 Ground_Base');
      return;
    }

    /**
     * s711：地面几何裁剪按材质分组，解决「绿点/砖条要收紧、广场铺装要放宽」的冲突。
     * 仍保持 opaque discard，不引入半透明混合，与离屏 RT 消闪修复完全隔离。
     * - 草地/路缘组：用紧边遮罩，裁掉路外绿点与越界草皮；
     * - 铺装/广场组：用宽松遮罩，保留校门广场与道路转弯处的有效铺装，避免坑洞。
     */
    const sharedRootInvU = { value: new THREE.Matrix4() };
    this.groundClipRootInv = sharedRootInvU.value;
    const applyGroundClip = (
      clipTex: THREE.Texture,
      cut: number,
      names: string[],
      groupKey: string,
      zoneTex?: THREE.Texture | null,
    ): void => {
      if (!this.modelRoot) return;
      const isGroundClipMat = (n: string) => names.some((k) => (k.startsWith('=') ? n === k.slice(1) : n.includes(k)));
      const rootInvU = sharedRootInvU;
      let clipCount = 0;
      const clipRoot = this.modelRoot;
      clipRoot.traverse((c) => {
        const mesh = c as THREE.Mesh;
        if (!mesh.isMesh) return;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m0 of mats) {
          const mat = m0 as THREE.MeshStandardMaterial;
          if (!mat || !mat.isMeshStandardMaterial || mat.userData.groundClip) continue;
          if (!isGroundClipMat(mat.name || '')) continue;
          mat.userData.groundClip = true;
          clipCount++;
          // s792：是否为草皮(带 zone 纹理)组——米白区保留草皮并就地染米白。
          const creamMode = !!zoneTex;
          const prevClip = mat.onBeforeCompile;
          mat.onBeforeCompile = (shader, renderer) => {
            if (prevClip) prevClip(shader, renderer);
            shader.vertexShader = 'uniform mat4 uRootWorldInv;\nvarying vec2 vClipUv;\n' + shader.vertexShader;
            shader.vertexShader = shader.vertexShader.replace(
              '#include <begin_vertex>',
              `#include <begin_vertex>
               vec4 gcRoot = uRootWorldInv * modelMatrix * vec4(transformed, 1.0);
               vClipUv = vec2(gcRoot.x / 736.0 + 0.5, 0.5 - gcRoot.z / 784.0);`,
            );
            // s792：草皮层米白处理。填米白时 clip 图该处写黑→草皮被 discard→露出底下白板染米白，
            //   破口边缘锯齿+绿白犬牙交错=用户看到的灰绿毛边。根治：米白区(zone.b>0.5)保留草皮，
            //   并把草皮自身染成米白——边缘变成同层颜色硬切，无破口无灰缝。
            shader.fragmentShader =
              'uniform sampler2D uGroundMask;\n' +
              (creamMode ? 'uniform sampler2D uZoneMask;\n' : '') +
              'varying vec2 vClipUv;\n' + shader.fragmentShader;
            shader.fragmentShader = shader.fragmentShader.replace(
              '#include <alphamap_fragment>',
              `#include <alphamap_fragment>
               ${creamMode ? 'float creamW = step(0.5, texture2D(uZoneMask, vClipUv).b);' : 'float creamW = 0.0;'}
               if (texture2D(uGroundMask, vClipUv).g < ${cut.toFixed(2)} && creamW < 0.5) discard;`,
            );
            if (creamMode) {
              shader.fragmentShader = shader.fragmentShader.replace(
                '#include <colorspace_fragment>',
                `gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(${CR}, ${CG}, ${CB}), creamW);
                 #include <colorspace_fragment>`,
              );
              shader.uniforms.uZoneMask = { value: zoneTex };
            }
            shader.uniforms.uGroundMask = { value: clipTex };
            shader.uniforms.uRootWorldInv = rootInvU;
          };
          mat.customProgramCacheKey = () => `groundClip_v4cream_${groupKey}_${creamMode ? 1 : 0}_${cut.toFixed(2)}`;
          mat.needsUpdate = true;
        }
      });
      console.info(`[MapScene] 地面几何轮廓裁剪[${groupKey}]：注入 ${clipCount} 个材质，cut=${cut.toFixed(2)}`);
    };

    // 加载校园轮廓遮罩（纯黑白 PNG：白=校园内显示底板，黑=透明露出底图，边缘灰阶过渡）
    const loader = new THREE.TextureLoader();
    loader.setCrossOrigin('anonymous');
    loader.load(
      maskUrl,
      (maskTex) => {
        // WebGL1 下 NPOT 贴图必须 ClampToEdge + LinearFilter（不可 mipmap/repeat）
        maskTex.wrapS = THREE.ClampToEdgeWrapping;
        maskTex.wrapT = THREE.ClampToEdgeWrapping;
        maskTex.minFilter = THREE.LinearFilter;
        maskTex.magFilter = THREE.LinearFilter;
        maskTex.generateMipmaps = false;
        // 遮罩是灰度图，用 G 通道（three alphaMap 惯例）
        this.groundMaskTexture = maskTex;

        for (const mesh of grounds) {
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const m0 of mats) {
            const mat = m0 as THREE.MeshStandardMaterial;
            if (!mat || !mat.isMeshStandardMaterial || mat.userData.groundFinish) continue;
            mat.userData.groundFinish = true;

            // ✅ 透明 + alphaTest 丢弃全透明 + 不写深度：
            //  - transparent：轮廓外 alpha=0 才可能露出高德底图（不透明物体会盖住底图）；
            //  - alphaTest：alpha<阈值直接 discard，避免大面积半透明在离屏 RT 双重混合闪烁；
            //  - depthWrite=false：半透明底板不写深度，不会挡住高德地名标注（底图覆盖物在其上层绘制）；
            //  - side=DoubleSide：俯视/斜视都能看到裁剪轮廓。
            mat.transparent = true;
            // s715：草地底色层——白板 opacity=1，靠 campus_grass_fill 遮罩 + alphaTest 控制显隐：
            //   遮罩白区(草地该在的地方) → 显示并染草地色，填实裸区；黑区 → discard 露底图/铺装。
            // A/B：?groundfill=0 恢复 opacity=0（白板全透明、裸区露底图）；?groundbrick=1 显示原白砖。
            mat.opacity = grassFill ? 1 : 0;
            mat.alphaTest = alphaCut;
            mat.depthWrite = false;
            mat.side = THREE.DoubleSide;

            const prev = mat.onBeforeCompile;
            mat.onBeforeCompile = (shader, renderer) => {
              if (prev) prev(shader, renderer);
              // 顶点：用局部坐标重算遮罩 UV。白板顶点局部 x/z∈[-0.5,0.5]，
              // 而 TEXCOORD_0 被砖纹平铺放大（0~16），不能直接用。
              shader.vertexShader = 'varying vec2 vMaskUv;\n' + shader.vertexShader;
              shader.vertexShader = shader.vertexShader.replace(
                '#include <begin_vertex>',
                `#include <begin_vertex>
                 vMaskUv = vec2(position.x + 0.5, 0.5 - position.z);`,
              );
              // 片元：采样遮罩。
              //  s716 分区遮罩 campus_zone.png：R=砖块区(显示/不染色)，G=草地区(显示/染绿)，黑=透明。
              //  s750 新增 B=米白区(门口石板路)：平滑染成 CREAM_RGB 纯色，不露砖纹。
              //    maskA=max(R,G)；染色注入点重新采样遮罩 G 通道作草地权重（砖区 G=0→不染色→露白砖）。
              //    ⚠ varying 在 fragment 只读，不能用它传权重；必须在片元里重新 texture2D 采样。
              //  旧灰度遮罩(grass_fill/hybrid)：仍用 G 通道作 alpha，草地权重恒为 1（由 GROUND_BLEND 控制）。
              const zoneMode = maskUrl.indexOf('campus_zone') >= 0;
              shader.fragmentShader = 'uniform sampler2D uGroundMask;\nvarying vec2 vMaskUv;\n' + shader.fragmentShader;
              shader.fragmentShader = shader.fragmentShader.replace(
                '#include <alphamap_fragment>',
                `#include <alphamap_fragment>
                 vec4 mz = texture2D(uGroundMask, vMaskUv);
                 float maskA = ${zoneMode ? 'max(max(mz.r, mz.g), mz.b)' : 'mz.g'};
                 diffuseColor.a *= maskA;`,
              );
              // 轮廓内白板染成底图色（与高德浅绿一致），再经 alpha 裁剪后露出底图。
              // 🔴 关键：必须注入在 <colorspace_fragment> 【之前】的线性空间。
              //   之前注入在其后（sRGB 空间）时：离屏 RT 默认 NoColorSpace，场景渲进 RT 时
              //   <colorspace_fragment> 是 no-op，sRGB 染色值被当线性值存进 RT；静止帧 blit 时
              //   才做 linear→sRGB 编码 → 0.706 被提亮成 0.859(219)，而活动帧直绘直接输出 180。
              //   静止「贴图帧」与活动「直绘帧」交替 → 琴剑楼底部大片地面绿光闪烁。
              //   改到线性空间染色后，两条路径都用同一线性目标色，各自的颜色空间转换由各自
              //   路径完成，最终 sRGB 输出一致 → 不再闪。
              shader.fragmentShader = shader.fragmentShader.replace(
                '#include <colorspace_fragment>',
                `float zoneGrassW = ${zoneMode ? 'step(0.5, mz.g)' : '1.0'};
                 // s793 硬边：草色染色权重原为 G 通道软值(0~1)，经纹理线性插值后在草→砖/草→米白
                 //   边界渗出一圈灰绿糊边——这就是"变砖/填米白周围都有糊状阴影"的根因。
                 //   改 step(0.5) 与米白/alphaTest 同款硬切：边界变成同层颜色硬切，糊边消失。
                 float zoneBlend = ${GROUND_BLEND.toFixed(3)} * zoneGrassW;
                 gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(${GR}, ${GG}, ${GB}), zoneBlend);
                 ${zoneMode ? `float zoneCreamRaw = mz.b;
                 // s791 硬边：B 通道经纹理线性插值后边缘是 0~1 软值，直接 mix 会与草色混出一圈灰绿晕。
                 // 改成 step 阈值开关——过半即纯米白、不过半即不上色，糊边消失（代价是边缘略锯齿）。
                 float zoneCreamW = step(0.5, zoneCreamRaw);
                 gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(${CR}, ${CG}, ${CB}), zoneCreamW);` : ''}
                 #include <colorspace_fragment>`,
              );
              shader.uniforms.uGroundMask = { value: maskTex };
            };
            mat.customProgramCacheKey = () => `groundMask_v8sample1_${maskUrl.indexOf('campus_zone') >= 0 ? 'zone' : 'gray'}_${alphaCut.toFixed(2)}`;
            mat.needsUpdate = true;
          }
        }

        // s712：所有地面几何统一用同一张几何遮罩；A/B：?groundcliplegacy=1 回退旧分组。
        if (this.groundClipEnabled) {
          const groupQs = new URLSearchParams(location.search);
          // =前缀表示精确材质名；无前缀为子串匹配。
          const grassNames = ['M_Grass_Underlay', 'S525_GrassEdge', '=BK_M_Lawn_Green'];
          const fillNames = [
            'BK_M_Lawn_Green.001', 'BK_M_Lawn_Green.002', 'BK_M_Lawn_Green.003', 'BK_M_Lawn_Green.004',
            'BK_M_Lawn_Green.005', 'BK_M_Lawn_Green.006', 'BK_M_Lawn_Green.007', 'BK_M_Lawn_Green.008',
            'BK_M_Lawn_Green.009',
          ];
          const edgeNames = ['MAT_PlazaEdge'];
          const pavingNames = [
            'FlagStage_PlatformStone', 'FlagPlaza_BaseStone', 'FlagPlaza_StepStone', 'FlagPlaza_CurbStone',
            'BK_MAT_PlazaStone', 'Direct_Asphalt_Stone',
          ];
          // s712：默认所有地面几何统一用同一张几何遮罩（消除层间错位）。
          // A/B：?groundclippaving=tight 仅调试用；?groundcliplegacy=1 恢复旧分组。
          const legacy = groupQs.get('groundcliplegacy') === '1';
          // s713：默认只裁草地/草地补片——绿点、越界草皮继续清除；
          // 铺装（广场/台阶/路缘/沥青石）与广场边缘不再裁剪，彻底避免坑洞误删。
          // A/B：?groundcliplegacy=1 恢复旧「全部地面几何都裁剪」行为。
          const tightNames = legacy ? [...grassNames] : [...grassNames, ...fillNames];
          const softNames = legacy ? [...fillNames, ...edgeNames, ...pavingNames] : [];

          const configureClipTex = (tex: THREE.Texture): void => {
            tex.wrapS = THREE.ClampToEdgeWrapping;
            tex.wrapT = THREE.ClampToEdgeWrapping;
            tex.minFilter = THREE.LinearFilter;
            tex.magFilter = THREE.LinearFilter;
            tex.generateMipmaps = false;
          };
          // 🔴 s722 修复：草地几何(tight 组)必须用专用 campus_grass_clip.png（整图白=保留，
          //   仅用户圈的三块黑=discard），绝不能复用 campus_zone.png——后者砖区 R=255/G=0，
          //   若用它的 G 通道做裁剪，会把整个白砖区里的合法草地几何全部删掉（"该删不该删都删了"）。
          //   默认 campus_grass_clip 异步加载后再注入 tight 组；加载失败则回退"不裁剪"(=全白)，
          //   宁可残留也不误删合法草地。?groundclipmask= 可 A/B 覆盖。
          const applyTightWithTex = (tex: THREE.Texture): void => {
            // s792：草皮(tight)组传入 zone 纹理，米白区保留草皮并染米白（消除裁剪破口的灰绿毛边）。
            applyGroundClip(tex, clipAlphaCut, tightNames, 'tight', this.groundMaskTexture);
            this.scheduleRender();
          };
          if (clipMaskUrl === maskUrl) {
            applyTightWithTex(maskTex);
            applyGroundClip(maskTex, clipAlphaCut, softNames, 'soft');
          } else {
            const clipLoader = new THREE.TextureLoader();
            clipLoader.setCrossOrigin('anonymous');
            clipLoader.load(
              clipMaskUrl,
              (clipTex) => {
                configureClipTex(clipTex);
                this.groundClipMaskTexture = clipTex;
                applyTightWithTex(clipTex);
                applyGroundClip(clipTex, clipAlphaCut, softNames, 'soft');
                this.tryStartGroundAnnotator();
              },
              undefined,
              (err) => {
                // 加载失败不回退 zone 遮罩（会误删合法草地），保留草地几何原样。
                console.warn('[MapScene] 草地裁剪图加载失败，跳过草地几何裁剪', err);
              },
            );
          }
        }
        this.scheduleRender();
        // eslint-disable-next-line no-console
        console.info(`[MapScene] 白板遮罩已加载：${maskUrl}，found=${grounds.length}，alphaTest=${alphaCut}，depthWrite=false，轮廓外透出底图`);
        this.tryStartGroundAnnotator();
      },
      undefined,
      (err) => {
        console.warn('[MapScene] 白板遮罩加载失败，保留原白板', err);
      },
    );
  }

  private placeModelAtAnchor(): void {
    if (!this.modelRoot) return;

    // 可选：以模型包围盒中心为原点重新居中。
    // 关键：必须平移「几何本身」(geometry.translate)，不能只改 modelRoot.position——
    // 因为后面 position 会被 anchorWorld 整体覆盖，若只改 position 做居中会被抹掉，
    // 导致几何中心并不在原点：一旦模型在建模软件里不是以原点为中心（CAD/BIM 常以真实坐标为原点），
    // 旋转与定位都会围绕偏离建筑中心的「原点」进行，模型被甩到锚点远处、半进半出视野。
    if (this.config.recenterModel) {
      this.modelRoot.updateMatrixWorld(true);
      // 只统计「可见网格」：nodeFilter 隐藏的杂物（如被挪到 (1000,0,-1000) 的 Entrance_Door_2）
      // 仍是 modelRoot 子树的一员，Box3.setFromObject 不看 visible，会把包围盒中心撑偏 400+ 米。
      const box = this.visibleModelBox();
      if (box && !box.isEmpty()) {
        // 只做「水平居中 + 底面落地」：绝不能把整个包围盒中心搬原点，否则建筑底面被压到地面以下 → 模型「钻到地图底部」。
        // 局部坐标下 Y 为高度方向（modelRotation[90°,0,0] 会把它转到世界 Z 向上），
        // 故仅平移 X/Z 使水平中心对齐原点，并把底面(minY)抬到 y=0，旋转后即立于地面 z=0。
        const cx = (box.min.x + box.max.x) / 2;
        const cz = (box.min.z + box.max.z) / 2;
        const minY = box.min.y;
        const worldDelta = new THREE.Vector3(-cx, -minY, -cz);
        const inv = new THREE.Matrix3();
        this.modelRoot.traverse((o) => {
          const mesh = o as THREE.Mesh;
          if (mesh.isMesh && mesh.geometry) {
            // 关键：烘焙进几何的位移必须先除掉该 mesh 的节点缩放（linear matrixWorld 的逆）。
            // 否则带大缩放的节点（如 Ground_Base 的 780×1×800）会把位移放大数百倍，
            // 地面被甩到几十万米外 —— 表现为「导出模型看不到底图」。
            inv.setFromMatrix4(mesh.matrixWorld).invert();
            const t = worldDelta.clone().applyMatrix3(inv);
            mesh.geometry.translate(t.x, t.y, t.z);
          }
        });
        // 几何已水平居中且底面落地，重置 position 以便后续统一在锚点定位
        this.modelRoot.position.set(0, 0, 0);
        this.modelRoot.updateMatrixWorld(true);
      }
    }

    // 坐标轴旋转（Y-up → Z-up 等）
    const [rx, ry, rz] = this.config.modelRotation;
    this.modelRoot.rotation.set(
      THREE.MathUtils.degToRad(rx),
      THREE.MathUtils.degToRad(ry),
      THREE.MathUtils.degToRad(rz),
    );

    this.modelRoot.position.set(this.anchorWorld.x, this.anchorWorld.y, this.anchorWorld.z);
    // 地图 zoom 减小 n 级 → 模型 scale ×2^n 补偿，保持模型屏幕大小不变
    this.modelRoot.scale.setScalar(this.config.modelScale * this.modelScaleComp);
    this.modelRoot.updateMatrixWorld(true);

    // 应用（叠加）校准微调量
    this.applyCalibration();
    this.freezeModelMatrices();
    // 调试辅助：把实例暴露到 window，便于外部 Playwright 排查场景状态（不影响正常功能）
    if (typeof window !== 'undefined') {
      (window as unknown as { __map: unknown }).__map = this;
      const w2 = window as unknown as { __maps?: unknown[] };
      (w2.__maps = w2.__maps || []).push(this);
      // s722：控制台地面诊断探针，随游戏打包，开发/线上通用。
      //   用法：groundProbe.box(60,100,-30,20) / .grid() / .help()
      installGroundProbe(this as unknown as Parameters<typeof installGroundProbe>[0]);
    }
  }

  /**
   * 把主方向光的阴影相机对齐到模型实际位置。
   * 模型经 placeModelAtAnchor 放在 anchorWorld（远离世界原点），而 DirectionalLight 的 target 默认在原点，
   * 若不修正，阴影正交视锥会以原点为中心、覆盖不到建筑，导致阴影为错乱的暗斑甚至整片压暗。
   * 这里把光源 target 设到模型包围盒中心并加入场景图，使 ±500 的视锥正确罩住整片校园。
   */
  private fitShadowToModel(): void {
    if (!this.dirLight || !this.modelRoot) return;
    // 同 placeModelAtAnchor：只统计可见网格，避免被隐藏的远处杂物把阴影相机中心带偏
    const box = this.visibleModelBox() ?? new THREE.Box3().setFromObject(this.modelRoot);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    this.dirLight.target.position.copy(center);
    this.scene?.add(this.dirLight.target);
    this.dirLight.target.updateMatrixWorld(true);
    // 视锥已设为 ±500 宽，足以覆盖本场景；更新一次让投影矩阵生效
    this.dirLight.shadow.camera.updateProjectionMatrix();
    if (this.renderer?.shadowMap) this.renderer.shadowMap.needsUpdate = true;
  }

  /**
   * 按相机到模型的实时距离自适应淡雾的 near/far。
   *
   * 为什么不能写死：模型水平尺度 ~700m，但相机随缩放/俯仰在 200~2300m 间大幅移动（实测 default 629m、
   * 俯视 692m、近景 228m、远景 1799m）。固定雾距会出现「拉近完全没雾、拉远整片白」的跳变。
   * 这里每次视角变化都用模型包围盒 8 角点到相机的真实距离重算：
   *   near = 最近角点距离（最近处完全无雾，保证眼前楼栋清晰）
   *   far  = 最近 + 纵深/amount（最远角点处雾因子 = amount，只是略微发白）
   * 于是不论怎么缩放/俯仰，雾始终从"眼前清晰"平滑过渡到"远处略白"。
   *
   * 用 three 线性雾（Fog）：片元 shader 把颜色 mix 向雾色，只改 rgb、不改 alpha，
   * 因此白板遮罩轮廓外（alpha=0）仍透出底图，不被雾封死。
   */
  private refreshFog(): void {
    if (!this.scene || !this.camera || !this.scene.fog || !this.modelRoot) return;
    // 模型包围盒角点缓存一次即可（模型放置后形状固定，校准只改 modelRoot 变换）
    if (!this.fogCorners) {
      const box = this.visibleModelBox() ?? new THREE.Box3().setFromObject(this.modelRoot);
      if (box.isEmpty()) return;
      const corners: THREE.Vector3[] = [];
      for (const x of [box.min.x, box.max.x]) {
        for (const y of [box.min.y, box.max.y]) {
          for (const z of [box.min.z, box.max.z]) corners.push(new THREE.Vector3(x, y, z));
        }
      }
      this.fogCorners = corners;
    }
    let dMin = Infinity;
    let dMax = 0;
    const cam = this.camera.position;
    for (const c of this.fogCorners) {
      const d = c.distanceTo(cam);
      if (d < dMin) dMin = d;
      if (d > dMax) dMax = d;
    }
    if (!Number.isFinite(dMin) || dMax <= dMin) return;
    const fog = this.scene.fog as THREE.Fog;
    const near = Math.max(1, dMin - (dMax - dMin) * 0.08); // 最近处留一点余量，确保零雾
    fog.near = near;
    fog.far = near + (dMax - near) / Math.max(0.01, this.fogAmount);
  }

  /**
   * 冻结模型子树的本地矩阵自动更新：GLB 放置完成后变换永不变化（校准只改 modelRoot 自身），
   * 关闭子节点的 matrixAutoUpdate 后，每帧 updateMatrixWorld 只遍历、不再对每个节点做
   * 四元数→矩阵的合成运算——几百个节点的场景上这是每帧一笔可观的纯 CPU 开销。
   * 校准仍可用：modelRoot 自身保持自动更新，applyCalibration 的 updateMatrixWorld(true) 会强制重算。
   */
  private freezeModelMatrices(): void {
    if (!this.modelRoot) return;
    this.modelRoot.traverse((o) => {
      if (o !== this.modelRoot) o.matrixAutoUpdate = false;
    });
    this.modelRoot.updateMatrixWorld(true);
  }

  /**
   * 把当前 calibration 增量叠加到模型变换上（在 config 基础定位之上）。
   * 仅在模型已加载（modelRoot 存在）时生效；可在运行时实时调用以实现「拖滑块即时预览」。
   */
  private applyCalibration(): void {
    if (!this.modelRoot) return;
    const c = this.calibration;

    // 朝向：config.modelRotation[2]（Z 分量 = 绕竖直轴，即正北对齐）叠加微调量
    const [rx, ry, rz] = this.config.modelRotation;
    this.modelRoot.rotation.set(
      THREE.MathUtils.degToRad(rx),
      THREE.MathUtils.degToRad(ry),
      THREE.MathUtils.degToRad(rz + c.rotationZ),
    );

    // 平移：锚点世界坐标叠加 东向/北向/高程 微调（单位均为米，与 config.anchorOffset 同坐标系）
    this.modelRoot.position.set(
      this.anchorWorld.x + c.offsetX,
      this.anchorWorld.y + c.offsetY,
      this.anchorWorld.z + c.elevation,
    );

    // 缩放：config.modelScale × 校准倍率 × 地图视野补偿（zoom 减小 n 级 → ×2^n，保持屏幕大小）
    this.modelRoot.scale.setScalar(this.config.modelScale * c.scale * this.modelScaleComp);
    this.modelRoot.updateMatrixWorld(true);
    this.refreshBuildingBoxes(); // 校准后重建建筑 AABB，保证悬停粗筛与模型位置同步
    this.fogCorners = null; // 模型变换变了：淡雾角点缓存失效，下次渲染重算
    this.modelPanBounds = null; // 模型 scale/位置变了：拖动边界需按新 bbox 重算
    this.modelPanBoundsWorld = null;
    this.panGuardWall = null;
    this.panRectBase = null; // 连带清除当前边界，下次 applyPanLimit 用新几何重建
    this.markDirty();
  }

  /** 重建各建筑的世界 AABB（校准/加载后调用），供悬停拾取做廉价粗筛，避免全模型 raycast */
  private refreshBuildingBoxes(): void {
    if (!this.modelRoot) {
      this.buildingBoxes = [];
      return;
    }
    this.modelRoot.updateMatrixWorld(true);
    const boxes: { obj: THREE.Object3D; box: THREE.Box3 }[] = [];
    for (const name of this.buildingNames) {
      const obj = this.modelRoot.getObjectByName(name);
      if (!obj) continue;
      boxes.push({ obj, box: new THREE.Box3().setFromObject(obj) });
    }
    this.buildingBoxes = boxes;
  }

  // -------------------------------------------------------------------------
  // 常驻楼栋名称标签（无需悬停即显示）
  // -------------------------------------------------------------------------
  private ensureLabelStyle(): void {
    if (this.labelStyleInjected) return;
    if (document.getElementById('bld-labels-style')) {
      this.labelStyleInjected = true;
      return;
    }
    const style = document.createElement('style');
    style.id = 'bld-labels-style';
    // 标签为纯展示 DOM（pointer-events:none），坐标由 render() 每帧用相机投影写入。
    style.textContent =
      // ⚠️ 去掉 will-change:transform：它会把标签提升为 GPU 合成层，合成层上的文字只能用
      // 灰度抗锯齿（非次像素），拖动时发虚；改回 left/top 定位 + 静态 translate 锚点，
      // 文字走次像素抗锯齿更清晰，且位置仍每帧更新（无 32ms 节流 → 无重影）。
      // 建筑标签清晰度优化：字号 12→13、字重 400→600，底色加深提升白字对比度；
      // 单独覆盖为次像素抗锯齿——全局 styles.css 的 antialiased 是灰度抗锯齿，会把
      // 小字笔画抹细发虚，这里只针对本标签覆盖回 subpixel（不动其它任何文字/UI）。
      // 仅改样式，不影响定位链路、GLB、渲染路径。
      '.bld-label{position:absolute;transform:translate(-50%,-100%);pointer-events:none;' +
      'font-size:13px;font-weight:600;line-height:1;padding:3px 7px;border-radius:6px;white-space:nowrap;' +
      '-webkit-font-smoothing:subpixel-antialiased;' +
      'background:rgba(17,24,39,.88);color:#fff;border:1px solid rgba(255,255,255,.18);' +
      'box-shadow:0 1px 4px rgba(0,0,0,.4);user-select:none;' +
      'z-index:5;font-family:inherit}' +
      '.bld-label::after{content:"";position:absolute;left:50%;top:100%;transform:translateX(-50%);' +
      'border:5px solid transparent;border-top-color:rgba(17,24,39,.88)}' +
      '.bld-label--active{background:rgba(37,99,235,.92);border-color:#fff;font-weight:600}' +
      '.bld-label--hidden{display:none}';
    document.head.appendChild(style);
    this.labelStyleInjected = true;
  }

  private createLabelLayer(): void {
    if (this.labelLayer) return;
    const layer = document.createElement('div');
    layer.className = 'bld-label-layer';
    layer.style.position = 'absolute';
    layer.style.inset = '0';
    layer.style.overflow = 'hidden';
    layer.style.pointerEvents = 'none';
    layer.style.zIndex = '4';
    // 首帧门控：初始隐藏，待模型第一次真正渲染上屏后再显示（见 tryNotifyFirstFrame）
    layer.style.visibility = 'hidden';
    this.container.appendChild(layer);
    this.labelLayer = layer;
  }

  /** 为每个建筑节点创建一枚常驻标签，并缓存其世界锚点（楼栋顶端中心） */
  private buildBuildingLabels(): void {
    if (!this.modelRoot) return;
    this.ensureLabelStyle();
    this.createLabelLayer();
    for (const l of this.buildingLabels) l.el.remove();
    this.buildingLabels = [];
    this.modelRoot.updateMatrixWorld(true);
    const aliases = this.config.buildingNameAliases || {};
    // 调试开关：URL 带 ?nodeids=1 时标签显示 GLB 原始节点号，用于核对「目视楼栋 ↔ 节点编号」映射
    const debugNodeIds = typeof location !== 'undefined' &&
      new URLSearchParams(location.search).has('nodeids');
    for (const node of this.buildingNames) {
      const obj = this.modelRoot.getObjectByName(node);
      if (!obj) continue;
      const el = document.createElement('div');
      el.className = 'bld-label';
      const display = debugNodeIds ? `节点${node}` : (aliases[node] ?? node);
      el.textContent = display;
      el.dataset.node = node;
      this.labelLayer!.appendChild(el);
      this.buildingLabels.push({ node, display, obj, anchor: new THREE.Vector3(), el });
    }
    this.rebuildLabelAnchors();
    this.labelsDirty = true;
    this.updateBuildingLabels();
    // 首帧门控：标签层已创建并定位，但等模型首帧真正渲染上屏后才显示（见 tryNotifyFirstFrame）
    this.labelsPendingFirstFrame = !this.firstFrameNotified;
    if (this.labelsPendingFirstFrame && this.labelLayer) this.labelLayer.style.visibility = 'hidden';
  }

  /**
   * 重算每枚标签的世界锚点（模型放置 / 校准位移后需重算）。
   *
   * 做法：对每栋楼（节点对象 entry.obj）遍历其整棵子树，找出「世界包围盒体积最大」
   * 的那个 mesh 作为该楼的主楼体，把标签钉在该 mesh 的水平中心 + 楼顶高度。
   *
   * 为什么取最大 mesh 而不是整棵子树包围盒：
   * 个别楼栋节点在 Blender 里混入了极小（甚至被误放的）子网格——例如某个小方块装饰。
   * 若用 setFromObject(整棵子树) 求包围盒，会把远处真楼和这个偶发小方块一起框进去，
   * 中心落到两者之间的空地，标签就「飘」到楼外了。取体积最大的主楼体可免疫这种干扰，
   * 标签永远钉在真正的楼身上。这也顺带解决了「教学楼(2) 的标签被误建小方块带偏」的问题。
   * 仍可用 config.buildingLabelOffsets[node] = [dx, dy] 做最终微调。
   */
  private rebuildLabelAnchors(): void {
    if (!this.modelRoot) return;
    this.modelRoot.updateMatrixWorld(true);
    for (const entry of this.buildingLabels) {
      // 选子树下「世界包围盒体积最大」的 mesh 作为主楼体（忽略偶尔混入的极小/误放子网格）
      let best: THREE.Box3 | null = null;
      let bestVol = -1;
      entry.obj.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh || !mesh.geometry) return;
        const b = new THREE.Box3().setFromObject(mesh);
        if (b.isEmpty()) return;
        const s = b.getSize(new THREE.Vector3());
        const v = s.x * s.y * s.z;
        if (v > bestVol) {
          bestVol = v;
          best = b;
        }
      });
      const anchor = new THREE.Vector3();
      if (!best) {
        entry.obj.getWorldPosition(anchor);
      } else {
        const b = best as THREE.Box3;
        const c = b.getCenter(new THREE.Vector3());
        anchor.set(c.x, c.y, b.max.z); // 钉在楼顶高度
      }
      const off = this.config.buildingLabelOffsets?.[entry.node];
      if (off) {
        anchor.x += off[0] ?? 0;
        anchor.y += off[1] ?? 0;
      }
      entry.anchor.copy(anchor);
    }
  }

  /** 每帧（或视角/选中变化时）把标签投影到屏幕并定位；密集时做简单纵向去重叠 */
  private updateBuildingLabels(): void {
    if (!this.labelLayer || this.buildingLabels.length === 0 || !this.camera) return;
    if (!this.labelsDirty && this.lastViewSig === this.lastLabelSig) return;
    // ⚠️ 去掉此前的 32ms 节流（标签原来只有 30fps，而模型每帧 60fps）：
    // 快速拖动时标签位置落后模型 1~2 帧，视觉上就是「标注重影、快时糊慢时清晰」。
    // 现每帧跟随相机彻底消除重影；定位用 left/top（非合成层、文字次像素抗锯齿更清晰），
    // 且「变化才写」使静止帧零 DOM 写入。去重叠仍是 O(n²) 但 n≈36。
    this.lastLabelSig = this.lastViewSig;
    this.labelsDirty = false;

    // ⚠️ 容器尺寸只读一次。此前循环里每枚标签都调 projectToScreen()，其内部要读
    // clientWidth/clientHeight；循环中又穿插 classList/style 写入，构成典型的
    // 「读-写交替 layout thrash」——拖动时每帧强制浏览器重排几十次，是卡顿的一大来源。
    const W = this.container.clientWidth || 1;
    const H = this.container.clientHeight || 1;
    const margin = 24;
    const v = new THREE.Vector3();
    const placements: Array<{ entry: BuildingLabel; x: number; y: number }> = [];
    for (const entry of this.buildingLabels) {
      v.copy(entry.anchor).project(this.camera);
      if (v.z > 1 || v.z < -1) {
        entry.el.classList.add('bld-label--hidden');
        continue;
      }
      const x = (v.x * 0.5 + 0.5) * W;
      const y = (-v.y * 0.5 + 0.5) * H;
      if (x < -margin || x > W + margin || y < -margin || y > H + margin) {
        entry.el.classList.add('bld-label--hidden');
        continue;
      }
      placements.push({ entry, x, y });
    }

    // 由下往上放置（y 大者优先），与已放置标签过近则隐藏（选中楼栋始终保留）
    placements.sort((a, b) => b.y - a.y);
    const shown: Array<{ x: number; y: number }> = [];
    const MIN_DX = 80;
    const MIN_DY = 18;
    for (const p of placements) {
      const active = p.entry.node === this.selectedBuildingName;
      let hidden = false;
      if (!active) {
        for (const s of shown) {
          if (Math.abs(s.x - p.x) < MIN_DX && Math.abs(s.y - p.y) < MIN_DY) {
            hidden = true;
            break;
          }
        }
      }
      if (hidden) {
        p.entry.el.classList.add('bld-label--hidden');
        continue;
      }
      shown.push({ x: p.x, y: p.y });
      p.entry.el.classList.remove('bld-label--hidden');
      p.entry.el.classList.toggle('bld-label--active', active);
      // 用 left/top 整数像素定位（配合 CSS 静态 translate(-50%,-100%) 把底边中心钉在楼顶）：
      // 不设 will-change 时标签不是合成层，文字走次像素抗锯齿、拖动不发虚。
      // 每帧都算但「变化才写」，静止帧零 DOM 写入；absolute 元素改 left/top 只重排自身，开销极小。
      const left = `${Math.round(p.x)}px`;
      const top = `${Math.round(p.y)}px`;
      if (p.entry.el.style.left !== left) p.entry.el.style.left = left;
      if (p.entry.el.style.top !== top) p.entry.el.style.top = top;
    }
  }

  /** 设置当前选中楼栋（高亮其常驻标签）。node 为空字符串表示取消选中。 */
  setSelectedBuilding(node: string): void {
    if (this.selectedBuildingName === node) return;
    this.selectedBuildingName = node || '';
    this.labelsDirty = true; // 触发一次重排以切换 active 样式（即使视角静止）
  }

  private destroyLabels(): void {
    for (const l of this.buildingLabels) l.el.remove();
    this.buildingLabels = [];
    if (this.labelLayer) {
      this.labelLayer.remove();
      this.labelLayer = null;
    }
  }

  /** 设置/微调校准参数（增量叠加到基准，传入部分字段即可） */
  setCalibration(partial: Partial<ModelCalibration>): void {
    this.calibration = { ...this.calibration, ...partial };
    this.applyCalibration();
    // 模型位移/旋转/缩放后，标签的世界锚点需重算，否则标签仍钉在旧位置
    if (this.buildingLabels.length) this.rebuildLabelAnchors();
    this.labelsDirty = true;
    // 模型位移/旋转/缩放后，缓存的阴影图需重算一次（autoUpdate=false 时靠 needsUpdate 触发；
    // 仅阴影开启时生效，低配已关闭阴影则无操作）。
    // 用防抖取代「每次调用都重算」：拖拽滑块/模型时 setCalibration 每帧触发，若每帧都重绘阴影图
    // 会让整场景每帧双倍绘制，CPU 飙到 50%+。改为停手 120ms 后才算一次，拖拽期间复用旧阴影。
    this.scheduleShadowUpdate();
  }

  /** 阴影图重算防抖：连续校准期间不每帧重绘阴影（否则拖模型 CPU 50%+），停手后算一次即可 */
  private scheduleShadowUpdate(): void {
    if (!this.renderer?.shadowMap?.enabled) return;
    if (this.shadowUpdateTimer !== null) clearTimeout(this.shadowUpdateTimer);
    this.shadowUpdateTimer = window.setTimeout(() => {
      this.shadowUpdateTimer = null;
      if (this.renderer?.shadowMap) this.renderer.shadowMap.needsUpdate = true;
    }, 120);
  }

  /** 读取当前生效的校准参数 */
  getCalibration(): ModelCalibration {
    return { ...this.calibration };
  }

  /** 重置校准为默认值（与 config 一致） */
  resetCalibration(): void {
    this.calibration = { ...DEFAULT_CALIBRATION };
    this.applyCalibration();
  }

  /** 把当前校准量烘焙进 config 对应的「绝对定位字段」，返回可直接粘贴进 mapConfig 的片段文本 */
  exportCalibrationSnippet(): string {
    const c = this.calibration;
    const [rx, ry, rz] = this.config.modelRotation;
    const anchorOffset: [number, number] = [
      +(this.config.anchorOffset[0] + c.offsetX).toFixed(3),
      +(this.config.anchorOffset[1] + c.offsetY).toFixed(3),
    ];
    const modelRotation: [number, number, number] = [
      rx,
      ry,
      +(rz + c.rotationZ).toFixed(3),
    ];
    const modelElevation = +(this.config.modelElevation + c.elevation).toFixed(3);
    const modelScale = +(this.config.modelScale * c.scale).toFixed(4);
    return [
      `anchorOffset: [${anchorOffset[0]}, ${anchorOffset[1]}],`,
      `modelRotation: [${modelRotation[0]}, ${modelRotation[1]}, ${modelRotation[2]}],`,
      `modelElevation: ${modelElevation},`,
      `modelScale: ${modelScale},`,
    ].join('\n');
  }

  /** 从 localStorage 读取已保存的校准（按模型文件区分） */
  loadSavedCalibration(): void {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(this.calibrationKey) : null;
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<ModelCalibration>;
      this.calibration = { ...DEFAULT_CALIBRATION, ...saved };
    } catch {
      /* 解析失败则忽略，使用默认 */
    }
  }

  /** 将当前校准写入 localStorage（刷新后保持） */
  saveCalibration(): void {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(this.calibrationKey, JSON.stringify(this.calibration));
      }
    } catch {
      /* 存储不可用时静默失败 */
    }
  }

  // -------------------------------------------------------------------------
  // 交互：拾取 / 高亮
  // -------------------------------------------------------------------------
  /**
   * 悬停拾取统一入口（入参为浏览器视口像素）。
   * 由原生 pointermove 捕获阶段直接驱动，不经过高德事件代理，也不依赖 GLCustomLayer 的按需渲染回调。
   * 三级降载：位置去重（<1px 跳过）→ rAF 合帧（每帧至多一次 raycast）→ 结果去重（同楼栋内移动零后续开销）。
   */
  private queueHover(clientX: number, clientY: number): void {
    if (this.orbitMode) return; // 视角模式下不做悬停拾取（进入时已清一次高亮）
    if (this.measureMode !== 'none') {
      // 测量期间只需清除一次悬停高亮，避免高频触发 Vue 更新与 clearHighlight。
      if (!this.measureHoverCleared) {
        this.measureHoverCleared = true;
        this.lastHoverPos = null;
        this.lastHoverKey = null;
        this.callbacks.onHover?.(null);
      }
      return;
    }
    this.measureHoverCleared = false;
    // 🔴 拾取坐标参考系必须取「容器」而非 renderer.domElement：
    // 高德 GLCustomLayer 把 three 渲染进共享画布，domElement.getBoundingClientRect() 恒为 0×0
    // （top/left 恒为 0），而天空裁剪 applySkyClip() 会把容器整体上移（top=-117px）。
    // 用画布 rect 换算就会漏掉这段上移量 → 拾取射线整体偏上 117px：
    // 表现为「点 A 楼弹出 B 楼信息」「楼顶悬停不高亮」。容器 rect 才是 pick()/相机共用的参考系。
    const r = this.container.getBoundingClientRect();
    const x = clientX - r.left;
    const y = clientY - r.top;
    if (!isFinite(x) || !isFinite(y)) return;
    // 位移 < 1px 视为同位置，跳过重复拾取（避免原地抖动反复 raycast）
    if (this.lastHoverPos && Math.abs(this.lastHoverPos.x - x) < 1 && Math.abs(this.lastHoverPos.y - y) < 1) {
      return;
    }
    this.hoverLatest = { x, y };
    if (this.hoverRafScheduled) return;
    this.hoverRafScheduled = true;
    this.hoverRafId = requestAnimationFrame(() => {
      this.hoverRafScheduled = false;
      this.hoverRafId = null;
      if (this.disposed) return;
      const p = this.hoverLatest;
      if (!p) return;
      const result = this.pick(p.x, p.y);
      this.lastHoverPos = { x: p.x, y: p.y };
      // 结果去重：鼠标仍在同一栋楼（或同一片空地）上时，不再上抛 Vue 更新、
      // 不再 clearHighlight/highlight 重建材质、不再唤醒整张高德底图重绘。
      // 这是「扫楼时 CPU 飙升」与「弱机高亮滞后」的关键削减点。
      const key = result
        ? (result.isRoom ? `R:${result.room?.roomNo ?? result.name}` : `B:${result.name}`)
        : 'N';
      if (key === this.lastHoverKey) return;
      this.lastHoverKey = key;
      this.callbacks.onHover?.(result);
    });
  }

  private handleClick(e: any): void {
    if (this.measureMode !== 'none') return; // 测量时由测量点击处理，不触发拾取
    if (this.orbitMode) { this.clearHighlight(); return; } // 视角模式下左键用于改视角，不拾取建筑
    const { x, y } = this.pixelOf(e);
    this.callbacks.onSelect?.(this.pick(x, y));
  }

  private handleDoubleClick(e: any): void {
    if (this.measureMode !== 'none') return; // 测量结束由测量 dblclick 处理
    if (this.orbitMode) return; // 视角模式下双击不进入拾取
    const { x, y } = this.pixelOf(e);
    this.callbacks.onDoubleClick?.(this.pick(x, y));
  }

  private pixelOf(e: any): { x: number; y: number } {
    // 优先用原生事件相对「容器」的像素：容器 top/height 才是 pick() 的 NDC 参考系
    // （天空裁剪后容器 top=-117px、clientHeight 被加高）。绝不能用 renderer.domElement 的 rect——
    // 高德共享画布该 rect 恒为 0×0，会漏掉上移量，导致点击命中偏上、弹出另一栋楼的信息。
    const native = e?.originEvent as MouseEvent | undefined;
    if (native && typeof native.clientX === 'number') {
      const r = this.container.getBoundingClientRect();
      const x = native.clientX - r.left;
      const y = native.clientY - r.top;
      if (isFinite(x) && isFinite(y)) return { x, y };
    }
    const p = e?.pixel;
    const x = p?.x ?? p?.getX?.() ?? 0;
    const y = p?.y ?? p?.getY?.() ?? 0;
    return { x, y };
  }

  /** 根据容器内像素坐标拾取模型中的对象（含房间格子） */
  pick(px: number, py: number): PickResult | null {
    if (!this.camera) return null;
    const width = this.container.clientWidth || 1;
    const height = this.container.clientHeight || 1;
    const ndc = new THREE.Vector2((px / width) * 2 - 1, -(py / height) * 2 + 1);

    this.raycaster.setFromCamera(ndc, this.camera);

    // 候选收窄（性能优化）：先用廉价 AABB 测试，只对「射线可能穿过」的建筑做精确求交，
    // 悬停命中建筑时仅对该建筑子树求交（mesh 数大幅减少），这是把悬停 CPU 降下来的关键。
    // 但若粗筛未命中任何建筑，则回退到「整模型求交」——因为某些建筑节点可能为不含 mesh 的
    // 空 Group（其 AABB 退化），或 AABB 随校准/取景存在偏差，直接据此拒绝会漏选、导致高亮失效。
    // 回退整模型虽略增开销，但 mousemove 已节流到每帧最多一次，实际负载可控，且保证高亮 100% 正确。
    const candidates: THREE.Object3D[] = [];
    for (const { obj, box } of this.buildingBoxes) {
      if (this.raycaster.ray.intersectsBox(box)) candidates.push(obj);
    }

    const targets: THREE.Object3D[] = [];
    if (candidates.length > 0) {
      for (const c of candidates) targets.push(c); // fast path：仅命中建筑子树
    } else if (this.modelRoot) {
      targets.push(this.modelRoot); // 粗筛未命中：回退整模型，避免漏选导致高亮失效
    }
    if (this.roomGroup) targets.push(this.roomGroup);
    if (targets.length === 0) return null;

    const intersects = this.raycaster.intersectObjects(targets, true);
    if (intersects.length === 0) return null;

    for (const hit of intersects) {
      const mesh = hit.object as THREE.Mesh;
      // 拾取结果里的屏幕坐标供上层浮层（tooltip 等，挂在 .scene-shell）定位，
      // 必须换算到浮层宿主参考系；raycast 本身仍用容器坐标 px/py（见上方 NDC）。
      const overlay = this.toOverlayCoords(px, py);
      const screenX = overlay.x;
      const screenY = overlay.y;

      // 命中了房间格子
      if (mesh.userData.isRoom) {
        const room = mesh.userData.room as Room;
        return {
          object: mesh,
          target: mesh,
          name: room.roomNo,
          point: hit.point.clone(),
          lngLat: this.worldToWgs84(hit.point),
          screenX,
          screenY,
          isRoom: true,
          room,
        };
      }

      // 1) 直接命中的是「建筑节点（或其后代）」→ 返回该建筑的数字节点名
      const bObj = this.owningBuildingOf(mesh);
      if (bObj) {
        return this.makeBuildingPick(bObj, hit, px, py);
      }

      // 2) 命中的是非建筑网格（道路 / 水系 / 杂项数字节点 / 装饰等）：
      //    它们不属于任何建筑节点，按需求「不可点击、不可选中、也不显示节点信息」。
      // 直接 return null（最顶层命中优先），避免「点道路却选中建筑 / 道路处显示建筑编号」的问题。
      // （装饰网格已通过 modelNodeFilter 隐藏，本分支主要拦截仍可见的道路/杂项节点。）
      return null;
    }

    return null;
  }

  /** 构造「命中建筑」的拾取结果：名称用建筑的数字节点名（如 15），高亮对象锁定整栋楼 */
  private makeBuildingPick(
    bObj: THREE.Object3D,
    hit: THREE.Intersection,
    px: number,
    py: number,
  ): PickResult {
    const overlay = this.toOverlayCoords(px, py);
    return {
      object: bObj,
      target: bObj,
      name: bObj.name, // 显示「数字节点」，而非装饰网格名
      point: hit.point.clone(),
      lngLat: this.worldToWgs84(hit.point),
      screenX: overlay.x,
      screenY: overlay.y,
      isRoom: false,
    };
  }

  /** 从命中的 mesh 向上（含自身）查找是否属于某栋「建筑节点」 */
  private owningBuildingOf(obj: THREE.Object3D): THREE.Object3D | null {
    let cur: THREE.Object3D | null = obj;
    while (cur && cur !== this.modelRoot) {
      if (cur.name && this.buildingNames.has(cur.name)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  /**
   * 高亮对象。
   * 采用「克隆原材质 + 本色向高亮色混合（color.lerp）」策略（而非 emissive 叠加、也非替换纯色）：
   *  - 保留原材质的 side / 透明度 / 贴图，建筑细节照常可见，不会变成空洞色块；
   *  - ⚠️ 不用 emissive：烘焙材质本身多为亮白/亮黄，发光叠加会突破 1.0 被钳成整块过曝发白。
   *    color.lerp 结果恒在 [0,1]，即使原色很亮也只是「染上一层目标色」，绝不过曝。
   *
   * @param roofOnly 仅高亮「楼顶」。GLB 里每栋楼的屋顶是独立材质槽（Roof_Tier_* /
   *                 CampusRoof_Brown 等，材质名含 Roof），墙面/门窗是另外的槽。
   *                 开启后只克隆屋顶槽、其余槽保持原样，实现「鼠标移入只亮楼顶」。
   *                 点击选中等其它调用不传，仍高亮整栋楼。
   * @param intensity 本色混合比例 0~1（越大越像目标色）。悬停楼顶用 0.45、选中整栋用 0.4：
   *                 足够醒目，又不会把建筑染成纯色块。
   */
  highlight(obj: THREE.Object3D | null, color: string, roofOnly = false, intensity = 0.45): void {
    // 幂等：已是同一对象、同一范围、同一强度才跳过，避免每次 mousemove 都重复重建材质。
    // 范围或强度不同（整栋 ↔ 仅屋顶、hover ↔ 选中）必须重做，否则会被误跳过。
    if (
      obj && obj === this.highlightedObject &&
      roofOnly === this.highlightRoofOnly &&
      intensity === this.highlightIntensity
    ) return;
    this.clearHighlight();
    if (!obj) return;
    const tint = new THREE.Color(color);
    obj.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (!mesh.userData.__origMaterial) mesh.userData.__origMaterial = mesh.material;
      const orig = mesh.userData.__origMaterial;
      const origArr = Array.isArray(orig) ? orig : [orig];
      // 仅屋顶模式：材质数组里只有名字含 Roof 的槽参与高亮，其余槽保持原材质。
      // 若整栋楼的材质并非数组（单材质），则按该材质名判断——不含 Roof 就整块不高亮。
      const highlightIdx = roofOnly
        ? origArr.map((m, i) => (/roof/i.test((m as THREE.Material).name || '') ? i : -1)).filter((i) => i >= 0)
        : origArr.map((_, i) => i);
      if (highlightIdx.length === 0) return;
      // 材质克隆缓存：同一（原材质, 高亮色）组合只克隆一次，跨悬停/跨楼栋复用。
      // 低配机器上 mousemove 扫过楼群时每栋楼都要克隆整套材质，缓存后复用零克隆开销。
      const cloned = origArr.map((m, i) => {
        if (highlightIdx.indexOf(i) < 0) return m; // 非屋顶槽：原样返回
        const cacheKey = `${color}|${intensity}|${(m as THREE.Material).uuid}`;
        let c = this.highlightMatCache.get(cacheKey);
        if (!c) {
          c = (m as THREE.Material).clone();
          const anyMat = c as unknown as {
            color?: THREE.Color; emissive?: THREE.Color; emissiveIntensity?: number;
          };
          // 本色向目标色混合：结果恒在 [0,1]，亮色材质也不会过曝发白；贴图/细节全保留。
          if (anyMat.color) anyMat.color.lerp(tint, Math.min(1, Math.max(0, intensity)));
          // 关闭克隆材质上的发光，杜绝叠加过曝（烘焙材质 emissive 本就是黑，这里兜底）。
          if (anyMat.emissive) anyMat.emissive.setRGB(0, 0, 0);
          if (anyMat.emissiveIntensity !== undefined) anyMat.emissiveIntensity = 0;
          this.highlightMatCache.set(cacheKey, c);
        }
        return c;
      });
      mesh.material = Array.isArray(orig) ? cloned : cloned[0];
    });
    this.highlightedObject = obj;
    this.highlightRoofOnly = roofOnly;
    this.highlightIntensity = intensity;
    this.markDirty();
  }

  /** 清除高亮：还原原材质（缓存的高亮材质保留复用，不 dispose，随 destroy 统一释放） */
  clearHighlight(): void {
    if (!this.highlightedObject) return;
    this.highlightedObject.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (mesh.isMesh && mesh.userData.__origMaterial) {
        mesh.material = mesh.userData.__origMaterial;
        mesh.userData.__origMaterial = undefined;
      }
    });
    this.highlightedObject = null;
    this.highlightRoofOnly = false;
    this.highlightIntensity = 0;
    this.markDirty();
  }

  // -------------------------------------------------------------------------
  // 楼盘表：房间可视化
  // -------------------------------------------------------------------------

  /**
   * 在指定建筑上方生成「楼盘表」房间格子，按楼层分组，用状态色表示房间状态。
   * 网格悬浮在建筑屋顶上方，楼层切换时只显示当前楼层。
   */
  showRooms(building: THREE.Object3D, rooms: Room[]): void {
    this.clearRooms();
    if (!this.scene || rooms.length === 0) return;

    const box = new THREE.Box3().setFromObject(building);
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const footprintW = Math.max(size.x, 1);
    const footprintD = Math.max(size.y, 1);

    // 按楼层分组
    const byFloor = new Map<number, Room[]>();
    for (const r of rooms) {
      const f = r.floor ?? 1;
      if (!byFloor.has(f)) byFloor.set(f, []);
      byFloor.get(f)!.push(r);
    }
    this.roomFloors = [...byFloor.keys()].sort((a, b) => a - b);
    if (this.roomFloors.length === 0) return;

    this.roomGroup = new THREE.Group();
    const baseZ = box.max.z + this.config.roomGridOffset;
    const minFloor = this.roomFloors[0];

    for (const floor of this.roomFloors) {
      const floorRooms = byFloor.get(floor)!;
      const cols = Math.ceil(Math.sqrt(floorRooms.length));
      const rows = Math.ceil(floorRooms.length / cols);
      const cellW = footprintW / cols;
      const cellD = footprintD / rows;
      const z = baseZ + (floor - minFloor) * 0.5;

      floorRooms.forEach((room, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = center.x - footprintW / 2 + (col + 0.5) * cellW;
        const y = center.y - footprintD / 2 + (row + 0.5) * cellD;

        const color = ROOM_STATUS_CONFIG[room.status]?.deep ?? '#888888';
        const mat = new THREE.MeshStandardMaterial({
          color,
          roughness: 0.5,
          metalness: 0.1,
          emissive: 0x000000,
          emissiveIntensity: 0,
          transparent: false,  // opaque: avoid shimmer on room tiles
          opacity: 1,
        });
        const geo = new THREE.BoxGeometry(
          cellW * this.config.roomCellGap,
          cellD * this.config.roomCellGap,
          this.config.roomCellThickness,
        );
        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.set(x, y, z);
        mesh.userData.isRoom = true;
        mesh.userData.room = room;
        mesh.userData.floor = floor;
        this.roomGroup!.add(mesh);
        this.roomCellMeshes.set(room.id, mesh);
      });
    }

    this.scene.add(this.roomGroup);
    this.currentRoomFloor = minFloor;
    this.applyRoomFloorVisibility();
    this.markDirty();
  }

  /** 切换到指定楼层（只显示该楼层的房间格子） */
  setRoomFloor(floor: number): void {
    this.currentRoomFloor = floor;
    this.applyRoomFloorVisibility();
  }

  private applyRoomFloorVisibility(): void {
    this.roomCellMeshes.forEach((mesh) => {
      mesh.visible = mesh.userData.floor === this.currentRoomFloor;
    });
  }

  /** 当前楼盘表的楼层列表 */
  getRoomFloors(): number[] {
    return this.roomFloors;
  }

  /** 高亮房间格子（悬停/选中），intensity 0 表示取消 */
  highlightRoom(roomId: string | null, intensity: number): void {
    this.roomCellMeshes.forEach((mesh) => {
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (!mat.emissive) return;
      if (roomId && mesh.userData.room?.id === roomId) {
        mat.emissive.set('#ffffff');
        mat.emissiveIntensity = intensity;
      } else {
        mat.emissiveIntensity = 0;
      }
    });
    this.markDirty();
  }

  /** 分配模式：批量设置选中房间（高亮为青色），其余取消 */
  setSelectedRooms(roomIds: Set<string>): void {
    this.roomCellMeshes.forEach((mesh) => {
      const mat = mesh.material as THREE.MeshStandardMaterial;
      const id = (mesh.userData.room as Room | undefined)?.id;
      if (id && roomIds.has(id)) {
        mat.emissive.set('#22d3ee');
        mat.emissiveIntensity = 0.65;
      } else {
        mat.emissive.set('#000000');
        mat.emissiveIntensity = 0;
      }
    });
  }

  /** 更新房间状态并刷新格子颜色（分配成功后调用） */
  updateRoomStatus(roomId: string, status: Room['status']): void {
    const mesh = this.roomCellMeshes.get(roomId);
    if (!mesh) return;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    mat.color.set(ROOM_STATUS_CONFIG[status]?.deep ?? '#888888');
    if (mesh.userData.room) (mesh.userData.room as Room).status = status;
    this.markDirty();
  }

  /** 清除楼盘表可视化 */
  clearRooms(): void {
    if (this.roomGroup) {
      this.roomGroup.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.geometry?.dispose?.();
          const mat = mesh.material as any;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose?.());
          else mat?.dispose?.();
        }
      });
      this.scene?.remove(this.roomGroup);
      this.roomGroup = null;
    }
    this.roomCellMeshes.clear();
    this.roomFloors = [];
    this.hoveredRoomId = null;
    this.markDirty();
  }

  /** 是否处于楼盘表模式 */
  get isRoomMode(): boolean {
    return this.roomGroup !== null;
  }

  // -------------------------------------------------------------------------
  // 室内 3D 模型预留接口 & 室内视角
  // -------------------------------------------------------------------------

  /** 为建筑预留楼层组结构（作为将来 CAD 导入室内模型的挂载点），返回楼层组数组 */
  reserveFloorGroups(building: THREE.Object3D, floorCount: number): THREE.Group[] {
    const groups: THREE.Group[] = [];
    for (let f = 1; f <= floorCount; f++) {
      const name = `__indoor_floor_${f}`;
      let g = building.children.find((c) => c.name === name) as THREE.Group | undefined;
      if (!g) {
        g = new THREE.Group();
        g.name = name;
        g.userData.floor = f;
        building.add(g);
      }
      groups.push(g);
    }
    return groups;
  }

  /** 挂载室内 glTF/GLB 模型到指定建筑的指定楼层（预留挂载点） */
  mountIndoorModel(building: THREE.Object3D, floor: number, url: string): Promise<THREE.Object3D | null> {
    const groups = this.reserveFloorGroups(building, this.config.defaultFloorCount);
    const group = groups[floor - 1];
    if (!group) return Promise.resolve(null);

    return new Promise((resolve) => {
      const loader = new GLTFLoader();
      loader.load(
        url,
        (gltf) => {
          if (this.disposed) {
            resolve(null);
            return;
          }
          // 清空该楼层旧室内模型
          for (const old of [...group.children]) group.remove(old);
          const indoor = gltf.scene;
          indoor.name = `__indoor_floor_${floor}_model`;
          group.add(indoor);
          resolve(indoor);
        },
        undefined,
        () => resolve(null),
      );
    });
  }

  /** 双击建筑进入室内视角（保存当前视角、拉近、半透明化建筑、预留楼层组） */
  private clampPitch = (): void => {
    if (this.suppressPitchEvent || !this.map) return;
    const limit = this.config.maxPitch ?? this.config.pitch;
    const min = this.config.minPitch ?? 0;
    const p = this.map.getPitch();
    if (p > limit + 0.05 || p < min - 0.05) {
      this.suppressPitchEvent = true;
      // 第二参 true 必须给：单参 setPitch 在本环境会缓慢漂移（实测 300ms 才走一小段），
      // 带 true 才是一次性精确落位；与 setRotation(deg, true) 同类问题。
      this.map.setPitch(Math.min(Math.max(p, min), limit), true);
      Promise.resolve().then(() => { this.suppressPitchEvent = false; });
    }
  };

  private setPitchSafe = (p: number): void => {
    this.suppressPitchEvent = true;
    // 必须带 true：高德 setPitch 单参调用会缓慢漂移，拖动俯仰时会明显滞后于鼠标。
    this.map?.setPitch(p, true);
    Promise.resolve().then(() => { this.suppressPitchEvent = false; });
  };

  enterIndoorView(building: THREE.Object3D): void {
    if (!this.map) return;
    this.savedCamera = {
      zoom: this.map.getZoom(),
      center: this.map.getCenter() as [number, number],
      pitch: this.map.getPitch(),
      rotation: this.map.getRotation(),
    };

    const wp = new THREE.Vector3();
    building.getWorldPosition(wp);
    const [lng, lat] = this.worldToWgs84(wp);
    const [glng, glat] = wgs84ToGcj02(lng, lat);
    this.widenZoomForIndoor(); // 室内需放大到 zoom20 看房间细节，临时放宽上限
    this.setCenterBeyondLimit(this.config.indoorZoom, [glng, glat], false, 500);
    this.setPitchSafe(this.config.indoorPitch);

    this.reserveFloorGroups(building, this.config.defaultFloorCount);
    this.setBuildingTranslucent(building, true);
    this.indoorView = true;
    this.indoorTarget = building;
    this.markDirty(); // 材质半透明化 + 楼层分组需立即上屏（不依赖相机动画触发）
  }

  /** 退出室内视角（恢复原视角、还原建筑材质） */
  exitIndoorView(): void {
    if (this.indoorTarget) this.setBuildingTranslucent(this.indoorTarget, false);
    this.indoorView = false;
    this.indoorTarget = null;
    if (this.savedCamera && this.map) {
      const [glng, glat] = this.savedCamera.center;
      this.restoreOverviewZoomCap(); // 恢复全校缩放上限（当前 zoom20 会被自动 clamp 回落）
      this.setCenterBeyondLimit(this.savedCamera.zoom, [glng, glat], false, 500);
      this.setPitchSafe(this.savedCamera.pitch);
      this.map.setRotation(this.savedCamera.rotation);
      this.savedCamera = null;
    }
    this.markDirty(); // 材质还原需立即上屏
  }

  get isIndoorView(): boolean {
    return this.indoorView;
  }

  /** 当前量算模式（'none' 表示已结束但结果仍保留在地图上） */
  get measuringMode(): 'none' | 'distance' | 'area' {
    return this.measureMode;
  }

  // -------------------------------------------------------------------------
  // 旋转交互（工具栏「旋转」按钮 + 右下角罗盘）
  // 用户不必知道「Ctrl+拖动」这个隐藏手势：点「旋转」后左键拖动直接改地图 bearing；
  // 罗盘则随时可用——拖动罗盘转视角，单击罗盘回到初始朝向。
  // -------------------------------------------------------------------------
  /** 当前朝向（度，高德 bearing） */
  getRotation(): number {
    return Number(this.map?.getRotation?.() ?? 0);
  }

  /** 设置朝向（度）：罗盘拖动 / 回正北调用。
   *  第二参 true（isAnimate）必须给：高德 setRotation 单参调用在本环境会走一条「缓慢漂移」路径，
   *  设 77 却停在 141 且持续缓动；带 true 才是一次性精确落位。 */
  setRotation(deg: number): void {
    if (!this.map) return;
    this.map.setRotation(deg, true);
    this.markDirty();
  }

  /** 回到初始朝向（配置 initialRotation）：罗盘单击「回正北」 */
  resetRotation(): void {
    this.setRotation(this.initialRotation);
  }

  /** 统一维护地图容器的光标，所有交互状态变更点都走这里，避免三套逻辑互相覆盖：
   *  - 量算模式（含 armed 待打点）→ crosshair，明确"当前在取点"
   *  - 可拖拽（默认或视角模式）→ grab；左键按下拖拽中 → grabbing
   *  - 拖拽被禁用且非视角、非量算 → 留空（浏览器默认箭头），不误导用户以为能拖
   *  高德画布会继承容器的 cursor，实测给容器设 grab 后 hit 到的 canvas 同步变 grab。 */
  private applyContainerCursor(): void {
    const el = this.container;
    if (!el) return;
    let cursor = '';
    if (this.measureMode !== 'none') {
      cursor = 'crosshair';
    } else if (this.dragEnable || this.orbitMode) {
      cursor = this.pointerIsDown || this.orbitDrag ? 'grabbing' : 'grab';
    }
    if (el.style.cursor !== cursor) el.style.cursor = cursor;
  }

  /** 进入/退出视角模式。退出时恢复原来的拖拽开关；与量算模式互斥。 */
  setOrbitMode(on: boolean): void {
    if (!this.map || this.orbitMode === on) return;
    this.orbitMode = on;
    if (on) {
      // 禁用高德自己的拖拽/旋转手势：左键拖动全部由我们接管去改 bearing + pitch，
      // 否则同一次拖动会既平移又旋转。滚轮缩放保留（scrollWheel 不动）。
      try { this.map.setStatus({ dragEnable: false, rotateEnable: false }); } catch { /* ignore */ }
      this.bindOrbitDom();
      // 视角模式下清掉悬停高亮，避免转视角时屋顶标签跟着乱闪
      this.clearHighlight();
      this.callbacks.onHover?.(null);
      this.applyContainerCursor();
    } else {
      this.unbindOrbitDom();
      try { this.map.setStatus({ dragEnable: this.dragEnable, rotateEnable: true }); } catch { /* ignore */ }
      this.applyContainerCursor();
    }
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 视角模式 ${on ? '开启（左键拖动：左右旋转 / 上下俯仰）' : '关闭（恢复拖动平移）'}`);
  }

  get isOrbitMode(): boolean {
    return this.orbitMode;
  }

  /** 容器级 pointer 监听：视角模式下把左键拖动的两个分量同时换算成 bearing 与 pitch。
   *  用 window + 捕获阶段，pointerup 落在容器外也能正确收尾。 */
  private bindOrbitDom(): void {
    if (!this.container || this.orbitDownHandler) return;
    const inMap = (t: EventTarget | null) => t instanceof Node && this.container!.contains(t);
    this.orbitDownHandler = (e: PointerEvent) => {
      if (!this.orbitMode || e.button !== 0 || !inMap(e.target)) return;
      e.preventDefault(); // 阻止高德把这次拖动当成平移/文本选择
      this.orbitDrag = {
        startX: e.clientX,
        startY: e.clientY,
        startRotation: this.getRotation(),
        startPitch: Number(this.map?.getPitch() ?? 0),
      };
      this.applyContainerCursor();
    };
    this.orbitMoveHandler = (e: PointerEvent) => {
      if (!this.orbitDrag || !this.map) return;
      const drag = this.orbitDrag;
      // 左右分量 → 旋转；上下分量 → 俯仰。屏幕 y 向下为正：上拖(dy<0) → pitch 减小 → 更俯视。
      this.setRotation(drag.startRotation + (e.clientX - drag.startX) * MapScene.ROTATE_DEG_PER_PX);
      const min = this.config.minPitch ?? 0;
      const max = this.config.maxPitch ?? 75;
      const p = THREE.MathUtils.clamp(drag.startPitch + (e.clientY - drag.startY) * MapScene.PITCH_DEG_PER_PX, min, max);
      this.setPitchSafe(+p.toFixed(2));
      this.markDirty();
    };
    this.orbitUpHandler = () => {
      if (!this.orbitDrag) return;
      this.orbitDrag = null;
      this.applyContainerCursor();
    };
    this.container.addEventListener('pointerdown', this.orbitDownHandler, { capture: true });
    window.addEventListener('pointermove', this.orbitMoveHandler, { capture: true });
    window.addEventListener('pointerup', this.orbitUpHandler, { capture: true });
    window.addEventListener('pointercancel', this.orbitUpHandler, { capture: true });
  }

  private unbindOrbitDom(): void {
    this.orbitDrag = null;
    if (this.orbitDownHandler) {
      this.container?.removeEventListener('pointerdown', this.orbitDownHandler, { capture: true } as EventListenerOptions);
      this.orbitDownHandler = null;
    }
    if (this.orbitMoveHandler) {
      window.removeEventListener('pointermove', this.orbitMoveHandler, { capture: true });
      this.orbitMoveHandler = null;
    }
    if (this.orbitUpHandler) {
      window.removeEventListener('pointerup', this.orbitUpHandler, { capture: true });
      window.removeEventListener('pointercancel', this.orbitUpHandler, { capture: true });
      this.orbitUpHandler = null;
    }
  }

  // -------------------------------------------------------------------------
  // 视图切换（2.5D / 三维，切换后保留当前定位与朝向）
  // 2D 已按需求移除：SceneView 工具栏不再有 2D 按钮，这里也不再提供 2D 分支。
  // 2.5D 目前因缺少 2.5D 图/素材，SceneView 只保留「（待开发）」置灰占位按钮并禁用 setView 分支；
  // 此处保留 2.5D 分支实现，恢复时只需按 SceneView 占位条注释把按钮接回并删除 setView() 中的禁用判断。
  // 说明：AMap JSAPI 2.0 没有运行时的 setViewMode（仅构造参数 viewMode 支持），
  // 2.5D / 三维都运行在 3D 模式下，仅俯仰角不同（2.5D=35、三维=config.pitch）。
  // 如需恢复 2D：参数类型加回 '2d'，并加回 setViewMode('2D') / pitch=0 / rotation=0 分支。
  // -------------------------------------------------------------------------
  setMapView(mode: '2.5d' | '3d'): void {
    if (!this.map) return;
    if (this.savedCameraForMeasure) this.stopMeasure(); // 若正在测量，先退出并恢复原视角，避免残留俯视/工具高亮
    if (this.indoorView) this.exitIndoorView(); // 若在室内，先退出并恢复原视角
    const center = this.map.getCenter();
    const zoom = this.map.getZoom();
    // 兼容兜底：旧版 1.4 才有 setViewMode，2.0 不存在，故先 typeof 判断
    if (typeof this.map.setViewMode === 'function') {
      try { this.map.setViewMode('3D'); } catch { /* ignore */ }
    }
    this.setPitchSafe(mode === '2.5d' ? 35 : this.config.pitch);
    // 若朝向被手动转到 0（正北朝上），切回立体视角时恢复默认朝向
    if (this.initialRotation !== 0 && Math.abs(this.map.getRotation?.() ?? 0) < 0.01) {
      this.map.setRotation(this.initialRotation);
    }
    this.map.setZoomAndCenter(zoom, center, true);
    this.markDirty(); // 视角参数变化需立即上屏
  }

  // -------------------------------------------------------------------------
  // 量算：测距（连续打点）/ 测面（闭合多边形）
  // 关键修复：
  //  1. AMap GLCustomLayer 的 WebGL 画布会盖住地图矢量覆盖物，旧实现用
  //     AMap Polyline/Polygon 绘制，导致量算图形被 3D 模型挡住、点不到模型。
  //     现改为在 Three.js 场景内绘制（measureGroup），始终显示在模型之上。
  //  2. 旧实现用 map.on('click'/'dblclick')，事件易被 GLCustomLayer 吞掉，
  //     且禁用 doubleClickZoom 后 map 的 dblclick 不再可靠触发。现改用容器级
  //     DOM 监听 + map.containerToLngLat 取坐标，点在模型上也照样拾取；
  //     结束有三条等价路径：容器 dblclick / SceneView 引导条的「完成测量」按钮（或 Enter 键）。
  //     SceneView 在测量进行时会常驻一条操作引导条，避免用户不知道「如何结束」。
  // -------------------------------------------------------------------------
  startMeasure(mode: 'distance' | 'area'): void {
    if (!this.map || !this.scene) return;
    // 重置上一次测量（内部不恢复视角，避免切换测距/测面时视角闪回）
    this.stopMeasure(false);
    // 首次进入测量：保存当前视角并切到近正俯视。俯视下屏幕所见≈真实地面距离，
    // 让测量像拿尺子量铅笔一样直观；退出测量（清除工具）时恢复原视角。
    if (!this.savedCameraForMeasure) {
      // 高德 getCenter() 返回 LngLat 对象而非数组，必须显式归一化成元组，
      // 否则退出量算恢复视角时按 [lng, lat] 解构会直接抛 TypeError。
      const raw = this.map.getCenter() as unknown;
      const c = raw as { lng?: number; lat?: number };
      const arr = raw as unknown as number[];
      const center: [number, number] = typeof c?.lng === 'number'
        ? [c.lng, Number(c.lat)]
        : [Number(arr?.[0]), Number(arr?.[1])];
      this.savedCameraForMeasure = {
        zoom: this.map.getZoom(),
        center,
        pitch: this.map.getPitch(),
        rotation: this.map.getRotation(),
      };
      this.setPitchSafe(this.config.measurePitch ?? 5);
      this.markDirty();
    }
    this.measureMode = mode;
    this.measureReportMode = mode;
    this.measuring = true;
    this.applyContainerCursor();
    this.bindMeasureDom();
    // 测量期间禁用双击放大，避免与「双击结束」冲突（DOM dblclick 仍会触发）
    try { this.map.setStatus({ doubleClickZoom: false }); } catch { /* ignore */ }
    this.callbacks.onMeasureActive?.(true);
  }

  /** 主动结束测量（保留结果图形），与双击结束等效 */
  completeMeasure(): void {
    this.finishMeasure();
  }

  /**
   * 清除测量工具 / 退出测量。
   * @param restoreCamera 是否恢复进入测量前的视角。切换测距↔测面时内部传 false 避免视角闪回；
   *                      用户点「清除 / Esc / 结果面板×」等真正退出路径走默认值 true。
   */
  stopMeasure(restoreCamera = true): void {
    this.measuring = false;
    this.unbindMeasureDom();
    this.clearMeasureGraphics();
    this.measurePts = [];
    try { this.map?.setStatus({ doubleClickZoom: true }); } catch { /* ignore */ }
    this.measureMode = 'none';
    this.applyContainerCursor();
    this.callbacks.onMeasureUpdate?.(null);
    this.callbacks.onMeasureActive?.(false);
    if (restoreCamera) this.restoreCameraAfterMeasure();
    // 立即重绘一帧，确保清除后的画面（无线段）即时反映，不留残影
    this.requestRender();
  }

  /** 恢复进入测量前的视角（zoom/center/pitch/rotation 一并还原），无保存视角时为空操作 */
  private restoreCameraAfterMeasure(): void {
    const s = this.savedCameraForMeasure;
    this.savedCameraForMeasure = null;
    if (!s || !this.map) return;
    const [glng, glat] = s.center;
    this.setCenterBeyondLimit(s.zoom, [glng, glat], false, 500);
    this.setPitchSafe(s.pitch);
    this.setRotation(s.rotation); // 必须带 true 即时落位，单参调用会缓慢漂移
    this.markDirty();
  }

  /** 绑定容器级 DOM 事件（穿透 GLCustomLayer，可点在模型上）
   *  用 window + 捕获阶段监听，避免被高德内部 stopPropagation 拦截；
   *  并用 container.contains(target) 过滤掉工具栏等地图外区域的点击。 */
  private bindMeasureDom(): void {
    if (!this.container) return;
    const inMap = (t: EventTarget | null) => t instanceof Node && this.container!.contains(t);
    this.measureDownHandler = (e: PointerEvent) => {
      if (e.button !== 0 || !inMap(e.target)) return; // 仅地图内左键
      this.measureDownPos = { x: e.clientX, y: e.clientY, t: Date.now() };
    };
    this.measureMoveDomHandler = (e: PointerEvent) => {
      // 仅在测量进行中才显示跟随预览线，避免已完成测量在鼠标移动时出现多余预览
      if (!this.measuring || this.measurePts.length === 0 || !inMap(e.target)) return;
      // 拖动地图/模型时完全不更新预览：此时高德自身每帧都在重绘，再叠加
      // 「重建几何 + 强制整场景重绘 + 额外 map.render()」正是 CPU 直线上升的根因。
      if (e.buttons !== 0) return;
      // 未按下时也用 rAF 合并：一个动画帧最多一次几何更新
      this.scheduleMeasurePreview(e.clientX, e.clientY);
    };
    this.measureDblDomHandler = (e: MouseEvent) => {
      if (!inMap(e.target)) return;
      e.preventDefault();
      if (this.measuring) this.finishMeasure(); // 仅测量进行中才结束（空闲 armed 时不触发）
    };
    this.measureClickDomHandler = (e: MouseEvent) => {
      const down = this.measureDownPos;
      this.measureDownPos = null;
      if (!down || !inMap(e.target)) return;
      // 区分「点击打点」与「拖拽平移地图」：移动过大或按住过久视为地图操作
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      const held = Date.now() - down.t;
      if (moved > 5 || held > 600) return;
      const ll = this.pixelToGcj(e);
      if (!ll) return;
      if (!this.measuring) {
        // 工具仍选中（armed）但未在测量：视为开始一次新的同类型测量，
        // 无需再次点击工具栏按钮；点「清除」前可一直连续测量
        this.measurePts = [];
        this.measuring = true;
        this.clearMeasureGraphics();
        if (this.measureMode !== 'none') this.measureReportMode = this.measureMode;
        this.callbacks.onMeasureUpdate?.(null); // 清掉上一处测量结果面板
        this.callbacks.onMeasureActive?.(true);
      }
      this.addMeasurePoint(ll);
    };
    const opt = { capture: true } as AddEventListenerOptions;
    window.addEventListener('pointerdown', this.measureDownHandler, opt);
    window.addEventListener('pointermove', this.measureMoveDomHandler, opt);
    window.addEventListener('dblclick', this.measureDblDomHandler, opt);
    window.addEventListener('click', this.measureClickDomHandler, opt);
  }

  /** 合并一帧内的多次 pointermove：只保留最后一个坐标，下一帧增量更新一次预览线 */
  private scheduleMeasurePreview(clientX: number, clientY: number): void {
    this.measurePreviewPt = [clientX, clientY];
    if (this.measurePreviewRaf) return;
    this.measurePreviewRaf = requestAnimationFrame(() => {
      this.measurePreviewRaf = 0;
      const p = this.measurePreviewPt;
      this.measurePreviewPt = null;
      if (!p || !this.measuring || this.disposed) return;
      const ll = this.pixelToGcj({ clientX: p[0], clientY: p[1] });
      if (ll) this.updateMeasurePreview(ll);
    });
  }

  /** 取消尚未执行的预览帧（停止/重新测量时避免多余重绘） */
  private cancelMeasurePreview(): void {
    if (this.measurePreviewRaf) {
      cancelAnimationFrame(this.measurePreviewRaf);
      this.measurePreviewRaf = 0;
    }
    this.measurePreviewPt = null;
  }

  private unbindMeasureDom(): void {
    this.cancelMeasurePreview();
    if (!this.container) return;
    const opt = { capture: true } as AddEventListenerOptions;
    if (this.measureDownHandler) window.removeEventListener('pointerdown', this.measureDownHandler, opt);
    if (this.measureMoveDomHandler) window.removeEventListener('pointermove', this.measureMoveDomHandler, opt);
    if (this.measureDblDomHandler) window.removeEventListener('dblclick', this.measureDblDomHandler, opt);
    if (this.measureClickDomHandler) window.removeEventListener('click', this.measureClickDomHandler, opt);
    this.measureDownHandler = null;
    this.measureMoveDomHandler = null;
    this.measureDblDomHandler = null;
    this.measureClickDomHandler = null;
    this.measureDownPos = null;
  }

  /** GCJ-02 经纬度间的测地距离（米）——委托给可单测的纯函数 measureMath */
  private gcjDistance(a: [number, number], b: [number, number]): number {
    return haversineDistance(a, b);
  }

  /** 屏幕像素（相对容器）→ GCJ-02 经纬度 */
  private pixelToGcj(e: { clientX: number; clientY: number }): [number, number] | null {    if (!this.map || !this.AMap) return null;
    const rect = this.container.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    try {
      const pixel = new this.AMap.Pixel(px, py);
      const converter = this.map.containerToLngLat || this.map.pixelToLngLat;
      const ll = converter.call(this.map, pixel);
      return [ll.getLng(), ll.getLat()];
    } catch {
      return null;
    }
  }

  private addMeasurePoint(pt: [number, number]): void {
    // 忽略与上一点的重复（双击产生的第二次 click）
    const n = this.measurePts.length;
    if (n > 0 && this.gcjDistance(this.measurePts[n - 1], pt) < 0.3) return;
    this.measurePts.push(pt);
    this.renderMeasure();
  }

  private finishMeasure(): void {
    if (!this.measuring) return; // 已结束（如双击的第二次触发），避免重复处理
    const minPts = this.measureReportMode === 'area' ? 3 : 2;
    if (this.measurePts.length < minPts) {
      // 点数不足：取消本次打点，但保留工具（armed），不清除已完成的其它结果
      this.measuring = false;
      this.measurePts = [];
      this.clearMeasureGraphics();
      this.callbacks.onMeasureUpdate?.(null);
      this.callbacks.onMeasureActive?.(false);
      this.requestRender();
      return;
    }
    this.measuring = false;
    // 注意：保留 measureMode（armed 工具），不置 'none'、不解除 DOM 监听、
    // 不恢复双击缩放 —— 这样地图处于该工具的 armed 状态，下次在地图上点击即可
    // 直接开始一次新的同类型测量，无需再次点击工具栏按钮；只有点「清除」才退出。
    if (this.measureReportMode === 'area') {
      this.renderMeasure(); // 闭合多边形（不再追加预览点，measureMode 仍为 'area' 故填充可见）
    }
    this.callbacks.onMeasureActive?.(false);
    this.reportMeasure();
  }

  /** GCJ-02 经纬度 → 地图世界坐标（与模型同一坐标系，地面高度 z 略抬以避免被模型遮挡） */
  private gcjToWorld(pt: [number, number]): THREE.Vector3 {
    const [x, y] = this.customCoords.lngLatToCoord(pt);
    return new THREE.Vector3(x, y, 0.5);
  }

  private clearMeasureGraphics(): void {
    if (!this.measureGroup) return;
    // 圆点共享同一份 geometry/material，用 Set 去重避免重复 dispose
    const geos = new Set<THREE.BufferGeometry>();
    const mats = new Set<THREE.Material>();
    for (let i = this.measureGroup.children.length - 1; i >= 0; i--) {
      const obj = this.measureGroup.children[i] as any;
      if (obj.geometry) geos.add(obj.geometry);
      const mat = obj.material;
      if (Array.isArray(mat)) mat.forEach((m: THREE.Material) => mats.add(m));
      else if (mat) mats.add(mat);
      this.measureGroup.remove(obj);
    }
    geos.forEach((g) => g.dispose());
    mats.forEach((m) => m.dispose());
    this.measureLineObj = null;
    this.measureFillObj = null;
  }

  /** 跟随鼠标的预览：只替换折线/填充的几何，不重建圆点、不重复上报面板、不整组 dispose。
   *  这样 pointermove 每帧的开销从「销毁重建 N 个对象」降到「更新 1~2 个小 buffer」。 */
  private updateMeasurePreview(cursor: [number, number]): void {
    if (!this.measureGroup || !this.customCoords) return;
    if (!this.measureLineObj) { this.renderMeasure(cursor); return; }
    const worldPts = [...this.measurePts, cursor].map((p) => this.gcjToWorld(p));
    const linePts = this.measureMode === 'area' && worldPts.length >= 3
      ? [...worldPts, worldPts[0]]
      : worldPts;
    this.measureLineObj.geometry.dispose();
    this.measureLineObj.geometry = new THREE.BufferGeometry().setFromPoints(linePts);

    if (this.measureFillObj) {
      if (this.measureMode === 'area' && worldPts.length >= 3) {
        const shape = new THREE.Shape();
        shape.moveTo(worldPts[0].x, worldPts[0].y);
        for (let i = 1; i < worldPts.length; i++) shape.lineTo(worldPts[i].x, worldPts[i].y);
        shape.closePath();
        this.measureFillObj.geometry.dispose();
        this.measureFillObj.geometry = new THREE.ShapeGeometry(shape);
        this.measureFillObj.visible = true;
      } else {
        this.measureFillObj.visible = false;
      }
    }
    this.requestRender();
  }

  /** 完整重建量算图形（打点 / 结束 / 清除时调用；图形由 overlay pass 绘制在模型之上） */
  private renderMeasure(cursor?: [number, number]): void {
    if (!this.measureGroup || !this.customCoords) return;
    this.clearMeasureGraphics();
    const pts = cursor ? [...this.measurePts, cursor] : this.measurePts;
    if (pts.length === 0) { this.reportMeasure(); return; }

    const worldPts = pts.map((p) => this.gcjToWorld(p));
    const color = this.measureMode === 'distance' ? 0x38bdf8 : 0xf59e0b;

    // 添加顺序即视觉层级（sortObjects=false，transparent 队列按遍历顺序绘制）：
    // 半透明填充在最下 → 边线 → 顶点圆点在最上。三者统一放 transparent 队列，
    // 避免 three 把 opaque 线/圆点先画、再被后画的填充覆盖。
    // 测面：半透明闭合填充（既能看见面，又不遮死下面的建筑）
    if (this.measureMode === 'area' && worldPts.length >= 3) {
      const shape = new THREE.Shape();
      shape.moveTo(worldPts[0].x, worldPts[0].y);
      for (let i = 1; i < worldPts.length; i++) shape.lineTo(worldPts[i].x, worldPts[i].y);
      shape.closePath();
      const fillGeo = new THREE.ShapeGeometry(shape);
      const fillMat = new THREE.MeshBasicMaterial({
        color, depthTest: false, depthWrite: false, transparent: true, opacity: 0.32, side: THREE.DoubleSide,
      });
      fillMat.toneMapped = false;
      const fill = new THREE.Mesh(fillGeo, fillMat);
      fill.renderOrder = 998;
      this.measureGroup.add(fill);
      this.measureFillObj = fill;
    }

    // 折线 / 多边形边：测面时闭合首尾，使轮廓成为封闭环
    const linePts = this.measureMode === 'area' && worldPts.length >= 3
      ? [...worldPts, worldPts[0]]
      : worldPts;
    const lineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
    const lineMat = new THREE.LineBasicMaterial({
      color, depthTest: false, depthWrite: false, transparent: true, opacity: 1,
    });
    lineMat.toneMapped = false;
    const line = new THREE.Line(lineGeo, lineMat);
    line.renderOrder = 999;
    this.measureGroup.add(line);
    this.measureLineObj = line;

    // 顶点圆点（略放大，便于在俯视/斜视下辨认）
    const dotGeo = new THREE.SphereGeometry(2.2, 12, 12);
    const dotMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, depthTest: false, depthWrite: false, transparent: true, opacity: 1,
    });
    dotMat.toneMapped = false;
    for (const wp of worldPts) {
      const dot = new THREE.Mesh(dotGeo, dotMat);
      dot.position.copy(wp);
      dot.renderOrder = 1000;
      this.measureGroup.add(dot);
    }

    this.reportMeasure();
    // AMap 2.0 GLCustomLayer 空闲时按需渲染：不打这行，新增的线条不会立即重绘
    this.requestRender();
  }

  /**
   * s727：交互标注工具（?annotate=1）。等 zone + clip 两张遮罩纹理都就绪后惰性加载一次，
   * 避免给正常用户增加任何开销。工具让用户在画面上直接点选地块，实时预览填绿/变砖并导出精确坐标。
   */
  private tryStartGroundAnnotator(): void {
    if (this.annotatorStarted) return;
    try {
      if (new URLSearchParams(location.search).get('annotate') !== '1') return;
      if (!this.groundMaskTexture?.image || !this.groundClipMaskTexture?.image) return;
      this.annotatorStarted = true;
      import('../debug/groundAnnotator').then((m) => m.installGroundAnnotator(this));
    } catch (e) {
      console.warn('[MapScene] 标注工具启动失败', e);
    }
  }

  /** 强制地图（含 GLCustomLayer）重绘一帧，确保量算图形即时可见。走 scheduleRender 合并，避免重绘风暴 */
  private requestRender(): void {
    this.frameCacheDirty = true; // 低配帧缓存：内容可能已变化，强制重绘一次场景
    this.scheduleRender();
  }

  private reportMeasure(): void {
    const mode = this.measuring ? this.measureMode : this.measureReportMode;
    if (mode === 'distance') {
      const segs: number[] = [];
      let total = 0;
      for (let i = 1; i < this.measurePts.length; i++) {
        const d = this.gcjDistance(this.measurePts[i - 1], this.measurePts[i]);
        segs.push(d);
        total += d;
      }
      this.callbacks.onMeasureUpdate?.({
        mode: 'distance',
        segments: segs,
        value: total,
        points: this.measurePts.length,
      });
      return;
    }
    let value = 0;
    if (this.measurePts.length >= 3) {
      const ring = [...this.measurePts, this.measurePts[0]];
      value = polygonArea(ring);
    }
    this.callbacks.onMeasureUpdate?.({
      mode: 'area',
      value,
      points: this.measurePts.length,
    });
  }

  /** 建筑半透明切换（克隆材质，可逆） */
  private setBuildingTranslucent(building: THREE.Object3D, on: boolean): void {
    building.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (on) {
        if (!mesh.userData.__origOpacityMat) {
          mesh.userData.__origOpacityMat = mesh.material;
          const orig = mesh.material;
          const mats = Array.isArray(orig) ? orig : [orig];
          mesh.userData.__translucentMats = mats.map((m) => {
            const c = m.clone();
            c.transparent = false;  // opaque: was indoor see-through, but shimmered with offscreen blit; loses see-inside
            c.opacity = 1;
            c.depthWrite = true;
            return c;
          });
        }
        mesh.material = Array.isArray(mesh.material)
          ? mesh.userData.__translucentMats
          : mesh.userData.__translucentMats[0];
      } else if (mesh.userData.__origOpacityMat) {
        mesh.material = mesh.userData.__origOpacityMat;
        mesh.userData.__origOpacityMat = undefined;
        mesh.userData.__translucentMats = undefined;
      }
    });
  }

  // -------------------------------------------------------------------------
  // 截图与投影（打印/导出用）
  // -------------------------------------------------------------------------

  /** 请求截图：在下一渲染帧读取 framebuffer，返回 PNG dataURL */
  requestSnapshot(): Promise<string> {
    return new Promise((resolve) => {
      this.captureResolve = resolve;
      // 触发一次地图重绘，确保 render() 被调用（若地图处于空闲、未持续渲染）
      try {
        this.map?.resize?.();
      } catch {
        /* ignore */
      }
    });
  }

  private readSnapshot(): void {
    if (!this.captureResolve || !this.renderer) return;
    const resolve = this.captureResolve;
    this.captureResolve = null;

    const gl = this.renderer.getContext();
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    const imgData = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const src = (y * w + x) * 4;
        const dst = ((h - 1 - y) * w + x) * 4; // 翻转 Y 轴
        imgData.data[dst] = pixels[src];
        imgData.data[dst + 1] = pixels[src + 1];
        imgData.data[dst + 2] = pixels[src + 2];
        imgData.data[dst + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    resolve(canvas.toDataURL('image/png'));
  }

  /**
   * 容器内像素 → 浮层宿主（.scene-shell）像素。
   * 🔴 天空裁剪把 .scene-map 容器上移（top=-upPx）并等量加高，而弹窗 / tooltip / 锚点 /
   * 量算卡片都挂在未上移的 .scene-shell（position:relative）里。projectToScreen() 与 pick()
   * 算出的坐标是「容器坐标系」，直接当 shell 坐标用会整体偏下 upPx（弹窗落到楼栋标注下方）。
   * 容器的 offsetLeft/offsetTop 正是相对其 offsetParent（即浮层宿主）的偏移，补上即对齐。
   * 注意：楼栋标注 layer 挂在容器内、自身用容器坐标定位，不经过本方法，位置本来就正确。
   */
  private toOverlayCoords(x: number, y: number): { x: number; y: number } {
    const c = this.container;
    if (!c) return { x, y };
    return { x: x + (c.offsetLeft || 0), y: y + (c.offsetTop || 0) };
  }

  /** 世界坐标 → 屏幕坐标（CSS 像素，浮层宿主参考系） */
  projectToScreen(worldPos: THREE.Vector3): { x: number; y: number } | null {
    if (!this.camera) return null;
    const v = worldPos.clone().project(this.camera);
    if (v.z > 1 || v.z < -1) return null;
    return this.toOverlayCoords(
      (v.x * 0.5 + 0.5) * (this.container.clientWidth || 1),
      (-v.y * 0.5 + 0.5) * (this.container.clientHeight || 1),
    );
  }

  /**
   * 当前量算图形在屏幕上的「结果卡片锚点 + 包围盒」。
   * 上层用它把量算结果显示在测绘范围内（而不是固定右下角），视角变化时重新调用即可跟随图形。
   * - 测面：多边形质心（鞋带公式）；质心落在凹多边形外时回退到包围盒中心
   * - 测距：折线按屏幕弧长的中点
   * 返回 null 表示当前没有可显示的量算图形。
   */
  getMeasureAnchor(): {
    x: number; y: number;
    minX: number; minY: number; maxX: number; maxY: number;
  } | null {
    if (!this.camera || this.measurePts.length === 0) return null;
    const pts: Array<{ x: number; y: number }> = [];
    for (const ll of this.measurePts) {
      const p = this.projectToScreen(this.gcjToWorld(ll));
      if (p) pts.push(p);
    }
    if (pts.length === 0) return null;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
    let anchor = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    const mode = this.measuring ? this.measureMode : this.measureReportMode;

    if (mode === 'area' && pts.length >= 3) {
      // 屏幕平面下的多边形质心（投影是仿射变换，质心位置仍然正确）
      let a2 = 0, cx = 0, cy = 0;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i], q = pts[(i + 1) % pts.length];
        const cross = p.x * q.y - q.x * p.y;
        a2 += cross;
        cx += (p.x + q.x) * cross;
        cy += (p.y + q.y) * cross;
      }
      if (Math.abs(a2) > 1e-6) {
        const c = { x: cx / (3 * a2), y: cy / (3 * a2) };
        // 凹多边形质心可能落在形外：射线法判定，形外则回退包围盒中心
        let inside = false;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const pi = pts[i], pj = pts[j];
          if ((pi.y > c.y) !== (pj.y > c.y) &&
              c.x < ((pj.x - pi.x) * (c.y - pi.y)) / (pj.y - pi.y) + pi.x) inside = !inside;
        }
        if (inside) anchor = c;
      }
    } else if (pts.length >= 2) {
      // 折线中点：按屏幕像素弧长插值，避免长段 / 短段把锚点拉偏
      const segs: number[] = [];
      let total = 0;
      for (let i = 1; i < pts.length; i++) {
        const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
        segs.push(d);
        total += d;
      }
      let half = total / 2;
      for (let i = 0; i < segs.length; i++) {
        if (half <= segs[i] || i === segs.length - 1) {
          const t = segs[i] > 1e-6 ? Math.min(1, half / segs[i]) : 0;
          anchor = {
            x: pts[i].x + (pts[i + 1].x - pts[i].x) * t,
            y: pts[i].y + (pts[i + 1].y - pts[i].y) * t,
          };
          break;
        }
        half -= segs[i];
      }
    }
    return { x: anchor.x, y: anchor.y, minX, minY, maxX, maxY };
  }

  /** 某个房间格子的屏幕位置（用于房间详情浮层跟随节点） */
  getRoomScreenPos(roomId: string): { x: number; y: number } | null {
    const mesh = this.roomCellMeshes.get(roomId);
    if (!mesh || !mesh.visible) return null;
    const wp = new THREE.Vector3();
    mesh.getWorldPosition(wp);
    return this.projectToScreen(wp);
  }

  /** 当前楼层各房间的屏幕投影位置（用于打印标注） */
  getCurrentFloorRoomPositions(): Array<{ room: Room; screen: { x: number; y: number } }> {
    const result: Array<{ room: Room; screen: { x: number; y: number } }> = [];
    this.roomCellMeshes.forEach((mesh) => {
      if (!mesh.visible) return;
      const wp = new THREE.Vector3();
      mesh.getWorldPosition(wp);
      const screen = this.projectToScreen(wp);
      if (screen) result.push({ room: mesh.userData.room as Room, screen });
    });
    return result;
  }

  // -------------------------------------------------------------------------
  // 坐标与飞行定位
  // -------------------------------------------------------------------------

  /** 地图视野扩张的模型补偿倍率：zoom 减小 n 级 → 模型放大 2^n 级，保持屏幕大小不变 */
  private get modelScaleComp(): number {
    return Math.pow(2, this.mapZoomOut);
  }

  /**
   * 建立拖动边界：地图中心固定限制在「模型实际占地矩形（外扩 PAN_MARGIN_METERS）」内，
   * 与缩放级别无关 —— 不论放大缩小，可拖范围都在模型边缘位置。
   *
   * 不用高德 setLimitBounds：实测 3D 斜视（pitch=73）下它会在松手后把中心硬拉回（回弹 ~580m）。
   * 改为自己监听 move 事件、逐轴钳制到矩形（撞墙即停，不沿连线回拽圆心）。
   *
   * 边界首次建立后固定；仅当模型几何/校准变化（modelPanBounds 被置 null）时重算。
   * viewNudge 会把初始取景中心推出模型外约 270m，首次建立时扩展矩形包含它，避免加载即贴边。
   * flyTo 定位目标通常在模型内；若显式中心在矩形外，也扩展包含，避免定位后被立刻钳回。
   * fitZoom 仅在初始取景传入，作为放大内缩的基准；flyTo 定位重建时不传，保持基准不变。
   */
  private applyPanLimit(center?: [number, number], fitZoom?: number): void {
    if (!this.map || !this.dragEnable || this.panRangeMeters <= 0) return;

    if (!this.panRectBase) {
      const mb = this.modelPanBounds ?? (this.modelPanBounds = this.computeModelPanBounds());
      if (mb) {
        const latRef = (mb.minLat + mb.maxLat) / 2;
        let rect = expandRectByMeters(mb, PAN_MARGIN_METERS, latRef);
        // 首次建立：包含当前取景中心（viewNudge 会把它推到模型外），否则加载即贴边
        try {
          const c = this.map.getCenter();
          rect = expandRectToInclude(rect, c.getLng(), c.getLat());
        } catch { /* ignore */ }
        this.panRectBase = rect;
        // eslint-disable-next-line no-console
        console.info(
          `[MapScene] 拖动范围基准(模型bbox)：[${rect.minLng.toFixed(5)},${rect.maxLng.toFixed(5)}]x[${rect.minLat.toFixed(5)},${rect.maxLat.toFixed(5)}]`,
        );
      } else {
        // 模型 bbox 暂不可用：退化为以当前中心为锚点的兼容模式
        try {
          const c = this.map.getCenter();
          this.panAnchor = [c.getLng(), c.getLat()];
        } catch { /* ignore */ }
      }
    }

    // 仅初始取景记录内缩基准 zoom（flyTo 等定位重建时不传，保持模型填满屏幕时的基准）
    if (Number.isFinite(fitZoom)) this.panFitZoom = fitZoom as number;

    // 若显式定位中心落在矩形外，扩展包含（flyTo 到模型外构件时不被立刻钳回）
    if (center && this.panRectBase) {
      this.panRectBase = expandRectToInclude(this.panRectBase, center[0], center[1]);
    }
    this.panGuardSuspended = false; // 落位后恢复钳制
  }

  /** 从模型实际几何 bbox 计算拖动边界矩形 {minLng,maxLng,minLat,maxLat}（GCJ-02）。
   *  只采模型顶点（排除潜在的超大隐形底板），四角转经纬度取极值。
   *  用矩形而非外接圆：更贴合"模型边缘"，斜向拖动到角点时不会沿连线回拽（无回弹）。 */
  private computeModelPanBounds(): LngLatRect | null {
    if (!this.modelRoot || !this.customCoords) return null;
    this.modelRoot.updateMatrixWorld(true);
    let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
    const v = new THREE.Vector3();
    this.modelRoot.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      const p = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!p) return;
      for (let i = 0; i < p.count; i += 16) { // 采样即可，bbox 无需逐顶点
        v.set(p.getX(i), p.getY(i), p.getZ(i)).applyMatrix4(mesh.matrixWorld);
        if (v.x < minx) minx = v.x;
        if (v.x > maxx) maxx = v.x;
        if (v.y < miny) miny = v.y;
        if (v.y > maxy) maxy = v.y;
      }
    });
    if (!Number.isFinite(minx)) return null;
    this.modelPanBoundsWorld = { minX: minx, maxX: maxx, minY: miny, maxY: maxy };
    // 世界坐标 bbox 角点 → GCJ-02（worldToWgs84 内部先算 GCJ 再转 WGS84，这里需要 GCJ）
    const toGcj = (x: number, y: number): [number, number] => {
      const dx = x - this.anchorWorld.x;
      const dy = y - this.anchorWorld.y;
      const latRad = (this.gcjAnchor[1] * Math.PI) / 180;
      return [this.gcjAnchor[0] + dx / R_METERS_PER_DEG, this.gcjAnchor[1] + (dy * Math.cos(latRad)) / R_METERS_PER_DEG];
    };
    // 四角转 GCJ-02 取经纬度极值 → 模型实际占地矩形
    const corners = [[minx, miny], [minx, maxy], [maxx, miny], [maxx, maxy]].map(([x, y]) => toGcj(x, y));
    const rect: LngLatRect = {
      minLng: Math.min(...corners.map(c => c[0])),
      maxLng: Math.max(...corners.map(c => c[0])),
      minLat: Math.min(...corners.map(c => c[1])),
      maxLat: Math.max(...corners.map(c => c[1])),
    };
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 模型 bbox 世界=[${minx.toFixed(0)},${maxx.toFixed(0)}]x[${miny.toFixed(0)},${maxy.toFixed(0)}] 拖动矩形=[${rect.minLng.toFixed(5)},${rect.maxLng.toFixed(5)}]x[${rect.minLat.toFixed(5)},${rect.maxLat.toFixed(5)}]`);
    return rect;
  }

  /**
   * 把地图中心钳到「按地图朝向对齐」的模型活动矩形。
   *
   * 🔴 原来钳的是未旋转的经纬度矩形：config.initialRotation=145.5° 时屏幕的上下左右
   * 与 bbox 四条边完全不对齐，只有一个方向碰巧能把模型边缘摆到视角中心线。
   * 现在把 bbox 四角投影到屏幕轴 (u=右, v=上) 得到活动矩形，四向完全对称：
   * 撞墙即该侧模型边缘落在视角中心线上，逐轴截断不回拽圆心（无回弹）。
   * @returns null = 中心在界内；否则返回钳制后的 GCJ-02 中心
   */
  /** s667：高德 3D 斜视下屏幕 y → 地面米数的缩放系数。
   *
   * 🔴 不能用 Web Mercator 的 156543*cos(lat)/2^zoom：pitch=73 下高德的 pan 是透视投影，
   * 灵敏度随屏幕 y 剧烈变化。浏览器逐点标定（1440×1017、zoom18.66、pitch73，拖 40px 测中心位移）：
   *   y=100→7.78  y=150→4.84  y=200→3.30  y=300→1.82  y=450→0.95
   *   y=600→0.58  y=700→0.44  y=800→0.34  （单位 m/px）
   * 拟合得 m/px ≈ 260/(y-65)，全程误差 <10%。垂直位移需沿路径积分（见 handler）。
   * 标定曲线在 zoom18.66；缩放越小地面覆盖越大，灵敏度按 2^(18.66-zoom) 反比缩放。
   */
  private perspectiveZoomScale(): number {
    const zoom = Number(this.map?.getZoom?.()) || 18;
    return Math.pow(2, 18.66 - zoom);
  }

  /** s668：记录起拖瞬间的中心世界坐标与其屏幕轴 (u,v) 分量，供垂直轴向拖动锁定 u 使用。 */
  private createVerticalDragAnchor(startX: number, startY: number): typeof this.panVerticalDrag {
    if (!this.map || !this.customCoords || !this.modelPanBoundsWorld) return null;
    let rot = 0;
    try { rot = Number(this.map.getRotation?.() ?? 0); } catch { /* ignore */ }
    if (!Number.isFinite(rot)) rot = 0;
    const rad = rot * Math.PI / 180;
    const ux = Math.cos(rad), uy = Math.sin(rad);
    const vx = -uy, vy = ux;
    let c: any;
    try { c = this.map.getCenter(); } catch { return null; }
    if (!c) return null;
    const world = this.customCoords.lngLatToCoord([c.getLng() as number, c.getLat() as number]) as [number, number];
    const cx = (this.modelPanBoundsWorld.minX + this.modelPanBoundsWorld.maxX) / 2;
    const cy = (this.modelPanBoundsWorld.minY + this.modelPanBoundsWorld.maxY) / 2;
    const dx = world[0] - cx, dy = world[1] - cy;
    return {
      startX, startY, world,
      u: dx * ux + dy * uy,
      v: dx * vx + dy * vy,
      ux, uy, vx, vy,
    };
  }

  /** s668：垂直主导手势的轴向拖动——锁定 u=起点值，只按实测透视曲线算 v。
   *  返回 true 表示本次 mousemove 已完全接管（调用方应掐断事件并 return）。 */
  private driveVerticalDrag(px: number, py: number, e: Event): boolean {
    const a = this.panVerticalDrag;
    if (!a || !this.map || !this.customCoords || !this.modelPanBoundsWorld) return false;
    const dxp = px - a.startX, dyp = py - a.startY;
    // 判定阈值：累计垂直位移超过 8px 且明显大于水平位移才锁定轴向；
    // 否则（水平主导/斜向）交回原粘墙逻辑，保证水平边界仍生效。
    if (Math.abs(dyp) < 8 || Math.abs(dyp) <= Math.abs(dxp) * 1.2) return false;

    const scale = this.perspectiveZoomScale();
    const y0 = Math.max(20, a.startY - 172);
    const y1 = Math.max(20, py - 172);
    // 实测拟合（zoom18.66、pitch73）：dyMeters = 266·ln(y1/y0)。鼠标下移→中心沿屏幕下方(v-)移动。
    const dv = 266 * Math.log(y1 / y0) * scale;
    let v = a.v + dv;
    // 垂直方向仍受安全边界 v 上/下限约束（拖到底停住），u 锁死在起点值。
    let rot = 0;
    try { rot = Number(this.map.getRotation?.() ?? 0); } catch { /* ignore */ }
    if (!Number.isFinite(rot)) rot = 0;
    // s670：边界不再随视口缩放，各视口共用同一套实测安全范围。
    const b = buildSafeViewPanBounds(this.modelPanBoundsWorld, rot);
    const vLo = Math.min(b.vMin, b.vMax), vHi = Math.max(b.vMin, b.vMax);
    v = Math.max(vLo, Math.min(vHi, v));

    const cx = (this.modelPanBoundsWorld.minX + this.modelPanBoundsWorld.maxX) / 2;
    const cy = (this.modelPanBoundsWorld.minY + this.modelPanBoundsWorld.maxY) / 2;
    const wx = cx + a.u * a.ux + v * a.vx;
    const wy = cy + a.u * a.uy + v * a.vy;
    const cc = this.map.getCenter();
    const cur = this.customCoords.lngLatToCoord([cc.getLng(), cc.getLat()]) as [number, number];
    if (Math.hypot(wx - cur[0], wy - cur[1]) > 0.3) {
      try { this.map.setCenter(this.worldToGcjFast([wx, wy]), true); } catch { /* ignore */ }
    }
    e.preventDefault?.();
    e.stopPropagation?.();
    return true;
  }

  /** 世界坐标（customCoords，米）→ GCJ-02。与 worldToWgs84 同一套近似，
   *  但 map.setCenter 要 GCJ，不能走 GCJ→WGS84 的反向转换。 */
  private worldToGcjFast(p: [number, number]): [number, number] {
    const cosLat = Math.max(Math.cos(this.gcjAnchor[1] * Math.PI / 180), 0.01);
    return [
      this.gcjAnchor[0] + p[0] / R_METERS_PER_DEG,
      this.gcjAnchor[1] + p[1] * cosLat / R_METERS_PER_DEG,
    ];
  }

  /** 钳制详情：除 GCJ 中心外还给出越界距离、屏幕轴基与越界方向，供粘墙/迟滞判断使用 */
  private clampCenterDetailed(lng: number, lat: number, extraInset = 0): {
    lngLat: [number, number]; world: [number, number]; rawWorld: [number, number];
    out: number; b: SafeViewPanBounds;
  } | null {
    if (!this.modelPanBoundsWorld || !this.customCoords) return null;
    let rot = 0;
    try { rot = Number(this.map?.getRotation?.() ?? 0); } catch { /* ignore */ }
    if (!Number.isFinite(rot)) rot = 0;
    // s663：不再用 bbox 四角投影（±700m，最大缩放时墙点在无建筑区），
    // 改用相机投影实测的安全可视四边形。
    // s670：边界是模型坐标下的绝对值（把某部位带到画面中心所需位置），与视口像素无关，
    // 不再按视口比例收紧——收紧会把左右凸出区挡在墙外，导致小视口下往右拖一把就到顶。
    const b = buildSafeViewPanBounds(this.modelPanBoundsWorld, rot, extraInset);
    const rawWorld = this.customCoords.lngLatToCoord([lng, lat]) as [number, number];
    const p = clampToSafeViewPanBounds(rawWorld[0], rawWorld[1], b);
    if (!p) return null;
    const lngLat = this.worldToGcjFast(p);
    return { lngLat, world: p, rawWorld, out: Math.hypot(p[0] - rawWorld[0], p[1] - rawWorld[1]), b };
  }

  /**
   * 取景完成后限制全校 3D 视角的缩放上限（高德原生 setZooms 硬停，无回弹）。
   * 上限 = 取景 zoom + overviewZoomCap（默认 18.16 + 0.5 ≈ 18.66）：模型在取景时已完整填满屏幕，
   * 再放大只会让模型部分出视野、怎么拖都看不全（用户反馈）。室内楼层视角由 setIndoorZoomWide 临时放宽。
   */
  private applyOverviewZoomCap(fitZoom: number): void {
    if (!this.map || !Number.isFinite(fitZoom)) return;
    this.overviewZoomMax = Math.min(MAX_ZOOM, Math.max(this.minZoom, fitZoom + this.overviewZoomCap));
    try { this.map.setZooms?.([this.minZoom, this.overviewZoomMax]); } catch { /* 旧版高德无 setZooms：忽略 */ }
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 全校缩放上限=${this.overviewZoomMax.toFixed(2)}（取景${fitZoom.toFixed(2)}+${this.overviewZoomCap}），原生硬停无回弹`);
  }

  /** 室内楼层视角：临时放宽缩放上限到 20（看清房间细节）；退出时由 restoreOverviewZoomCap 恢复。 */
  private widenZoomForIndoor(): void {
    if (!this.map) return;
    try { this.map.setZooms?.([this.minZoom, MAX_ZOOM]); } catch { /* ignore */ }
  }

  /** 退出室内视角：恢复全校缩放上限（若当前 zoom 超上限，高德会自动 clamp 回）。 */
  private restoreOverviewZoomCap(): void {
    if (!this.map) return;
    try { this.map.setZooms?.([this.minZoom, this.overviewZoomMax]); } catch { /* ignore */ }
  }

  /**
   * 取景完成后把地图画布上移并等量加高，让 pitch 斜视固有的上方天空区落到可视区外。
   * 俯仰角 / 缩放 / 取景中心 / 模型坐标都不变 —— 只是把已取好景的画面在容器里重新摆放。
   * 所有尺寸换算都读 container.clientWidth/Height，高德与 Three overlay 会同步 resize。
   */
  private applySkyClip(): void {
    if (!this.map || this.skyClipFrac <= 0 || !this.container) return;
    const upPx = Math.round(this.container.clientHeight * this.skyClipFrac);
    this.container.style.top = `-${upPx}px`;
    this.container.style.height = `calc(100% + ${upPx}px)`;
    try { this.map.resize?.(); } catch { /* ignore */ }
    // eslint-disable-next-line no-console
    console.info(`[MapScene] 天空裁剪：画布上移 ${upPx}px（视口高 ${this.container.clientHeight}×${this.skyClipFrac}），pitch 不变`);
  }

  /** 取消天空裁剪（dispose / 需要还原原始容器时） */
  private clearSkyClip(): void {
    if (!this.container) return;
    this.container.style.top = '';
    this.container.style.height = '';
  }

  /** 临时禁用软边界钳制：程序化 flyTo / setZoomAndCenter 期间调用，避免定位过程被逐帧钳回截断。
   *  落位后须再调 applyPanLimit()（内部会自动恢复钳制）。 */
  private clearPanLimit(): void {
    this.panAnchor = null;
    this.panGuardSuspended = true;
    this.panGuardWall = null;
    this.panVerticalDrag = null;
  }

  /** 地图移动时钳制中心：超出矩形就逐轴停到边界（撞墙即停，不沿连线回拽圆心）。
   *  矩形 = 模型 bbox 基准经 insetRectByZoom 随缩放温和内缩：放大后收紧，保证模型不出画面。
   *  仅在用户拖拽态生效，程序化定位期间 suspend 跳过。 */
  private onMapMoveGuard = (): void => {
    // s648：手势进行中改用 window mousemove 捕获拦截；在手势里 setCenter 逐帧钳制会与
    // 高德拖拽对抗（地图动模型不动 + 回弹闪烁），故手势态跳过。
    // s649：抬手后（pointerIsDown=false）高德惯性仍会把中心推出矩形，且此时手势拦截
    // 已不工作——必须在 mapmove 里就近钳回（逐轴、只改越界分量，不与手势对抗、不闪烁）。
    if (this.panUseGestureGuard) {
      if (this.panGuardSuspended || this.panGuardBusy || !this.panRectBase || !this.map) return;
      // 手势中的钳制完全由 mousemove 捕获阶段的粘墙逻辑负责；这里 setCenter
      // 会与高德逐帧对抗（视角签名变化 → 渲染在交互 RT / 全分辨率间反复切换闪烁）。
      // 抬手后的惯性也不逐帧纠偏，统一交给 settlePanAfterInertia()。
      if (this.pointerIsDown) return;
      this.panGuardWall = null;
      return;
    }
    if (!this.map || this.panRangeMeters <= 0) return;
    if (this.panGuardSuspended || this.panGuardBusy) return;
    if (!this.panRectBase && !this.panAnchor) return;
    let c: any;
    try { c = this.map.getCenter(); } catch { return; }
    if (!c) return;
    const lng = c.getLng(), lat = c.getLat();

    let clng: number, clat: number;
    if (this.panRectBase) {
      // 当前缩放对应的活动矩形：放大后从模型边缘内缩，保证模型主体留在画面内
      let zoomNow = Number.NaN;
      try { zoomNow = Number(this.map.getZoom?.()); } catch { /* ignore */ }
      const rect = insetRectByZoom(this.panRectBase, this.panFitZoom ?? zoomNow, zoomNow);
      // 逐轴钳制（斜向拖动时撞墙停住，不会回弹）
      [clng, clat] = clampLngLatToRect(lng, lat, rect);
    } else if (this.panAnchor) {
      // 兼容退化模式（模型 bbox 暂不可用）：圆形半径钳制
      const [aLng, aLat] = this.panAnchor;
      const dx = (lng - aLng) * R_METERS_PER_DEG * Math.max(Math.cos(aLat * Math.PI / 180), 0.01);
      const dy = (lat - aLat) * R_METERS_PER_DEG;
      const dist = Math.hypot(dx, dy);
      if (dist <= this.panRangeMeters + 0.5) return;
      const scale = this.panRangeMeters / dist;
      clng = aLng + (lng - aLng) * scale;
      clat = aLat + (lat - aLat) * scale;
    } else return;

    // 已在边界内（含 0.5m 容差反算，防浮点抖动）：不干预
    if (Math.abs(clng - lng) * 110574 < 0.5 && Math.abs(clat - lat) * 111320 < 0.5) return;
    this.panGuardBusy = true;
    try {
      // immediate=true：一次性跳到边界点，避免高德默认动画只走一小步导致钳不回位。
      this.map.setCenter([clng, clat], true);
    } catch { /* ignore */ }
    finally {
      // setCenter 可能同步派发 move 事件，用微任务解锁避免重入；解锁后复查确保收敛。
      queueMicrotask(() => {
        this.panGuardBusy = false;
        this.onMapMoveGuard();
      });
    }
  };

  /** 缩放不改变边界（固定矩形），此监听仅为缩放后中心若落在界外时复查一次。 */
  private onZoomEndGuard = (): void => {
    this.settlePanAfterInertia();
  };

  /** s661 惯性结束后的唯一一次收敛：越界超过迟滞阈值才纠正，落点再往内收 0.6m，
   *  避免刚钳回就被量化误差判定越界、反复微调。 */
  private settlePanAfterInertia(): void {
    if (!this.map || this.panGuardSuspended || this.panGuardBusy) return;
    let cc: any;
    try { cc = this.map.getCenter(); } catch { return; }
    if (!cc) return;
    const lng = cc.getLng() as number, lat = cc.getLat() as number;
    if (!this.panUseGestureGuard) { this.onMapMoveGuard(); return; }
    const info = this.clampCenterDetailed(lng, lat);
    if (!info || info.out < PAN_SETTLE_EPS_METERS) return;
    const settled = this.clampCenterDetailed(lng, lat, PAN_SETTLE_INSET_METERS);
    if (!settled) return;
    this.panGuardBusy = true;
    try { this.map.setCenter(settled.lngLat, true); } catch { /* ignore */ }
    queueMicrotask(() => { this.panGuardBusy = false; });
  }

  /** 抬手后的分阶段收敛：高德惯性可能在 pointerup 后异步持续数百毫秒，
   *  单次复查会抢在惯性结束前；多次复查只在真正越界时动作，已收敛则不产生 setCenter。 */
  private schedulePanSettle(delay: number, stage: number): void {
    if (this.panSettleTimer !== null) window.clearTimeout(this.panSettleTimer);
    this.panSettleTimer = window.setTimeout(() => {
      this.panSettleTimer = null;
      if (this.pointerIsDown || this.panGuardSuspended) return;
      this.settlePanAfterInertia();
      // 140 → 420 → 800ms，共三次；最后一次兜底，之后不再打扰用户。
      const nextDelay = stage === 0 ? 280 : stage === 1 ? 380 : 0;
      if (nextDelay > 0) this.schedulePanSettle(nextDelay, stage + 1);
    }, delay);
  }

  /** 拖拽/惯性结束：此时 pointerIsDown 已为 false，做最后一次钳制收敛。 */
  private onMoveEndGuard = (): void => {
    this.settlePanAfterInertia();
  };

  /** 动画落位后以新中心重建锚点（防抖）：连续定位只保留最后一次。 */
  private schedulePanLimit(delay: number): void {
    if (this.panLimitTimer !== null) window.clearTimeout(this.panLimitTimer);
    this.panLimitTimer = window.setTimeout(() => {
      this.panLimitTimer = null;
      this.applyPanLimit();
    }, delay);
  }

  /** 程序化把地图中心设到任意点（可能超出当前拖动边界）的统一封装：
   *  暂停钳制 → 设中心 → 动画落位后以新中心重建锚点并恢复钳制。
   *  供室内视角 / 测量视角恢复等不走 flyTo 的定位路径使用。 */
  private setCenterBeyondLimit(zoom: number, center: [number, number], immediate: boolean, duration: number): void {
    if (!this.map) return;
    this.clearPanLimit(); // 内部已 suspend 钳制
    this.map.setZoomAndCenter(zoom, center, immediate, duration);
    this.schedulePanLimit((duration || 0) + 160);
  }

  /** 世界坐标（customCoords 空间）→ WGS84 经纬度（反向墨卡托） */
  worldToWgs84(worldPos: THREE.Vector3): [number, number] {
    const dx = worldPos.x - this.anchorWorld.x;
    const dy = worldPos.y - this.anchorWorld.y;
    const latRad = (this.gcjAnchor[1] * Math.PI) / 180;
    const dLng = dx / R_METERS_PER_DEG;
    const dLat = (dy * Math.cos(latRad)) / R_METERS_PER_DEG;
    return gcj02ToWgs84(this.gcjAnchor[0] + dLng, this.gcjAnchor[1] + dLat);
  }

  /** 将 WGS84 经纬度转换为地图世界坐标 */
  wgs84ToWorld(lng: number, lat: number, elevation = 0): THREE.Vector3 {
    const [glng, glat] = wgs84ToGcj02(lng, lat);
    const [x, y] = this.customCoords.lngLatToCoord([glng, glat]);
    return new THREE.Vector3(x, y, elevation);
  }

  /** 飞行到指定 WGS84 经纬度 */
  flyTo(lng: number, lat: number, zoom?: number, onDone?: () => void): void {
    if (!this.map) {
      onDone?.();
      return;
    }
    const [glng, glat] = wgs84ToGcj02(lng, lat);
    // 飞行结束（相机真正落位）后回调一次：用于让上层在正确相机下重算浮层锚点。
    // 用 moveend 精确触发；若目标与当前视角一致导致 moveend 不触发，则用 duration 兜底。
    let called = false;
    const done = () => {
      if (called) return;
      called = true;
      try {
        this.map?.off('moveend', done);
      } catch {
        /* ignore */
      }
      // 落位后强制按当前地图视角刷新 three 相机，确保 onDone 里投影浮层锚点时
      // 用的是「飞行结束后」的真实相机，而非 moveend 早于 GLCustomLayer 渲染回调时仍停留的旧相机。
      this.syncCameraNow();
      onDone?.();
    };
    try {
      this.map.once('moveend', done);
    } catch {
      /* ignore */
    }
    // 程序化定位前先解除边界，否则目标中心若在原锚点 ±panRange 之外会被 clamp，定位失败。
    this.clearPanLimit();
    this.map.setZoomAndCenter(zoom ?? this.map.getZoom(), [glng, glat], false, 600);
    // 边界重建走防抖调度（不挂在 moveend 上）：moveend 可能在动画中途触发，
    // 若那时就设边界，飞行中间帧中心会被 clamp、楼栋定位被截断。固定等动画时长后再设最稳。
    this.schedulePanLimit(760);
    window.setTimeout(done, 750);
  }

  /** 飞行到某个模型对象 */
  flyToObject(obj: THREE.Object3D, onDone?: () => void): void {
    const wp = new THREE.Vector3();
    obj.getWorldPosition(wp);
    const [lng, lat] = this.worldToWgs84(wp);
    this.flyTo(lng, lat, this.config.focusZoom, onDone);
  }

  /**
   * 强制按当前地图视角立即刷新 three 相机（绕过视角签名节流），
   * 供飞行落位后的回调里精确投影浮层锚点使用，避免用到过期相机导致锚点错位。
   */
  syncCameraNow(): void {
    if (!this.map || !this.camera || !this.customCoords) return;
    const { near, far, fov, up, lookAt, position } = this.customCoords.getCameraParams();
    const width = this.container.clientWidth || 1;
    const height = this.container.clientHeight || 1;
    this.camera.aspect = width / height;
    this.camera.near = near;
    this.camera.far = far;
    this.camera.fov = fov;
    this.camera.position.set(position[0], position[1], position[2]);
    this.camera.up.set(up[0], up[1], up[2]);
    this.camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
    this.camera.updateProjectionMatrix();
  }

  /**
   * 容器尺寸变化（窗口 resize / 侧栏开合 / 布局变化）后**显式**同步相机宽高比与投影矩阵。
   *
   * 此前 resize 仅靠上方 render() 每帧按 drawingBuffer 兜底重算（见 renderCachedFrame 内
   * appliedVpW/vh 判断）：纯 resize（不伴随地图平移/缩放）时视角签名不变、不会重拉相机参数，
   * camera.aspect 要等 drawingBuffer 变化后的那一帧才修正，存在「窗口变化时模型短暂拉伸/压扁」的间隙。
   * 这里主动同步并唤醒一次重绘，保证 resize 当帧即正确。
   *
   * ⚠️ 不调用 renderer.setSize：本 renderer 渲染进 AMap 的 GL 画布（尺寸由高德管理），视口已在
   * renderCachedFrame 每帧按真实 drawingBuffer 重设，故只需修正相机 aspect 即可。
   */
  onResize(): void {
    if (!this.camera || !this.container) return;
    const width = this.container.clientWidth || 1;
    const height = this.container.clientHeight || 1;
    const asp = width / height;
    if (Math.abs(this.camera.aspect - asp) > 1e-4) {
      this.camera.aspect = asp;
      this.camera.updateProjectionMatrix();
    }
    this.frameCacheDirty = true; // 标记下一帧重渲（低配 RT 路径会据此重渲进 RT；强机路径本就每帧直绘）
    this.labelsDirty = true;      // 容器尺寸变化会改变投影坐标，标签需重排
    this.scheduleRender();        // 唤醒一次重绘，变更立即上屏（即使地图认为无变化）
  }

  /**
   * 飞行到模型对象的「可见中心」（世界包围盒中心，约在建筑半高处），
   * 让楼栋主体而非其地面原点居中，浮层锚点也据此钉在楼栋可见范围内。
   */
  flyToObjectCenter(obj: THREE.Object3D, onDone?: () => void): void {
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) {
      this.flyToObject(obj, onDone);
      return;
    }
    const center = new THREE.Vector3();
    box.getCenter(center);
    const [lng, lat] = this.worldToWgs84(center);
    this.flyTo(lng, lat, this.config.focusZoom, onDone);
  }

  /** 列出模型中的命名对象（供搜索框使用） */
  listObjects(): Array<{ name: string; lngLat: [number, number]; object: THREE.Object3D }> {
    const result: Array<{ name: string; lngLat: [number, number]; object: THREE.Object3D }> = [];
    if (!this.modelRoot) return result;
    const seen = new Set<string>();
    this.modelRoot.traverse((obj) => {
      // 只暴露「建筑节点」：装饰网格（棚架/女儿墙/廊架…）不进入搜索/定位列表
      if (obj.name && this.buildingNames.has(obj.name) && !seen.has(obj.name)) {
        seen.add(obj.name);
        const wp = new THREE.Vector3();
        obj.getWorldPosition(wp);
        result.push({ name: obj.name, lngLat: this.worldToWgs84(wp), object: obj });
      }
    });
    return result;
  }

  /** 模型数据概览：遍历当前挂载的 GLB，实时统计几何 / 材质 / 贴图与加载指标。
   *  几何口径为「实际可见网格」——祖先被 applyNodeFilter 隐藏的不计入，
   *  与用户真正看到的模型一致；不含任何写死或示例数值。 */
  getModelStats(): ModelStats | null {
    if (!this.modelRoot) return null;
    const matSet = new Set<string>();
    const texSet = new Set<string>();
    let nodes = 0;
    let meshes = 0;
    let vertices = 0;
    let triangles = 0;

    const visibleInHierarchy = (obj: THREE.Object3D): boolean => {
      let cur: THREE.Object3D | null = obj;
      while (cur) {
        if (!cur.visible) return false;
        if (cur === this.modelRoot) break;
        cur = cur.parent;
      }
      return true;
    };

    this.modelRoot.traverse((obj) => {
      nodes++;
      const mesh = obj as THREE.Mesh;
      if (!(mesh as any).isMesh || !visibleInHierarchy(obj)) return;
      meshes++;
      const geo = mesh.geometry as THREE.BufferGeometry;
      if (geo) {
        const pos = geo.getAttribute('position');
        const vCount = pos ? pos.count : 0;
        const idx = geo.getIndex();
        const inst = (mesh as any).isInstancedMesh ? ((mesh as any).count as number) : 1;
        vertices += vCount * inst;
        triangles += Math.floor((idx ? idx.count : vCount) / 3) * inst;
      }
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!m) continue;
        matSet.add(m.uuid);
        // 材质上的 map / normalMap / roughnessMap … 都可能是贴图；按 uuid 去重
        for (const val of Object.values(m as unknown as Record<string, unknown>)) {
          const t = val as any;
          if (t && t.isTexture) texSet.add(t.uuid as string);
        }
      }
    });

    return {
      buildings: this.listObjects().length,
      nodes,
      meshes,
      vertices,
      triangles,
      materials: matSet.size,
      textures: texSet.size,
      bytes: this.modelBytes,
      parseMs: this.loadStartTs && this.onLoadEntryTs
        ? Math.max(0, Math.round(this.onLoadEntryTs - this.loadStartTs)) : 0,
      loadMs: this.loadStartTs && this.modelReadyTs
        ? Math.max(0, Math.round(this.modelReadyTs - this.loadStartTs)) : 0,
      drawCalls: this.renderer?.info.render.calls ?? 0,
      version: /[?&]v=([^&]+)/.exec(this.config.modelUrl)?.[1] ?? '',
    };
  }

  get model(): THREE.Object3D | null {
    return this.modelRoot;
  }

  get threeScene(): THREE.Scene | null {
    return this.scene;
  }

  /** 容器尺寸（CSS 像素） */
  get containerSize(): { width: number; height: number } {
    return { width: this.container.clientWidth || 1, height: this.container.clientHeight || 1 };
  }

  // -------------------------------------------------------------------------
  // 渲染循环
  // -------------------------------------------------------------------------
  /** 场景内容发生变化（加载模型 / 切换楼层 / 高亮 / 业务状态），唤醒地图重绘以反映变化 */
  /**
   * 合并整帧重绘：把分散在各处的 map.render()（悬停高亮、校准拖拽、量算、房间切换等）
   * 收敛为「每个动画帧至多一次」。高德 GLCustomLayer 的 render() 每次都会重渲整张底图，
   * 若一帧内被多次调用等于把底图重画 N 遍，是鼠标扫楼 / 拖拽时 CPU 飙升与卡顿的主因。
   * 用 rAF 排程后，同一帧内的多次触发只落地一次 map.render()，且落在浏览器绘制前的正确时机，
   * 既不丢高亮、也不会与高德自身的动画渲染循环发生重入式叠加。
   */
  private scheduleRender(): void {
    if (!this.map || typeof this.map.render !== 'function') return;
    if (this.renderScheduled) return; // 本帧已排程，合并后续触发
    this.renderScheduled = true;
    requestAnimationFrame(() => {
      this.renderScheduled = false;
      if (this.disposed || !this.map) return;
      try {
        this.map.render();
      } catch {
        /* ignore */
      }
    });
  }

  /**
   * @param wakeMap 是否需要强制高德地图重绘整帧。默认 false —— 绝大多数调用只是
   *   「场景内容变化」（高亮 / 房间 / 楼层 / 材质），靠下方同步直绘即可当帧上屏。
   */
  private markDirty(wakeMap = false): void {
    // 🔴 根因修复（2026-11-21 本地 CDP 实测确认）：hover 高亮若在「高德帧之外」调用 three 渲染，
    //    会改写与高德底图共享的同一个 WebGL context 的 GL 状态（blend/depth/program/VAO/clearColor…），
    //    而高德渲染器的状态缓存对此毫不知情 → 下一帧底图瓦片渲染失败 → 周边地图整片变成灰白/天空色，
    //    表现为「鼠标一移到楼栋上地图就消失」。实测：帧外绘制开启时底图采样从 (180,235,175)→(231,232,231)；
    //    关闭后始终 (180,235,175)，且悬停高亮照常生效。
    //    故默认禁用帧外同步绘制：内容变化只标记 contentDirty + scheduleRender()，
    //    由高德自己的 render 回调在帧内统一绘制底图 + 模型，两者状态永不打架。
    //    ?hoversync=1 可恢复旧的帧外绘制行为（仅供诊断对比，正常不要开）。
    let allowFrameSync = false;
    try {
      if (new URLSearchParams(location.search).get('hoversync') === '1') allowFrameSync = true;
    } catch { /* ignore */ }

    // 低配 RT 合成路径：内容变化（高亮/选型/房间/校准等）走「RT→blit」同源路径
    // （与空闲帧同一贴图路径），从根上避免「直绘↔贴图」路径切换导致的悬停闪烁；
    // 故置 contentDirty 而非 frameCacheDirty。下一帧 renderCachedFrame 会重渲 RT 再贴图。
    this.contentDirty = true;

    // ⚠️ 高德 GLCustomLayer 是「按需渲染」：地图静止时 AMap 可能整秒都不回调 render()
    //（实测空闲 600ms 内回调 0 次）。仅靠 map.render() 唤醒，会把「高亮材质已改」
    // 推迟到 AMap 下一个渲染周期才可见——这正是悬停高亮感觉「慢 1 秒」的根因，弱机更明显。
    // 因此内容变更后立即同步把模型层重画到当前画布：只 clearDepth、不清颜色（底图保留），
    // 高亮当帧即可见。加 12ms 节流避免同一动画帧内多次 markDirty 重复全场景重绘。
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    const canDraw = allowFrameSync && !!(this.renderer && this.scene && this.camera && !this.paused);
    if (canDraw && now - this.lastImmediateDrawAt > 12) {
      this.lastImmediateDrawAt = now;
      try {
        // ⚠️ 这里绝不能调用 renderer.resetState()：three 的 resetState 会真实改写
        // 共享 WebGL context 的 GL 状态（disable BLEND/DEPTH_TEST、clearColor(0,0,0,0)、
        // blendFunc 等一二十个调用）。它只允许出现在 AMap 的自定义层 render 回调内；
        // 在本处（AMap 帧之外）调用会打乱高德底图渲染器的状态缓存。
        // render() 收尾已经做过一次 resetState，three 的状态缓存与 GL 实际状态一致，
        // 这里直接沿用即可。
        this.renderCachedFrame();
        this.drawMeasureOverlay();
      } catch {
        // GL 画布尚未就绪（加载早期）时忽略，后续正常帧会补上
      }
    } else if (canDraw && !this.immediateDrawScheduled) {
      // ⚠️ 节流的请求绝不能**丢弃**：悬停换楼时 clearHighlight() 与 highlight() 会连着
      // 调两次 markDirty，第二次常被 12ms 节流挡下。以前还有 scheduleRender() 兜底，
      // 现在不再唤醒高德，若不补画「高亮」这一帧就永远不会上屏。
      // 改为合并到下一个 rAF 补一次（同帧多次变更只补一次），保证最终状态一定可见。
      this.immediateDrawScheduled = true;
      requestAnimationFrame(() => {
        this.immediateDrawScheduled = false;
        if (this.disposed || this.paused || !this.renderer || !this.scene || !this.camera) return;
        try {
          this.renderCachedFrame();
          this.drawMeasureOverlay();
        } catch {
          /* GL 尚未就绪，后续正常帧会补上 */
        }
      });
    }

    // 默认路径（allowFrameSync=false）：绝不在此碰共享 WebGL 上下文，只唤醒高德整帧重绘。
    // 高德会在自己的 render 回调里「先画底图、再回调我们画模型」，二者在同一帧内顺序执行，
    // 状态互不干扰 → 底图不会丢、高亮也能随下一帧（通常 <100ms）上屏。
    // 历史坑（s502）：以前内容变更无条件 map.render() 曾导致「只有底图、没有模型」的一帧白闪，
    // 那是与帧外绘制叠加所致；现在去掉帧外绘制后，单纯 scheduleRender 不再有该问题。
    // 确需立即重建底图/相机的场景（切回前台、resize、fitRefine、量算）传 wakeMap=true。
    if (wakeMap || !allowFrameSync) this.scheduleRender();
  }

  private render(): void {
    // s802 静止 CPU 定位：记录本次回调起点 + 距上次回调的间隔（仅诊断开启时）
    const cbStart = this.probeStats ? performance.now() : 0;
    if (this.probeStats && this.statsLastCbAt > 0) {
      this.statsGapAccum += cbStart - this.statsLastCbAt;
    }
    if (this.probeStats) this.statsLastCbAt = cbStart;
    if (!this.renderer || !this.scene || !this.camera || !this.customCoords) return;
    // 页面不可见时彻底停渲染（切走标签页/最小化），回到前台再补一帧，空闲 0 占用
    if (this.paused) return;

    // ⚠️ 不能整帧跳过渲染：AMap 的 GL 自定义图层每帧都会先清掉底图帧缓冲、再回调本函数，
    // 模型必须在本帧重新叠加绘制到该帧缓冲上。若「视角未变」就 return 跳过 renderer.render()，
    // 被跳过的那一帧模型就不会被画出（底图已清），缩放/平移时表现为模型时而显示时而隐藏（闪烁）。
    // 因此每帧都直绘（见 renderCachedFrame）；降载靠相机同步节流 + 锚点防抖，而非跳帧或帧缓存。
    this.renderer.resetState();

    // s709：每帧更新「世界→模型局部」逆矩阵，供地面几何裁剪把顶点换回 CAD 坐标算遮罩 UV。
    // 校准/拖拽移动模型时矩阵随之变化，遮罩与地面几何始终一起动，不会错位。
    if (this.groundClipRootInv && this.modelRoot) {
      this.groundClipRootInv.copy(this.modelRoot.matrixWorld).invert();
    }

    // 视角变化检测（拖拽 / 缩放 / 旋转 / 飞行）→ 更新 lastViewSig 并在变化时通知上层刷新浮层
    this.syncViewChange();

    // 相机同步节流：getCameraParams() 是高德原生调用（弱机上每帧调用有开销）。
    // 仅当视角签名变化（拖拽 / 缩放 / 旋转 / 飞行）时才重新从地图拉取相机参数并重建投影矩阵；
    // 视角静止的帧（含空闲帧）直接复用上一帧已设置好的相机，跳过本次重算。
    // 下方 renderCachedFrame 不管是否重算相机都会逐帧把缓存贴到画布（AMap 每帧都会清底图，必须重贴），
    // 节流只省「相机同步」开销，不影响模型跟手与显示。
    if (this.lastViewSig !== this.lastCamSyncSig) {
      this.lastCamSyncSig = this.lastViewSig;
      const { near, far, fov, up, lookAt, position } = this.customCoords.getCameraParams();
      const width = this.container.clientWidth || 1;
      const height = this.container.clientHeight || 1;

      this.camera.aspect = width / height;
      this.camera.near = near;
      this.camera.far = far;
      this.camera.fov = fov;
      this.camera.position.set(position[0], position[1], position[2]);
      this.camera.up.set(up[0], up[1], up[2]);
      this.camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
      this.camera.updateProjectionMatrix();
      // 视角变了：按新相机到模型的距离刷新淡雾 near/far（远近渐变始终一致，不随缩放失效）
      this.refreshFog();
      // 视角变了：缓存帧已过期，本帧需要重新渲染场景
      this.frameCacheDirty = true;
    }

    // 取景迭代微调：此刻相机已与地图真实状态同步，按实测出画倍率逐步收敛到「刚好」
    if (this.fitRefine) {
      try {
        this.refineFitStep();
      } catch {
        this.endFitRefine(); // 微调失败不影响渲染（并恢复模型显示）
      }
    }
    // 取景微调仍在进行 → 主动排程下一帧渲染，驱动微调逐步收敛。
    // 否则在「高德按需渲染」环境下地图不会因视角微调自动重绘，微调循环会断掉，
    // 导致 onFitComplete 永不触发 → 加载遮罩永久卡在「准备渲染」、需开/关 DevTools
    // 触发 resize 才偶然解开（即「开控制台才显示模型」的根因）。
    if (this.fitRefine) this.scheduleRender();

    // s803 诊断：?probe=nomodel 在「首帧已完成」后跳过本帧模型绘制（含静止帧），高德每帧清屏 → 模型消失只剩底图。
    // 用于同页面 A/B 定位静止 CPU 归属：隐藏模型后 CPU 仍高=高德底图；明显下降=模型/我们代码。默认关闭零影响。
    // 门控 firstFrameNotified：加载/取景阶段照常绘制，保证 shader 编译、遮罩揭开、首帧通知不受影响。
    // 首帧已完成，故此处 return 只跳过模型绘制；标签层已显示且留在原位，不影响 CPU 归属判定。
    if (this.probeNoModel && this.firstFrameNotified) {
      return;
    }
    // 逐帧直绘模型到 AMap 已清好的画布（见 renderCachedFrame）。降载靠相机同步节流 + 锚点防抖，而非帧缓存。
    const statT0 = this.probeStats ? performance.now() : 0;
    this.renderCachedFrame();
    if (this.probeStats) this.statsDrawMs = performance.now() - statT0;

    // 首帧门控：模型刚真正渲染上屏（shader 编译 + 贴图上传已完成）+ 取景已收敛 →
    // 此刻才显示楼栋标签并揭遮罩，让「模型/标注」同帧出现，首帧耗时全部留在遮罩后面。
    this.tryNotifyFirstFrame();

    // 量算叠加层：主场景（含低配 RT blit）画完后清深度再画，保证线/面永远在模型之上。
    this.drawMeasureOverlay();

    // 截图捕获：在渲染后、buffer 失效前读取
    if (this.captureResolve) this.readSnapshot();

    // 常驻楼栋名称标签：相机已与地图同步，按当前投影定位每枚标签。
    // s813：交互限帧的中间帧模型画面是上一帧缓存（旧相机），此时跳过标签定位，
    // 让标签与画面保持同一帧，消除拖动时「标识相对楼栋晃动」。静止/松手帧不受影响。
    if (!this.interacting || this.interactFrameDidRedraw) this.updateBuildingLabels();

    this.renderer.resetState();

    // s802：整帧 render 回调耗时（高德每回调一次模型层的总成本），与模型绘制耗时分开显示，
    // 并统计回调间隔 → 判定静止时 CPU 95% 究竟来自「我们的回调」还是「回调之外的高德底图合成」。
    if (this.probeStats) this.sampleRenderStat(performance.now() - cbStart);
  }

  /**
   * s800 诊断面板采样：?probe=stats 时每 0.5s 刷新一次，显示当前渲染路径、
   * 帧率与 renderCachedFrame 耗时，用于定位不同机器走的路径差异与耗时瓶颈。
   * 纯观测，默认关闭；任何异常都吞掉，绝不影响正常渲染。
   */
  private sampleRenderStat(dtMs: number): void {
    try {
      if (!this.statsEl) {
        const el = document.createElement('div');
        el.style.cssText = 'position:fixed;top:8px;left:8px;z-index:999999;background:rgba(0,0,0,.78);'
          + 'color:#7f7;font:12px/1.55 monospace;padding:8px 10px;border-radius:6px;'
          + 'white-space:pre;pointer-events:none;min-width:250px';
        (document.body || document.documentElement).appendChild(el);
        this.statsEl = el;
        this.statsLastT = performance.now();
      }
      this.statsAccum += dtMs;                 // 整帧 render 回调耗时
      this.statsDrawAccum += this.statsDrawMs; // 其中：模型绘制（renderCachedFrame）
      this.statsCbAccum += dtMs;               // 与 statsAccum 同值，保留语义
      if (dtMs > this.statsWorst) this.statsWorst = dtMs;
      this.statsFrames++;
      const now = performance.now();
      const elapsed = now - this.statsLastT;
      if (elapsed < 500) return;
      const gl = this.renderer?.getContext();
      const bufW = gl?.drawingBufferWidth || 0;
      const bufH = gl?.drawingBufferHeight || 0;
      const pr = this.renderer?.getPixelRatio() || 0;
      const info = this.renderer?.info?.render;
      const n = this.statsFrames || 1;
      const cbAvg = this.statsAccum / n;        // 整帧回调均值
      const drawAvg = this.statsDrawAccum / n;  // 模型绘制均值
      const gapAvg = this.statsGapAccum / n;    // 两次回调间隔均值
      const fps = elapsed > 0 ? n * 1000 / elapsed : 0;
      // 判定：CPU 忙在「回调内」还是「回调外(高德底图/合成)」
      // 忙占比 = 回调耗时 / 回调间隔。回调间隔里除回调外的部分 = 高德在画底图/浏览器合成。
      const busy = gapAvg > 0 ? Math.min(999, cbAvg / gapAvg * 100) : 0;
      const verdict = gapAvg < 1 ? '回调间隔样本不足'
        : busy > 60 ? `CPU主要在【我们的回调】(${busy.toFixed(0)}%)`
          : `CPU主要在【回调外:高德底图/合成】(${busy.toFixed(0)}%是回调)`;
      const lines = [
        `路径: ${this.statsPath || '-'}`,
        `回调FPS≈${fps.toFixed(0)} 间隔≈${gapAvg.toFixed(1)}ms`,
        `整帧回调 ${cbAvg.toFixed(1)}ms(峰${this.statsWorst.toFixed(1)}) 其中模型 ${drawAvg.toFixed(1)}ms`,
        `→ ${verdict}`,
        `lowEnd=${this.lowEnd} 软件=${this.softwareRender} 画质增强=${this.qualityBoost}`,
        `dpr=${this.deviceDpr} 实际pr=${pr.toFixed(2)} buffer=${bufW}x${bufH}(${(bufW * bufH / 1e6).toFixed(2)}M)`,
        `拖动中=${this.interacting} dragRes=${this.dragRes.toFixed(2)} hqRT=${this.hqDragRt}`,
        `drawCalls=${info?.calls ?? '-'} 三角形=${info?.triangles ?? '-'}`,
      ];
      this.statsEl.textContent = lines.join('\n');
      this.statsFrames = 0;
      this.statsAccum = 0;
      this.statsDrawAccum = 0;
      this.statsCbAccum = 0;
      this.statsGapAccum = 0;
      this.statsWorst = 0;
      this.statsLastT = now;
    } catch { /* 诊断面板失败不影响渲染 */ }
  }

  /** 量算图形叠加：主场景渲染完毕后清深度单独绘制，彻底绕开 sortObjects=false
   *  造成的「renderOrder 失效 + 先画的线被后画的建筑盖住」问题。
   *  坐标仍贴地（z=0.5），不会因抬高产生视差偏移；仅在有量算图形时执行（≤3 个 draw call）。 */
  private drawMeasureOverlay(): void {
    const r = this.renderer;
    if (!r || !this.measureScene || !this.measureGroup || !this.camera) return;
    if (this.measureGroup.children.length === 0) return;
    const vw = this.appliedVpW || this.container.clientWidth || 1;
    const vh = this.appliedVpH || this.container.clientHeight || 1;
    r.setRenderTarget(null);
    r.setViewport(0, 0, vw, vh);
    r.setScissor(0, 0, vw, vh);
    r.setScissorTest(false);
    r.clearDepth();
    r.render(this.measureScene, this.camera);
  }

  /**
   * 每帧渲染入口（低配/软件渲染专用「离屏 RT 合成」分支，彻底压空闲 CPU）：
   * - contentDirty（高亮/选型/房间/校准等内容变化）→ 渲染进离屏 RT 后贴图，与空闲帧同一 blit 路径，
   *   从根上消除「直绘↔贴图」路径切换导致的悬停整模型闪烁。
   * - frameCacheDirty（拖拽/缩放/旋转/飞行等视角变化）→ 直接渲染到屏幕，1 趟保跟手，负载与原版一致；
   *   并标记 rtStale，待静止首帧再悄悄把当前画面刷进 RT。
   * - rtStale（静止首帧）→ 先直接渲染（与活动帧像素一致 → 零跳变），再静默刷新 RT 供后续贴图。
   * - 完全静止帧 → 只把离屏 RT 贴到画布（2 个三角形），CPU 开销塌缩到极低，
   *   从根本上解决弱机「空闲也每帧重绘整场景 → CPU 长期 90%」的问题。
   * 非低配：直绘场景（原稳健路径，保留高质量与跟手性）。
   */
  private renderCachedFrame(): void {
    if (!this.renderer || !this.scene || !this.camera) return;
    // s813：默认假设本帧画面是「新」的（直绘/静止 RT 等路径都成立）；
    // 只有交互 RT 的中间帧贴旧缓存时才改回 false，避免非交互路径误跳过标签更新。
    this.interactFrameDidRedraw = true;
    const gl = this.renderer.getContext();
    const bufW = gl.drawingBufferWidth || 1;
    const bufH = gl.drawingBufferHeight || 1;
    const pr = this.renderer.getPixelRatio();
    const vw = bufW / pr; // CSS 像素视口宽（three 会再乘 pr 还原成整块 buffer）
    const vh = bufH / pr;

    // ⚠️ 关键修复（悬停偏移 + 模型被底图遮挡）：
    // three 的渲染视口在 initThree 时按「当时容器尺寸 × pixelRatio」定死，但高德画布的真实
    // drawingBuffer 尺寸（尤其 dpr 与 three 的 pixelRatio 不一致、或窗口/布局变化后）可能不同步。
    // 一旦视口 < 整块画布，模型就只被画到画布的一部分 —— 既表现为「模型某部分被底图遮挡」，
    // 又导致射线拾取 NDC（按全容器计算）与渲染视口错位，于是「鼠标悬在模型上无反应、悬在周围/上方却命中」。
    // 故每帧按真实 drawingBuffer 重设视口/裁剪区，确保模型铺满整块画布、拾取与渲染严格对齐。
    if (this.appliedVpW !== vw || this.appliedVpH !== vh) {
      this.appliedVpW = vw;
      this.appliedVpH = vh;
      this.renderer.setViewport(0, 0, vw, vh);
      this.renderer.setScissor(0, 0, vw, vh);
      this.renderer.setScissorTest(false);
      const asp = bufW / bufH;
      if (Math.abs(this.camera.aspect - asp) > 1e-4) {
        this.camera.aspect = asp;
        this.camera.updateProjectionMatrix();
      }
    }
    // ⚠️ 不在这里 resetState()：render() 开头（AMap 自定义层回调内）已统一做一次状态同步，
    // 此处再到一次纯属重复（每帧 20+ 个无谓 GL 状态调用）。更重要的是 markDirty() 的
    // 同步直绘也会走本函数，而它发生在 AMap 帧之外 —— 在那里 resetState 会打乱高德
    // 底图渲染器的 GL 状态缓存，造成底图丢帧 / 背景白闪。状态同步只允许在 AMap 回调内做。

    // ── 交互期（拖拽/缩放/旋转）：可选的低分辨率 RT 渲染 + 全屏放大贴图 ──
    // 默认开启：高分屏拖动走 0.85x 降采样（填充率 72%）防卡；低配机也强制走（弱 GPU 更需省像素）。
    // 仅非低配的低分屏（buffer < 阈值）跳过、直绘全清。糊的另一来源 mip 推糊已默认关闭，
    // 故降采样不再明显发糊。?dragq=0 可全程关闭做 A/B 对比（全分辨率直绘，最清晰但可能卡）。
    const canDownscale = this.canInteractDownscale(bufW, bufH);
    // s797：hqDragRt 让高配普通屏(canDownscale=false)也进入本分支吃 s796 限帧。
    // buildLowRt 内 canInteractDownscale=false → scale=1 全分辨率 RT，故不降采样、不糊，纯获限帧。
    const useInteractRt = canDownscale || this.hqDragRt;
    // s801: forceMsaa(FXAA 默认开)此前被 !forceMsaa 整段挡住 → 三台机器全部走全分辨率重画，
    // 前五轮限帧/降采样从未生效。现允许 forceMsaa 机器也进入本分支吃 dragRes 降采样 + dragFps 限帧。
    // 静止帧仍走 forceMsaa 全分辨率 + FXAA blit（下方 needsRtPath），动停路径分离＝拖动略糊/静止清晰。
    if (this.interacting && this.dragQuality && useInteractRt && !this.frameCacheBroken && (!this.forceMsaa || this.fxaaDragLow)) {
      if (this.probeStats) this.statsPath = '交互RT(降采样' + this.dragRes.toFixed(2) + (this.forceMsaa ? ',FXAA机' : '') + ')';
      if (this.ensureInteractionRt(bufW, bufH)) {
        // s796 交互期限帧：放大铺满屏时每帧重画所有半透明大平面是 CPU/GPU 瓶颈。
        // 中间帧跳过整场景重画，只把上一帧的 frameRtLow 缓存贴到屏幕（2 三角形，几乎零成本）→ 重活频率减半。
        // 上限 = dragFps（默认 30）；?dragfps=0 关闭回到每帧重画。静止帧/其它渲染路径完全不受影响。
        // 🔴 只跳过 renderToRt，不碰 mipmap/透明度/遮罩/分辨率 → 不影响已修的频闪与糊边。
        const nowMs = typeof performance !== 'undefined' ? performance.now() : 0;
        const minGap = this.dragFps > 0 ? 1000 / this.dragFps : 0;
        if (nowMs - this.lastInteractDrawAt >= minGap) {
          this.renderToRt(this.frameRtLow!);
          this.lastInteractDrawAt = nowMs;
          this.interactFrameDidRedraw = true;
        } else {
          // s813：本帧只贴上一帧缓存（画面仍是旧相机）→ 记录为未重画，
          // render() 末尾据此跳过标签投影，避免标签用新相机、画面用旧相机的错位晃动。
          this.interactFrameDidRedraw = false;
        }
        // 放大贴图到画布：视口仍用 CSS 像素（three 内部乘 pixelRatio），与空闲 blit 一致
        this.renderer.setViewport(0, 0, vw, vh);
        this.renderer.setScissor(0, 0, vw, vh);
        this.renderer.setScissorTest(false);
        this.renderer.clearDepth();
        this.renderer.render(this.lowBlitScene!, this.lowBlitCam!);
        return;
      }
      // RT 不可用 → 落回下方全分辨率直绘
    }

    // ── 低配/软件渲染，或 WebGL1+画质增强：离屏 RT 合成 ──
    // 空闲帧只贴图压 CPU；拖拽直绘保跟手；内容变化走同源 blit 防闪烁。
    // WebGL1 无硬件 MSAA，且高德共享 context 下 renderer 的 antialias 参数无效，
    // 唯一能抗锯齿的就是离屏超采样 + downsample + 锐化。因此 WebGL1 只要开了画质增强，
    // 无论是否低配都必须走这条路径，否则「近看锯齿、远看糊」（见 needsRtPath）。
    if (this.needsRtPath()) {
      if (this.probeStats) this.statsPath = (this.forceMsaa ? 'RT(MSAA诊断)' : 'RT合成(低配/WebGL1)');
      if (!this.ensureFrameCache(bufW, bufH)) {
        // 缓存不可用 → 退化直绘，保证模型始终可见
        this.renderer.setRenderTarget(null);
        this.renderer.clearDepth();
        this.renderer.render(this.scene, this.camera);
        return;
      }
      if (this.contentDirty) {
        // 内容变化（高亮/选型/房间/校准等）：渲染进离屏 RT 后贴图，与空闲帧同一 blit 路径，
        // 从根上避免「直绘↔贴图」两路切换导致的悬停整模型闪一下。
        this.refreshFrameRtAndBake();
        this.contentDirty = false;
        this.rtStale = false; // RT 已含最新内容，后续空闲帧可直接贴图
        // 落到下方 blit 把新 RT 贴到屏幕
      } else if (this.frameCacheDirty) {
        if (this.forceMsaa || this.canInteractHq()) {
          // 拖拽帧渲染进离屏 RT（同静止帧的超采样/锐化），再 blit 回屏幕 → 动/停画质一致。
          // forceMsaa 诊断态额外带 MSAA 采样；interactHq 默认态复用同一张 frameRt。
          this.refreshFrameRtAndBake();
          this.contentDirty = false;
          // s807：forceMsaa(FXAA 默认开) 分支原本漏清 frameCacheDirty，而唯一的清位点在
          // 下方 else 分支（仅 !forceMsaa 可达）→ 标志恒为 true，静止帧每帧都重画整场景进 RT，
          // 无显卡软件渲染机因此长期 CPU 95%。此处 RT 已含当前视角最新画面，清位后
          // 后续空闲帧落到「只贴缓存图」，画面零跳变；视角变化时 6228 行会重新置位。
          this.frameCacheDirty = false;
          this.rtStale = false;
          // 落到下方 blit，把刚渲染的 RT 贴回屏幕
        } else {
          // 视角变化（拖拽/缩放/旋转/飞行）：直接渲染到屏幕，1 趟保跟手，负载与原版一致；
          // 标记 RT 落后，待静止首帧再悄悄刷新，避免重复重渲染场景。
          this.renderer.setRenderTarget(null);
          this.renderer.clearDepth();
          this.renderer.render(this.scene, this.camera);
          this.frameCacheDirty = false;
          this.rtStale = true;
          return;
        }
      } else if (this.rtStale) {
        if (this.forceMsaa || this.canInteractHq()) {
          // 静止首帧也走 RT + blit，与移动帧保持同一路径，避免松手瞬间「RT 帧→直绘帧」跳变。
          this.refreshFrameRtAndBake();
          this.rtStale = false;
          // 落到下方 blit
        } else {
          // 静止首帧：先直接渲染（与活动帧像素一致 → 零跳变），再悄悄把当前画面刷进离屏 RT 供后续贴图
          this.renderer.setRenderTarget(null);
          this.renderer.clearDepth();
          this.renderer.render(this.scene, this.camera);
          this.renderToRt(this.frameRt!);
          this.rtStale = false;
          return;
        }
      }
      // 完全静止帧（或内容变化刚刷过 RT）：只把离屏 RT 贴到画布（2 个三角形），
      // 空闲 CPU 塌缩到极低，彻底解决弱机「空闲也每帧重绘整场景 → CPU 长期 90%」的问题。
      // s809：优先贴「已烘焙 FXAA 结果」的纯 1 采样图（FXAA 只在画面变化时算一次），
      // 静止画面像素级不变、软光栅采样成本从最多 9 次降到 1 次。尚未烘焙好时回退原 blit，绝不出现空帧。
      const useBakedBlit = this.fxBake && this.fxaaMode && this.fxaaBaked
        && !!this.plainBlitScene && !!this.plainBlitMat
        && this.plainBlitMat.map === this.fxaaRt?.texture;
      if (this.probeStats && useBakedBlit) this.statsPath += ' +烘焙FXAA';
      this.renderer.setViewport(0, 0, vw, vh);
      this.renderer.setScissor(0, 0, vw, vh);
      this.renderer.setScissorTest(false);
      this.renderer.clearDepth();
      this.renderer.render(useBakedBlit ? this.plainBlitScene! : this.blitScene!, this.blitCam!);
      return;
    }

    // ── 非低配：直绘场景（原稳健路径）──
    if (this.probeStats) this.statsPath = '直绘(全分辨率)';
    // AMap 每帧会清掉本层颜色+深度缓冲后再回调本函数。
    // 重置到屏幕缓冲并仅清深度（不清颜色，避免擦掉底图）：让模型从干净的深度状态自算遮挡关系，
    // 始终压在底图之上，避免地形/建筑深度误遮挡导致的闪烁类伪影。
    this.renderer.setRenderTarget(null);
    this.renderer.clearDepth();
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * 是否需要走离屏 RT 合成路径。
   * - 低配/软件渲染：为省 CPU（空闲帧只贴图）。
   * - WebGL1 + 画质增强：为拿到「超采样 + downsample + 锐化」这一唯一的抗锯齿手段
   *   （WebGL1 没有硬件 MSAA，且高德共享 context 下 renderer 的 antialias 参数无效）。
   *   若不走此路径，WebGL1 非低配机会完全没有任何抗锯齿 → 近看锯齿、远看糊。
   */
  private needsRtPath(): boolean {
    if (this.frameCacheBroken) return false;
    if (this.forceMsaa) return true; // 诊断 ?msaa=1：强制走带 MSAA 的离屏 RT 路径（采样数见 msaaSamples）
    if (this.lowEnd) return true;
    const isWebGL2 = !!this.renderer?.capabilities?.isWebGL2;
    return this.qualityBoost && !isWebGL2;
  }

  /**
   * 离屏 RT 相对 drawingBuffer 的超采样倍率（1 = 不超采样）。
   * WebGL1 无硬件 MSAA，靠放大 RT 再 downsample 抗锯齿——这是高德共享 context 下唯一真正能落地的抗锯齿手段。
   *
   * ⚠️ 修正：旧逻辑用「名义 pixelRatio / deviceDpr」抵扣超采样（ss = QUALITY_SS / (pr / dpr)），
   * 低分屏 dpr=1 时 pixelRatio 名义抬到 1.35，恰好把 1.35 抵扣成 1.00x。但高德托管画布的真实
   * drawingBuffer 由地图控制，renderer.setPixelRatio(1.35) 往往落不到实际像素上（名义抬升、实际未变），
   * 若据此把 RT 倍率算成 1.00 就等于完全没超采样、锐化也被判「无 downsample」自动关 → 依然糊。
   * 故 WebGL1 + 画质增强档下直接返回档位倍率 QUALITY_SS（与像素比共用同一档位值），真正放大 RT
   * 再由 LinearFilter downsample 缩回屏幕，锐化随之按倍率自动生效。
   */
  private supersampleFactor(): number {
    const isWebGL2 = !!this.renderer?.capabilities?.isWebGL2;
    if (!this.qualityBoost || isWebGL2) return 1;
    // FXAA 模式本设计就是「全分辨率 RT + FXAA 后处理」，抗锯齿交给 FXAA 固定成本那趟；
    // 若这里仍叠加 1.35x 超采样，RT 面积涨 1.8x（2K 上卡顿、低分屏上 downsample 发糊），
    // 白白扛填充率却与 FXAA 重复。故 FXAA 模式下强制 1x。
    if (this.fxaaMode) return 1;
    return MapScene.QUALITY_SS;
  }

  /**
   * 实际注入的锐化强度。锐化的初衷是补偿「超采样 downsample 造成的模糊」——
   * 只有当 RT 比 drawingBuffer 大（ss>1，确实发生了 downsample）时才有 blur 可补偿，
   * 此时按超采样比例给出强度（ss=QUALITY_SS → 满强度 QUALITY_SHARP）。
   * 若 ss=1（WebGL2 走硬件 MSAA / ?q=low 关闭画质增强：无 downsample），锐化就是无补偿的
   * 纯锐化，会放大边缘高频 → 近看锯齿，故归零。低分屏 WebGL1 + 画质增强下 ss 现在恒为
   * QUALITY_SS（见 supersampleFactor 修正），锐化不再被误判「无 downsample」关掉。
   */
  private effectiveSharp(): number {
    const ss = this.supersampleFactor();
    const ratio = Math.min(1, Math.max(0, (ss - 1) / (MapScene.QUALITY_SS - 1)));
    return MapScene.QUALITY_SHARP * ratio;
  }

  /** 计算离屏 RT 的实际物理尺寸（含画质增强档的 WebGL1 超采样倍率）；与 rebuildFrameRt 共用，保证 key 一致 */
  private frameRtSize(bufW: number, bufH: number): { w: number; h: number } {
    const ss = this.supersampleFactor();
    // ?msaa=1 诊断态：MSAA RT 按 msaascale 缩小（默认 0.75 → 填充率 56%），压低横向拖拽负载。
    // 缩小的 RT 靠 MSAA + LinearFilter blit 放大，抗锯齿仍在（不像无 MSAA 的纯降采样会出虚线）。
    const scale = this.forceMsaa ? this.msaascale : 1;
    return { w: Math.max(1, Math.round(bufW * ss * scale)), h: Math.max(1, Math.round(bufH * ss * scale)) };
  }

  /** 懒初始化离屏缓存：首次或尺寸变化时构建 RT 与全屏贴图场景；返回是否可用 */
  private ensureFrameCache(bufW: number, bufH: number): boolean {
    const rtSize = this.frameRtSize(bufW, bufH);
    if (!this.frameRt || this.frameRtKey !== `${rtSize.w}x${rtSize.h}`) {
      this.rebuildFrameRt(bufW, bufH);
    }
    // 交互期低分辨率 RT 随全分辨率 RT 同步构建/重建
    this.buildLowRt(bufW, bufH);
    if (!this.blitScene) this.buildBlitScene();
    // s809：静止帧预烘焙 FXAA 链路（尺寸/纹理不变时直接复用，零开销）
    this.ensureFxaaBake();
    return !!this.frameRt && !!this.blitScene && !this.frameCacheBroken;
  }

  /** 按当前画布尺寸重建离屏渲染目标；低配/软件渲染下关闭多重采样以削减移动帧开销 */
  private rebuildFrameRt(w: number, h: number): void {
    this.frameRt?.dispose();
    const isWebGL2 = !!this.renderer?.capabilities?.isWebGL2;
    // 低配/软件渲染下默认关 MSAA：RT 仅在视角/内容变化时重渲染，多重采样在弱机上反而拖慢移动帧。
    // 画质增强档：低配也开（仅 WebGL2），边缘/细线抗锯齿是这里真正生效的（renderer 的 antialias 对共享 context 无效）。
    // ?msaa=1 诊断态改用可配置采样数（默认 2x，减轻横向拖拽填充率负载；?msaa=4 回到 4x）。
    const samples = isWebGL2 && (!this.lowEnd || this.qualityBoost)
      ? (this.forceMsaa ? this.msaaSamples : 4)
      : 0;
    // 超采样：WebGL1 低配机无法用 MSAA，画质增强档下改为放大离屏 RT、再在 blit 时缩回屏幕，
    // 由纹理的 LinearFilter 完成 downsample 抗锯齿。WebGL2 已有 4x MSAA，无需再放大、避免双重开销。
    // 尺寸计算与 ensureFrameCache 共用 frameRtSize()，保证 key 与实际尺寸严格一致。
    const { w: rtW, h: rtH } = this.frameRtSize(w, h);
    const opts: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
      samples,
    };
    try {
      this.frameRt = new THREE.WebGLRenderTarget(rtW, rtH, opts);
      this.frameCacheBroken = false;
    } catch {
      // 多重采样 RT 创建失败（极少见）→ 退化为无采样，仍走缓存路径
      try {
        this.frameRt = new THREE.WebGLRenderTarget(rtW, rtH, { ...opts, samples: 0 });
        this.frameCacheBroken = false;
      } catch {
        this.frameRt = null;
        this.frameCacheBroken = true;
      }
    }
    // RT 尺寸/纹理变化 → 旧缓存失效，下一帧需直绘一帧待静止后再悄悄刷新
    this.frameCacheDirty = true;
    this.rtStale = true;
    // RT 重建后纹理对象已换，贴图材质需指向新纹理（blit 场景已构建时）
    if (this.blitMat && this.frameRt) {
      this.blitMat.map = this.frameRt.texture;
      this.blitMat.needsUpdate = true;
    }
    // 超采样改变了 RT 物理尺寸 → 同步锐化 shader 的 texel（1/像素），否则锐化半径按旧尺寸算会糊。
    // 同时同步强度：ss 变化时（如窗口/dpr 变化）无 downsample 时须归零，否则会对等大 RT 做纯锐化→锯齿。
    if (this.blitSharpUniforms && this.frameRt) {
      this.blitSharpUniforms.uTexel.value.set(1 / this.frameRt.width, 1 / this.frameRt.height);
      // FXAA 模式下 uSharp 实际是 FXAA 强度，不能被 effectiveSharp() 覆盖为 0
      if (!this.fxaaMode) this.blitSharpUniforms.uSharp.value = this.effectiveSharp();
    }
    this.frameRtKey = `${rtW}x${rtH}`;
  }

  /** s809：释放预烘焙 FXAA 链路资源（尺寸/纹理变化或销毁时） */
  private disposeFxaaBake(): void {
    for (const s of [this.fxaaBakeScene, this.plainBlitScene]) {
      s?.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) {
          m.geometry?.dispose?.();
          (m.material as THREE.Material)?.dispose?.();
        }
      });
    }
    this.fxaaBakeScene = null;
    this.fxaaBakeMat = null;
    this.plainBlitScene = null;
    this.plainBlitMat = null;
    this.fxaaRt?.dispose();
    this.fxaaRt = null;
    this.fxaaRtKey = '';
    this.fxaaBaked = false;
  }

  /**
   * s809：确保预烘焙 FXAA 链路可用。每帧由 ensureFrameCache 调用，但尺寸/纹理不变时零开销。
   * fxaaRt 与 frameRt 同尺寸、同线性色彩空间；烘焙材质渲进 RT 时不做 sRGB 编码，
   * 静止帧贴 fxaaRt 到屏幕时才统一编码一次，与旧「frameRt → FXAA → 编码」链路等价。
   */
  private ensureFxaaBake(): boolean {
    if (!this.fxBake || !this.fxaaMode || !this.renderer || !this.frameRt || !this.blitCam) return false;
    const w = this.frameRt.width;
    const h = this.frameRt.height;
    const key = `${w}x${h}`;
    if (this.fxaaRt && this.fxaaRtKey === key
        && this.fxaaBakeScene && this.plainBlitScene
        && this.fxaaBakeMat?.map === this.frameRt.texture
        && this.plainBlitMat?.map === this.fxaaRt.texture) return true;
    this.disposeFxaaBake();
    try {
      this.fxaaRt = new THREE.WebGLRenderTarget(w, h, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        generateMipmaps: false,
        depthBuffer: false,
        stencilBuffer: false,
        samples: 0,
      });
    } catch {
      return false;
    }
    this.fxaaRtKey = key;
    // 烘焙材质：FXAA 注入与 buildBlitScene 逐字一致，区别仅在输出到 RT（线性空间、不做混合）
    const rt = this.frameRt;
    const bakeMat = new THREE.MeshBasicMaterial({
      map: rt.texture,
      // s810：必须 transparent:true，否则 three 会定义 OPAQUE 宏，opaque_fragment 里
      // 强制 diffuseColor.a=1.0 → fxaaRt 整张变成不透明，空处是纯黑；静止帧贴这张全屏黑图
      // 就会把下层高德底图完全盖掉（表现为「静止黑底、移动时底图又出现」）。
      // 同时显式 NoBlending：不做 alpha 混合直接写入，保留 frameRt 的 alpha 又不预乘 RGB，
      // 与「frameRt → FXAA → 屏幕」旧链路像素级等价（半透明边缘不会二次变暗）。
      transparent: true,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    bakeMat.onBeforeCompile = (shader) => {
      const texel = { value: new THREE.Vector2(1 / rt.width, 1 / rt.height) };
      const strong = { value: this.fxaastrong };
      shader.uniforms.uTexel = texel;
      shader.uniforms.uFxaaStrong = strong;
      shader.fragmentShader = 'uniform vec2 uTexel;\nuniform float uFxaaStrong;\n' + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `#include <map_fragment>
         #ifdef USE_MAP
           vec3 rgbNW = texture2D(map, vMapUv + vec2(-1.0,-1.0)*uTexel).rgb;
           vec3 rgbNE = texture2D(map, vMapUv + vec2( 1.0,-1.0)*uTexel).rgb;
           vec3 rgbSW = texture2D(map, vMapUv + vec2(-1.0, 1.0)*uTexel).rgb;
           vec3 rgbSE = texture2D(map, vMapUv + vec2( 1.0, 1.0)*uTexel).rgb;
           vec3 rgbM  = diffuseColor.rgb;
           vec3 lumaW = vec3(0.299, 0.587, 0.114);
           float lNW = dot(rgbNW, lumaW), lNE = dot(rgbNE, lumaW);
           float lSW = dot(rgbSW, lumaW), lSE = dot(rgbSE, lumaW), lM = dot(rgbM, lumaW);
           float lMin = min(lM, min(min(lNW,lNE), min(lSW,lSE)));
           float lMax = max(lM, max(max(lNW,lNE), max(lSW,lSE)));
           float fxRange = lMax - lMin;
           if (fxRange >= 0.0312) {
             vec2 fxDir = vec2(-((lNW+lNE)-(lSW+lSE)), (lNW+lSW)-(lNE+lSE));
             float fxReduce = max((lNW+lNE+lSW+lSE)*0.25*0.125, 1.0/128.0);
             float fxRcp = 1.0/(min(abs(fxDir.x),abs(fxDir.y))+fxReduce);
             fxDir = clamp(fxDir*fxRcp, -8.0, 8.0)*uTexel;
             vec3 fxA = 0.5*(texture2D(map, vMapUv+fxDir*(1.0/3.0-0.5)).rgb
                           + texture2D(map, vMapUv+fxDir*(2.0/3.0-0.5)).rgb);
             vec3 fxB = fxA*0.5 + 0.25*(texture2D(map, vMapUv+fxDir*-0.5).rgb
                                      + texture2D(map, vMapUv+fxDir* 0.5).rgb);
             float lB = dot(fxB, lumaW);
             diffuseColor.rgb = mix(diffuseColor.rgb, (lB < lMin || lB > lMax) ? fxA : fxB, uFxaaStrong);
           }
         #endif`,
      );
    };
    bakeMat.customProgramCacheKey = () => 'fxaa-bake-' + this.fxaastrong.toFixed(2);
    this.fxaaBakeMat = bakeMat;
    const bakeQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bakeMat);
    bakeQuad.frustumCulled = false;
    this.fxaaBakeScene = new THREE.Scene();
    this.fxaaBakeScene.add(bakeQuad);
    // 静止帧贴图材质：纯 1 采样，无任何后处理注入
    const plainMat = new THREE.MeshBasicMaterial({
      map: this.fxaaRt.texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.plainBlitMat = plainMat;
    const plainQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), plainMat);
    plainQuad.frustumCulled = false;
    this.plainBlitScene = new THREE.Scene();
    this.plainBlitScene.add(plainQuad);
    return true;
  }

  /** s809：把 frameRt 的 FXAA 结果烘焙进 fxaaRt（只在画面变化时跑一次） */
  private bakeFxaa(): void {
    if (!this.renderer || !this.fxaaRt || !this.fxaaBakeScene || !this.blitCam) return;
    const r = this.renderer;
    const prevColor = r.getClearColor(new THREE.Color()).clone();
    const prevAlpha = r.getClearAlpha();
    const prevAutoClear = r.autoClear;
    // fxaaRt 无 depth/stencil 附件：手动只清颜色，避免 autoClear 去清不存在的缓冲
    r.autoClear = false;
    r.setRenderTarget(this.fxaaRt);
    r.setClearColor(0x000000, 0);
    r.clear(true, false, false);
    r.render(this.fxaaBakeScene, this.blitCam);
    r.setRenderTarget(null);
    r.setClearColor(prevColor, prevAlpha);
    r.autoClear = prevAutoClear;
    this.fxaaBaked = true;
  }

  /** s809：刷新 frameRt 后顺带烘焙一次 FXAA（仅 FXAA 模式 + 预烘焙开启时） */
  private refreshFrameRtAndBake(): void {
    this.renderToRt(this.frameRt!);
    if (this.fxBake && this.fxaaMode) this.bakeFxaa();
  }

  /** 构建全屏贴图场景（正交相机 + 一个 quad 采样离屏纹理） */
  private buildBlitScene(): void {
    // - texture colorSpace 保持默认（线性）：场景渲染进 RT 时不做 sRGB 编码，
    //   贴图时由 MeshBasicMaterial 的 colorspace_fragment 完成编码，与直绘路径一致；
    // - toneMapped=false：色调映射已在场景渲染进 RT 时应用，贴图时不能再来一次；
    // - transparent=true：用标准 alpha 混合叠加到 AMap 清空后的画布上，底图从下层透出。
    const mat = new THREE.MeshBasicMaterial({
      map: this.frameRt!.texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const rt = this.frameRt!;
    if (this.fxaaMode) {
      // FXAA 后处理：全屏 5 点亮度对比检测边缘并做邻域混合，成本固定（不随模型占屏面积增长），
      // 压制高频纹理走样（墙面线/女儿墙/水面/树冠的时域闪烁）。放在 map_fragment 之后线性空间处理。
      mat.onBeforeCompile = (shader) => {
        const texel = { value: new THREE.Vector2(1 / rt.width, 1 / rt.height) };
        const strong = { value: this.fxaastrong };
        shader.uniforms.uTexel = texel;
        shader.uniforms.uFxaaStrong = strong;
        this.blitSharpUniforms = { uTexel: texel, uSharp: strong };
        shader.fragmentShader = 'uniform vec2 uTexel;\nuniform float uFxaaStrong;\n' + shader.fragmentShader;
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <map_fragment>',
          `#include <map_fragment>
           #ifdef USE_MAP
             vec3 rgbNW = texture2D(map, vMapUv + vec2(-1.0,-1.0)*uTexel).rgb;
             vec3 rgbNE = texture2D(map, vMapUv + vec2( 1.0,-1.0)*uTexel).rgb;
             vec3 rgbSW = texture2D(map, vMapUv + vec2(-1.0, 1.0)*uTexel).rgb;
             vec3 rgbSE = texture2D(map, vMapUv + vec2( 1.0, 1.0)*uTexel).rgb;
             vec3 rgbM  = diffuseColor.rgb;
             vec3 lumaW = vec3(0.299, 0.587, 0.114);
             float lNW = dot(rgbNW, lumaW), lNE = dot(rgbNE, lumaW);
             float lSW = dot(rgbSW, lumaW), lSE = dot(rgbSE, lumaW), lM = dot(rgbM, lumaW);
             float lMin = min(lM, min(min(lNW,lNE), min(lSW,lSE)));
             float lMax = max(lM, max(max(lNW,lNE), max(lSW,lSE)));
             float fxRange = lMax - lMin;
             if (fxRange >= 0.0312) {
               vec2 fxDir = vec2(-((lNW+lNE)-(lSW+lSE)), (lNW+lSW)-(lNE+lSE));
               float fxReduce = max((lNW+lNE+lSW+lSE)*0.25*0.125, 1.0/128.0);
               float fxRcp = 1.0/(min(abs(fxDir.x),abs(fxDir.y))+fxReduce);
               fxDir = clamp(fxDir*fxRcp, -8.0, 8.0)*uTexel;
               vec3 fxA = 0.5*(texture2D(map, vMapUv+fxDir*(1.0/3.0-0.5)).rgb
                             + texture2D(map, vMapUv+fxDir*(2.0/3.0-0.5)).rgb);
               vec3 fxB = fxA*0.5 + 0.25*(texture2D(map, vMapUv+fxDir*-0.5).rgb
                                        + texture2D(map, vMapUv+fxDir* 0.5).rgb);
               float lB = dot(fxB, lumaW);
               diffuseColor.rgb = mix(diffuseColor.rgb, (lB < lMin || lB > lMax) ? fxA : fxB, uFxaaStrong);
             }
           #endif`,
        );
      };
      mat.customProgramCacheKey = () => 'blit-fxaa-' + this.fxaastrong.toFixed(2);
    } else if (this.qualityBoost && this.effectiveSharp() > 0) {
      // 画质增强档锐化：强度为 0 时（WebGL2 无 downsample）不再注入，省掉每像素 4 次无效采样。
      // 放在 map_fragment 之后、colorspace_fragment 之前，线性空间处理不变色。
      const sharpVal = this.effectiveSharp();
      mat.onBeforeCompile = (shader) => {
        const texel = { value: new THREE.Vector2(1 / rt.width, 1 / rt.height) };
        const sharp = { value: sharpVal };
        shader.uniforms.uTexel = texel;
        shader.uniforms.uSharp = sharp;
        this.blitSharpUniforms = { uTexel: texel, uSharp: sharp };
        shader.fragmentShader = 'uniform vec2 uTexel;\nuniform float uSharp;\n' + shader.fragmentShader;
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <map_fragment>',
          `#include <map_fragment>
           #ifdef USE_MAP
             vec3 sharpSum = texture2D(map, vMapUv + vec2(uTexel.x, 0.0)).rgb
                           + texture2D(map, vMapUv - vec2(uTexel.x, 0.0)).rgb
                           + texture2D(map, vMapUv + vec2(0.0, uTexel.y)).rgb
                           + texture2D(map, vMapUv - vec2(0.0, uTexel.y)).rgb;
             vec3 sharpBlur = sharpSum * 0.25;
             diffuseColor.rgb += uSharp * (diffuseColor.rgb - sharpBlur);
           #endif`,
        );
      };
      mat.customProgramCacheKey = () => 'blit-sharp-' + sharpVal.toFixed(3);
    }
    this.blitMat = mat;
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    quad.frustumCulled = false;
    this.blitScene = new THREE.Scene();
    this.blitScene.add(quad);
    this.blitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.frameCacheDirty = true;
  }

  /** 把场景渲染进指定离屏 RT（视口由 setRenderTarget 自动设为 RT 全尺寸，透明清空） */
  private renderToRt(rt: THREE.WebGLRenderTarget): void {
    if (!this.renderer || !this.scene || !this.camera) return;
    const r = this.renderer;
    // ⚠️ setClearColor 是 renderer 的**持久全局状态**，而这里的 WebGL context 与高德底图共享。
    // 低配 RT 路径每次内容变化都会把它改成透明黑；若不还原，高德按自己的状态缓存清屏时
    // 可能沿用错误颜色 → 底图整片变成透明，露出 .amap-container 的浅灰白底（背景白闪）。
    // 故先保存、用完立即还原，绝不把临时清屏色留给底图渲染器。
    const prevColor = r.getClearColor(new THREE.Color()).clone();
    const prevAlpha = r.getClearAlpha();
    // ⚠️ super采样修正：不要在这里手动 setViewport/setScissor(0,0,w,h)。
    // three 的 setViewport 会再乘 pixelRatio，而本函数收到的 w/h 是 drawingBuffer 物理像素，
    // 非 1 的 pixelRatio 下会被重复放大；且超采样后 RT 物理尺寸=w*SS，和传入的 w 不一致。
    // setRenderTarget(rt) 已自动把视口/裁剪设为 RT 的完整物理尺寸（WebGLRenderer.js 2274 行），直接用即可。
    r.setRenderTarget(rt);
    r.setClearColor(0x000000, 0);
    r.clear(true, true, false);
    r.render(this.scene, this.camera);
    r.setRenderTarget(null);
    r.setClearColor(prevColor, prevAlpha);
  }

  /** 确保交互期低分辨率渲染链路可用：低分辨率 RT（尺寸/重建复用 buildLowRt 的去重逻辑）+ 专用放大贴图场景。
   *  与空闲帧的全分辨率 frameRt/blitScene 完全分离，避免交互期改写它们的纹理/锐化状态。 */
  private ensureInteractionRt(bufW: number, bufH: number): boolean {
    if (!this.renderer) return false;
    this.buildLowRt(bufW, bufH);
    if (!this.frameRtLow) return false;
    if (!this.lowBlitScene || !this.lowBlitCam || !this.lowBlitMat
        || this.lowBlitMat.map !== this.frameRtLow.texture) {
      this.lowBlitScene?.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) { m.geometry?.dispose?.(); (m.material as THREE.Material)?.dispose?.(); }
      });
      const mat = new THREE.MeshBasicMaterial({
        map: this.frameRtLow.texture,
        transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
      });
      // 交互期锐化：默认关闭（dragSharp=0）。0.85x 放大后细线略灰但连续稳定；
      // unsharp 会把 subpixel 白线的明暗差推向两极，拖拽时产生虚线/分散闪烁，故不再默认注入。
      // 仅当用户 ?dragsharp=>0 时才注入；uTexel 按 low RT 尺寸。
      if (this.dragSharp > 0) {
        const rt = this.frameRtLow;
        mat.onBeforeCompile = (shader) => {
          const texel = { value: new THREE.Vector2(1 / rt.width, 1 / rt.height) };
          const sharp = { value: this.dragSharp };
          shader.uniforms.uTexel = texel;
          shader.uniforms.uSharp = sharp;
          shader.fragmentShader = 'uniform vec2 uTexel;\nuniform float uSharp;\n' + shader.fragmentShader;
          shader.fragmentShader = shader.fragmentShader.replace(
            '#include <map_fragment>',
            `#include <map_fragment>
             #ifdef USE_MAP
               vec3 sharpSum = texture2D(map, vMapUv + vec2(uTexel.x, 0.0)).rgb
                             + texture2D(map, vMapUv - vec2(uTexel.x, 0.0)).rgb
                             + texture2D(map, vMapUv + vec2(0.0, uTexel.y)).rgb
                             + texture2D(map, vMapUv - vec2(0.0, uTexel.y)).rgb;
               diffuseColor.rgb += uSharp * (diffuseColor.rgb - sharpSum * 0.25);
             #endif`,
          );
        };
        mat.customProgramCacheKey = () => 'lowblit-sharp-' + this.dragSharp.toFixed(3);
      }
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
      quad.frustumCulled = false;
      this.lowBlitScene = new THREE.Scene();
      this.lowBlitScene.add(quad);
      this.lowBlitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this.lowBlitMat = mat;
    }
    return true;
  }

  /** 构建交互期降分辨率 RT（拖拽/缩放时降填充率压 CPU）；尺寸随全分辨率 RT 同步 */
  private buildLowRt(w: number, h: number): void {
    if (!this.renderer) return;
    // s799：交互帧 RT 统一用 dragRes（默认 0.7 → 像素量减半，直击已确认的填充率瓶颈）。
    // 关键：frameRtLow 只服务拖动帧；静止帧/松手后走全分辨率 frameRt 或直绘，画质完全不变。
    // ?dragres=1 回退到旧策略（低配/高分屏 0.85、高配普通屏 1）。详见 INTERACT_DOWNSCALE_MIN_PIXELS 注释。
    const scale = this.dragRes < 1
      ? this.dragRes
      : (this.canInteractDownscale(w, h) ? MapScene.INTERACT_SCALE : 1);
    const lw = Math.max(1, Math.round(w * scale));
    const lh = Math.max(1, Math.round(h * scale));
    // ⚠️ ensureFrameCache() 每帧都会调用本方法。此前这里无条件 dispose + new WebGLRenderTarget，
    // 等于拖拽/移动时**每帧销毁并重建一张 GPU 纹理 + FBO**（还伴随事件注册与 GC 抖动），
    // 是移动模型持续卡顿的一个实打实的开销源。尺寸没变就直接复用。
    if (this.frameRtLow && this.lowRtW === lw && this.lowRtH === lh) return;
    this.frameRtLow?.dispose();
    // 🔴 交互期 RT 绝不开 MSAA：0.6x RT 上开 4x MSAA 的填充率 = 0.36×4 = 1.44x，
    //   比全分辨率直绘还贵，完全违背降载初衷。低分辨率放大本身就有线性插值抗锯齿，无需 MSAA。
    const opts: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      generateMipmaps: false, depthBuffer: true, stencilBuffer: false, samples: 0,
    };
    try {
      this.frameRtLow = new THREE.WebGLRenderTarget(lw, lh, opts);
    } catch {
      try { this.frameRtLow = new THREE.WebGLRenderTarget(lw, lh, { ...opts, samples: 0 }); }
      catch { this.frameRtLow = null; }
    }
    this.lowRtW = lw;
    this.lowRtH = lh;
  }

  /**
   * 检测地图视角是否变化（中心点 / 缩放 / 旋转 / 俯仰），
   * 变化时通知上层重算锚定浮层的屏幕位置。
   * 放在渲染帧里做「签名比对」，可自然覆盖拖拽、滚轮缩放、旋转、飞行等所有情况，
   * 且视角静止时不会重复触发。
   */
  private syncViewChange(): void {
    if (!this.map) return;
    let sig = '';
    try {
      const c = this.map.getCenter?.();
      sig = [
        c?.lng,
        c?.lat,
        this.map.getZoom?.(),
        this.map.getRotation?.(),
        this.map.getPitch?.(),
      ].join(',');
    } catch {
      return;
    }
    if (sig === this.lastViewSig) return;
    this.lastViewSig = sig;
    // 视角正在变化 → 记录时间戳，供 hoverDomHandler 在拖动/缩放/飞行期间跳过悬停拾取
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    this.lastViewChangeAt = now;
    // 🔴 交互期标记：默认走 0.85x 降采样防卡（低配强制、非低配低分屏按阈值跳过）；mip 推糊已默认关闭。
    if (this.dragQuality && !this.fitRefine && this.firstFrameNotified) {
      if (!this.interacting) this.setInteractionMipBias(true); // s649：拖拽开始 → 贴图推向模糊 mip 消走样闪烁
      this.interacting = true;
      if (this.interactTimer) clearTimeout(this.interactTimer);
      this.interactTimer = setTimeout(() => {
        this.interactTimer = null;
        this.interacting = false;
        this.setInteractionMipBias(false); // 松手 → 立即恢复静止 mip，静态画质不变
        // 静止后全分辨率重渲一帧：清 contentDirty 标志让 renderCachedFrame 走原路径刷新
        this.frameCacheDirty = true;
        this.rtStale = true;
        this.scheduleRender();
      }, 120);
    }
    this.callbacks.onViewChange?.();
  }

  // -------------------------------------------------------------------------
  // 销毁
  // -------------------------------------------------------------------------
  destroy(): void {
    this.disposed = true;
    if (this.panSettleTimer !== null) {
      window.clearTimeout(this.panSettleTimer);
      this.panSettleTimer = null;
    }
    // 视角模式 DOM 监听（若处于该模式）
    this.unbindOrbitDom();
    // 悬停拾取：移除原生监听并取消挂起的 rAF，避免跨实例泄漏
    if (this.hoverDomHandler) {
      this.container.removeEventListener('pointermove', this.hoverDomHandler, { capture: true } as EventListenerOptions);
      this.hoverDomHandler = null;
    }
    if (this.pointerDownHandler) {
      this.container.removeEventListener('pointerdown', this.pointerDownHandler, { capture: true } as EventListenerOptions);
      this.pointerDownHandler = null;
    }
    if (this.panPointerGuardHandler) {
      const gh = this.panPointerGuardHandler;
      window.removeEventListener('mousemove', gh, { capture: true } as EventListenerOptions);
      window.removeEventListener('touchmove', gh, { capture: true } as EventListenerOptions);
      this.panPointerGuardHandler = null;
    }
    if (this.pointerUpHandler) {
      window.removeEventListener('pointerup', this.pointerUpHandler, { capture: true } as EventListenerOptions);
      window.removeEventListener('pointercancel', this.pointerUpHandler, { capture: true } as EventListenerOptions);
      this.pointerUpHandler = null;
    }
    this.pointerIsDown = false;
    if (this.hoverRafId !== null) {
      cancelAnimationFrame(this.hoverRafId);
      this.hoverRafId = null;
    }
    // 量算叠加层：取消挂起的预览帧、释放几何/材质（measureScene 不在主 scene 里，不会被统一遍历到）
    this.cancelMeasurePreview();
    this.clearMeasureGraphics();
    this.measureScene = null;
    this.measureGroup = null;
    this.savedCameraForMeasure = null;
    this.clearRooms();
    // 低配帧缓存 / 贴图场景 / 高亮材质缓存：随渲染器一起释放
    this.frameRt?.dispose();
    this.frameRt = null;
    this.frameRtLow?.dispose();
    this.frameRtLow = null;
    this.lowRtW = 0;
    this.lowRtH = 0;
    this.frameRtKey = '';
    this.groundMaskTexture?.dispose();
    this.groundMaskTexture = null;
    this.groundClipMaskTexture?.dispose();
    this.groundClipMaskTexture = null;
    this.groundBaseMesh = null;
    this.groundClipRootInv = null;
    this.fogCorners = null;
    if (this.scene) this.scene.fog = null;
    if (this.interactTimer) { clearTimeout(this.interactTimer); this.interactTimer = null; }
    if (this.panLimitTimer !== null) { window.clearTimeout(this.panLimitTimer); this.panLimitTimer = null; }
    try {
      this.map?.off?.('mapmove', this.onMapMoveGuard);
      this.map?.off?.('zoomend', this.onZoomEndGuard);
      this.map?.off?.('moveend', this.onMoveEndGuard);
    } catch { /* ignore */ }
    this.panAnchor = null;
    this.panRectBase = null;
    this.modelPanBounds = null;
    this.modelPanBoundsWorld = null;
    this.panGuardWall = null;
    this.panFitZoom = null;
    this.clearSkyClip();
    this.interacting = false;
    this.blitScene?.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.geometry?.dispose?.();
        (m.material as THREE.Material)?.dispose?.();
      }
    });
    this.blitScene = null;
    this.blitCam = null;
    this.blitMat = null;
    this.blitSharpUniforms = null;
    this.disposeFxaaBake(); // s809：预烘焙 FXAA 的 RT 与两个全屏 quad 一并释放
    this.lowBlitScene?.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.geometry?.dispose?.();
        (m.material as THREE.Material)?.dispose?.();
      }
    });
    this.lowBlitScene = null;
    this.lowBlitCam = null;
    this.lowBlitMat = null;
    this.highlightMatCache.forEach((m) => m.dispose());
    this.highlightMatCache.clear();
    try {
      if (this.glLayer && this.map) this.map.remove(this.glLayer);
    } catch {
      /* ignore */
    }
    this.glLayer = null;

    // 移除常驻标签 DOM，避免跨实例泄漏
    this.destroyLabels();

    // 移除页面可见性监听，避免监听器跨实例泄漏
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }

    if (this.modelRoot) {
      this.modelRoot.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.geometry?.dispose?.();
          const mat = mesh.material as any;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose?.());
          else mat?.dispose?.();
        }
      });
      this.modelRoot = null;
    }

    this.renderer?.dispose();
    this.renderer?.forceContextLoss?.();
    this.renderer = null;
    this.scene = null;
    this.camera = null;

    if (this.map) {
      try {
        this.map.destroy();
      } catch {
        /* ignore */
      }
      this.map = null;
      this.customCoords = null;
    }
  }
}
