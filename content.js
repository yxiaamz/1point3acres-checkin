// 内容脚本：只在签到页 / 答题页注入，且只在后台发来指令时才动作。
// 平时用户自己打开这两个页面，脚本什么都不做。
//
// v0.1.3 路线 A：不再点提交按钮。toolkit 源码注释证实站点提交 handler 拒绝
// 合成 HTMLElement.click()（v0.1.1/v0.1.2 真实测试 clicked 但服务器状态不变，
// 与此一致）；五家开源 bot 无一用合成 click 提交。改为：后台标签页打开页面，
// 拿到 Turnstile token 回传 background 带 cookie 直调 api.1point3acres.com
// 接口提交（参数见 lib/site.js）。
//
// v0.1.4：v0.1.3 真实测试（2026-12-26 14:06）签到/答题均失败，detail
// 「challenge，页签=后台 验证=无组件」——后台页里页面自带组件根本不渲染。
// 故取 token 按顺序三步，detail 记录走到哪步：
//   1. 合成点击心情「没心情」/答题选项（toolkit 证实心情/选项可 JS click，
//      只有提交按钮拒合成点击），组件可能选中后才渲染，等组件+token 15 秒；
//   2. 仍无 token：在页面内注入自己的 Turnstile 组件——插入
//      web_accessible_resources 的本地脚本进页面主世界（MV3 下 content
//      script 直接插远程/内联 script 会被拦截），由它加载
//      challenges.cloudflare.com/turnstile/v0/api.js、用已知 sitekey 显式
//      render，callback 经 DOM CustomEvent 把 token 传回 content script；
//   3. 仍拿不到如实报 challenge + 步骤，不弹前台（用户明确要求）、不连点。
//
// v0.1.5：用户不想看到新标签页弹出。content script 匹配范围扩到站点全站
// （不新增权限，host 权限本来就有；脚本平时什么都不做，只响应后台指令），
// 后台优先复用用户已打开的站点标签页取 token：复用页若正是签到/答题页走
// 上面完整流程，若是其他站点页面则跳过点击、直接注入组件（mode=inject-only）。
// 复用页绝不关闭/导航/抢焦点，注入容器与脚本用完清理 DOM。

