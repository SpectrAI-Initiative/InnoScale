"""imgfit — compact image payloads without changing what the served model sees (helper of the img-fit plugin, P2-IMGBYTES).

The served vision encoder (official DeepSeek-V4.1 inference/image_processor.py with config.json: 14 px patches, 3x3 merge,
at most 1024 image tokens, min 295936 px, no aspect cap) decodes every image with Image.open(...).convert("RGB"); when its
plan shrinks the image it resizes and pads it with ImageOps.pad(image, (best_w, best_h), color=(127, 127, 127)) to the
planned canvas. Pixels above that canvas never reach the model, yet the full image is uploaded on every later request.

fit(data) -> (bytes or None, info):
  - "fit": the plan shrinks the image and the image is <= 2000 px a side (opencode passes such images through unchanged):
    the payload becomes the planned canvas itself, computed with the server's own call. The server's plan for the canvas is
    the same grid and its pad is then a plain copy, so the model input is bit-identical (checked at run time below, and
    against the official module in analysis/u/p2-imgbytes/test_imgfit.py);
  - "reencode": otherwise the decoded RGB pixels are re-encoded losslessly (grey -> L, <= 256 colours -> exact palette,
    PNG optimize). Decoding the result with convert("RGB") gives the same array;
  - "keep": images over 2000 px a side or over 5 MiB base64 are left alone (opencode resizes/re-encodes those itself);
  - the result is used only when it is at least 5 % smaller; never JPEG; any error -> None (the caller keeps the original).

CLI: python -m imgfit fit|figure <in> <out>   -> one JSON line; <out> is written only when "used" is true.
     "figure" (re-sending a task figure) also fits images over 2000 px and always writes a usable copy when it can.
"""
import io
import json
import math
import sys

VP, VD, VMAX, VMIN = 14, 3, 1024, 295936   # vision_patch_size, vision_downsample_ratio, vision_max_n_token, vision_min_pixels
PASS = 2000                                # opencode 2.1.4 passes images <= 2000 px a side and <= 5 MiB base64 unchanged;
B64MAX = 5 << 20                           # larger ones it re-encodes itself after the hook, so "fit" leaves them alone
PAD = (127, 127, 127)


def b64len(n):
    return 4 * ((n + 2) // 3)


def n_tokens(nh, nw):
    return nh * (nw + 1) + 2


def _grid(bh, bw):
    return math.ceil((bh // VP) / VD), math.ceil((bw // VP) / VD)


def plan(width, height):
    """official plan_image_grid (vision_max_wh_ratio None) -> (n_llm_h, n_llm_w, best_h, best_w, shrunk)"""
    w0, h0 = width, height
    if 0 < width * height < VMIN:
        ratio = (VMIN / (width * height)) ** 0.5
        width, height = int(width * ratio), int(height * ratio)
    bw, bh = math.ceil(width / VP) * VP, math.ceil(height / VP) * VP
    nh, nw = _grid(bh, bw)
    shrunk = False
    if n_tokens(nh, nw) > VMAX:
        shrunk = True
        r = height / width
        mw = math.sqrt((VMAX - 2) / r + 0.25) - 0.5
        mh = mw * r
        cell = VP * VD
        if mw < 1.0:
            bh, bw = (VMAX - 2) // 2 * cell, cell
        elif mh < 1.0:
            bh, bw = cell, (VMAX - 3) * cell
        else:
            beta = min(math.floor(mw) * cell / width, math.floor(mh) * cell / height)
            bh, bw = math.floor(height * beta / VP) * VP, math.floor(width * beta / VP) * VP
        nh, nw = _grid(bh, bw)
    return nh, nw, bh, bw, shrunk


def _encode(img):
    """lossless PNG of an RGB image: L when grey, exact palette when <= 256 colours, else RGB; optimize."""
    import numpy as np
    from PIL import Image
    a = np.asarray(img)
    if (a[..., 0] == a[..., 1]).all() and (a[..., 1] == a[..., 2]).all():
        out = Image.fromarray(np.ascontiguousarray(a[..., 0]), "L")
    elif img.getcolors(256) is not None:
        packed = (a[..., 0].astype(np.uint32) << 16) | (a[..., 1].astype(np.uint32) << 8) | a[..., 2].astype(np.uint32)
        u, inv = np.unique(packed.ravel(), return_inverse=True)
        out = Image.fromarray(inv.reshape(a.shape[:2]).astype(np.uint8), "P")
        pal = np.stack([(u >> 16) & 255, (u >> 8) & 255, u & 255], 1).astype(np.uint8).ravel().tolist()
        out.putpalette(pal + [0] * (768 - len(pal)))
    else:
        out = img
    buf = io.BytesIO()
    out.save(buf, "PNG", optimize=True)
    return buf.getvalue(), out.mode


def fit(data, mode="fit", min_gain=0.05):
    from PIL import Image, ImageOps
    info = {"used": False, "bytes_in": len(data)}
    try:
        with Image.open(io.BytesIO(data)) as src:
            info["fmt"] = src.format
            info["mode_in"] = src.mode
            rgb = src.convert("RGB")
        w, h = rgb.size
        nh, nw, bh, bw, shrunk = plan(w, h)
        info.update(w=w, h=h, tokens=n_tokens(nh, nw), canvas=[bw, bh], shrunk=shrunk)
        if mode == "fit" and (max(w, h) > PASS or b64len(len(data)) > B64MAX):
            info["action"] = "keep"          # opencode normalises this one itself; leave its path unchanged
            return None, info
        action = "reencode"
        img = rgb
        if shrunk and max(bw, bh) <= PASS and (mode == "figure" or max(w, h) <= PASS):
            # the canvas must be a fixed point of the plan: same grid, no further shrink, pad at equal size is a copy
            n2h, n2w, b2h, b2w, s2 = plan(bw, bh)
            if (n2h, n2w, b2h, b2w, s2) == (nh, nw, bh, bw, False):
                img = ImageOps.pad(rgb, (bw, bh), color=PAD)
                action = "fit"
        out, omode = _encode(img)
        info.update(action=action, bytes_out=len(out), mode_out=omode, out_size=list(img.size))
        if b64len(len(out)) > B64MAX:
            info["action"] = "keep"
            return None, info
        if mode == "figure" or len(out) <= (1 - min_gain) * len(data):
            info["used"] = True
            return out, info
        info["action"] = "keep"
        return None, info
    except Exception as e:  # fail open: the caller keeps the original payload
        info["error"] = f"{type(e).__name__}: {e}"[:200]
        return None, info


def main(argv):
    mode, src, dst = argv[1], argv[2], argv[3]
    data = open(src, "rb").read()
    out, info = fit(data, mode=mode)
    if out is not None:
        with open(dst, "wb") as f:
            f.write(out)
    print(json.dumps(info))


if __name__ == "__main__":
    main(sys.argv)
