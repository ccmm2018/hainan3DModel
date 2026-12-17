/**
 * 场景全局配置
 *
 * 关键说明：
 * - `center` / `anchor` 使用 WGS84 经纬度（[lng, lat]）。
 *   代码内部会自动完成 WGS84 → GCJ-02 转换，以对齐高德底图（GCJ-02）。
 * - `anchor` 是 GLB 模型放置的锚点，模型原点将对齐到该经纬度。
 * - `anchorOffset` 用于「微调对齐」：以米为单位，[东向, 北向]，正值向东/北偏移。
 */

export interface SceneConfig {
  /** 地图中心（WGS84 [lng, lat]） */
  center: [number, number];
  /** 初始缩放级别 */
  zoom: number;
  /**
   * 全校 3D 视角下，用户滚轮/手势可放大的上限 = 自动取景 zoom + 本值（级）。
   * 默认 0.5：取景时模型已完整填满屏幕，再放大就会让模型部分超出视野、怎么拖都看不全。
   * 用高德 setZooms 原生硬停（不是事后拉回，无回弹）。进入室内楼层视角时临时放宽到 20。
   * URL ?zoomcap=<级数> 可覆盖；设 2 相当于关闭限制（回到旧行为）。
   */
  overviewZoomCap?: number;
  /**
   * 取景完成后把地图画布向上移动、并等量加高，让 pitch 斜视固有的上方天空区落到可视区之外。
   * 单位 = 视口高度比例（0.13 ≈ 117px@900）。俯仰角、缩放、模型坐标均不变，只裁掉天空。
   * 0 = 不裁（保留原始构图）。URL ?skyclip=<比例> 可覆盖。
   */
  skyClipFrac?: number;
  /** 初始倾斜角（3D 视角） */
  pitch: number;
  /**
   * 初始水平旋转角（度，顺时针 0~360）——只绕竖直轴转视角，不改变俯仰角与缩放。
   * 用于让加载后的默认视角正对校门横栏。默认 0 = 正北朝上。
   * 调试时可在 URL 加 `?rot=<角度>` 临时覆盖本值，不用重新构建。
   */
  initialRotation?: number;
  /**
   * 加载取景的额外屏幕平移 [往左, 往远处]，单位分别是屏幕宽 / 高的比例（0~0.2）。
   * - 第 1 项：正值 = 模型在画面里再往左挪；
   * - 第 2 项：正值 = 模型往画面深处（屏幕上）退，近处的校门横栏离镜头远一点、不再怼脸。
   * 这是纯取景平移：只改地图中心，zoom / pitch / rotation 一律不动，模型本身坐标也不改。
   * 调试时可在 URL 加 `?nx=<比例>&ny=<比例>` 临时覆盖，不用重新构建。默认 [0.05, 0.06]。
   */
  viewNudge?: [number, number];
  /**
   * 俯仰角上限（度）。旋转地图时只允许「水平 / 俯视旋转」，不允许把地图翻过来。
   * 拖动旋转若导致俯仰超过本值，会自动拉回本值。默认 = pitch（保持初始俯视角不变）。
   */
  maxPitch?: number;
  /**
   * 俯仰角下限（度）。默认 0（正上方俯视，最平）。保持 0 可避免地图被「掀起来」。
   */
  minPitch?: number;
  /** 高德地图样式（内置：whitesmoke / light / normal / grey / fresh 等；
   *  也可填高德控制台「自定义地图」发布的样式 ID：amap://styles/<styleId>，
   *  以彻底统一底图色系为项目专属配色）。
   *  注意：数字孪生展示推荐使用浅色底图（whitesmoke / light），
   *  浅色底图下高德 3D 建筑会以浅灰「白模」呈现，叠加路网 / 绿地 / 水系更清晰。 */
  mapStyle?: string;
  /**
   * 底图显示要素（底图降噪 + 性能调节用）。
   * 可选值：bg(区域面) / road(道路) / building(建筑) / point(兴趣点 POI)。
   *
   * ⚠️ 性能：高德 GL 底图在平移/缩放时会把 'building'（周边 3D 楼块）逐帧重新拉伸渲染，
   * 这些是弱机 CPU 满载（拖拽/缩放 80%+）的首要来源。校园数字孪生以「自有 3D 模型」为核心，
   * 周边 3D 楼块既冗余又昂贵，故默认关闭（仅保留 bg 地面轮廓 + road 路网）。
   * 若确实需要周边建筑的立体感，可把 'building' 加回数组（代价是平移/缩放时 CPU 占用回升）。
   */
  mapFeatures: string[];
  /**
   * 是否在低配环境下仍强制保留 mapFeatures 指定的全部要素（含 building 3D 白模）。
   * 默认 false = 低配时自动去掉 building 省 CPU；
   * 项目明确要求周边建筑/POI/文字必须可见时设为 true（低配过滤不再生效）。
   */
  forceShowMapFeatures?: boolean;
  /** 是否显示地图文字注记（地名 / 路名等）。底图降噪时设为 false */
  showLabel: boolean;
  /** GLB 模型文件路径（相对 public 目录） */
  modelUrl: string;
  /** 建筑属性数据源（GeoJSON 文件路径或后端 API URL），留空则用内置示例数据 */
  dataUrl: string;
  /** 房间数据源（楼盘表），GeoJSON 文件路径或后端 API URL，留空则用内置示例数据 */
  roomDataUrl: string;
  /** 模型锚点（WGS84 [lng, lat]），默认 = center */
  anchor?: [number, number];
  /** 锚点微调偏移（米，[东向, 北向]），用于模型与底图的精确对齐 */
  anchorOffset: [number, number];
  /** 模型整体缩放系数（模型单位通常为米，保持 1） */
  modelScale: number;
  /** 模型海拔高度（米） */
  modelElevation: number;
  /** 是否在放置前将模型重新居中（以自身包围盒中心为原点） */
  recenterModel: boolean;
  /**
   * 模型坐标轴旋转（欧拉角，度）。
   * glTF 为 Y-up，而高德 customCoords 为 Z-up（z=高度），
   * 需绕 X 轴 +90° 把 Y 轴转到 Z 轴（[90, 0, 0]）。
   * 若模型朝向不对，再调第三个分量（绕 Z 轴）对齐正北。
   */
  modelRotation: [number, number, number];
  /** 拾取高亮颜色 */
  highlightColor: string;
  /** 悬停高亮颜色 */
  hoverColor: string;
  /** 点击建筑时飞行的目标缩放级别 */
  focusZoom: number;
  /** 楼盘表：每个房间格子的厚度（米） */
  roomCellThickness: number;
  /** 楼盘表：楼层网格悬浮在建筑屋顶上方的高度（米） */
  roomGridOffset: number;
  /** 楼盘表：房间格子之间的间距系数（0~1，越小缝隙越大） */
  roomCellGap: number;
  /** 室内视角：双击进入后的缩放级别 */
  indoorZoom: number;
  /** 室内视角：进入后的倾斜角 */
  indoorPitch: number;
  /**
   * 测量时自动切换到的俯仰角（度）。默认 5° ≈ 正上方俯视。
   * 原因：斜视角下「屏幕点反投影到地面」受透视压缩，点建筑高处还会产生视差，
   * 量出来不是用户以为的距离/面积。俯视时屏幕所见≈真实地面距离，最接近拿尺量。
   * 不用 0° 是为避开部分设备 3D 模式 pitch=0 的渲染边界；5° 残留误差可忽略。
   */
  measurePitch: number;
  /** 预留楼层组数（为将来 CAD 室内模型挂载用） */
  defaultFloorCount: number;
  /** 房屋分配提交后端 API 地址（留空则本地模拟） */
  allocationApiUrl: string;
  /**
   * 是否隐藏高德地图左下角的 logo 与版权信息（现已改为「链接参数控制」，此字段保留但不再读取）。
   *
   * ⚠️ 合规提醒（务必阅读）：
   * 高德地图 JS API「免费版」的《服务条款》要求必须保留地图 logo 与版权信息，
   * 且 API 会在每次渲染时重新注入这些节点，仅靠删除 DOM 无法彻底去除。
   * 隐藏它们仅在「已获得高德商用授权」的前提下才合规；否则属于违反服务条款，
   * 高德有权限制 / 封禁对应 key 的使用。
   *
   * 防呆设计（关键）：为避免「演示版隐藏、正式版忘记放开」，隐藏不写入产物/配置，
   * 由「访问环境 + 链接参数」决定，不留任何需要修改/回退的持久开关：
   *   - 本机 / 内网访问（含 localhost:3000）→ 默认隐藏 logo，本地开发界面干净
   *   - 公网域名 / 公网 IP → 默认显示 logo（正式版干净链接天然合规，无需"放开"操作）
   *   - 演示版公网链接：网址后加 ?hideattribution=1 → 强制隐藏 logo
   *   - ?showattribution=1 → 强制显示（优先级最高，本地临时预览正式版样子）
   * MapScene.shouldHideAttribution() 按上述规则判断，本字段仅作历史兼容保留。
   */
  hideAMapAttribution: boolean;
  /**
   * GLB 节点名 → 真实楼栋名 的别名映射表。
   *
   * 背景：点击 3D 模型 / 搜索得到的名字是「GLB 文件里的节点名」（如 RoofShed_Rig / 63 /
   * Parapet_Obj5），而导入 DXF、查看楼层图用的是 buildingData 里的真实楼栋名（如「教学楼」）。
   * 当两者不一致时，点模型弹出的属性面板与「查看图纸」会因名字对不上而查不到数据。
   *
   * 本表用于手动对齐：key = GLB 节点名（取 resolveMeshBuildingNames 算出的那个），
   * value = buildingData 里的楼栋名。命中别名的优先级高于「按经纬度就近匹配」。
   * 不知道对应关系是正常的——可留空，系统会退化为「按点击点经纬度就近匹配已导入楼栋指纹」。
   *
   * 例：{ '63': '教学楼', 'RoofShed_Rig': '食堂' }
   */
  buildingNameAliases: Record<string, string>;
  /**
   * 楼栋名称标签的手动水平微调（可选）。key = GLB 节点名（如 '2'），
   * value = [dx, dy]：在「楼栋几何包围盒中心」基础上的世界水平面偏移（customCoords 平面，x/y 单位）。
   * 用于个别楼栋的标签需要避开邻楼 / 落在楼体更合适位置时做精细校正。默认不配置即无偏移。
   *
   * 例：{ '2': [0, 40] } 表示把 教学楼(2) 的标签沿模型本地 +z（即世界 +y）方向挪 40 单位，
   * 使其更靠楼体中部、远离相邻楼栋。
   */
  buildingLabelOffsets?: Record<string, [number, number]>;
  /**
   * 模型节点过滤：加载模型时按「节点名（GLB node name）」保留或隐藏部分子节点。
   *
   * 背景：Blender 导出 GLB 会把整个场景一起导出——屋顶棚(RoofShed)、女儿墙(Parapet)、
   * 大门(Door)、廊架(Pergola)、空物体(Empty/CamTarget)、骨架(Rig) 等辅助几何全部进文件，
   * 在地图上并不需要显示。本配置可让加载时自动隐藏它们。
   *
   * - mode: 'exclude' 隐藏命中的节点（默认，保留其余）；'include' 只保留命中的节点。
   * - patterns: 子串匹配（不区分大小写），命中节点名即执行对应操作（含其整棵子树）。
   *
   * 例（默认）：隐藏屋顶棚/女儿墙/大门/廊架/骨架/空物体：
   *   { mode: 'exclude', patterns: ['roof','parapet','door','pergola','rig','empty','camtarget','profile'] }
   *
   * 若只想保留编号为 1~25 的楼本体，可改为 include 模式并列出这些名字：
   *   { mode: 'include', patterns: ['1','2','3','4','5','6','7','8','9','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24','25'] }
   */
  modelNodeFilter?: {
    mode: 'exclude' | 'include';
    patterns: string[];
  };
  /**
   * 视为「建筑（可点击 / 可选中）」的 GLB 节点名白名单。
   *
   * 模型里并非所有网格都是建筑：Blender 导出时会把屋顶棚(RoofShed)、女儿墙(Parapet)、
   * 大门(Door)、廊架(Pergola)、空物体(Empty/CamTarget)、骨架(Rig)，以及非 0–25 的
   * 数字节点一并导出。本集合明确「哪些节点才是建筑」：
   *
   *  - 只有本集合内的节点可被点击、可被选中高亮；
   *  - 点击建筑时弹出的名称只显示该节点的「数字编号」（如 15），而不是建筑上装饰网格
   *    （如 RoofShed_Rig / Parapet_Obj5 等棚架、女儿墙）的名字；
   *  - 不在本集合内的节点：不可点击、无选中效果（命中它们时直接跳过，不弹窗、不高亮）。
   *
   * 当前模型：数字 0–25 为所有建筑节点（其余节点均非建筑）。
   * 将来换模型或编号范围变化，只改这个数组即可。
   */
  buildingNodeNames: string[];
}

