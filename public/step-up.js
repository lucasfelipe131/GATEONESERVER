const cancelled = () => Object.assign(new Error('Operação cancelada: confirmação de segurança necessária.'), {
  code: 'STEP_UP_CANCELLED'
});

export function createStepUp({ document = globalThis.document } = {}) {
  const dialog = document.getElementById('stepUpDialog');
  const form = document.getElementById('stepUpForm');
  const passwordInput = document.getElementById('stepUpPassword');
  const error = document.getElementById('stepUpError');
  const cancelButtons = [...dialog.querySelectorAll('[data-step-up-cancel]')];
  let pending = null;
  let destroyed = false;

  function clear() {
    form.reset();
    passwordInput.value = '';
    error.textContent = '';
  }

  function finish(failure, password) {
    const request = pending;
    pending = null;
    clear();
    if (dialog.open) dialog.close();
    if (!request) return;
    if (request.returnFocus?.isConnected) request.returnFocus.focus({ preventScroll: true });
    if (failure) request.reject(failure);
    else request.resolve(password);
  }

  function cancel() {
    finish(cancelled());
  }

  function submit(event) {
    event.preventDefault();
    if (!pending) { clear(); return; }
    const password = passwordInput.value;
    if (!password) {
      error.textContent = 'Informe sua senha do GATE.';
      passwordInput.focus();
      return;
    }
    finish(null, password);
  }

  function close() {
    // A close event queued for a previous request must not cancel a newer one.
    if (!dialog.open) cancel();
  }

  function escape(event) {
    event.preventDefault();
    cancel();
  }

  function keyboard(event) {
    if (!pending) return;
    if (event.key === 'Escape') { escape(event); return; }
    if (event.key !== 'Tab') return;
    const controls = [...dialog.querySelectorAll('button:not(:disabled), input:not(:disabled)')];
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault(); last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first?.focus();
    }
  }

  form.addEventListener('submit', submit);
  dialog.addEventListener('cancel', escape);
  dialog.addEventListener('close', close);
  dialog.addEventListener('keydown', keyboard);
  cancelButtons.forEach(button => button.addEventListener('click', cancel));

  return {
    requestPassword() {
      if (destroyed) return Promise.reject(Object.assign(new Error('A confirmação de segurança não está disponível.'), {
        code: 'STEP_UP_UNAVAILABLE'
      }));
      if (pending) return Promise.reject(Object.assign(new Error('Já existe uma confirmação de segurança em andamento.'), {
        code: 'STEP_UP_BUSY'
      }));
      clear();
      return new Promise((resolve, reject) => {
        pending = { resolve, reject, returnFocus: document.activeElement };
        try {
          dialog.showModal();
          passwordInput.focus();
        } catch {
          finish(Object.assign(new Error('Não foi possível abrir a confirmação de segurança.'), {
            code: 'STEP_UP_UNAVAILABLE'
          }));
        }
      });
    },
    cancel,
    destroy() {
      cancel(); destroyed = true;
      form.removeEventListener('submit', submit);
      dialog.removeEventListener('cancel', escape);
      dialog.removeEventListener('close', close);
      dialog.removeEventListener('keydown', keyboard);
      cancelButtons.forEach(button => button.removeEventListener('click', cancel));
    }
  };
}
