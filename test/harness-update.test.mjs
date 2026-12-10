import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const updater = new URL('../scripts/update-harness.ps1', import.meta.url);
const setupName = 'Harness-OpenCode-Setup-0.10.0-x64.exe';
const powershell = 'powershell.exe';
const invocation = String.raw`
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $params = @{ Mode = $env:HARNESS_TEST_MODE }
    if ($env:HARNESS_TEST_RELEASE) { $params.LocalReleaseDirectory = $env:HARNESS_TEST_RELEASE }
    if ($env:HARNESS_TEST_VERSION) { $params.ExpectedVersion = $env:HARNESS_TEST_VERSION }
    & $env:HARNESS_TEST_UPDATER @params | ConvertTo-Json -Compress
`;

async function fixture(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'harness-update-test-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = await realpath(temporary);
  const app = join(root, 'Тестовая установка Harness');
  const scripts = join(app, 'scripts');
  const plugin = join(app, 'opencode');
  const release = join(root, 'release');
  const local = join(root, 'local');
  await Promise.all([scripts, plugin, release, local].map((path) => mkdir(path, { recursive: true })));
  const installedUpdater = join(scripts, 'update-harness.ps1');
  await writeFile(installedUpdater, '\uFEFF' + await readFile(updater, 'utf8'));
  await writeFile(join(app, 'Harness-OpenCode.install'), 'Harness OpenCode');
  const packagePath = join(plugin, 'package.json');
  await writeFile(packagePath, '{"version":"0.9.0"}');
  const installer = join(release, setupName);

  async function manifest(contents, overrides = {}) {
    const asset = { name: setupName, state: 'uploaded', size: contents.length };
    asset.digest = 'sha256:' + createHash('sha256').update(contents).digest('hex');
    await writeFile(join(release, 'release.json'), JSON.stringify({
      tag_name: 'v0.10.0', draft: false, prerelease: false, assets: [asset], ...overrides,
    }));
  }

  function invoke(mode, { localRelease = true, expectedVersion = '', curlRoot = '' } = {}) {
    return run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', invocation], {
      env: { ...process.env, LOCALAPPDATA: local, TEMP: root, TMP: root,
        HARNESS_TEST_CURL_ROOT: curlRoot,
        HARNESS_TEST_UPDATER: installedUpdater, HARNESS_TEST_MODE: mode,
        HARNESS_TEST_RELEASE: localRelease ? release : '', HARNESS_TEST_VERSION: expectedVersion },
      windowsHide: true,
      timeout: 20_000,
    }).then(({ stdout }) => JSON.parse(stdout));
  }

  return { root, app, local, installedUpdater, installer, packagePath, manifest, invoke };
}

test('Harness checks the stable release and compares the numeric version without launching an installer', { skip: !windows }, async (t) => {
  const context = await fixture(t);
  assert.deepEqual(await context.invoke('Check', { localRelease: false }), { Status: 'Disabled' });
  await writeFile(join(context.app, 'Harness-OpenCode.update.json'), '{"repository":"https://example.test/other"}');
  await assert.rejects(context.invoke('Check', { localRelease: false }), /Некорректный репозиторий/);

  await context.manifest(Buffer.from('metadata only'));
  assert.deepEqual(await context.invoke('Check'), { Status: 'Available', CurrentVersion: '0.9.0', ReleaseVersion: '0.10.0' });
  await assert.rejects(context.invoke('Install', { expectedVersion: '0.11.0' }), /Версия доступного обновления изменилась/);
  for (const tag of ['v0.9.0', 'v0.8.99']) {
    await context.manifest(Buffer.from('unused'), { tag_name: tag, assets: [] });
    assert.deepEqual(await context.invoke('Install'), { Status: 'Current', CurrentVersion: '0.9.0', ReleaseVersion: null });
  }
  await context.manifest(Buffer.from('unused'), { tag_name: 'v0.10.0-rc.1', prerelease: true });
  await assert.rejects(context.invoke('Check'), /не вернул стабильный релиз/);
  await context.manifest(Buffer.from('unused'), { tag_name: 'v0.10.0-beta.1' });
  await assert.rejects(context.invoke('Check'), /формате X.Y.Z/);
});

test('Harness rejects missing digests and discards a same-size tampered installer', { skip: !windows }, async (t) => {
  const context = await fixture(t);
  await context.manifest(Buffer.from('unused'), { assets: [{ name: setupName, state: 'uploaded', size: 4 }] });
  await assert.rejects(context.invoke('Check'), /нет размера и SHA-256/);
  await context.manifest(Buffer.from('real'));
  await writeFile(context.installer, 'fake');
  await assert.rejects(context.invoke('Install'), /SHA-256 установщика Harness не совпадает/);
  assert.equal(JSON.parse(await readFile(context.packagePath)).version, '0.9.0');
  assert.ok((await readdir(context.root)).every((name) => !name.startsWith('harness-update-')));
});

