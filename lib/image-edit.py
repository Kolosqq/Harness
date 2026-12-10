import json
import math
import sys
from pathlib import Path

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 24_000_000
LIMIT = Image.MAX_IMAGE_PIXELS


def load(path):
    with path.open("rb") as file:
        header = file.read(25)
    if len(header) == 25 and header.startswith(b"\x89PNG\r\n\x1a\n") and header[24] == 16:
        raise ValueError("Редактор поддерживает PNG с 8 битами на канал.")
    with Image.open(path, formats=("PNG", "JPEG", "WEBP")) as source:
        dimensions(source.width, source.height)
        return ImageOps.exif_transpose(source).convert("RGBA")


def dimensions(width, height):
    if width < 1 or height < 1 or width > 8192 or height > 8192 or width * height > LIMIT:
        raise ValueError("Допустимо до 8192 пикселей по стороне и до 24 мегапикселей.")
    return width, height


def extend_edges(image, margins):
    left, top, right, bottom = margins
    width, height = dimensions(image.width + left + right, image.height + top + bottom)
    canvas = Image.new("RGBA", (width, height))
    canvas.paste(image, (left, top))
    if top:
        canvas.paste(image.crop((0, 0, image.width, 1)).resize((image.width, top), Image.Resampling.NEAREST), (left, 0))
    if bottom:
        last = image.crop((0, image.height - 1, image.width, image.height))
        canvas.paste(last.resize((image.width, bottom), Image.Resampling.NEAREST), (left, top + image.height))
    if left:
        edge = canvas.crop((left, 0, left + 1, height))
        canvas.paste(edge.resize((left, height), Image.Resampling.NEAREST), (0, 0))
    if right:
        edge = canvas.crop((left + image.width - 1, 0, left + image.width, height))
        canvas.paste(edge.resize((right, height), Image.Resampling.NEAREST), (left + image.width, 0))
    return canvas


