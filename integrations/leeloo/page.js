const status = document.querySelector('#status');
const passport = document.querySelector('#passport');
const form = document.querySelector('#enter-project');
const projects = document.querySelector('#project');
const submit = form.querySelector('button');
const approve = document.querySelector('#approve-device');
const approveSubmit = approve.querySelector('button');
const code = document.querySelector('#device-code');
const confirmed = document.querySelector('#device-confirm');
const deviceStatus = document.querySelector('#device-status');

async function request(fields) {
  const response = await fetch('/auth/leeloo', {
    method: 'POST', credentials: 'same-origin', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'The Fax sign-in did not complete.');
  return result;
}

try {
  const result = await request({ action: 'projects' });
  if (!result.signedIn) {
    status.textContent = 'After signing in to Passport, return to this page.';
    passport.href = result.loginPath;
    passport.hidden = false;
  } else if (!result.projects.length) {
    status.textContent = 'Your Passport account has no enrolled Fax projects.';
  } else {
    for (const project of result.projects) projects.add(new Option(project.label, project.projectId));
    form.hidden = false;
    approve.hidden = false;
    status.textContent = '';
  }
} catch (error) {
  status.textContent = error.message;
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const result = await request({ action: 'exchange', projectId: projects.value });
    sessionStorage.setItem('fax-token', result.token);
    location.replace('/?project=' + encodeURIComponent(result.projectId));
  } catch (error) {
    status.textContent = error.message;
    submit.disabled = false;
  }
});

function approvalStatus(message, error = false) {
  deviceStatus.textContent = message;
  deviceStatus.classList.toggle('error', error);
  deviceStatus.hidden = false;
}

approve.addEventListener('submit', async event => {
  event.preventDefault();
  if (approveSubmit.disabled || !confirmed.checked || !projects.value) return;
  const userCode = code.value.trim().toUpperCase();
  if (!/^[BCDFGHJKLMNPQRSTVWXZ]{5}-?[BCDFGHJKLMNPQRSTVWXZ]{5}$/.test(userCode)) {
    approvalStatus('Enter the ten characters shown on your device.', true);
    code.focus();
    return;
  }
  const projectId = projects.value;
  const label = projects.selectedOptions[0].textContent;
  approveSubmit.disabled = true;
  code.disabled = true;
  confirmed.disabled = true;
  approvalStatus('Approving device…');
  try {
    const result = await request({ action: 'approveDevice', projectId, userCode });
    if (result.status !== 'approved') throw new Error('The device approval did not complete.');
    approvalStatus(`Device approved for ${label}. Finish signing in on your device.`);
    approve.reset();
  } catch (error) {
    approvalStatus(error.message, true);
  } finally {
    approveSubmit.disabled = false;
    code.disabled = false;
    confirmed.disabled = false;
  }
});
