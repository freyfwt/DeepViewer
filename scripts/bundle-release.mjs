#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildMacInfoPlist,
  buildMacInstallScript,
  buildMacReadme,
  buildMacUninstallScript,
  buildWinInstallBat,
  buildWinInstallPs1,
  buildWinReadme,
  buildWinUninstallBat,
  buildWinUninstallPs1,
} from './release/templates.mjs';
import { fetchPortableNode, fetchWebView2Files, writeSha256File } from './release/fetchers.mjs';
import { runBundleSmokeTest, verifyMacDylibPortability } from './release/smoke-test.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE_DIR = path.join(ROOT_DIR, 'release');
const CACHE_DIR = path.join(ROOT_DIR, '.cache', 'release-downloads');
const CLI_ASSETS_DIR = path.join(ROOT_DIR, 'packages', 'cli', 'assets');

function parseArgs(argv) {
  const opts = {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: undefined,
    skipBuild: false,
    skipSmoke: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--platform' && argv[i + 1]) opts.platform = argv[++i];
    else if (arg === '--arch' && argv[i + 1]) opts.arch = argv[++i];
    else if (arg === '--node-version' && argv[i + 1]) opts.nodeVersion = argv[++i];
    else if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--skip-smoke') opts.skipSmoke = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/bundle-release.mjs [--platform darwin|win32] [--arch arm64|x64] [--node-version 22.x.y] [--skip-build] [--skip-smoke]');
      process.exit(0);
    }
  }
  return opts;
}

function readRootVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  if (!pkg.version) throw new Error('Root package.json is missing version');
  return String(pkg.version);
}

function runPnpm(args, cwd = ROOT_DIR, extraEnv = {}) {
  const bin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  execFileSync(bin, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, ...extraEnv },
  });
}

function pruneUnneededFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      // Remove dangling symlinks (which break macOS codesign --deep --strict and Windows zip)
      if (!fs.existsSync(full)) {
        fs.rmSync(full, { force: true });
      }
      continue;
    }
    if (entry.isDirectory()) {
      if (
        entry.name === '.bin' ||
        entry.name === 'test' ||
        entry.name === 'tests' ||
        entry.name === '__tests__'
      ) {
        fs.rmSync(full, { recursive: true, force: true });
        continue;
      }
      // Trim better-sqlite3 C build sources (~10MB), keeping compiled build/Release/*.node
      if (
        (entry.name === 'deps' || entry.name === 'src') &&
        path.basename(path.dirname(full)) === 'better-sqlite3'
      ) {
        fs.rmSync(full, { recursive: true, force: true });
        continue;
      }
      pruneUnneededFiles(full);
    } else if (entry.name.endsWith('.map') || entry.name.endsWith('.d.ts') || entry.name === '.DS_Store') {
      fs.rmSync(full, { force: true });
    }
  }
}

function deployProdApp(appDir) {
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(appDir), { recursive: true });
  console.log(`Deploying @deepviewer/cli production dependencies (hoisted) -> ${appDir}`);
  // Use hoisted node-linker so node_modules is flat with zero symlink jungle (clean for macOS codesign & Windows zip)
  runPnpm(['--filter', '@deepviewer/cli', 'deploy', '--prod', appDir], ROOT_DIR, {
    npm_config_node_linker: 'hoisted',
  });

  const webDistSrc = path.join(ROOT_DIR, 'packages', 'web', 'dist');
  const webDistDest = path.join(appDir, 'web-dist');
  if (!fs.existsSync(path.join(webDistSrc, 'index.html'))) {
    throw new Error(`packages/web/dist/index.html not found. Run pnpm build first.`);
  }
  fs.cpSync(webDistSrc, webDistDest, { recursive: true });
  pruneUnneededFiles(appDir);

  const cliEntry = path.join(appDir, 'dist', 'index.js');
  if (!fs.existsSync(cliEntry)) {
    throw new Error(`Deployed CLI entry missing at ${cliEntry}`);
  }
  console.log(`✓ Production app deployed cleanly (with web-dist)`);
  return { cliEntry, webDistDir: webDistDest };
}