/**
 * 海南警察学院（海口市秀英区东山镇定海大道 1 号）
 * WGS84 真实坐标：110.280328, 19.754910
 * （由腾讯地图 GCJ-02 坐标 110.284593, 19.753006 反算得到）
 */
export const DEFAULT_SCENE_CONFIG: SceneConfig = {
  center: [110.280328, 19.75491],
  // 加载阶段即「近距离正面斜视」；模型就绪后 MapScene.fitToBuildings() 会按当前
  // 屏幕尺寸把缩放精确推到「刚好能看到全部建筑」的最大级别（自动适配不同分辨率）。
  zoom: 17,
  overviewZoomCap: 0.5,
  skyClipFrac: 0.13,
  // 加载视角俯仰角：pitch 0 = 正上方俯视，越大越「平视」（俯角 = 90 - pitch）。
  // 当前 pitch=73 ≈ 俯角 17°，接近上限 maxPitch=75（俯角15°）：默认更平视一点，
  // 楼体立面更显眼。fitToBuildings 的 PITCH_MIN/PITCH_MAX 直接取本值（旧版写死 73
  // 导致改配置无效，已修为读 config.pitch）。俯仰角保持用户设定，不因天空留白而改变。
  // （历史：72 → 70 → 73；s639 曾临时降到 55，本版恢复 73。）
  pitch: 73,
  // 加载时的水平朝向（绕竖直轴）：地图创建时即定死，页面第一帧就是这个方位，
  // 加载后不做任何旋转动作；俯仰角与缩放也保持不变。
  // 141.5° = 正对校门横栏的理论值（校门长轴 -38.5°、正面法线方位 38.5°；
  // 高德 rotation=0 时相机在中心正南、方位 180°，故 180-38.5=141.5）。
  // 实际取 145.5°（在理论值上微调 +4° 后的用户设定，构图更佳），此处不再改动。
  // 校准后校门横栏与「海南警察学院」红字水平正对、落在画面正下方（校门口往校园里看）。
  initialRotation: 145.5,
  // 取景额外平移（叠加在基础量 0.12W 左 / 0.11H 下之上）：[往左占屏宽, 往远处占屏高]。
  //   [0] 0.08：比旧的 0.05 多左移 3%W（用户要再往左挪一点；左侧少量裁切可接受）。
  //   [1] 0.03：比旧的 0.06 少一半 → 净下移（朝观察者/往前）由 5%H 增到 8%H，即"往前移一点"。
  // 纯取景平移：缩放 / 俯仰 / 方位不变。浏览器可用 ?nx=0.08&ny=0.03 临时试值，不必重新构建。
  viewNudge: [0.08, 0.08],
  // 旋转限制：地图可水平旋转（绕竖直轴），俯仰角（pitch）被锁在 [0, 75] 之间，
  // 不允许把地图「翻过来」，也不允许俯角低于 15°（pitch 超过 75 = 视角过低）。
  // 上限 75 与 fitToBuildings 的俯仰角上限（PITCH_MAX）一致；加载默认俯角锁定 55°（pitch=35）。
  // 下限 0 = 正上方俯视。
  maxPitch: 75,
  minPitch: 0,
  // 浅色素雅底图（用户要求）：whitesmoke「远山黛」为高德内置灰白风格，底色/空地/省道
  // 均为低饱和灰白，与模型自带的白砖地皮自然衔接，不再有 normal 样式的大片亮绿草地。
  // 历史：曾用 normal（亮绿底）配「周边要素全开」追求融合感，但底图太花、POI 标注
  // （民宿/酒店之类）突兀；现按新要求改为浅色素雅 + 底图降噪。
  mapStyle: 'amap://styles/whitesmoke',
  // 末尾的 ?v= 缓存破坏参数：强制浏览器丢弃旧版 GLB 缓存、重新下载。
  // 背景：模型里曾有一块「琴剑楼旁的小方块」（仅存在于本地 Blender 源，从未进网页 GLB），
  // 但部分浏览器缓存了更早含该方块的旧导出，导致刷新后仍显示。模型文件本身已干净，
  // ?v= 是浏览器缓存破坏参数：模型文件已直接从 GLB 内摘除误建的「小方块」面片
  // （节点 '2' / 教学2 内的一个 2x2x2 杂项立方体，曾被误建在琴剑楼旁），
  // 此处版本号用于强制浏览器重新下载更新后的模型。若日后重新导出模型并希望用户刷新缓存，升级该版本号即可。
  modelUrl: '/models/hnjcxy.glb?v=20261216_glassFloor',
  dataUrl: '/data/buildings.geojson',
  roomDataUrl: '/data/rooms.geojson',
  anchor: [110.280328, 19.75491],
  anchorOffset: [0, 0],
  // 注意：当前 hnjcxy.glb 实测（应用节点变换后的世界坐标包围盒）为
  //   宽 549 × 高 21 × 深 560（单位，中心基本就在原点，已是 Y-up 站立姿态）。
  // 模型高度仅 21 单位 → 极可能是「米」为单位（一栋约 21 米高的建筑），故 modelScale 取 1。
  // ⚠️ 之前误把高度当成 1003（脏数据）而设成 0.01，结果被压成 0.21 米薄片导致「看不见模型」。
  // 若替换后模型偏大/偏小，只需按真实尺寸调整本值：
  //   最终高度(米) = 21 × modelScale；最终底边宽度(米) = 549 × modelScale。
  //   例：若真实楼宽约 60 米 → modelScale ≈ 60/549 ≈ 0.11；若真实楼高约 40 米 → modelScale ≈ 40/21 ≈ 1.9。
  modelScale: 1,
  modelElevation: 0,
  recenterModel: true,
  modelRotation: [90, 0, 0],
  highlightColor: '#38bdf8',
  hoverColor: '#fbbf24',
  focusZoom: 18.5,
  roomCellThickness: 0.8,
  roomGridOffset: 2,
  roomCellGap: 0.92,
  indoorZoom: 20,
  indoorPitch: 40,
  measurePitch: 5,
  defaultFloorCount: 4,
  allocationApiUrl: '',
  hideAMapAttribution: true,
  // 楼栋显示名映射：GLB 节点名（数字 0–25，结构主键/数据外键） → 真实楼名。
  // 仅用于「界面显示」，不影响数据查找（floors/属性仍按节点号匹配）。
  // 同名多栋用「(节点号)」区分，便于在搜索/属性面板中辨识具体楼栋。
  buildingNameAliases: {
    // 教学楼（0/1/2/18/19）
    '0': '教学楼 (0)', '1': '教学楼 (1)', '2': '教学楼 (2)', '18': '教学楼 (18)', '19': '教学楼 (19)',
    // 模拟街区（22/23/24/25）
    '22': '模拟街区 (22)', '23': '模拟街区 (23)', '24': '模拟街区 (24)', '25': '模拟街区 (25)',
    // 射击馆 / 搏击馆
    '21': '射击馆', '20': '搏击馆',
    // 模拟法庭
    '17': '模拟法庭',
    // 体育馆（14/15）
    '14': '体育馆 (14)', '15': '体育馆 (15)',
    // 宿舍楼（8/9/10/16）
    '8': '宿舍楼 (8)', '9': '宿舍楼 (9)', '10': '宿舍楼 (10)', '16': '宿舍楼 (16)',
    // 游泳馆
    '13': '游泳馆',
    // 图书馆
    '12': '图书馆',
    // 琴剑楼
    '11': '琴剑楼',
    // 食堂（3/4/7）
    '3': '食堂 (3)', '4': '食堂 (4)', '7': '食堂 (7)',
    // 功能实训 / 办公楼
    '6': '功能实训', '5': '办公楼',
    // s487: 后补建的 10 个独立楼栋节点。别名必须【精确等于】buildingData 的 6 栋中文键，
    // 因为 resolveBuildingName() 只在 names.includes(alias) 时才返回别名——这样 selectedKey
    // 才会归并到真实楼栋，属性/楼层图/房间三项查找全部打通，和点数字主楼行为一致。
    // 归属依据：节点语义 + GLB 世界坐标最近主楼（见 bake 诊断）：
    //   19Front→教学楼19；20Front→搏击馆/21Front→射击馆；Gym_Arc→体育馆；
    //   Dorm_New/Dorm_NBoxSW→宿舍8；C0_New/NewBox_O1_SW→教学楼。
    // 模拟法庭(17Front)不在 geojson 的 6 栋内，与其他未录入楼栋一致显示「—」，不误挂别栋。
    'NewBld_17_Front': '模拟法庭',
    'NewBld_19_Front': '教学楼',
    'NewBld_20_Front': '警体综合训练馆',
    'NewBld_21_Front': '警体综合训练馆',
    'B_Gym_Arc_01': '警体综合训练馆',
    'B_Gym_Arc_02': '警体综合训练馆',
    'B_Dorm_New_01': '学生公寓',
    'NewBld_Dorm_NBoxSW': '学生公寓',
    'B_C0_New_01': '教学楼',
    'NewBox_O1_SW': '教学楼',
  },
  // 底图降噪（s600）：只保留 bg（区域面，含水系/绿地），去掉 road 与文字注记。
  // ⚠️ 高德 setFeatures 只支持 4 种取值：bg / point / road / building；文字由 showLabel 单独控制。
  // 根因：校外透出的高德底图瓦片在拖动/旋转时逐帧重载，路网线与路名反复重绘 → 忽明忽暗闪动。
  // 精简到只有 bg 后，校外露出的是稳定纯色瓦片（水系/区域面仍在），校内被白板盖住不受影响。
  // 该改动只在 AMap 底图层，不碰 Three 渲染（FXAA/RT/mipBias/白板遮罩/降采样全不动），
  // 与「低分屏模糊频闪」「高配卡顿」两处已修复逻辑零冲突，且降低底图每帧重绘开销。
  // A/B 回退：URL ?basemap=full 恢复旧值 ['bg','road'] + showLabel=true（MapScene.init 内解析）。
  mapFeatures: ['bg'],
  forceShowMapFeatures: false,
  showLabel: false,
  // 隐藏 Blender 一并导出的辅助几何（女儿墙/廊架/骨架/空物体），只留楼本体可见；
  // 具体的「可点击 / 可选中」范围由 buildingNodeNames 单独控制（数字 0–25 才是建筑）。
  modelNodeFilter: {
    mode: 'exclude',
    // 不再隐藏 'roof' / 'rig'：它们对应的 RoofShed_Rig（雨棚/屋顶棚）是「顶棚」网格对象，
    // 之前被误隐藏导致「凡含顶棚的网格对象都丢失」。
    // s472：也不再隐藏 'door'。当前 GLB 里含 door 的 46 个节点全是
    // S412/S414/S415/S419/S439/S455/S456/S458 门扇几何，位于各楼栋入口且材质色
    // 与 Blender 完全一致；隐藏它们会让 web 端只露出背后的门厅墙/立面颜色，
    // 正是用户反馈的「门的颜色和 Blender 不一样」。早期会带偏包围盒的废弃
    // Entrance_Door_* 已不在模型中，这里仍用精确子串兜底排除，避免将来回流。
    patterns: ['parapet', 'entrance_door', 'pergola', 'empty', 'camtarget', 'profile'],
  },
  // 可点击 / 可选中的建筑节点白名单（点击只显示这些节点的数字编号，其余不可点击）
  // s487: 数字 0–25 主楼 + 10 个后补建的独立顶层节点。
  // 这些「临时加的楼」在 GLB 里是独立顶层节点、名字为英文字符串，之前不在白名单 →
  // raycast 命中后 owningBuildingOf 找不到白名单祖先被直接丢弃，表现为「点不到」。
  // 加入白名单即可点击/高亮/出标签；业务属性由 SceneView.toBusinessBuildingName 归并到现有 6 栋。
  buildingNodeNames: [
    ...Array.from({ length: 26 }, (_, i) => String(i)),
    'NewBld_17_Front', 'NewBld_19_Front', 'NewBld_20_Front', 'NewBld_21_Front',
    'B_Gym_Arc_01', 'B_Gym_Arc_02', 'B_Dorm_New_01', 'B_C0_New_01',
    'NewBox_O1_SW', 'NewBld_Dorm_NBoxSW',
  ],
};
