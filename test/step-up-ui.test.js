import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createStepUp } from '../public/step-up.js';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const dom = new JSDOM(html, { url: 'https://gate.example.test', pretendToBeVisual: true });
  const document = dom.window.document;
  const field = id => document.getElementById(id);
  const dialog = field('stepUpDialog');
  const queuedCloseEvents = [], promptCalls = [];
  dom.window.prompt = (...args) => { promptCalls.push(args); throw new Error('Unexpected browser prompt'); };
  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => {
    if (!dialog.open) return;
    dialog.removeAttribute('open');
    // Native dialogs queue close events rather than firing them inside close().
    queuedCloseEvents.push(new dom.window.Event('close'));
  };
  const flushCloseEvents = () => {
    while (queuedCloseEvents.length) dialog.dispatchEvent(queuedCloseEvents.shift());
  };
  const trigger = document.createElement('button');
  trigger.textContent = 'Operação sintética'; document.body.append(trigger); trigger.focus();
  const ui = createStepUp({ document });
  const submit = () => {
    const event = new dom.window.Event('submit', { bubbles: true, cancelable: true });
    field('stepUpForm').dispatchEvent(event);
    return event;
  };
  const key = (target, value, options = {}) => {
    const event = new dom.window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options });
    target.dispatchEvent(event);
    return event;
  };
  const type = value => {
    field('stepUpPassword').value = value;
    field('stepUpPassword').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    field('stepUpPassword').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  return { dom, document, dialog, trigger, ui, field, submit, key, type, flushCloseEvents, promptCalls,
    close() { ui.destroy(); queuedCloseEvents.length = 0; dom.window.close(); } };
}

function observe(promise) {
  const result = { status: 'pending' };
  result.done = promise.then(
    value => { result.status = 'fulfilled'; result.value = value; },
    reason => { result.status = 'rejected'; result.reason = reason; }
  );
  return result;
}

function assertCleared(f) {
  assert.equal(f.field('stepUpPassword').value, '');
  assert.equal(f.field('stepUpError').textContent, '');
  assert.equal(f.dialog.open, false);
  assert.equal(f.document.activeElement, f.trigger);
}

test('the accessible step-up form releases a password only after submit and clears it before the caller receives it', async () => {
  const f = fixture();
  try {
    f.field('stepUpPassword').value = 'SYNTHETIC_STALE_PASSWORD';
    f.field('stepUpError').textContent = 'Synthetic previous error';
    const received = [];
    const pending = observe(f.ui.requestPassword().then(password => {
      assertCleared(f);
      received.push(password);
      return password;
    }));
    assert.equal(f.dialog.open, true);
    assert.equal(f.dialog.getAttribute('role'), 'dialog');
    assert.equal(f.dialog.getAttribute('aria-modal'), 'true');
    assert.ok(f.field(f.dialog.getAttribute('aria-labelledby')).textContent.trim());
    assert.ok(f.field(f.dialog.getAttribute('aria-describedby')).textContent.trim());
    assert.ok(f.field('stepUpPassword').labels.length);
    assert.equal(f.field('stepUpPassword').type, 'password');
    assert.equal(f.field('stepUpPassword').autocomplete, 'current-password');
    assert.equal(f.field('stepUpPassword').required, true);
    assert.equal(f.document.activeElement, f.field('stepUpPassword'));
    assert.equal(f.field('stepUpPassword').value, '');
    assert.equal(f.field('stepUpError').textContent, '');
    f.type('  SYNTHETIC_CONFIRMED_PASSWORD  ');
    await settle();
    assert.equal(pending.status, 'pending');
    assert.deepEqual(received, []);
    assert.equal(f.dialog.open, true);
    assert.equal(f.submit().defaultPrevented, true);
    assertCleared(f);
    await pending.done;
    assert.equal(pending.status, 'fulfilled');
    assert.deepEqual(received, ['  SYNTHETIC_CONFIRMED_PASSWORD  ']);
    f.flushCloseEvents();
    assertCleared(f);
    assert.deepEqual(f.promptCalls, []);
  } finally { f.close(); }
});

