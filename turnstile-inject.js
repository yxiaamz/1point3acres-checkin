// 在页面主世界执行的注入脚本（经 web_accessible_resources 由 content script 插入）。
// MV3 下 content script 直接插入的远程/内联 script 会被拦截（mock 实测
// api-load-error 且请求根本没发出），故用本地文件进主世界，再由它加载
// Turnstile api.js 并显式 render；token 经 DOM CustomEvent（detail 为
// JSON 字符串）传回隔离世界的 content script。
(function () {
  var me = document.currentScript;
  var containerId = me.getAttribute('data-container-id');
  var eventName = me.getAttribute('data-event-name');
  var sitekey = me.getAttribute('data-sitekey');
  var apiJs = me.getAttribute('data-api-js');
  function done(token, error) {
    document.dispatchEvent(new CustomEvent(eventName, {
      detail: JSON.stringify({ token: token || null, error: error || null }),
    }));
  }
  function render() {
    try {
      window.turnstile.render(document.getElementById(containerId), {
        sitekey: sitekey,
        callback: function (t) { done(t); },
        'error-callback': function (e) { done(null, 'render-error:' + e); },
        'expired-callback': function () { done(null, 'token-expired'); },
        'timeout-callback': function () { done(null, 'render-timeout'); },
      });
    } catch (e) {
      done(null, 'render-exception:' + ((e && e.message) || e));
    }
  }
  if (window.turnstile && window.turnstile.render) {
    render();
  } else {
    var s = document.createElement('script');
    s.src = apiJs + '?render=explicit';
    s.async = true;
    s.defer = true;
    s.onload = render;
    s.onerror = function () { done(null, 'api-load-error'); };
    (document.head || document.documentElement).appendChild(s);
  }
})();
