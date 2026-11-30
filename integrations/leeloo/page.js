const status = document.querySelector('#status');
const passport = document.querySelector('#passport');
const form = document.querySelector('#enter-project');
const projects = document.querySelector('#project');
const submit = form.querySelector('button');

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
