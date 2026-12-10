// macOS refuses to open an unsigned app on Apple-chip Macs ("Shaghaal is damaged and can't be opened").
// Without a paid Apple Developer certificate we sign it "ad-hoc" (codesign -s -): the Mac then treats it as an app from
// an unidentified developer — opened once with right-click ▸ Open (or System Settings ▸ Privacy & Security ▸ Open Anyway).
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  console.log(`  • ad-hoc signing ${app}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
};
