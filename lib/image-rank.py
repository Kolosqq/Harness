import json
import sys
from pathlib import Path

import torch
from PIL import Image, ImageOps
from transformers import CLIPImageProcessor, CLIPModel, CLIPTokenizerFast


def main():
    directory = Path(sys.argv[1])
    query, *files = json.loads((directory / "request.json").read_text(encoding="utf-8"))
    torch.set_num_threads(4)
    Image.MAX_IMAGE_PIXELS = 8_000_000
    images, indexes = [], []
    for index, name in enumerate(files):
        try:
            with Image.open(directory / name) as source:
                if source.width * source.height > Image.MAX_IMAGE_PIXELS:
                    continue
                image = ImageOps.exif_transpose(source).convert("RGB")
                if min(image.size) < 120:
                    continue
                image.thumbnail((768, 768))
                image.save(directory / f"ranked-{index}.jpg", quality=90)
                indexes.append(index)
                images.append(image)
        except (OSError, ValueError, Image.DecompressionBombError):
            continue
    if not images:
        print("[]")
        return

    model_id = "openai/clip-vit-large-patch14"
    revision = "32bd64288804d66eefd0ccbe215aa642df71cc41"
    model = CLIPModel.from_pretrained(model_id, revision=revision, use_safetensors=True).eval()
    tokenizer = CLIPTokenizerFast.from_pretrained(model_id, revision=revision)
    processor = CLIPImageProcessor()
    labels = [f"a photograph of {query}", "an unrelated photograph", "an unrelated chart, graphic, or logo"]
    inputs = tokenizer(labels, padding=True, truncation=True, max_length=77, return_tensors="pt")
    with torch.inference_mode():
        result = model(**inputs, **processor(images, return_tensors="pt"))
        similarity = result.logits_per_image / model.logit_scale.exp()
        rows = []
        for index, values in zip(indexes, similarity.tolist()):
            score = values[0]
            if score >= 0.20 and score >= max(values[1:]) + 0.015:
                rows.append({"index": index, "score": score})
    print(json.dumps(rows))


if __name__ == "__main__":
    main()