(function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // harryhare / CloudCheckin 硬编码的站点 Turnstile sitekey（两家一致）
  const SITEKEY = '0x4AAAAAAAA6iSaNNPWafmlz';
  const API_JS = 'https://challenges.cloudflare.com/turnstile/v0/api.js';

  function visibleButtons() {
    return [...document.querySelectorAll('button')].filter((b) => {
      const r = b.getBoundingClientRect();
      const s = getComputedStyle(b);
      return r.width > 0 && r.height > 0 && s.visibility === 'visible' && s.display !== 'none';
    });
  }

  async function waitFor(fn, timeoutMs = 20000, stepMs = 400) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = fn();
      if (value) return value;
      if (Date.now() > deadline) return null;
      await sleep(stepMs);
    }
  }

  // 未绑微信的账号签到/答题页只显示绑定提示、根本不给按钮（2026-12-26 真实测试）。
  // 这是确定性拦截，必须优先于 Turnstile 判定，否则会误报成人机验证。
  function wechatBindRequired() {
    const text = document.body ? document.body.innerText : '';
    return /请先绑定微信|需要绑定微信|绑定微信账号后|先绑定微信/.test(text);
  }

  // ---- 诊断信息（回报给后台进 popup，截图即可定位；只报 token 有无，不回传值进 detail）----
  // 排除我们自己注入的容器，避免把注入组件误报成页面自带组件。
  function pageWidget() {
    return [...document.querySelectorAll('.cf-turnstile, iframe[src*="challenges.cloudflare.com"]')]
      .find((el) => !el.closest('[data-ext-turnstile]')) || null;
  }

  function turnstileState() {
    if (!pageWidget()) return '无组件';
    const token = document.querySelector('input[name="cf-turnstile-response"]');
    return token && token.value ? '有token' : '组件无token';
  }

  function diag(steps) {
    return (
      '页签=' + (document.visibilityState === 'visible' ? '前台' : '后台') +
      ' 验证=' + turnstileState() +
      (steps && steps.length ? ' 步骤=' + steps.join('>') : '')
    );
  }

  function pageProblem() {
    const text = document.body ? document.body.innerText : '';
    if (wechatBindRequired()) return 'wechat_bind_required';
    if (/请先登录|登录后|Sign in/i.test(text) && !/提交签到|提交答案/.test(text)) return 'login_required';
    return null;
  }

  function pageToken() {
    const input = document.querySelector('input[name="cf-turnstile-response"]');
    return input && input.value ? input.value : null;
  }

  // 步骤1：点击心情/选项后等页面自带组件渲染并产出 token，给足 15 秒。
  // 组件出现但 token 迟迟不来也只等到 15 秒截止，随后走注入兜底，不无限等。
  async function waitPageToken(steps) {
    const token = await waitFor(pageToken, 15000);
    if (token) {
      steps.push('页面组件有token');
      return token;
    }
    steps.push(pageWidget() ? '页面组件无token' : '页面无组件');
    return null;
  }

  // 步骤2：注入自己的 Turnstile 组件。MV3 下 content script 直接插入的
  // 远程/内联 script 会被拦截（mock 实测 api-load-error、请求未发出），
  // 故插入 web_accessible_resources 里的本地 turnstile-inject.js 进页面
  // 主世界，由它加载 api.js 显式 render；token 经 CustomEvent（detail 为
  // JSON 字符串，主世界对象在隔离世界读不到）传回。容器 hidden input 轮询兜底。
  function injectOwnWidget(steps) {
    return new Promise((resolve) => {
      const id = 'ext-turnstile-' + Math.random().toString(36).slice(2, 10);
      const eventName = id + '-done';
      const container = document.createElement('div');
      container.id = id;
      container.setAttribute('data-ext-turnstile', '1');
      // 不能 display:none（Turnstile 可能拒绝渲染）；后台页本来不可见，
      // 前台误开时也只是右下角近乎透明的小块，pointer-events 关掉不挡操作。
      container.style.cssText =
        'position:fixed;right:0;bottom:0;width:300px;height:65px;' +
        'opacity:0.01;pointer-events:none;z-index:-1;overflow:hidden';
      document.body.appendChild(container);
      steps.push('注入组件');

      let settled = false;
      let scriptEl = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        document.removeEventListener(eventName, onDone);
        document.removeEventListener('securitypolicyviolation', onCsp);
        clearInterval(poll);
        // 复用用户标签页时不能留痕迹：容器（含验证 iframe）与注入脚本一律移除。
        // api.js 脚本标签留在页面里无害（站点自己也可能加载），且复用时可加速。
        container.remove();
        if (scriptEl) scriptEl.remove();
        if (result.token) steps.push('注入callback有token');
        else steps.push('注入失败:' + result.error);
        resolve(result.token || null);
      };
      const onDone = (e) => {
        let d = {};
        try { d = JSON.parse((e && e.detail) || '{}'); } catch { d = {}; }
        finish(d.token ? { token: d.token } : { error: d.error || 'render-error' });
      };
      const onCsp = (e) => {
        const blocked = ((e && e.blockedURI) || '') + '';
        if (blocked.includes('challenges.cloudflare.com')) finish({ error: 'csp-blocked-api' });
        else if (blocked.startsWith('chrome-extension://')) finish({ error: 'csp-blocked-inject' });
      };
      document.addEventListener(eventName, onDone);
      document.addEventListener('securitypolicyviolation', onCsp);
      const poll = setInterval(() => {
        const input = container.querySelector('input[name="cf-turnstile-response"]');
        if (input && input.value) finish({ token: input.value });
      }, 500);
      setTimeout(() => finish({ error: 'inject-timeout' }), 25000);

      scriptEl = document.createElement('script');
      scriptEl.src = chrome.runtime.getURL('turnstile-inject.js');
      scriptEl.setAttribute('data-container-id', id);
      scriptEl.setAttribute('data-event-name', eventName);
      scriptEl.setAttribute('data-sitekey', SITEKEY);
      scriptEl.setAttribute('data-api-js', API_JS);
      scriptEl.onerror = () => finish({ error: 'inject-load-error' });
      (document.head || document.documentElement).appendChild(scriptEl);
    });
  }

  async function getToken(kind, selectText, mode) {
    const steps = [];
    // 未绑微信判定只在签到/答题页做；复用的任意站点页面正文可能恰好
    // 含有「绑定微信」字样（如帖子内容），不能据此误判。
    if (mode !== 'inject-only' && wechatBindRequired()) {
      return { ok: false, code: 'wechat_bind_required', detail: diag(steps) };
    }
    if (mode === 'inject-only') {
      // 复用的是非签到/答题的站点页面：没有心情/选项可点，直接注入组件。
      steps.push('复用页直接注入');
      const token = await injectOwnWidget(steps);
      if (!token) return { ok: false, code: 'challenge', detail: diag(steps) };
      return { ok: true, code: 'token', token, detail: diag(steps) };
    }
    const btn = await waitFor(() => {
      if (wechatBindRequired()) return 'wechat_bind_required';
      const buttons = visibleButtons();
      return (
        buttons.find((b) => b.textContent.trim() === selectText) ||
        buttons.find((b) => b.textContent.includes(selectText))
      );
    }, 15000);
    if (btn === 'wechat_bind_required') {
      return { ok: false, code: 'wechat_bind_required', detail: diag(steps) };
    }
    if (!btn) {
      return {
        ok: false,
        code: pageProblem() || (kind === 'checkin' ? 'mood_not_found' : 'option_not_found'),
        detail: diag(steps),
      };
    }
    // 步骤1：点心情/选项触发页面组件（只触发渲染，不承担提交）
    btn.click();
    steps.push(kind === 'checkin' ? '点击心情' : '点击选项');
    await sleep(600);
    let token = await waitPageToken(steps);
    // 步骤2：页面组件不渲染/不产 token，注入自己的组件
    if (!token) token = await injectOwnWidget(steps);
    if (!token) return { ok: false, code: 'challenge', detail: diag(steps) };
    return { ok: true, code: 'token', token, detail: diag(steps) };
  }

  // 同一标签页同种动作同时只跑一个（防重复消息并发注入两个组件）；
  // 跑完即释放——复用的用户标签页明天还要再用，不能永久标记已执行。
  const inProgress = new Set();
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'get-token') return false;
    if (inProgress.has(msg.kind)) {
      sendResponse({ ok: false, code: 'already_executed' });
      return false;
    }
    inProgress.add(msg.kind);
    (async () => {
      try {
        sendResponse(await getToken(msg.kind, msg.selectText || '没心情', msg.mode));
      } catch (e) {
        sendResponse({
          ok: false,
          code: 'content_error',
          message: String((e && e.message) || e),
          detail: diag([]),
        });
      } finally {
        inProgress.delete(msg.kind);
      }
    })();
    return true; // 异步回复
  });
})();
