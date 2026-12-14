// Real extension in an isolated profile. Every site response and account is synthetic.
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const extension = process.env.THU_TEST_EXTENSION || path.resolve(__dirname, '../extension');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'thu-academic-'));
const auth = 'https://id.tsinghua.edu.cn/do/off/ui/auth/login/';
const course = auth + 'form/fixture-academic/1?return=original';
const destination = 'https://zhjwxk.cic.tsinghua.edu.cn/xklogin.do';
let challenge = false, submitted = [];
(async () => {
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {channel:'chromium', headless:true,
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension]});
    await context.route('**/*', async route => {
      const request = route.request(), url = request.url();
      const html = body => route.fulfill({contentType:'text/html', body:'<!doctype html><meta charset="utf-8">' + body});
      if (url === destination) return html('<h1>本科生选课</h1>');
      if (url === auth + 'check') {
        const data = new URLSearchParams(request.postData());
        assert.equal(data.get('username'), 'fixture-user');
        assert.equal(data.get('password'), 'synthetic-secret');
        submitted.push(data.get('app'));
        return html('<script>location.replace("' + destination + '")</script>');
      }
      if (url !== course && url !== auth + 'form/learn/0') return route.abort();
      const app = url === course ? '综合教务系统' : '网络学堂2018';
      return html('<h3>您即将登录&nbsp; &#xe161; &nbsp;' + app + '</h3><h3>用户密码登录</h3>' +
        (challenge ? '<p>请完成二次验证</p>' : '') +
        '<form method="post" action="' + auth + 'check"><input type="hidden" name="app" value="' + app + '">' +
        '<input name="username" value="2099000001"><input type="password" name="password">' +
        '<a type="button" onclick="document.querySelector(\'form\').requestSubmit()">登录</a></form>');
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(async () => {
      globalThis.reads = [];
      chrome.runtime.connectNative = () => {
        let reply;
        return {onMessage:{addListener(fn){reply=fn;}}, onDisconnect:{addListener(){}}, disconnect(){},
          postMessage(request) {
            if (request.op === 'get') reads.push(request.role);
            queueMicrotask(() => reply(request.op === 'get'
              ? {protocol:1, ok:true, username:'fixture-user', password:'synthetic-secret'}
              : {protocol:1, ok:true, version:'fixture', accounts:{identity:{configured:true,username:'fixture-user'}}}));
          }};
      };
      await chrome.storage.local.set({username:'fixture-user', automatic:true, siteAutomatic:{info:false}});
    });
    const page = await context.newPage();
    await page.goto(course);
    await page.waitForTimeout(1000);
    assert.equal(await page.locator('input[type=password]').inputValue(), '');
    assert.deepEqual(await worker.evaluate(() => reads), []);
    console.log('PASS portal switch off: no automatic credential request');
    // Invoke the registered toolbar handler, keeping real tab and content-script messaging.
    await worker.evaluate(async url => {
      const [tab] = await chrome.tabs.query({url: url.split('?')[0] + '*'});
      await handleToolbarClick(tab);
    }, course);
    await page.waitForURL(destination,{timeout:6000});
    assert.deepEqual(submitted, ['综合教务系统']);
    assert.deepEqual(await worker.evaluate(() => reads), ['identity']);
    assert.equal(await worker.evaluate(async () => (await chrome.storage.local.get('siteAutomatic')).siteAutomatic.info), false);
    console.log('PASS manual action returns to the original course without changing the portal switch');
    submitted = [];
    await worker.evaluate(async () => {
      reads.length = 0;
      await chrome.storage.session.clear();
      await chrome.storage.local.set({siteAutomatic:{info:true}, retryAfter:0});
    });
    challenge = true;
    await page.goto(course);
    await page.locator('#thu-login-helper-message').waitFor({timeout:4000});
    assert.deepEqual(await worker.evaluate(() => reads), []);
    assert.deepEqual(submitted, []);
    console.log('PASS extra verification stops before filling');
    challenge = false;
    await worker.evaluate(async () => {
      await chrome.storage.session.clear();
      await chrome.storage.local.set({retryAfter:0});
    });
    await page.reload();
    await page.waitForURL(destination,{timeout:6000});
    assert.deepEqual(submitted, ['综合教务系统']);
    assert.deepEqual(await worker.evaluate(() => reads), ['identity']);
    console.log('PASS original course destination, one submission with identity account');
    const next = await context.newPage();
    await next.goto(auth + 'form/learn/0');
    await next.waitForURL(destination,{timeout:6000});
    assert.deepEqual(submitted, ['综合教务系统','网络学堂2018']);
    console.log('PASS leaving academic SSO allows the next school tab to log in');
  } finally { await context?.close(); fs.rmSync(profile,{recursive:true,force:true}); }
})().catch(error => {console.error(error); process.exitCode=1;});
