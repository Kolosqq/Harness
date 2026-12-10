import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { ComfyUiError, removeComfyDirectory } from './comfyui-install.mjs';

const START_TIMEOUT_MS = 120_000;
const EXIT_TIMEOUT_MS = 3000;

// ComfyUI v0.47.0 accepts port 0 but logs that literal instead of the bound port.
// Set authentication before aiohttp freezes its app and report the actual port.
const LAUNCHER = String.raw`
import hmac
import io
import os
import runpy
import sys
import threading
import uuid
import warnings
import asyncio
import zipfile
from pathlib import Path

token = sys.stdin.readline().strip()
if not token:
    sys.exit(1)

def watch_parent():
    while os.read(sys.stdin.fileno(), 4096):
        pass
    os._exit(0)

from aiohttp import web
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 24_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)
input_dir = sys.argv[1]
gguf_nodes, gguf_wheel = sys.argv[2:4]
sys.argv = sys.argv[4:]

if gguf_nodes and gguf_wheel:
    custom_dir = os.path.join(os.path.dirname(input_dir), "custom_nodes")
    with zipfile.ZipFile(gguf_nodes) as archive:
        archive.extractall(custom_dir)
    # The pinned GGUF loader reconstructs Tekken JSON. ComfyUI 0.47
    # requires the offset that older releases inferred from its control tokens.
    loader = Path(custom_dir, Path(gguf_nodes).stem, "loader.py")
    code = loader.read_text(encoding="utf-8")
    anchor = '    logging.info(f"Created tekken tokenizer with vocab size'
    if code.count(anchor) != 1:
        raise RuntimeError("Unexpected GGUF Tekken tokenizer loader")
    offset = '    data["config"]["default_num_special_tokens"] = len(data["special_tokens"])\n'
    loader.write_text(code.replace(anchor, offset + anchor), encoding="utf-8")
    sys.path.insert(0, gguf_wheel)

def normalize_input(content, full_size):
    name = str(uuid.uuid4()) + ".png"
    with Image.open(io.BytesIO(content), formats=("PNG", "JPEG", "WEBP")) as image:
        if max(image.size) > 8192 or (not full_size and max(image.size) > 16 * min(image.size)):
            raise ValueError("unsupported aspect ratio")
        frame = ImageOps.exif_transpose(image).convert("RGB")
        if not full_size:
            frame.thumbnail((1536, 1536), Image.Resampling.LANCZOS)
        frame.save(os.path.join(input_dir, name))
    return name

@web.middleware
async def harness_only(request, handler):
    provided = request.headers.get("X-Harness-Comfy-Token", "").encode()
    if not hmac.compare_digest(provided, token.encode()):
        raise web.HTTPForbidden()
    if request.method == "POST" and request.path == "/harness/input":
        try:
            name = await asyncio.to_thread(normalize_input, await request.read(), request.query.get("full") == "1")
        except (OSError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
            return web.json_response({"error": "invalid_image"}, status=400)
        return web.json_response({"name": name})
    return await handler(request)

class HarnessRunner(web.AppRunner):
    async def setup(self):
        self.app.middlewares.insert(0, harness_only)
        await super().setup()

class HarnessSite(web.TCPSite):
    async def start(self):
        await super().start()
        # NumPy loads native libraries during startup. A concurrent CRT pipe read on Windows can block that import.
        threading.Thread(target=watch_parent, daemon=True).start()
        print("HARNESS_COMFY_PORT=" + str(self._runner.addresses[0][1]), flush=True)

web.AppRunner = HarnessRunner
web.TCPSite = HarnessSite
main_path = sys.argv[0]
sys.path.insert(0, os.path.dirname(main_path))
runpy.run_path(main_path, run_name="__main__")
`;

async function completeWithin(promise, milliseconds) {
  const timeout = new AbortController();
  try {
    return await Promise.race([
      promise.then(() => true),
      delay(milliseconds, false, { signal: timeout.signal, ref: false }),
    ]);
  } finally {
    timeout.abort();
  }
}

export async function startComfyRuntime({ root, installation, model, signal, spawnProcess = spawn }) {
  const session = await mkdtemp(join(root, '.run-'));
  const input = join(session, 'input');
  const token = randomBytes(32).toString('hex');
  const gguf = installation.ggufPaths(model);
  let child;
  let finished;
  let exited = false;
  let stop;
  try {
    signal.throwIfAborted();
    child = spawnProcess(installation.python, [
      '-I', '-u', '-c', LAUNCHER, input, gguf?.nodes || '', gguf?.wheel || '', installation.main,
      '--listen', '127.0.0.1', '--port', '0', '--base-directory', session,
      '--models-directory', installation.models, '--database-url', 'sqlite:///:memory:',
      '--disable-auto-launch', '--disable-all-custom-nodes', '--disable-assets',
      ...(gguf ? ['--whitelist-custom-nodes', basename(gguf.nodes, '.zip')] : []),
      '--offline', '--disable-metadata', '--disable-product-tips', '--preview-method', 'none',
    ], {
      cwd: installation.runtime, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let startupError;
    let startupLog = '';
    child.on('error', (error) => { startupError = error; });
    child.stderr.setEncoding('utf8').on('data', (text) => {
      startupLog = (startupLog + text).slice(-2400);
    });
    child.stdin.on('error', () => {});
    finished = new Promise((resolve) => child.once('close', () => {
      exited = true;
      resolve();
    }));
    stop = async () => {
      child.stdin.end();
      if (!(await completeWithin(finished, EXIT_TIMEOUT_MS))) {
        child.kill();
        if (!(await completeWithin(finished, EXIT_TIMEOUT_MS))) {
          throw new ComfyUiError('Не удалось завершить принадлежащий Harness процесс ComfyUI.');
        }
      }
      await removeComfyDirectory(root, session);
    };

    const lines = createInterface({ input: child.stdout });
    const port = await new Promise((resolve, reject) => {
      const startupSignal = AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MS)]);
      const onAbort = () => reject(signal.aborted ? signal.reason
        : new ComfyUiError('ComfyUI не успел запуститься. Проверьте драйвер NVIDIA и попробуйте снова.'));
      const onLine = (line) => {
        const match = /^HARNESS_COMFY_PORT=(\d{1,5})$/u.exec(line);
        const port = Number(match?.[1]);
        if (port > 0 && port <= 65535) resolve(port);
      };
      lines.on('line', onLine);
      startupSignal.addEventListener('abort', onAbort, { once: true });
      if (startupSignal.aborted) onAbort();
      child.stdin.write(token + '\n');
      finished.then(() => {
        const lastLine = startupLog.trim().split(/\r?\n/u).at(-1)?.slice(0, 300);
        const message = 'Не удалось запустить ComfyUI. Проверьте драйвер NVIDIA или восстановите установку.';
        reject(new ComfyUiError(lastLine ? `${message} ${lastLine}` : message, { cause: startupError }));
      });
      const cleanup = () => {
        startupSignal.removeEventListener('abort', onAbort);
        lines.removeListener('line', onLine);
      };
      lines.once('close', cleanup);
    });

    return { input, session, origin: `http://127.0.0.1:${port}`, token, stop, alive: () => !exited };
  } catch (error) {
    if (child && stop) await stop();
    else await removeComfyDirectory(root, session);
    throw error;
  }
}
