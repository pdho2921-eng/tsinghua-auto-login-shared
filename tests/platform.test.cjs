const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
function context(platform) {
  const ctx = vm.createContext({navigator: {platform}, setTimeout, clearTimeout});
  for (const file of ['platform.js', 'policy.js', 'native.js'])
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension', file), 'utf8'), ctx);
  return ctx;
}
test('academic SSO is a Mac-only addition without changing Windows portal or WEBVPN handling', () => {
  const win = context('Win32').THU, mac = context('MacIntel').THU;
  assert.equal(mac.authSite('您即将登录 综合教务系统'), 'info');
  assert.equal(win.authSite('您即将登录 综合教务系统'), null);
  assert.equal(win.actionAllowed('form', 'submit-academic'), false);
  for (const label of ['清华大学信息门户', 'WEBVPN']) assert.equal(win.authSite('您即将登录 ' + label), 'info');
});
test('Windows platform copy and native failures have no Mac keychain instructions', () => {
  const ctx = context('Win32');
  assert.equal(ctx.THUPlatform.isWindows, true);
  assert.doesNotMatch(Object.values(ctx.THUNative.errors).join('\n'), /钥匙串|Mac/);
  const node = {dataset: {platform: 'storage-description'}, textContent: 'original'};
  ctx.THUPlatform.apply({querySelectorAll: () => [node]});
  assert.match(node.textContent, /Windows/);
  assert.match(ctx.THUPlatform.saving, /Windows/);
});
test('Mac platform retains existing user-facing copy', () => {
  const ctx = context('MacIntel');
  assert.equal(ctx.THUPlatform.isWindows, false);
  assert.match(ctx.THUNative.errors['keychain-locked'], /钥匙串/);
  const node = {dataset: {platform: 'storage-description'}, textContent: 'user-written Mac copy'};
  ctx.THUPlatform.apply({querySelectorAll: () => [node]});
  assert.equal(node.textContent, 'user-written Mac copy');
});