test('Harness follows only trusted release redirects and bounds the binary curl stream', { skip: !windows }, async (t) => {
  const context = await fixture(t);
  const script = await readFile(context.installedUpdater, 'utf8');
  const withFixtureCurl = script.replace("Join-Path ([Environment]::SystemDirectory) 'curl.exe'",
    "Join-Path $env:HARNESS_TEST_CURL_ROOT 'System32\\curl.exe'");
  assert.notEqual(withFixtureCurl, script);
  await writeFile(context.installedUpdater, withFixtureCurl);
  const systemDirectory = join(context.root, 'System32');
  await mkdir(systemDirectory);
  const source = join(context.root, 'CurlFixture.cs');
  await writeFile(source, String.raw`
using System;
using System.IO;

class CurlFixture {
    static int Main(string[] args) {
        int protocol = Array.IndexOf(args, "--proto");
        if (args[0] != "-q" || protocol < 0 || args[protocol + 1] != "=https" ||
            Array.IndexOf(args, "--max-filesize") < 0 || Array.IndexOf(args, "--max-time") < 0 ||
            Array.IndexOf(args, "--location") >= 0 || Array.IndexOf(args, "-L") >= 0) return 3;

        var url = new Uri(args[Array.IndexOf(args, "--url") + 1]);
        var root = Environment.GetEnvironmentVariable("HARNESS_TEST_CURL_ROOT");
        string route = url.Host;
        if (url.AbsolutePath.EndsWith("/Harness-OpenCode.update-release.json")) {
            route = url.AbsolutePath.Contains("/latest/") ? "manifest-latest" : "manifest-tag";
        } else if (url.AbsolutePath == "/manifest") {
            route = "manifest-cdn";
        }
        File.AppendAllText(Path.Combine(root, "requests"), route + "\n");
        string response = Path.Combine(root, route);
        Console.Error.Write(File.ReadAllText(response + ".headers"));
        using (var body = File.OpenRead(response + ".body")) body.CopyTo(Console.OpenStandardOutput());
        return 0;
    }
}
`);
  await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    Add-Type -Path $env:HARNESS_TEST_CURL_SOURCE -OutputAssembly $env:HARNESS_TEST_CURL_EXECUTABLE -OutputType ConsoleApplication
  `], { env: { ...process.env, HARNESS_TEST_CURL_SOURCE: source,
    HARNESS_TEST_CURL_EXECUTABLE: join(systemDirectory, 'curl.exe') }, windowsHide: true });

  const origin = 'github.com';
  const cdn = 'release-assets.githubusercontent.com';
  const repo = 'HarnessTest/Harness';
  const url = `https://${origin}/${repo}/releases/download/v0.10.0/${setupName}`;
  const requests = join(context.root, 'requests');
  const options = { localRelease: false, curlRoot: context.root };
  async function response(host, status, redirect = '', body = '') {
    await writeFile(join(context.root, host + '.headers'), `${status}\n${redirect}`);
    await writeFile(join(context.root, host + '.body'), body);
  }

  await writeFile(join(context.app, 'Harness-OpenCode.update.json'), JSON.stringify({ repository: repo }));
  await response('manifest-latest', 302, `http://${origin}/${repo}/releases/download/v0.10.0/Harness-OpenCode.update-release.json`);
  await assert.rejects(context.invoke('Check', options), /недоверенный адрес/);
  assert.equal(await readFile(requests, 'utf8'), 'manifest-latest\n');

  const binary = Buffer.from([0, 10, 128, 255]);
  await response('manifest-latest', 302, `/${repo}/releases/download/v0.10.0/Harness-OpenCode.update-release.json`);
  await response('manifest-tag', 302, `https://${cdn}/manifest`);
  await response('manifest-cdn', 200, '', JSON.stringify({
    draft: false, prerelease: false, tag_name: 'v0.10.0', assets: [{
      name: setupName, state: 'uploaded', size: binary.length, browser_download_url: url,
      digest: 'sha256:' + createHash('sha256').update(binary).digest('hex'),
    }],
  }));
  const manifestRequests = 'manifest-latest\nmanifest-tag\nmanifest-cdn\n';
  assert.deepEqual(await context.invoke('Check', options), { Status: 'Available', CurrentVersion: '0.9.0', ReleaseVersion: '0.10.0' });
  await response(origin, 302, 'https://release-assets.githubusercontent.com.untrusted.test/file');
  await assert.rejects(context.invoke('Install', options), /недоверенный адрес/);
  assert.equal(await readFile(requests, 'utf8'), `manifest-latest\n${manifestRequests.repeat(2)}${origin}\n`);

  await response(origin, 302, `https://${cdn}/file?download=true&key=encoded%22value`, 'r');
  await response(cdn, 200, '', Buffer.concat([binary, Buffer.from('x')]));
  await assert.rejects(context.invoke('Install', options), /превышает допустимый размер/);
  await response(cdn, 200, '', Buffer.from([0, 10, 128, 254]));
  await assert.rejects(context.invoke('Install', options), /SHA-256 установщика Harness не совпадает/);
  assert.equal(await readFile(requests, 'utf8'), `manifest-latest\n${manifestRequests.repeat(2)}${origin}\n` +
    `${manifestRequests}${origin}\n${cdn}\n`.repeat(2));
  assert.equal(JSON.parse(await readFile(context.packagePath)).version, '0.9.0');
  assert.ok((await readdir(context.root)).every((name) => !name.startsWith('harness-update-')));
});

