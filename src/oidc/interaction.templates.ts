const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const SCOPE_LABELS: Record<string, string> = {
  openid: 'Identificarte con tu cuenta de Fitconnect',
  profile: 'Tu nombre, nombre de usuario y foto',
  email: 'Tu correo electrónico',
  phone: 'Tu número de teléfono',
  offline_access: 'Mantener tu sesión iniciada',
};

const layout = (title: string, body: string): string => `<!DOCTYPE html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: -apple-system, Arial, sans-serif; background: #f4f4f7; margin: 0; }
      .card { max-width: 400px; margin: 48px auto; background: #fff; padding: 32px; border-radius: 16px; box-shadow: 0 4px 16px rgba(0,0,0,.08); }
      h1 { font-size: 22px; margin: 0 0 8px; color: #222; }
      p, li { color: #555; font-size: 15px; }
      label { display: block; font-size: 13px; color: #444; margin: 16px 0 4px; }
      input { width: 100%; box-sizing: border-box; padding: 12px; border: 1px solid #ccc; border-radius: 8px; font-size: 16px; }
      button { width: 100%; padding: 12px; margin-top: 20px; border: 0; border-radius: 8px; font-size: 16px; cursor: pointer; background: #f97316; color: #1a1a1a; font-weight: 600; }
      button.secondary { background: #eee; color: #333; margin-top: 8px; }
      .error { color: #b00020; font-size: 14px; margin-top: 12px; }
    </style>
  </head>
  <body><div class="card">${body}</div></body>
</html>`;

export function renderLoginPage(opts: {
  uid: string;
  clientName?: string;
  identifier?: string;
  error?: string;
}): string {
  const app = escapeHtml(opts.clientName ?? 'una aplicación');
  return layout(
    'Iniciar sesión',
    `<h1>Inicia sesión en Fitconnect</h1>
    <p>Para continuar con <strong>${app}</strong>.</p>
    <form method="post" action="/interaction/${encodeURIComponent(opts.uid)}/login">
      <label for="identifier">Email o nombre de usuario</label>
      <input id="identifier" name="identifier" autocomplete="username" required value="${escapeHtml(opts.identifier ?? '')}" />
      <label for="password">Contraseña</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      ${opts.error ? `<div class="error" role="alert">${escapeHtml(opts.error)}</div>` : ''}
      <button type="submit">Iniciar sesión</button>
    </form>
    <form method="post" action="/interaction/${encodeURIComponent(opts.uid)}/abort">
      <button class="secondary" type="submit">Cancelar</button>
    </form>`
  );
}

export function renderConsentPage(opts: {
  uid: string;
  clientName: string;
  scopes: string[];
}): string {
  const items = opts.scopes
    .map(s => `<li>${escapeHtml(SCOPE_LABELS[s] ?? s)}</li>`)
    .join('');
  return layout(
    'Autorizar acceso',
    `<h1>${escapeHtml(opts.clientName)} quiere acceder a tu cuenta</h1>
    <p>Esta aplicación podrá:</p>
    <ul>${items}</ul>
    <form method="post" action="/interaction/${encodeURIComponent(opts.uid)}/confirm">
      <button type="submit">Permitir</button>
    </form>
    <form method="post" action="/interaction/${encodeURIComponent(opts.uid)}/abort">
      <button class="secondary" type="submit">Cancelar</button>
    </form>`
  );
}