test('an empty submission keeps the request pending and focuses the password without releasing a value', async () => {
  const f = fixture();
  try {
    const pending = observe(f.ui.requestPassword());
    f.dialog.querySelector('[type="submit"]').focus();
    assert.equal(f.submit().defaultPrevented, true);
    await settle();
    assert.equal(pending.status, 'pending');
    assert.equal(f.dialog.open, true);
    assert.ok(f.field('stepUpError').textContent.trim());
    assert.equal(f.field('stepUpError').getAttribute('role'), 'alert');
    assert.equal(f.document.activeElement, f.field('stepUpPassword'));
    f.type('SYNTHETIC_RETRY_PASSWORD'); f.submit();
    await pending.done;
    assert.equal(pending.status, 'fulfilled');
    assert.equal(pending.value, 'SYNTHETIC_RETRY_PASSWORD');
    assertCleared(f);
  } finally { f.close(); }
});

const cancellationActions = [
  ['the Cancel button', f => f.dialog.querySelector('.dialog-actions [data-step-up-cancel]').click()],
  ['the header close button', f => f.dialog.querySelector('.dialog-head [data-step-up-cancel]').click()],
  ['Escape', f => assert.equal(f.key(f.field('stepUpPassword'), 'Escape').defaultPrevented, true)],
  ['native dialog cancellation', f => {
    const event = new f.dom.window.Event('cancel', { cancelable: true });
    f.dialog.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  }],
  ['external dialog closure', f => f.dialog.close()],
  ['session/logout cancellation', f => f.ui.cancel()]
];

for (const [name, action] of cancellationActions) {
  test(name + ' rejects the pending request, erases the password and restores focus', async () => {
    const f = fixture();
    try {
      const pending = observe(f.ui.requestPassword());
      f.type('SYNTHETIC_CANCELLED_PASSWORD');
      f.field('stepUpError').textContent = 'Synthetic previous error';
      action(f); f.flushCloseEvents();
      await pending.done;
      assert.equal(pending.status, 'rejected');
      assert.equal(pending.reason.code, 'STEP_UP_CANCELLED');
      assertCleared(f);
      assert.deepEqual(f.promptCalls, []);
    } finally { f.close(); }
  });
}

test('concurrent requests cannot receive or replace another request\'s password, and a later request starts empty', async () => {
  const f = fixture();
  try {
    const first = observe(f.ui.requestPassword());
    f.type('SYNTHETIC_FIRST_PASSWORD');
    const second = observe(f.ui.requestPassword());
    await second.done;
    assert.equal(second.status, 'rejected');
    assert.equal(second.reason.code, 'STEP_UP_BUSY');
    assert.equal(second.value, undefined);
    assert.equal(first.status, 'pending');
    assert.equal(f.field('stepUpPassword').value, 'SYNTHETIC_FIRST_PASSWORD');
    assert.equal(f.document.activeElement, f.field('stepUpPassword'));
    f.submit(); await first.done;
    assert.equal(first.status, 'fulfilled');
    assert.equal(first.value, 'SYNTHETIC_FIRST_PASSWORD');
    f.flushCloseEvents();
    const third = observe(f.ui.requestPassword());
    assert.equal(f.field('stepUpPassword').value, '');
    f.type('SYNTHETIC_THIRD_PASSWORD'); f.submit(); await third.done;
    assert.equal(third.status, 'fulfilled');
    assert.equal(third.value, 'SYNTHETIC_THIRD_PASSWORD');
    assert.equal(second.status, 'rejected');
    assertCleared(f);
  } finally { f.close(); }
});

for (const previousOutcome of ['confirmation', 'cancellation']) {
  test('a queued close event from a previous ' + previousOutcome + ' cannot cancel a new request', async () => {
    const f = fixture();
    try {
      const previous = observe(f.ui.requestPassword());
      f.type('SYNTHETIC_PREVIOUS_PASSWORD');
      if (previousOutcome === 'confirmation') f.submit();
      else f.ui.cancel();
      await previous.done;
      assert.equal(previous.status, previousOutcome === 'confirmation' ? 'fulfilled' : 'rejected');
      const next = observe(f.ui.requestPassword());
      f.type('SYNTHETIC_NEXT_PASSWORD');
      f.flushCloseEvents(); await settle();
      assert.equal(next.status, 'pending');
      assert.equal(f.dialog.open, true);
      assert.equal(f.field('stepUpPassword').value, 'SYNTHETIC_NEXT_PASSWORD');
      f.submit(); await next.done;
      assert.equal(next.status, 'fulfilled');
      assert.equal(next.value, 'SYNTHETIC_NEXT_PASSWORD');
      assertCleared(f);
    } finally { f.close(); }
  });
}

