"""生成 s716 分区材质遮罩 campus_zone.png（白板层）。

RGB 语义（由 MapScene.applyGroundFinish 读取）：
  R = 砖块区：显示白板、不染色（保留 GLB 白板原砖纹）——琴剑楼广场（用户大圆圈）。
  G = 草地区：显示白板、染实测草地色 RGB(137,164,59)——建筑/教学楼/模拟街区/宿舍周边裸区（用户箭头）。
  黑 = 轮廓外：discard 露出高德底图。

依赖：public/models/campus_mask_hybrid.png（s712 校园轮廓，白=校内）。

🔴 关键：WebGL 纹理采样 v=0 对应图像【底部】；shader 里 vMaskUv=(CAD_x/736+0.5, 0.5-CAD_z/784)，
   所以图像行号 py 与 CAD_z 是【同向】关系：py = (0.5 + CAD_z/784)*H。
   若方向写反会草/砖区域上下颠倒（历史踩坑）。

用法：python gen_zone_mask.py
"""
from PIL import Image, ImageFilter
import numpy as np
import shutil

BASE = 'public/models/campus_mask_hybrid.png'
OUT = 'public/models/campus_zone.png'
DIST = 'dist/models/campus_zone.png'

# 砖块区：琴剑楼广场椭圆，CAD 中心(12,-90)，半轴 rx=130m / rz=115m
# 覆盖琴剑楼三叶楼 + 南侧旗杆扇形广场（用户图标注的大圆圈）
BRICK_CX, BRICK_CZ, BRICK_RX, BRICK_RZ = 12.0, -90.0, 130.0, 115.0

# s719：用户再次标注「楼栋与琴剑楼之间的绿地换白砖，用中间白砖为主」。
# 决定性验证：dev 下 ?groundbrick=1 关染色后，广场北侧一圈绿楔由绿变白砖，
# 证明这些绿楔是白板染色区（RGB137,164,59），扩大砖区即可解决；外围草地是
# 真实草地几何（关染色仍绿），不受影响、保留。将这些绿楔按 CAD 反算范围
# （x[-143,159] z[-61,116]，集中在广场北侧 z>0 的弧形带）用一个大椭圆整体覆盖。
# 大椭圆向南多延伸到 z=-160，覆盖琴剑楼东南/旗杆旁下方两块绿楔（用户图圈）。
# 经校验：99.9% 覆盖核心绿楔；操场(z>180)、水池(Pond x-147/z-133 ell1.42、S464 x160/z53)、
# 校门(z-216 ell2.42)、宿舍(x-219)、教学19(x195) 全部在外，不误伤。
BRICK2_CX, BRICK2_CZ, BRICK2_RX, BRICK2_RZ = 0.0, -10.0, 170.0, 150.0

def main():
    hy = np.array(Image.open(BASE).convert('L'))
    H, W = hy.shape
    yy, xx = np.mgrid[0:H, 0:W]

    # 图像像素 -> CAD（与 shader UV 严格对应）
    cadx = (xx / W - 0.5) * 736.0
    cadz = (yy / H - 0.5) * 784.0

    # 校园轮廓（腐蚀 2px 去毛边）
    show = np.array(Image.fromarray(hy).filter(ImageFilter.MinFilter(3))) > 128

    brick = (((cadx - BRICK_CX) / BRICK_RX) ** 2 +
             ((cadz - BRICK_CZ) / BRICK_RZ) ** 2) <= 1
    # s719：叠加广场北侧绿楔大椭圆（楼栋与琴剑楼之间一圈）
    brick |= (((cadx - BRICK2_CX) / BRICK2_RX) ** 2 +
              ((cadz - BRICK2_CZ) / BRICK2_RZ) ** 2) <= 1
    # 🔴 砖区必须限制在校园轮廓内，否则扩大的椭圆会在轮廓外露出白板砖块。
    brick &= show
    grass = show & ~brick

    zone = np.zeros((H, W, 3), dtype=np.uint8)
    zone[:, :, 0] = np.uint8(brick * 255)  # R = 砖
    zone[:, :, 1] = np.uint8(grass * 255)  # G = 草
    Image.fromarray(zone).save(OUT)
    shutil.copy(OUT, DIST)

    print(f'{OUT}: {W}x{H}, brick={int(brick.sum())}px, grass={int(grass.sum())}px')
    print(f'dist synced -> {DIST}')
    print('⚠ 修改后请确认 MapScene 顶部注释中的砖区 CAD 参数与本脚本一致')


if __name__ == '__main__':
    main()
