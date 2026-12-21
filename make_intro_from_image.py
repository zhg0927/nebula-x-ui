"""基于用户提供的 NebulaX Logo 图生成 5 秒 1920x1080 开机动画。
先去掉右下角“豆包AI生成”水印，再做淡入、缓慢推近、扫光和微光效。
"""
from PIL import Image
import numpy as np
import cv2
import subprocess
import os
import math
import random

FFMPEG = r"C:\Users\admin\WorkBuddy\驱动毛驴\FormatHub\node_modules\ffmpeg-static\ffmpeg.exe"
SRC = r"C:\Users\admin\Desktop\Windows掌机游戏前端英文名称及LOGO设计需求.png"
DST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "src", "assets", "intro.mp4")
FRAMES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_intro_from_image_frames")

W, H = 1920, 1080
FPS = 24
DURATION = 5.0
FRAME_COUNT = int(FPS * DURATION)


def smoothstep(a, b, x):
    y = np.clip((x - a) / (b - a), 0.0, 1.0)
    return y * y * (3.0 - 2.0 * y)


def clean_watermark(rgb):
    """右下角水印区域是平滑暗背景，直接局部 inpaint 即可。"""
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    mask = np.zeros(rgb.shape[:2], dtype=np.uint8)
    cv2.rectangle(mask, (1660, 1910), (2020, 2020), 255, -1)
    bgr = cv2.inpaint(bgr, mask, 9, cv2.INPAINT_TELEA)
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def make_base(rgb):
    """把方形图铺成 1920x1920，取中间 1080 高作为 16:9 背景。"""
    square = cv2.resize(rgb, (1920, 1920), interpolation=cv2.INTER_AREA)
    y0 = (1920 - H) // 2
    return square[y0:y0 + H].astype(np.float32)


def make_vignette():
    yy, xx = np.mgrid[0:H, 0:W]
    cx, cy = W / 2.0, H / 2.0
    r = np.sqrt(((xx - cx) / cx) ** 2 + ((yy - cy) / cy) ** 2)
    v = 1.0 - 0.16 * np.clip(r / 1.35, 0, 1) ** 2
    return v[..., None].astype(np.float32)


def make_sweep(pos):
    yy, xx = np.mgrid[0:H, 0:W]
    coord = (xx + 0.35 * yy) / (W + 0.35 * H)
    d = np.abs(coord - pos)
    band = np.exp(-((d / 0.055) ** 2))
    return (band * 20.0)[..., None].astype(np.float32)


def make_particles():
    random.seed(11)
    pts = []
    for _ in range(42):
        pts.append({
            "x": random.uniform(0, W),
            "y": random.uniform(0, H),
            "r": random.choice([1, 1, 2, 2, 3]),
            "speed": random.uniform(0.015, 0.06),
            "phase": random.uniform(0, math.tau),
        })
    return pts


def add_particles(frame, pts, t):
    layer = np.zeros((H, W), dtype=np.uint8)
    for p in pts:
        x = int(p["x"] + 18 * math.sin(t * 0.7 + p["phase"]))
        y = int((p["y"] - p["speed"] * H * t) % H)
        a = int(90 + 60 * math.sin(t * 2.0 + p["phase"]))
        cv2.circle(layer, (x % W, y), p["r"], max(0, min(255, a)), -1)
    frame += (layer.astype(np.float32) / 255.0 * 16.0)[..., None]


def main():
    os.makedirs(FRAMES_DIR, exist_ok=True)

    rgb = np.array(Image.open(SRC).convert("RGB"))
    cleaned = clean_watermark(rgb)
    base = make_base(cleaned)
    vignette = make_vignette()
    particles = make_particles()

    yy, xx = np.mgrid[0:H, 0:W]
    coord = (xx + 0.35 * yy) / (W + 0.35 * H)

    for i in range(FRAME_COUNT):
        t = i / FPS
        scale = 1.0 + 0.045 * smoothstep(0.0, 4.4, t)
        M = cv2.getRotationMatrix2D((W / 2.0, H / 2.0), 0, scale)
        frame = cv2.warpAffine(base, M, (W, H), flags=cv2.INTER_LINEAR,
                               borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0))

        # 淡入
        frame *= smoothstep(0.0, 0.85, t)[..., None] if False else smoothstep(0.0, 0.85, t)

        # 辉光脉冲
        pulse = 1.0 + 0.055 * np.exp(-((t - 2.35) / 0.55) ** 2)
        frame *= pulse

        # 斜向扫光，0.9s - 2.4s 扫过一次
        if 0.9 <= t <= 2.4:
            pos = (t - 0.9) / 1.5
            sweep = make_sweep(pos)
            frame = 255.0 - (255.0 - frame) * (255.0 - sweep) / 255.0

        add_particles(frame, particles, t)
        frame *= vignette

        out = np.clip(frame, 0, 255).astype(np.uint8)
        cv2.imwrite(os.path.join(FRAMES_DIR, f"f_{i:04d}.png"),
                    cv2.cvtColor(out, cv2.COLOR_RGB2BGR))

    cmd = [
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-framerate", str(FPS),
        "-i", os.path.join(FRAMES_DIR, "f_%04d.png"),
        "-frames:v", str(FRAME_COUNT),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18",
        "-preset", "medium", "-movflags", "+faststart", DST,
    ]
    subprocess.run(cmd, check=True)
    print("encoded:", DST, os.path.getsize(DST), "bytes")


if __name__ == "__main__":
    main()
