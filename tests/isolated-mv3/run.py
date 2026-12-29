from pathlib import Path
from tempfile import TemporaryDirectory
import re
import sys
import os
from playwright.sync_api import sync_playwright

manifest = '''{
  "manifest_version": 3,
  "name": "每日助手 · 本地实验",
  "version": "0.0.1",
  "content_scripts": [{
    "matches": ["http://127.0.0.1/checkin-lab/*"],
    "js": ["daily.js"]
  }]
}
'''
content_script = """(() => {
  if (location.hostname !== '127.0.0.1' || !location.pathname.startsWith('/checkin-lab/')) return;
  const form = document.querySelector('#daily');
  if (!form) return;
  const attempts = new Set();
  function advance() {
    const state = form.dataset.state;
    if (document.hidden || attempts.has(state)) return;
    let button;
    if (state === 'ready') {
      button = form.querySelector('#check');
    } else if (state === 'quiz' && form.querySelector('h2')?.textContent === '2 + 2 = ?') {
      const matches = [...form.querySelectorAll('.answer')].filter(el => el.textContent === '4');
      if (matches.length === 1) button = matches[0];
    }
    if (!button || button.matches(':disabled') || !button.getClientRects().length) return;
    attempts.add(state);
    // The local fixture supplies an opaque daily task identifier shared by tabs.
    const task = form.dataset.task;
    if (!task || !navigator.locks) return;
    const key = 'daily-lab:' + task + ':' + state;
    navigator.locks.request(key, () => {
      if (localStorage.getItem(key) || form.dataset.state !== state) return;
      if (document.hidden || !button.isConnected || button.matches(':disabled')) {
        attempts.delete(state);
        return;
      }
      localStorage.setItem(key, 'attempted');
      button.click();
    });
  }
  new MutationObserver(advance).observe(form, {attributes:true, childList:true, subtree:true});
  document.addEventListener('visibilitychange', advance);
  advance();
  document.documentElement.dataset.runner = globalThis.chrome?.runtime?.id || 'dom';
})();
"""
dom = '--dom' in sys.argv
html = """<section id="daily" data-task="TASK" data-state="STATE">
<h2>QUESTION</h2><button id="check">签到</button>
<button class="answer">OTHER</button><button class="answer">4</button></section>
<script>
const form = document.querySelector('#daily');
form.onclick = async event => {
  const action = event.target.id || event.target.textContent;
  form.dataset.busy = 'yes';
  const response = await fetch('/submit/' + action, {method:'POST'});
  form.dataset.state = await response.text();
  form.dataset.busy = 'no';
};
</script>"""
cases = [
    ('login', 'login', []), ('challenge', 'challenge', []),
    ('done', 'done', []), ('normal', 'ready', ['check','4']),
    ('unknown', 'ready', ['check']), ('ambiguous', 'quiz', []),
    ('quiz-only', 'quiz', ['4']), ('rejected', 'ready', ['check']),
    ('verify-after-check', 'ready', ['check']), ('late', 'loading', ['check','4'])
]
with TemporaryDirectory() as profile, sync_playwright() as pw:
    ext = Path(profile) / 'extension'
    ext.mkdir()
    (ext / 'manifest.json').write_text(manifest)
    (ext / 'daily.js').write_text(content_script)
    browser = pw.chromium.launch_persistent_context(
        str(Path(profile) / 'browser'), executable_path=os.getenv("LAB_BROWSER") if dom else os.getenv("LAB_FULL_BROWSER", pw.chromium.executable_path),
        ignore_default_args=['--disable-extensions'],
        timeout=180000,args=[] if dom else [f'--load-extension={ext}', f'--disable-extensions-except={ext}'])
    page = browser.new_page()
    page.set_default_timeout(90000)
    if dom:
        browser.add_init_script("document.addEventListener('DOMContentLoaded', () => {" +
                             (ext/'daily.js').read_text() + "});")
    def handle(route):
        global state
        if route.request.method == 'POST':
            action = route.request.url.split('/')[-1]
            events.append(action)
            state = {'rejected':'ready','verify-after-check':'challenge'}.get(
                name, 'quiz' if action == 'check' else 'done')
            route.fulfill(body=state)
        else:
            body = html.replace('TASK', name).replace('STATE', state).replace('QUESTION', '?' if name=='unknown' else '2 + 2 = ?')
            route.fulfill(content_type='text/html; charset=utf-8',
                          body=body.replace('OTHER', '4' if name=='ambiguous' else '3'))
    browser.route('http://127.0.0.1/**', handle)
    for name, state, expected in cases:
        events = []
        page.goto('http://127.0.0.1/checkin-lab/'+name)
        runner = page.locator('html[data-runner]').get_attribute('data-runner')
        assert runner == 'dom' if dom else re.fullmatch('[a-p]{32}', runner)
        if name == 'late':
            page.locator('#daily').evaluate("el => el.dataset.state='ready'")
        if expected:
            page.wait_for_function("document.querySelector('#daily').dataset.busy === 'no'")
        if '4' in expected:
            page.wait_for_selector('#daily[data-state=done]')
            page.reload()
            page.wait_for_selector('html[data-runner]')
        page.wait_for_timeout(150)
        assert events == expected, (name, events)
        print(runner, name, events)
    name = 'two-tabs'
    events = []
    second = browser.new_page()
    for tab in [page, second]:
        state = 'loading'
        tab.goto('http://127.0.0.1/checkin-lab/two-tabs')
        tab.wait_for_selector('html[data-runner]')
    for tab in [page, second]:
        tab.bring_to_front()
        tab.locator('#daily').evaluate("el => el.dataset.state='ready'")
    page.wait_for_timeout(500)
    assert events == ['check', '4'], events
    print(runner, name, events)
    browser.close()

