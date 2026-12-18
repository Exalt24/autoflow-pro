// Wires Detox into the Android project that `expo prebuild` generates (android/ is not committed).
const fs = require('fs');
const path = require('path');
const { withProjectBuildGradle, withAppBuildGradle, withDangerousMod } = require('expo/config-plugins');

const PACKAGE = 'dev.exalt24.autoflowruns';

// COPY-OK: Java source of the Detox test entry point, not screen text
const DETOX_TEST = [
  `package ${PACKAGE};`,
  '',
  'import com.wix.detox.Detox;',
  'import com.wix.detox.config.DetoxConfig;',
  'import org.junit.Rule;',
  'import org.junit.Test;',
  'import org.junit.runner.RunWith;',
  'import androidx.test.ext.junit.runners.AndroidJUnit4;',
  'import androidx.test.filters.LargeTest;',
  'import androidx.test.rule.ActivityTestRule;',
  '',
  '@RunWith(AndroidJUnit4.class)',
  '@LargeTest',
  'public class DetoxTest {',
  '    @Rule',
  '    public ActivityTestRule<MainActivity> mActivityRule = new ActivityTestRule<>(MainActivity.class, false, false);',
  '',
  '    @Test',
  '    public void runDetoxTests() {',
  '        DetoxConfig detoxConfig = new DetoxConfig();',
  '        detoxConfig.idlePolicyConfig.masterTimeoutSec = 90;',
  '        detoxConfig.idlePolicyConfig.idleResourceTimeoutSec = 60;',
  '        detoxConfig.rnContextLoadTimeoutSec = 180;',
  '        Detox.runTests(mActivityRule, detoxConfig);',
  '    }',
  '}',
  '',
].join('\n');

module.exports = function withDetox(config) {
  config = withProjectBuildGradle(config, (c) => {
    if (!c.modResults.contents.includes('Detox-android')) {
      c.modResults.contents = c.modResults.contents.replace(
        "maven { url 'https://www.jitpack.io' }",
        "maven { url 'https://www.jitpack.io' }\n    maven { url(\"$rootDir/../node_modules/detox/Detox-android\") }"
      );
    }
    return c;
  });
  config = withAppBuildGradle(config, (c) => {
    let src = c.modResults.contents;
    if (!src.includes('com.wix:detox')) {
      src = src.replace(
        /(defaultConfig \{)/,
        "$1\n        testBuildType System.getProperty('testBuildType', 'debug')\n        testInstrumentationRunner 'androidx.test.runner.AndroidJUnitRunner'"
      );
      src = src.replace(
        /dependencies \{/,
        "dependencies {\n    androidTestImplementation('com.wix:detox:+')\n    implementation 'androidx.appcompat:appcompat:1.6.1'"
      );
    }
    c.modResults.contents = src;
    return c;
  });
  config = withDangerousMod(config, [
    'android',
    (c) => {
      const dir = path.join(c.modRequest.platformProjectRoot, 'app/src/androidTest/java', ...PACKAGE.split('.'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'DetoxTest.java'), DETOX_TEST);
      return c;
    },
  ]);
  return config;
};
