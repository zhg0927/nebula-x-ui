"""去掉 LOGO.mp4 中“豆包AI生成”水印，并压缩成 6 秒启动动画。
水印在源视频中沿画面边缘游走。先按实际出现时段圈定角落区域，
再在区域内只提取高亮文字笔画（而不是整块矩形）做 inpaint，
这样既能覆盖淡入/淡出帧，又不会在画面上留下大块修复痕迹。
最后按 15s -> 6s 变速编码。
"""
import cv2
import numpy as np
import subprocess
import os
import sys

FFMPEG = r"C:\Users\admin\WorkBuddy\驱动毛驴\FormatHub\node_modules\ffmpeg-static\ffmpeg.exe"
TARGET_DURATION = 6.0

# (起止秒, 水印所在区域 x0,y0,x1,y1)
MASK_REGIONS = [
    ((0.00, 3.70), (1010, 610, 1278, 705)),   # 右下
    ((3.95, 4.50), (45, 615, 320, 710)),      # 左下
    ((4.45, 7.70), (15, 15, 270, 105)),       # 左上
    ((8.45, 11.90), (1010, 610, 1278, 705)),  # 右下
    ((12.15, 15.20), (15, 15, 270, 105)),     # 左上
]


def build_mask(gray, hp, t):
    height, width = gray.shape
    mask = np.zeros((height, width), dtype=np.uint8)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    for (start, end), (x0, y0, x1, y1) in MASK_REGIONS:
        if not (start <= t <= end):
            continue
        x0, y0 = max(0, x0), max(0, y0)
        x1, y1 = min(width, x1), min(height, y1)
        # 只取偏亮的文字笔画；暗背景和大部分星空不会被误伤
        strokes = ((gray[y0:y1, x0:x1] > 30) & (hp[y0:y1, x0:x1] > 4)).astype(np.uint8) * 255
        strokes = cv2.dilate(strokes, kernel, iterations=2)
        mask[y0:y1, x0:x1] = np.maximum(mask[y0:y1, x0:x1], strokes)
    return mask


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else r"C:\Users\admin\Desktop\LOGO.mp4"
    dst = sys.argv[2] if len(sys.argv) > 2 else os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "src", "assets", "intro.mp4"
    )
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_clean_frames_v4")
    os.makedirs(outdir, exist_ok=True)

    cap = cv2.VideoCapture(src)
    fps = cap.get(cv2.CAP_PROP_FPS) or 24.0
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    src_duration = total / fps
    speed = src_duration / TARGET_DURATION

    cleaned = 0
    i = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        t = i / fps
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        hp = cv2.absdiff(gray, cv2.GaussianBlur(gray, (0, 0), 5))
        mask = build_mask(gray, hp, t)
        if mask.any():
            frame = cv2.inpaint(frame, mask, 7, cv2.INPAINT_TELEA)
            cleaned += 1
        cv2.imwrite(os.path.join(outdir, f"c_{i:04d}.png"), frame)
        i += 1
    cap.release()

    print(f"fps={fps} frames={i} duration={src_duration:.2f}s "
          f"speed={speed:.3f} inpainted_frames={cleaned}")

    cmd = [
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-framerate", str(fps),
        "-i", os.path.join(outdir, "c_%04d.png"),
        "-vf", f"setpts=PTS/{speed:.6f},fps={int(round(fps))}",
        "-frames:v", str(int(round(TARGET_DURATION * fps))),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18",
        "-preset", "medium", "-movflags", "+faststart", dst,
    ]
    subprocess.run(cmd, check=True)
    print("encoded:", dst, os.path.getsize(dst), "bytes")


if __name__ == "__main__":
    main()
