import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);

test('the Windows launcher is a GUI executable and starts PowerShell without a visible console', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-launcher-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installation = join(root, 'Проверка Windows');
  const scripts = join(installation, 'scripts');
  await mkdir(scripts, { recursive: true });
  const launcher = join(installation, 'Harness.exe');
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const source = fileURLToPath(new URL('../opencode/harness-launcher.cs', import.meta.url));
  const icon = fileURLToPath(new URL('../assets/harness.ico', import.meta.url));
  await execute(compiler, ['/nologo', '/codepage:65001', '/target:winexe', '/platform:x64', '/optimize+', `/out:${launcher}`, `/win32icon:${icon}`, source], { windowsHide: true });
  const pe = await readFile(launcher);
  const optional = pe.readUInt32LE(0x3c) + 24;
  assert.equal(pe.readUInt16LE(optional), 0x20b, 'PE32+ x64');
  assert.equal(pe.readUInt16LE(optional + 68), 2, 'Windows GUI subsystem');

  const report = join(installation, 'launcher-test.json');
  await writeFile(join(scripts, 'probe.psd1'), "@{marker='WindowsPowerShell'}");
  await writeFile(join(scripts, 'launch-harness.ps1'), '\uFEFF' + String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -Name NativeConsole -Namespace HarnessTest -MemberDefinition @'
[DllImport("kernel32.dll")]
public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll")]
public static extern bool IsWindowVisible(IntPtr handle);
'@
$console = [HarnessTest.NativeConsole]::GetConsoleWindow()
$visible = $console -ne [IntPtr]::Zero -and [HarnessTest.NativeConsole]::IsWindowVisible($console)
$data = Import-PowerShellDataFile -LiteralPath (Join-Path $PSScriptRoot 'probe.psd1')
$record = @{ consoleVisible = $visible; workingDirectory = [Environment]::CurrentDirectory; marker = $data.marker } | ConvertTo-Json -Compress
$output = Join-Path $PSScriptRoot '..\launcher-test.json'
[IO.File]::WriteAllText("$output.tmp", $record)
[IO.File]::Move("$output.tmp", $output)
`);
  await execute(launcher, [], {
    cwd: root, env: { ...process.env, PSModulePath: join(root, 'foreign-modules') }, windowsHide: false, timeout: 15_000,
  });
  let record;
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      record = JSON.parse(await readFile(report, 'utf8'));
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await setTimeout(100);
    }
  }
  assert.deepEqual(record, { consoleVisible: false, workingDirectory: installation, marker: 'WindowsPowerShell' });
});

test('both installed shortcuts and the finish action launch the GUI executable', async () => {
  const installer = await readFile(new URL('../opencode/installer.nsi', import.meta.url), 'utf8');
  const shortcuts = installer.split(/\r?\n/).filter((line) => line.includes('CreateShortCut'));
  assert.equal(shortcuts.length, 2);
  for (const shortcut of shortcuts) {
    assert.match(shortcut, /"\$INSTDIR\\Harness\.exe" ""/u);
  }
  assert.match(installer, /ExecShell "open" "\$INSTDIR\\Harness\.exe"/u);
});

test('the launcher leaves startup to the installer after a successful update', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-launcher-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts');
  await mkdir(scripts);
  const launcher = join(scripts, 'launch-harness.ps1');
  const source = await readFile(new URL('../scripts/launch-harness.ps1', import.meta.url), 'utf8');
  await writeFile(launcher, '\uFEFF' + source);
  await writeFile(join(root, 'Harness-OpenCode.update.json'), '{}');
  await writeFile(join(scripts, 'update-harness.ps1'), '[pscustomobject]@{ Status = $env:HARNESS_LAUNCHER_TEST_STATUS }');
  await writeFile(join(scripts, 'start-opencode.ps1'), 'New-Item -ItemType File -Path (Join-Path $PSScriptRoot "desktop-started") | Out-Null');
  const run = (status) => execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launcher], {
    env: { ...process.env, LOCALAPPDATA: root, HARNESS_LAUNCHER_TEST_STATUS: status },
    windowsHide: true,
    timeout: 15_000,
  });
  const marker = join(scripts, 'desktop-started');
  await run('Installed');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await run('Current');
  assert.equal((await readFile(marker)).length, 0);
});
