/**
 * electron-builder afterSign hook.
 *
 * Without an Apple Developer identity, electron-builder skips signing, which
 * leaves the bundle with a broken half-signature (linker-signed executable,
 * unsealed resources). macOS then reports quarantined downloads as
 * "damaged and can't be opened".
 *
 * This hook applies a complete ad-hoc signature so the bundle verifies.
 * (Ad-hoc != notarized: Gatekeeper still shows an "unverified developer"
 * prompt with an Open Anyway path — see README "Downloading on macOS".)
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

module.exports = async function adhocSign(context) {
  const outDir = context.appOutDir;
  const apps = fs.readdirSync(outDir).filter((f) => f.endsWith('.app'));
  if (apps.length === 0) {
    console.warn('afterSign: no .app found in', outDir);
    return;
  }
  for (const app of apps) {
    const appPath = path.join(outDir, app);
    // codesign refuses to sign bundles carrying Finder-info / File Provider
    // xattrs (common when the project lives in an iCloud-synced folder).
    execFileSync('xattr', ['-cr', appPath]);
    console.log('afterSign: ad-hoc signing', appPath);
    execFileSync('codesign', [
      '--force', '--deep', '--sign', '-', '--timestamp=none',
      appPath,
    ], { stdio: 'inherit' });
    // verify the result; fail the build loudly if it didn't take
    execFileSync('codesign', ['--verify', '--deep', appPath], { stdio: 'inherit' });
  }
};