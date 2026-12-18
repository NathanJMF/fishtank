import path from 'node:path';
import { FuseV1Options, FuseVersion, flipFuses } from '@electron/fuses';

/**
 * electron-builder `afterPack` hook flipping Chromium/Electron security fuses
 * inside the packaged Fishtank Dashboard executable before creating installers/archives.
 */
export default async function afterPack(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  const productFilename = packager.appInfo.productFilename;
  const executableName = packager.executableName || productFilename;

  let binaryPath;
  if (electronPlatformName === 'darwin') {
    binaryPath = path.join(appOutDir, `${productFilename}.app`);
  } else if (electronPlatformName === 'win32') {
    binaryPath = path.join(appOutDir, `${productFilename}.exe`);
  } else {
    binaryPath = path.join(appOutDir, executableName);
  }

  await flipFuses(binaryPath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]:
      electronPlatformName === 'darwin' || electronPlatformName === 'win32',
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
}