def prepare(directory, options):
    image = load(directory / "source")
    margins = options.get("margins")
    if margins:
        left, top, right, bottom = margins
        canvas = extend_edges(image, margins)
        protected = (left, top, left + image.width, top + image.height)
        mask = Image.new("L", canvas.size, 255)
        mask.paste(0, protected)
        (directory / "protected.json").write_text(json.dumps(protected), encoding="utf-8")
        image = canvas
    else:
        with Image.open(directory / "mask.png") as strokes:
            if strokes.size != image.size:
                raise ValueError("Маска должна совпадать по размеру с изображением.")
            mask = strokes.convert("L").point(lambda value: 255 if value else 0)
    box = mask.getbbox()
    if box is None:
        raise ValueError("Выделите область для редактирования.")
    x0, y0, x1, y1 = box
    pad = max(48, min(192, max(x1 - x0, y1 - y0) // 3))
    crop = (max(0, x0 - pad), max(0, y0 - pad), min(image.width, x1 + pad), min(image.height, y1 + pad))
    image.save(directory / "canvas.png")
    mask.save(directory / "canvas-mask.png")
    region = image.crop(crop).convert("RGB")
    cropped_mask = mask.crop(crop)
    diffusion = options.get("model") in ("flux", "dev")
    target = 1024 if diffusion else 1536
    scale = min(1, target / max(region.size))
    region_size = tuple(max(1, round(side * scale)) for side in region.size)
    region = region.resize(region_size, Image.Resampling.LANCZOS)
    cropped_mask = cropped_mask.resize(region_size, Image.Resampling.BOX).point(lambda value: 255 if value else 0)
    region.save(directory / "region.png")
    cropped_mask.save(directory / "region-mask.png")
    if diffusion:
        for_flux = region.copy()
        if not margins:
            for_flux.paste((127, 127, 127), (0, 0), cropped_mask)
        width, height = for_flux.size
        padded_width, padded_height = max(width, (height + 2) // 3), max(height, (width + 2) // 3)
        if (padded_width, padded_height) != for_flux.size:
            left, top = (padded_width - width) // 2, (padded_height - height) // 2
            padded = Image.new("RGB", (padded_width, padded_height), (127, 127, 127))
            padded.paste(for_flux, (left, top))
            for_flux = padded
            padding = (left, top, left + width, top + height, padded_width, padded_height)
            (directory / "padding.json").write_text(json.dumps(padding), encoding="utf-8")
        for_flux.save(directory / "reference.png")
        region = for_flux
    (directory / "crop.json").write_text(json.dumps(crop), encoding="utf-8")
    print(json.dumps({"width": region.width, "height": region.height}))


def lama(directory, model_path):
    import numpy as np
    import torch

    torch.set_num_threads(6)
    rgb = np.asarray(Image.open(directory / "region.png").convert("RGB"), dtype=np.float32) / 255
    mask = np.asarray(Image.open(directory / "region-mask.png"), dtype=np.float32) / 255
    height, width = mask.shape
    pad_h, pad_w = (-height % 8), (-width % 8)
    rgb = np.pad(rgb, ((0, pad_h), (0, pad_w), (0, 0)), mode="edge")
    mask = np.pad(mask, ((0, pad_h), (0, pad_w)), mode="edge")
    model = torch.jit.load(model_path, map_location="cpu").eval()
    with torch.inference_mode():
        output = model(torch.from_numpy(rgb).permute(2, 0, 1)[None], torch.from_numpy(mask)[None, None])
        pixels = output[0].permute(1, 2, 0).clamp(0, 1).mul(255).byte().numpy()
    Image.fromarray(pixels[:height, :width]).save(directory / "patch.png")


def composite(directory):
    canvas = load(directory / "canvas.png")
    with Image.open(directory / "canvas-mask.png") as mask:
        x0, y0, x1, y1 = json.loads((directory / "crop.json").read_text(encoding="utf-8"))
        patch = load(directory / "patch.png")
        padding = directory / "padding.json"
        if padding.is_file():
            left, top, right, bottom, width, height = json.loads(padding.read_text(encoding="utf-8"))
            patch = patch.crop((math.floor(left * patch.width / width), math.floor(top * patch.height / height),
                                math.ceil(right * patch.width / width), math.ceil(bottom * patch.height / height)))
        patch = patch.resize((x1 - x0, y1 - y0), Image.Resampling.LANCZOS)
        protected = directory / "protected.json"
        if protected.is_file():
            import numpy as np

            left, top, right, bottom = json.loads(protected.read_text(encoding="utf-8"))
            x = np.arange(x0, x1)
            y = np.arange(y0, y1)
            horizontal = np.maximum(left - x, x - right + 1)
            vertical = np.maximum(top - y, y - bottom + 1)
            distance = np.maximum(horizontal[None, :], vertical[:, None])
            blend = Image.fromarray(np.clip((distance - 1) * 255 // 12, 0, 255).astype(np.uint8))
            patch = Image.composite(patch, canvas.crop((x0, y0, x1, y1)), blend)
        canvas.paste(patch, (x0, y0), mask.crop((x0, y0, x1, y1)))
    canvas.save(directory / "output.png")


def geometry(directory, options):
    image = load(directory / "source")
    if options.get("crop"):
        x, y, width, height = options["crop"]
        if x < 0 or y < 0 or width <= 0 or height <= 0 or x + width > image.width or y + height > image.height:
            raise ValueError("Область обрезки должна находиться внутри изображения.")
        image = image.crop((x, y, x + width, y + height))
    if options.get("resize"):
        image = image.resize(dimensions(*options["resize"]), Image.Resampling.LANCZOS)
    image.save(directory / "output.png")


if __name__ == "__main__":
    stage, root, *args = sys.argv[1:]
    working = Path(root)
    try:
        if stage == "composite":
            composite(working)
        elif stage == "lama":
            lama(working, args[0])
        elif stage in ("prepare", "geometry"):
            parameters = json.loads((working / "options.json").read_text(encoding="utf-8"))
            (prepare if stage == "prepare" else geometry)(working, parameters)
    except (ValueError, OSError) as failure:
        print(str(failure), file=sys.stderr)
        sys.exit(2)
