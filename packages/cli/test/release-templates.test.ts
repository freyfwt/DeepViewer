import { describe, it, expect } from 'vitest';
import {
  buildWinInstallBat,
  buildWinInstallPs1,
  buildWinReadme,
  buildWinUninstallBat,
  buildWinUninstallPs1,
} from '../../../scripts/release/templates.mjs';

describe('Windows release installer templates', () => {
  it('install.bat forwards CLI arguments and preserves exit code', () => {
    const bat = buildWinInstallBat();
    expect(bat).toContain('\r\n');
    expect(bat).toContain('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*');
    expect(bat).toContain('set "EXIT_CODE=%ERRORLEVEL%"');
    expect(bat).toContain('if "%~1"=="" pause');
    expect(bat).toContain('exit /b %EXIT_CODE%');
  });

  it('uninstall.bat forwards CLI arguments and preserves exit code', () => {
    const bat = buildWinUninstallBat();
    expect(bat).toContain('\r\n');
    expect(bat).toContain('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %*');
    expect(bat).toContain('set "EXIT_CODE=%ERRORLEVEL%"');
    expect(bat).toContain('if "%~1"=="" pause');
    expect(bat).toContain('exit /b %EXIT_CODE%');
  });

  it('install.ps1 supports --dir / -Dir / --dir= and guards against unsafe targets', () => {
    const ps1 = buildWinInstallPs1('0.2.0');

    // Uses $args parsing without top-level param(...) so PowerShell passes --dir verbatim
    expect(ps1.trimStart().startsWith('param(')).toBe(false);
    expect(ps1).toContain("$arg -eq '--dir' -or $arg -eq '-Dir' -or $arg -eq '-d'");
    expect(ps1).toContain("$arg -match '^(?:--dir|-dir|-d)=(.*)$'");
    expect(ps1).toContain("Join-Path $env:LOCALAPPDATA 'Programs\\DeepViewer'");

    // Properly preserves PowerShell ${env:ProgramFiles(x86)} syntax without JS interpolation glitches
    expect(ps1).toContain('${env:ProgramFiles(x86)}');
    expect(ps1).not.toContain('undefined');

    // Normalizes bare drive letters (including quoted "C:\" -> 'C:"' -> 'C:') to drive root before guard checks
    expect(ps1).toContain("if ($trimmed -match '^[A-Za-z]:$')");
    expect(ps1).toContain('$trimmed = "$trimmed\\"');

    // Guards against drive roots, protected dirs, installer overlap, and non-empty unrelated folders
    expect(ps1).toContain('Refusing to install directly into a drive root');
    expect(ps1).toContain('Refusing to install directly into protected directory');
    expect(ps1).toContain('cannot be or overlap with the extracted installer folder');
    expect(ps1).toContain('already exists and is not empty');

    // Updates registry InstallLocation and quoted UninstallString using $InstallDir
    expect(ps1).toContain("Set-ItemProperty -Path $UninstallKey -Name 'InstallLocation' -Value $InstallDir");
    expect(ps1).toContain(
      'Set-ItemProperty -Path $UninstallKey -Name \'UninstallString\' -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$InstallDir\\uninstall.ps1`""',
    );
    expect(ps1).toContain('DeepViewer v0.2.0 installed successfully to: $InstallDir');
  });

  it('uninstall.ps1 resolves registered InstallLocation before deleting registry key and supports --dir', () => {
    const ps1 = buildWinUninstallPs1();

    expect(ps1).toContain("$arg -eq '--dir' -or $arg -eq '-Dir' -or $arg -eq '-d'");
    expect(ps1).toContain("$arg -match '^(?:--dir|-dir|-d)=(.*)$'");

    const readRegIdx = ps1.indexOf("Get-ItemProperty -Path $UninstallKey -Name 'InstallLocation'");
    const deleteRegIdx = ps1.indexOf('Remove-Item -Path $UninstallKey -Recurse -Force');
    expect(readRegIdx).toBeGreaterThan(-1);
    expect(deleteRegIdx).toBeGreaterThan(readRegIdx);

    // Falls back to $ScriptDir if DeepViewer.exe is adjacent, avoids wiping non-DeepViewer dirs,
    // normalizes bare drive letters, releases Win32 process CWD handle, and verifies removal
    expect(ps1).toContain("if ($trimmed -match '^[A-Za-z]:$')");
    expect(ps1).toContain("Test-Path (Join-Path $ScriptDir 'DeepViewer.exe')");
    expect(ps1).toContain("Skipping directory removal: '$InstallDir' does not look like a DeepViewer installation");
    expect(ps1).toContain('Set-Location $env:TEMP');
    expect(ps1).toContain('[System.IO.Directory]::SetCurrentDirectory($env:TEMP)');
    expect(ps1).toContain("Could not fully remove install directory '$InstallDir'");
  });

  it('Windows README documents custom --dir installation and uninstall', () => {
    const readme = buildWinReadme('0.2.0');
    expect(readme).toContain('\r\n');
    expect(readme).toContain('install.bat --dir "D:\\Apps\\DeepViewer"');
    expect(readme).toContain('install.ps1 --dir "D:\\Apps\\DeepViewer"');
    expect(readme).toContain('uninstall.bat --dir "D:\\Apps\\DeepViewer"');
  });
});
