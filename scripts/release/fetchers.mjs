import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_WEBVIEW2_VERSION = process.env['WEBVIEW2_VERSION'] || '1.0.2903.40';

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    const err = new Error(`Download failed (${res.status}) for ${url}`);
    err.status = res.status;
    throw err;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${destPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, destPath);
}

async function resolveLatestNodeVersionForMajor(mirrorBase, major) {
  const indexUrl = `${mirrorBase}/index.json`;
  const res = await fetch(indexUrl, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to fetch Node version index (${res.status}): ${indexUrl}`);
  const list = await res.json();
  const match = list.find((item) => typeof item.version === 'string' && item.version.startsWith(`v${major}.`));
  if (!match) throw new Error(`No Node.js release found for major v${major} at ${indexUrl}`);
  return match.version.replace(/^v/, '');
}

/**
 * Download and extract the official standalone portable Node binary matching host ABI.
 * Returns the path to the extracted node / node.exe binary.
 */
export async function fetchPortableNode({ platform, arch, nodeVersion, cacheDir, destNodePath }) {
  const mirrorBase = (process.env['NODE_DIST_MIRROR'] || 'https://nodejs.org/dist').replace(/\/+$/, '');
  const hostMajor = Number(process.versions.node.split('.')[0]);
  let version = nodeVersion || process.versions.node;

  const targetMajor = Number(version.split('.')[0]);
  if (targetMajor !== hostMajor) {
    throw new Error(
      `Node major mismatch: bundling Node v${version} on host Node v${process.versions.node} would break better-sqlite3 ABI. Use matching major v${hostMajor}.x.`,
    );
  }

  const ext = platform === 'win32' ? 'zip' : 'tar.gz';
  const nodeOs = platform === 'win32' ? 'win' : platform;
  const buildArchiveInfo = (ver) => {
    const baseName = `node-v${ver}-${nodeOs}-${arch}`;
    const filename = `${baseName}.${ext}`;
    return {
      baseName,
      filename,
      url: `${mirrorBase}/v${ver}/${filename}`,
      cachePath: path.join(cacheDir, filename),
    };
  };

  let info = buildArchiveInfo(version);
  if (!fs.existsSync(info.cachePath)) {
    console.log(`Downloading portable Node.js ${version} (${nodeOs}-${arch})...`);
    try {
      await downloadFile(info.url, info.cachePath);
    } catch (err) {
      if (err && err.status === 404 && !nodeVersion) {
        const fallbackVer = await resolveLatestNodeVersionForMajor(mirrorBase, hostMajor);
        console.log(`Node v${version} not on nodejs.org; falling back to latest v${hostMajor}.x -> v${fallbackVer}`);
        version = fallbackVer;
        info = buildArchiveInfo(version);
        if (!fs.existsSync(info.cachePath)) {
          await downloadFile(info.url, info.cachePath);
        }
      } else {
        throw err;
      }
    }
  } else {
    console.log(`Using cached portable Node.js archive: ${info.filename}`);
  }

  fs.mkdirSync(path.dirname(destNodePath), { recursive: true });
  const extractDir = path.join(cacheDir, `extract-${info.baseName}-${process.pid}`);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  try {
    if (platform === 'win32') {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${info.cachePath}', '${extractDir}')`,
        ],
        { stdio: 'inherit' },
      );
      const srcExe = path.join(extractDir, info.baseName, 'node.exe');
      if (!fs.existsSync(srcExe)) throw new Error(`node.exe not found in ${info.filename}`);
      fs.copyFileSync(srcExe, destNodePath);
    } else {
      execFileSync('tar', ['-xzf', info.cachePath, '-C', extractDir, `${info.baseName}/bin/node`], {
        stdio: 'inherit',
      });
      const srcBin = path.join(extractDir, info.baseName, 'bin', 'node');
      if (!fs.existsSync(srcBin)) throw new Error(`bin/node not found in ${info.filename}`);
      fs.copyFileSync(srcBin, destNodePath);
      fs.chmodSync(destNodePath, 0o755);
    }
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }

  console.log(`✓ Extracted portable Node v${version} -> ${destNodePath}`);
  return version;
}

/** Download Microsoft.Web.WebView2 NuGet package and extract required net4x + win-x64 native DLLs */
export async function fetchWebView2Files({ cacheDir, destDir, arch = 'x64' }) {
  const ver = DEFAULT_WEBVIEW2_VERSION;
  const nupkgName = `microsoft.web.webview2.${ver}.zip`;
  const cachePath = path.join(cacheDir, nupkgName);
  const url = `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${ver}/microsoft.web.webview2.${ver}.nupkg`;

  if (!fs.existsSync(cachePath)) {
    console.log(`Downloading Microsoft.Web.WebView2 ${ver} NuGet package...`);
    await downloadFile(url, cachePath);
  } else {
    console.log(`Using cached WebView2 package: ${nupkgName}`);
  }

  const extractDir = path.join(cacheDir, `extract-webview2-${ver}-${process.pid}`);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${cachePath}', '${extractDir}')`,
      ],
      { stdio: 'inherit' },
    );

    const libDirCandidates = [
      path.join(extractDir, 'lib', 'net462'),
      path.join(extractDir, 'lib', 'net45'),
    ];
    const libDir = libDirCandidates.find((d) => fs.existsSync(path.join(d, 'Microsoft.Web.WebView2.Core.dll')));
    if (!libDir) throw new Error('WebView2 .NET Framework DLLs (net462/net45) not found in NuGet package');

    const loaderSrc = path.join(extractDir, 'runtimes', `win-${arch}`, 'native', 'WebView2Loader.dll');
    if (!fs.existsSync(loaderSrc)) throw new Error(`WebView2Loader.dll not found for win-${arch}`);

    fs.mkdirSync(destDir, { recursive: true });
    const coreDll = path.join(destDir, 'Microsoft.Web.WebView2.Core.dll');
    const winFormsDll = path.join(destDir, 'Microsoft.Web.WebView2.WinForms.dll');
    const loaderDll = path.join(destDir, 'WebView2Loader.dll');

    fs.copyFileSync(path.join(libDir, 'Microsoft.Web.WebView2.Core.dll'), coreDll);
    fs.copyFileSync(path.join(libDir, 'Microsoft.Web.WebView2.WinForms.dll'), winFormsDll);
    fs.copyFileSync(loaderSrc, loaderDll);

    console.log(`✓ Extracted WebView2 ${ver} runtime DLLs -> ${destDir}`);
    return { coreDll, winFormsDll, loaderDll };
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

export function writeSha256File(archivePath) {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
  const filename = path.basename(archivePath);
  const shaPath = `${archivePath}.sha256`;
  fs.writeFileSync(shaPath, `${hash}  ${filename}\n`, 'utf8');
  return { hash, shaPath };
}