test('Tab wraps at the enabled dialog controls and leaves ordinary input navigation to the browser', async () => {
  const f = fixture();
  try {
    const pending = observe(f.ui.requestPassword());
    const controls = [...f.dialog.querySelectorAll('button, input')];
    controls.at(-1).focus();
    assert.equal(f.key(controls.at(-1), 'Tab').defaultPrevented, true);
    assert.equal(f.document.activeElement, controls[0]);
    assert.equal(f.key(controls[0], 'Tab', { shiftKey: true }).defaultPrevented, true);
    assert.equal(f.document.activeElement, controls.at(-1));
    f.field('stepUpPassword').focus();
    assert.equal(f.key(f.field('stepUpPassword'), 'Tab').defaultPrevented, false);
    assert.equal(f.key(f.field('stepUpPassword'), 'Tab', { shiftKey: true }).defaultPrevented, false);
    controls[0].disabled = true; controls.at(-1).disabled = true;
    controls.at(-2).focus();
    assert.equal(f.key(controls.at(-2), 'Tab').defaultPrevented, true);
    assert.equal(f.document.activeElement, f.field('stepUpPassword'));
    assert.equal(f.key(f.field('stepUpPassword'), 'Tab', { shiftKey: true }).defaultPrevented, true);
    assert.equal(f.document.activeElement, controls.at(-2));
    f.ui.cancel(); await pending.done;
    assert.equal(pending.reason.code, 'STEP_UP_CANCELLED');
    assertCleared(f);
  } finally { f.close(); }
});

test('destroy cancels the active request, clears its password and removes the controller\'s event handlers', async () => {
  const f = fixture();
  try {
    const pending = observe(f.ui.requestPassword());
    f.type('SYNTHETIC_DESTROYED_PASSWORD');
    f.ui.destroy(); f.flushCloseEvents(); await pending.done;
    assert.equal(pending.status, 'rejected');
    assert.equal(pending.reason.code, 'STEP_UP_CANCELLED');
    assertCleared(f);
    await assert.rejects(f.ui.requestPassword(), { code: 'STEP_UP_UNAVAILABLE' });
    // Events after teardown must not be intercepted by a discarded controller.
    f.type('SYNTHETIC_AFTER_DESTROY');
    assert.equal(f.submit().defaultPrevented, false);
    assert.equal(f.key(f.field('stepUpPassword'), 'Escape').defaultPrevented, false);
    const cancel = new f.dom.window.Event('cancel', { cancelable: true });
    f.dialog.dispatchEvent(cancel);
    assert.equal(cancel.defaultPrevented, false);
    f.dialog.querySelector('[data-step-up-cancel]').click();
    assert.equal(f.field('stepUpPassword').value, 'SYNTHETIC_AFTER_DESTROY');
    assert.deepEqual(f.promptCalls, []);
  } finally { f.close(); }
});

for (const failure of ['missing', 'throwing']) {
  test('a ' + failure + ' showModal rejects safely, cleans stale input and never calls a browser prompt', async () => {
    const f = fixture();
    try {
      f.dialog.showModal = failure === 'missing' ? undefined : () => { throw new Error('Synthetic dialog failure'); };
      f.field('stepUpPassword').value = 'SYNTHETIC_STALE_PASSWORD';
      f.field('stepUpError').textContent = 'Synthetic stale error';
      await assert.rejects(f.ui.requestPassword(), { code: 'STEP_UP_UNAVAILABLE' });
      assertCleared(f);
      assert.deepEqual(f.promptCalls, []);
      // Opening failure must release the request lock so a later supported attempt can proceed.
      f.dialog.showModal = () => f.dialog.setAttribute('open', '');
      const next = observe(f.ui.requestPassword());
      f.type('SYNTHETIC_RECOVERED_PASSWORD'); f.submit(); await next.done;
      assert.equal(next.status, 'fulfilled');
      assert.equal(next.value, 'SYNTHETIC_RECOVERED_PASSWORD');
      assertCleared(f);
    } finally { f.close(); }
  });
}
