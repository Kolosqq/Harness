import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { editImage } from '../lib/image-editor.mjs';
import { discoverReferences, writeImagePrompt } from '../lib/image-references.mjs';
import { createModeControl } from '../opencode/mode-control.mjs';

test('the native picker separates generation and editing and preserves Chat and Agent selection', () => {
  let selected = 'Чат';
  let image = '';
  const controls = createModeControl({
    isAvailable: () => true, mode: () => image, setMode: (mode) => { image = mode; },
  });
  const base = { current: () => selected, options: () => ['Чат', 'Агент', 'plan'].map((id) => ({ id })), onSelect: (id) => { selected = id; } };
  const picker = controls(base);
  assert.deepEqual(picker.options().map(({ id }) => id), ['Чат', 'Агент', 'harness:generate', 'harness:edit']);
  picker.onSelect('harness:generate');
  assert.equal(picker.current(), 'harness:generate');
  picker.onSelect('harness:edit');
  assert.equal(picker.current(), 'harness:edit');
  assert.equal(selected, 'Чат');
  picker.onSelect('Агент');
  assert.equal(picker.current(), 'Агент');
  assert.equal(controls(base), picker);
});

test('the internet reference query never comes from the project-context completion', async () => {
  const inputs = [];
  const plan = await writeImagePrompt({
    prompt: 'Нарисуй Эйфелеву башню', referenceCount: 0, search: 'auto', projectContext: 'Private palette',
    complete: async (_system, data) => {
      const input = JSON.parse(data);
      inputs.push(input);
      return input.projectContext ? '{"prompt":"Draw a blue tower","query":"Private palette"}'
        : '{"prompt":"Draw the Eiffel Tower","query":"Eiffel Tower"}';
    },
  });
  assert.equal(inputs[0].projectContext, undefined);
  assert.equal(inputs[1].projectContext, 'Private palette');
  assert.equal(plan.prompt, 'Draw a blue tower');
  assert.equal(plan.query, 'Eiffel Tower');
});

test('offline planning drops network instructions even if the model supplies a query', async () => {
  const plan = await writeImagePrompt({
    prompt: 'Сделай небо ярче', referenceCount: 1, search: 'off',
    complete: async () => '{"prompt":"Brighten the sky","query":"sky"}',
  });
  assert.deepEqual(plan, { prompt: 'Brighten the sky', query: '', command: undefined });
});

test('reference discovery only reads thumbnails and source pages on Wikimedia hosts', async () => {
  const calls = [];
  const page = (image, url) => ({ title: 'File:Tower.jpg', imageinfo: [{ thumburl: image, descriptionurl: url, mime: 'image/jpeg' }] });
  const results = await discoverReferences('tower', { fetchImpl: async (url) => {
    calls.push(url.hostname);
    if (url.hostname === 'commons.wikimedia.org') return Response.json({ query: { pages: [
      page('https://thumb.wikimedia.org/example.jpg', 'https://commons.wikimedia.org/wiki/File:Tower.jpg'),
      page('https://example.org/example.jpg', 'https://commons.wikimedia.org/wiki/File:Other.jpg'),
      page('https://thumb.wikimedia.org/example.jpg', 'https://example.org/wiki/File:Tower.jpg'),
    ] } });
    return new Response('photo', { headers: { 'Content-Type': 'image/jpeg' } });
  } });
  assert.deepEqual(calls, ['commons.wikimedia.org', 'thumb.wikimedia.org']);
  assert.equal(results.length, 1);
  assert.equal(results[0].url, 'https://commons.wikimedia.org/wiki/File:Tower.jpg');
});

