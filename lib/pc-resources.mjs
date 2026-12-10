import { execFile } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function cpuTimes() {
  return cpus().reduce((result, { times }) => ({
    idle: result.idle + times.idle,
    total: result.total + times.user + times.nice + times.sys + times.irq + times.idle,
  }), { idle: 0, total: 0 });
}

function celsius(value) {
  const temperature = Number(value);
  return Number.isFinite(temperature) && temperature > 0 && temperature <= 150 ? Math.round(temperature) : undefined;
}

export function parseNvidiaResources(output) {
  for (const line of output.split(/\r?\n/u)) {
    const values = line.split(',').map((value) => value.trim());
    if (![3, 4, 5].includes(values.length) || values.slice(0, 3).some((value) => !/^\d+$/u.test(value))) continue;
    const [percent, used, total] = values.map(Number);
    if (percent > 100 || total < 1 || used > total) continue;
    const temperature = celsius(values[3]);
    const memoryTemperature = celsius(values[4]);
    return { percent, usedBytes: used * 1024 ** 2, totalBytes: total * 1024 ** 2,
      ...(temperature !== undefined && { temperature }), ...(memoryTemperature !== undefined && { memoryTemperature }),
    };
  }
  return undefined;
}

function queryNvidia() {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const read = (fields) => {
      execFile(join(process.env.SystemRoot, 'System32', 'nvidia-smi.exe'), [
        `--query-gpu=${fields}`, '--format=csv,noheader,nounits',
      ], { timeout: 1600, windowsHide: true, maxBuffer: 8192 }, (error, output) => {
        if (!error) resolve(parseNvidiaResources(output));
        else if (fields.endsWith('temperature.memory')) read('utilization.gpu,memory.used,memory.total,temperature.gpu');
        else if (fields.endsWith('temperature.gpu')) read('utilization.gpu,memory.used,memory.total');
        else resolve(undefined);
      });
    };
    read('utilization.gpu,memory.used,memory.total,temperature.gpu,temperature.memory');
  });
}

function queryHostTemperatures(path) {
  if (process.platform !== 'win32' || !process.env.SystemRoot || !path) return Promise.resolve({});
  return new Promise((resolve) => {
    execFile(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path,
    ], { timeout: 2800, windowsHide: true, maxBuffer: 8192 }, (error, output) => {
      if (!error) {
        try { resolve(JSON.parse(output)); return; } catch {}
      }
      resolve({});
    });
  });
}

export function createResourceSampler({
  readCpu = cpuTimes, readGpu = queryNvidia,
  temperaturePath,
  readTemperatures = () => queryHostTemperatures(temperaturePath ?? fileURLToPath(new URL('./pc-temperatures.ps1', import.meta.url))),
  now = Date.now,
} = {}) {
  let previous = readCpu();
  let pending;
  let sampledAt = -Infinity;
  let last;
  let temperatures = {};
  let temperatureAt = -Infinity;
  return function sample() {
    if (pending) return pending;
    if (now() - sampledAt < 1800 && last) return Promise.resolve(last);
    pending = (async () => {
      const current = readCpu();
      const elapsed = current.total - previous.total;
      const idle = current.idle - previous.idle;
      previous = current;
      const cpu = elapsed > 0 ? Math.round(100 * Math.min(1, Math.max(0, 1 - idle / elapsed))) : undefined;
      const memory = totalmem();
      const gpuSample = readGpu();
      if (now() - temperatureAt >= 10_000) {
        temperatures = (await readTemperatures()) ?? {};
        temperatureAt = now();
      }
      const gpu = await gpuSample;
      const cpuTemperature = celsius(temperatures.cpu);
      const ramTemperature = celsius(temperatures.ram);
      const temperature = gpu?.temperature ?? celsius(temperatures.gpu);
      const memoryTemperature = gpu?.memoryTemperature ?? celsius(temperatures.vram);
      last = {
        cpu, ...(cpuTemperature !== undefined && { cpuTemperature }),
        ram: { usedBytes: memory - freemem(), totalBytes: memory, ...(ramTemperature !== undefined && { temperature: ramTemperature }) },
        gpu: gpu && { ...gpu, ...(temperature !== undefined && { temperature }),
          ...(memoryTemperature !== undefined && { memoryTemperature }) },
      };
      sampledAt = now();
      return last;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}