async function bundleMac({ version, arch, nodeVersion, skipSmoke }) {
  const bundleName = `deepviewer-v${version}-macos-${arch}`;
  const stageRoot = path.join(RELEASE_DIR, '_staging', bundleName);
  const appBundle = path.join(stageRoot, 'DeepViewer.app');
  const macOsDir = path.join(appBundle, 'Contents', 'MacOS');
  const resDir = path.join(appBundle, 'Contents', 'Resources');
  const appDir = path.join(resDir, 'app');
  const nodeBin = path.join(resDir, 'runtime', 'bin', 'node');

  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });

  // 1. Compile native Swift WKWebView shell targeting macOS 13+
  const swiftSrc = path.join(CLI_ASSETS_DIR, 'macos-app.swift');
  const outBin = path.join(macOsDir, 'DeepViewer');
  const targetTriple = arch === 'arm64' ? 'arm64-apple-macos13.0' : 'x86_64-apple-macos13.0';
  console.log(`Compiling native macOS WKWebView shell (${targetTriple})...`);
  execFileSync(
    'swiftc',
    ['-O', '-target', targetTriple, '-framework', 'Cocoa', '-framework', 'WebKit', swiftSrc, '-o', outBin],
    { stdio: 'inherit' },
  );
  fs.chmodSync(outBin, 0o755);

  // 2. Info.plist & icon
  fs.writeFileSync(path.join(appBundle, 'Contents', 'Info.plist'), buildMacInfoPlist(version), 'utf8');
  fs.copyFileSync(path.join(CLI_ASSETS_DIR, 'icon.icns'), path.join(resDir, 'AppIcon.icns'));

  // 3. Production app + portable Node binary
  const { cliEntry, webDistDir } = deployProdApp(appDir);
  await fetchPortableNode({ platform: 'darwin', arch, nodeVersion, cacheDir: CACHE_DIR, destNodePath: nodeBin });

  // 4. Verify portability & smoke test
  verifyMacDylibPortability(nodeBin, appDir);
  if (!skipSmoke) {
    await runBundleSmokeTest({ nodeBin, cliEntry, webDistDir });
  }

  // 5. Ad-hoc sign bundle before archiving (install.sh also re-signs locally after clearing quarantine)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' });

  // 6. Add install.sh, uninstall.sh, README.txt
  const installSh = path.join(stageRoot, 'install.sh');
  const uninstallSh = path.join(stageRoot, 'uninstall.sh');
  fs.writeFileSync(installSh, buildMacInstallScript(version), { encoding: 'utf8', mode: 0o755 });
  fs.writeFileSync(uninstallSh, buildMacUninstallScript(), { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(installSh, 0o755);
  fs.chmodSync(uninstallSh, 0o755);
  fs.writeFileSync(path.join(stageRoot, 'README.txt'), buildMacReadme(version), 'utf8');

  // 7. Create clean .tar.gz archive (without AppleDouble ._ files)
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const archivePath = path.join(RELEASE_DIR, `${bundleName}.tar.gz`);
  fs.rmSync(archivePath, { force: true });
  execFileSync('tar', ['-czf', archivePath, '-C', path.dirname(stageRoot), bundleName], {
    stdio: 'inherit',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });

  const { hash } = writeSha256File(archivePath);
  const sizeMb = (fs.statSync(archivePath).size / (1024 * 1024)).toFixed(1);
  console.log(`\n✓ Built macOS archive: ${archivePath} (${sizeMb} MB)`);
  console.log(`  SHA256: ${hash}`);
}

async function bundleWindows({ version, arch, nodeVersion, skipSmoke }) {
  const bundleName = `deepviewer-v${version}-windows-${arch}`;
  const stageRoot = path.join(RELEASE_DIR, '_staging', bundleName);
  const payloadDir = path.join(stageRoot, 'payload');
  const appDir = path.join(payloadDir, 'app');
  const nodeBin = path.join(payloadDir, 'runtime', 'node.exe');

  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(payloadDir, { recursive: true });

  // 1. Fetch WebView2 managed + native DLLs and compile native Windows WebView2 shell
  const { coreDll, winFormsDll } = await fetchWebView2Files({
    cacheDir: CACHE_DIR,
    destDir: payloadDir,
    arch,
  });

  const cscPath = path.join(
    process.env['WINDIR'] || 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  if (!fs.existsSync(cscPath)) {
    throw new Error(`.NET Framework csc.exe not found at ${cscPath}`);
  }

  const csSrc = path.join(CLI_ASSETS_DIR, 'windows-app.cs');
  const icoPath = path.join(CLI_ASSETS_DIR, 'icon.ico');
  const outExe = path.join(payloadDir, 'DeepViewer.exe');
  console.log('Compiling native Windows WebView2 shell (DeepViewer.exe)...');
  execFileSync(
    cscPath,
    [
      '/nologo',
      '/target:winexe',
      '/optimize+',
      `/platform:${arch}`,
      `/win32icon:${icoPath}`,
      `/out:${outExe}`,
      '/r:System.dll',
      '/r:System.Core.dll',
      '/r:System.Drawing.dll',
      '/r:System.Windows.Forms.dll',
      '/r:System.Net.Http.dll',
      '/r:System.Web.Extensions.dll',
      `/r:${coreDll}`,
      `/r:${winFormsDll}`,
      csSrc,
    ],
    { stdio: 'inherit' },
  );

  // 2. Production app + portable Node.exe
  const { cliEntry, webDistDir } = deployProdApp(appDir);
  await fetchPortableNode({ platform: 'win32', arch, nodeVersion, cacheDir: CACHE_DIR, destNodePath: nodeBin });

  // 3. Smoke test bundled Node runtime
  if (!skipSmoke) {
    await runBundleSmokeTest({ nodeBin, cliEntry, webDistDir });
  }

  // 4. Add install/uninstall scripts & README
  fs.writeFileSync(path.join(stageRoot, 'install.bat'), buildWinInstallBat(), 'utf8');
  fs.writeFileSync(path.join(stageRoot, 'install.ps1'), buildWinInstallPs1(version), 'utf8');
  fs.writeFileSync(path.join(stageRoot, 'uninstall.bat'), buildWinUninstallBat(), 'utf8');
  fs.writeFileSync(path.join(stageRoot, 'uninstall.ps1'), buildWinUninstallPs1(), 'utf8');
  fs.writeFileSync(path.join(stageRoot, 'README.txt'), buildWinReadme(version), 'utf8');

  // 5. Create .zip archive
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const archivePath = path.join(RELEASE_DIR, `${bundleName}.zip`);
  fs.rmSync(archivePath, { force: true });
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${stageRoot}', '${archivePath}', [System.IO.Compression.CompressionLevel]::Optimal, $true)`,
    ],
    { stdio: 'inherit' },
  );

  const { hash } = writeSha256File(archivePath);
  const sizeMb = (fs.statSync(archivePath).size / (1024 * 1024)).toFixed(1);
  console.log(`\n✓ Built Windows archive: ${archivePath} (${sizeMb} MB)`);
  console.log(`  SHA256: ${hash}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.platform !== process.platform || opts.arch !== process.arch) {
    throw new Error(
      `Cross-compilation is not supported because better-sqlite3 and native shells must build on the target OS/arch (host: ${process.platform}/${process.arch}, requested: ${opts.platform}/${opts.arch}).`,
    );
  }
  const version = readRootVersion();
  console.log(`Building DeepViewer v${version} self-contained bundle for ${opts.platform}-${opts.arch}...`);

  if (!opts.skipBuild) {
    runPnpm(['build']);
  }

  if (opts.platform === 'darwin') {
    await bundleMac({ version, arch: opts.arch, nodeVersion: opts.nodeVersion, skipSmoke: opts.skipSmoke });
  } else if (opts.platform === 'win32') {
    await bundleWindows({ version, arch: opts.arch, nodeVersion: opts.nodeVersion, skipSmoke: opts.skipSmoke });
  } else {
    throw new Error(`Unsupported target platform: ${opts.platform}`);
  }
}

main().catch((err) => {
  console.error('\n✗ Bundle build failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
