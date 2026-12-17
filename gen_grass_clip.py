"""生成 s721 草地几何专用裁剪图 campus_grass_clip.png。

用途：只裁掉用户截图红圈圈出的三块草地几何（Lawn_*），让下方白板砖露出；
不改动 campus_zone.png 的白砖/草地分区，也不裁任何合法草地。

🔴 s720 教训：上一版靠"拟合相机"猜 CAD，结果把绿色定位到错误坐标，
   误裁了合法草地。s721 改用 SIFT 特征配准（用户截图 <-> 引擎 rot180 渲染图）
   + 引擎射线反投影，得到红圈的精确 CAD 多边形（见 RED_POLYS）。

PNG 语义：G 通道白=保留草地几何，黑=discard。
坐标换算与 MapScene.applyGroundClip 一致：
  px = (CAD_x / 736 + 0.5) * W
  py = (0.5 + CAD_z / 784) * H
（WebGL v=0 在图像底部，CAD_z 与图像行号同向。）

依赖：_s721_scan.json（垂直射线扫描的每个 CAD 网格地表类型）。
扫描时须 ?groundclip=0（关裁剪看原始态）。
"""
from PIL import Image, ImageDraw
import json
import numpy as np
import shutil

W = H = 1024
OUT = 'public/models/campus_grass_clip.png'
DIST = 'dist/models/campus_grass_clip.png'
SCAN = 'C:/Users/cc/WorkBuddy/2026-09-15-18-58-20/_s721_scan.json'

# s721 精确红圈多边形（SIFT 配准 + 引擎反投影，CAD 坐标）
RED_POLYS = [
    [(82.2, 24.6), (56, -0.6), (77.1, -33.7), (101.9, -10.1)],       # 左下：游泳馆下方
    [(-32.8, -86.1), (-60.1, -112.5), (-34.1, -137.5), (-8.1, -112.7)],  # 右下：图书馆左下
    [(-122.5, -31.1), (-146, -55), (-106.6, -91.1), (-84.4, -69.2)],  # 右上：体育馆15/图书馆之间
]


def cad_to_px(x, z):
    return ((x / 736.0 + 0.5) * W, (0.5 + z / 784.0) * H)


def point_in_poly(x, z, poly):
    inside = False
    n = len(poly)
    for i in range(n):
        x1, z1 = poly[i]
        x2, z2 = poly[(i + 1) % n]
        if (z1 > z) != (z2 > z):
            xi = x1 + (z - z1) * (x2 - x1) / (z2 - z1)
            if x < xi:
                inside = not inside
    return inside


def main():
    # 全白底（保留所有草地几何）
    img = Image.new('RGB', (W, H), (255, 255, 255))
    draw = ImageDraw.Draw(img)

    # 读扫描数据，只对红圈内"确实是草地几何"的网格涂黑
    d = json.load(open(SCAN, encoding='utf-8'))
    grass_pts = []
    board_pts = []
    skipped = 0
    for cx, cz, name, mat, local in d['rows']:
        if not name:
            continue
        in_red = any(point_in_poly(cx, cz, p) for p in RED_POLYS)
        if not in_red:
            continue
        # 只清草地几何；白板(Ground_Base)是"要填白砖"的目标，不能裁
        if name.startswith('Lawn') or name.startswith('Grass') or name.startswith('S525'):
            grass_pts.append((cx, cz))
            px, py = cad_to_px(cx, cz)
            # 网格间距5m -> 像素约7px；画 10px 半径保证相邻格无缝
            draw.rectangle([px-10, py-10, px+10, py+10], fill=(0, 0, 0))
        elif name == 'Ground_Base':
            board_pts.append((cx, cz))
        else:
            skipped += 1

    img.save(OUT)
    shutil.copyfile(OUT, DIST)

    print(f'草地几何网格(已裁): {len(grass_pts)}')
    print(f'白板网格(保留填砖): {len(board_pts)}')
    print(f'其他(保留): {skipped}')
    print('草地 CAD 范围:', end=' ')
    if grass_pts:
        xs = [p[0] for p in grass_pts]; zs = [p[1] for p in grass_pts]
        print(f'x[{min(xs)},{max(xs)}] z[{min(zs)},{max(zs)}]')
    print(f'wrote {OUT} and {DIST}')


if __name__ == '__main__':
    main()