test('real LaMa and region compositing preserve source pixels exactly', { skip: !process.env.HARNESS_IMAGE_TEST_PYTHON }, async () => {
  const python = process.env.HARNESS_IMAGE_TEST_PYTHON;
  const root = mkdtempSync(join(tmpdir(), 'harness-image-test-'));
  const py = (code) => execFileSync(python, ['-c', code], { cwd: root, timeout: 60_000, encoding: 'utf8' });
  try {
    py(`from PIL import Image, ImageDraw
im=Image.new('RGBA',(267,201),(94,169,114,206))
ImageDraw.Draw(im).ellipse((90,65,160,140),fill=(230,40,40,255))
im.save('source.png')
mask=Image.new('L',im.size)
ImageDraw.Draw(mask).rectangle((83,59,167,147),fill=255)
mask.save('mask.png')`);
    const source = readFileSync(join(root, 'source.png'));
    const mask = readFileSync(join(root, 'mask.png'));
    const signal = AbortSignal.timeout(120_000);
    const options = { source, mask, python, root, signal, onProgress() {} };
    const result = await editImage({ ...options, options: { model: 'lama' } });
    writeFileSync(join(root, 'edited.png'), result);
    py(`from PIL import Image
a,b,m=map(Image.open,['source.png','edited.png','mask.png'])
assert a.size == b.size
assert all(x == y for x,y,z in zip(a.getdata(),b.getdata(),m.getdata()) if z == 0)
assert a.getpixel((130,100)) != b.getpixel((130,100))`);
    const extended = await editImage({
      ...options, options: { model: 'flux', margins: [13, 5, 21, 3], prompt: 'Extend the green background' },
      comfy: { generate: async ({ sources }) => ({ bytes: sources[0].bytes }) },
    });
    writeFileSync(join(root, 'extended.png'), extended);
    py(`from PIL import Image
a,b=map(Image.open,['source.png','extended.png'])
assert b.size == (301,209)
assert b.crop((13,5,280,206)).tobytes() == a.tobytes()
assert b.convert('RGB').getpixel((0,0)) == a.convert('RGB').getpixel((0,0))
assert b.getpixel((12,100)) == a.getpixel((0,95))`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('downscaling preserves distant thin mask marks for both LaMa and FLUX', { skip: !process.env.HARNESS_IMAGE_TEST_PYTHON }, () => {
  const python = process.env.HARNESS_IMAGE_TEST_PYTHON;
  const editor = fileURLToPath(new URL('../lib/image-edit.py', import.meta.url));
  execFileSync(python, ['-X', 'utf8', '-c', `
import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from PIL import Image, ImageDraw

for model, y in [('flux', 45), ('dev', 45), ('lama', 46)]:
    with TemporaryDirectory(prefix='harness-thin-mask-test-') as temporary:
        root = Path(temporary)
        image = Image.new('RGB', (8000, 100), (62, 121, 72))
        image.save(root / 'source', 'PNG')
        mask = Image.new('L', image.size)
        brush = ImageDraw.Draw(mask)
        for x in (196, 7800):
            brush.ellipse((x - 2, y - 2, x + 1, y + 1), fill=255)
        mask.save(root / 'mask.png')
        (root / 'options.json').write_text(json.dumps({'model': model}), encoding='utf-8')
        subprocess.run([sys.executable, '-X', 'utf8', sys.argv[1], 'prepare', temporary], check=True)
        with Image.open(root / 'region-mask.png') as reduced:
            middle = reduced.width // 2
            assert reduced.crop((0, 0, middle, reduced.height)).getbbox(), model
            assert reduced.crop((middle, 0, reduced.width, reduced.height)).getbbox(), model
            assert set(reduced.tobytes()) == {0, 255}, model
        with Image.open(root / 'canvas-mask.png') as canvas_mask:
            assert canvas_mask.tobytes() == mask.tobytes(), model
`, editor], { timeout: 60_000, windowsHide: true });
});

test('FLUX compositing preserves a one-pixel region when removing padding', { skip: !process.env.HARNESS_IMAGE_TEST_PYTHON }, async () => {
  const python = process.env.HARNESS_IMAGE_TEST_PYTHON;
  const root = mkdtempSync(join(tmpdir(), 'harness-flux-padding-test-'));
  const py = (code) => execFileSync(python, ['-X', 'utf8', '-c', code], { cwd: root, timeout: 60_000, windowsHide: true });
  try {
    py(`from PIL import Image
original = Image.new('RGBA', (1021, 1), (62, 121, 72, 128))
original.save('source.png')
mask = Image.new('L', original.size)
mask.putpixel((1, 0), 255)
mask.putpixel((1019, 0), 255)
mask.save('mask.png')
Image.new('RGB', (768, 256), (23, 1, 64)).save('patch.png')`);
    const source = readFileSync(join(root, 'source.png'));
    const mask = readFileSync(join(root, 'mask.png'));
    const patch = readFileSync(join(root, 'patch.png'));
    for (const [editorModel, diffusionModel] of [['flux', 'klein'], ['dev', 'dev']]) {
      const result = await editImage({
        source, mask, options: { model: editorModel, prompt: 'Replace the marked pixels' }, python, root,
        signal: AbortSignal.timeout(60_000), onProgress() {},
        comfy: { generate: async ({ model, width, height, allowDownload }) => {
          assert.equal(model, diffusionModel);
          assert.equal(allowDownload, false);
          assert.deepEqual([width, height], [768, 256]);
          return { bytes: patch };
        } },
      });
      writeFileSync(join(root, 'edited.png'), result);
      py(`from PIL import Image
with Image.open('edited.png') as result:
    assert result.size == (1021, 1)
    for x in range(1021):
        expected = (23, 1, 64, 255) if x in (1, 1019) else (62, 121, 72, 128)
        assert result.getpixel((x, 0)) == expected, x`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
