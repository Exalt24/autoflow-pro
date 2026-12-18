/** @type {Detox.DetoxConfig} */
module.exports = {
  testRunner: {
    args: { $0: 'jest', config: 'e2e/jest.config.js' },
    jest: { setupTimeout: 240000 },
  },
  apps: {
    'android.debug': {
      type: 'android.apk',
      binaryPath: 'android/app/build/outputs/apk/debug/app-debug.apk',
      testBinaryPath: 'android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk',
      build: 'cd android && gradlew.bat assembleDebug assembleAndroidTest -DtestBuildType=debug',
      reversePorts: [4000, 8081],
    },
  },
  devices: {
    emulator: { type: 'android.attached', device: { adbName: 'emulator-.*' } },
  },
  configurations: {
    'android.emu.debug': { device: 'emulator', app: 'android.debug' },
  },
};