async function findMakeNsis() {
  if (process.env.HARNESS_TEST_MAKENSIS) return process.env.HARNESS_TEST_MAKENSIS;
  const path = spawnSync('where.exe', ['makensis.exe'], { encoding: 'utf8', windowsHide: true });
  if (path.status === 0) return path.stdout.trim().split(/\r?\n/)[0];
  const cache = join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache');
  const files = await readdir(cache, { recursive: true, withFileTypes: true }).catch(() => []);
  const candidate = files.find((file) => file.isFile() && file.name === 'makensis.exe' && !/[\\/]Bin$/i.test(file.parentPath));
  return candidate && join(candidate.parentPath, candidate.name);
}

async function waitForMarker(path) {
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      if (await readFile(path, 'utf8') === 'started') return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await setTimeout(100);
  }
  assert.fail(`The NSIS fixture did not signal readiness at ${path}`);
}

test('Harness updates an isolated Windows installation with verified NSIS and keeps its profile', { skip: !windows }, async (t) => {
  const makeNsis = await findMakeNsis();
  if (!makeNsis) return t.skip('Set HARNESS_TEST_MAKENSIS to run the NSIS installation test.');
  const context = await fixture(t);
  const profile = join(context.local, 'Harness', 'OpenCode');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'settings.json'), '{"saved":true}');
  await writeFile(join(profile, 'conversation.db'), 'conversation fixture');
  await writeFile(join(context.root, 'package.json'), '{"version":"0.10.0"}');
  const nsi = join(context.root, 'setup.nsi');
  await writeFile(nsi, String.raw`
Unicode true
Name 'Harness update test'
OutFile '${context.installer}'
InstallDir '${join(context.root, 'unexpected-directory')}'
RequestExecutionLevel user
SilentInstall silent
Section
  IfFileExists '$INSTDIR\Harness-OpenCode.install' owned 0
  SetErrorLevel 8
  Quit
  owned:
  FileOpen $0 '$INSTDIR\update-in-progress' w
  FileWrite $0 'started'
  FileClose $0
  Sleep 2500
  SetOutPath '$INSTDIR\opencode'
  File 'package.json'
  Delete '$INSTDIR\update-in-progress'
SectionEnd
`);
  execFileSync(makeNsis, ['/V1', nsi], { cwd: context.root, windowsHide: true });
  await context.manifest(await readFile(context.installer));

  const busyExe = join(context.app, 'busy.exe');
  const busyScript = join(context.root, 'busy.nsi');
  await writeFile(busyScript, String.raw`
Unicode true
Name 'Harness busy process test'
OutFile '${busyExe}'
RequestExecutionLevel user
SilentInstall silent
Section
  FileOpen $0 '$EXEDIR\busy-ready' w
  FileWrite $0 'started'
  FileClose $0
  Sleep 30000
SectionEnd
`);
  execFileSync(makeNsis, ['/V1', '/INPUTCHARSET', 'UTF8', busyScript], { cwd: context.root, windowsHide: true });
  const busy = spawn(busyExe, { windowsHide: true, stdio: 'ignore' });
  const busyExited = once(busy, 'exit');
  try {
    await Promise.race([
      waitForMarker(join(context.app, 'busy-ready')),
      busyExited.then(() => assert.fail('The busy fixture exited before reporting readiness')),
    ]);
    await assert.rejects(context.invoke('Install'), /Закройте запущенный Harness/);
  } finally {
    if (busy.pid && busy.exitCode === null && busy.signalCode === null) busy.kill();
    await busyExited;
  }

  const install = context.invoke('Install', { expectedVersion: '0.10.0' });
  await Promise.race([
    install.then(() => assert.fail('Installer finished before the concurrent check ran')),
    waitForMarker(join(context.app, 'update-in-progress')),
  ]);
  assert.deepEqual(await context.invoke('Check'), { Status: 'Busy' });
  assert.deepEqual(await install, { Status: 'Installed', CurrentVersion: '0.9.0', ReleaseVersion: '0.10.0' });
  assert.equal(JSON.parse(await readFile(context.packagePath)).version, '0.10.0');
  assert.equal(await readFile(join(profile, 'settings.json'), 'utf8'), '{"saved":true}');
  assert.equal(await readFile(join(profile, 'conversation.db'), 'utf8'), 'conversation fixture');
  assert.equal((await context.invoke('Check')).Status, 'Current');
  assert.ok((await readdir(context.root)).every((name) => !name.startsWith('harness-update-')));
});
