// Detox drives the real app on the emulator against the guarded demo server
// (DEMO_ACCESS_TOKEN=demo-token-7431, `adb reverse tcp:4000 tcp:4000`).
const TOKEN = 'demo-token-7431';

describe('sign in', () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true, delete: true });
  });

  it('refuses a wrong token and keeps the list closed', async () => {
    await waitFor(element(by.id('token-input'))).toBeVisible().withTimeout(120000);
    await element(by.id('token-input')).typeText('not-the-token');
    // the keyboard covers the button, so the return key submits (onSubmitEditing)
    await element(by.id('token-input')).tapReturnKey();
    await waitFor(element(by.text('That token was not accepted.'))).toBeVisible().withTimeout(20000);
    await expect(element(by.text('Workflows'))).not.toBeVisible();
  });

  it('opens the list with the right token and returns to sign in after sign out', async () => {
    await element(by.id('token-input')).clearText();
    await element(by.id('token-input')).typeText(TOKEN);
    await element(by.id('token-input')).tapReturnKey();
    await waitFor(element(by.text('Workflows'))).toBeVisible().withTimeout(30000);
    // the label matches the button and its text, so take the button (first match)
    await element(by.label('Sign out')).atIndex(0).tap();
    await waitFor(element(by.id('token-input'))).toBeVisible().withTimeout(20000);
  });
});
