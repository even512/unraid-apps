// Anmeldung an der Seite und an der Kamera. Dieselben Formulare stehen im Eingang und in der Ausfallmeldung.
import { api } from './api.js';
import { $ } from './dom.js';
import { errorText } from './texts.js';

const COUNTRIES = ['DE', 'AT', 'CH', 'BE', 'BG', 'CZ', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'AU', 'CA', 'NZ', 'US'];

function showError(form, text) {
  const line = form.querySelector('.form-error');
  line.hidden = !text;
  line.textContent = text ?? '';
}

async function submit(form, work) {
  const button = form.querySelector('[type=submit]');
  if (button.disabled) return;
  showError(form, null);
  button.disabled = true;
  form.setAttribute('aria-busy', 'true');
  try {
    await work();
  } catch (error) {
    showError(form, errorText(error));
  } finally {
    button.disabled = false;
    form.removeAttribute('aria-busy');
  }
}

export function setupLogin(onDone) {
  const form = $('login-form');
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const field = $('login-password');
    if (!field.value) return showError(form, 'Gib das Passwort ein.');
    submit(form, async () => {
      try {
        await api.login(field.value);
      } finally {
        field.value = '';
      }
      onDone();
    });
  });
}

export function setupConnect(onDone) {
  const cameraForm = $('camera-form');
  const codeForm = $('code-form');
  const names = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['de'], { type: 'region' }) : null;
  for (const code of COUNTRIES) $('camera-country').append(new Option(names?.of(code) ?? code, code));
  $('plain-hint').hidden = location.protocol === 'https:';

  const showStep = (step) => {
    cameraForm.hidden = step !== 'account';
    codeForm.hidden = step !== 'code';
    showError(step === 'code' ? codeForm : cameraForm, null);
    (step === 'code' ? $('camera-code') : $('camera-email')).focus();
  };

  cameraForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const email = $('camera-email').value.trim();
    const password = $('camera-password').value;
    if (!/^\S+@\S+\.\S+$/.test(email)) return showError(cameraForm, 'Die E-Mail-Adresse ist nicht vollständig.');
    if (!password) return showError(cameraForm, 'Gib das Passwort der App ein.');
    submit(cameraForm, async () => {
      const answer = await api.cameraLogin(email, password, $('camera-country').value);
      $('camera-password').value = '';
      if (answer?.next === 'done') return onDone(answer.cameraName);
      $('camera-code').value = '';
      showStep('code');
    });
  });

  codeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = $('camera-code').value.replace(/\D/g, '');
    if (code.length !== 6) return showError(codeForm, 'Der Code hat sechs Ziffern.');
    submit(codeForm, async () => {
      try {
        const answer = await api.cameraCode(code);
        $('camera-code').value = '';
        showStep('account');
        onDone(answer?.cameraName);
      } catch (error) {
        if (error.code !== 'code_expired') throw error;
        showStep('account');
        showError(cameraForm, errorText(error));
      }
    });
  });

  $('code-back').addEventListener('click', () => showStep('account'));
}
