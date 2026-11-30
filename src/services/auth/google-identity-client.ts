const GOOGLE_SCRIPT_ID = 'google-identity-services';

type GoogleCredentialResponse = { credential?: string };
type GoogleAccounts = {
  id: {
    initialize(input: { client_id: string; callback: (response: GoogleCredentialResponse) => void; auto_select?: boolean }): void;
    renderButton(container: HTMLElement, options: {
      type: 'standard'; theme: 'outline'; size: 'large'; text: 'continue_with';
      shape: 'rectangular'; logo_alignment: 'left'; width: number; locale: 'pt-BR';
    }): void;
  };
};

declare global {
  interface Window { google?: { accounts?: GoogleAccounts } }
}

export async function mountGoogleSignInButton(
  container: HTMLElement,
  clientId: string,
  onCredential: (credential: string) => void,
): Promise<void> {
  await loadGoogleIdentityScript();
  const accounts = window.google?.accounts;
  if (!accounts) throw new Error('O serviço de login do Google não ficou disponível.');
  accounts.id.initialize({
    client_id: clientId,
    auto_select: false,
    callback: (response) => {
      if (response.credential) onCredential(response.credential);
    },
  });
  container.replaceChildren();
  accounts.id.renderButton(container, {
    type: 'standard',
    theme: 'outline',
    size: 'large',
    text: 'continue_with',
    shape: 'rectangular',
    logo_alignment: 'left',
    width: Math.max(240, Math.floor(container.getBoundingClientRect().width)),
    locale: 'pt-BR',
  });
}

function loadGoogleIdentityScript(): Promise<void> {
  if (window.google?.accounts) return Promise.resolve();
  const existing = document.getElementById(GOOGLE_SCRIPT_ID) as HTMLScriptElement | null;
  return new Promise((resolve, reject) => {
    const script = existing ?? document.createElement('script');
    if (!existing) {
      script.id = GOOGLE_SCRIPT_ID;
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
    script.addEventListener('load', () => resolve(), { once: true });
    script.addEventListener('error', () => reject(new Error('Não foi possível carregar o login do Google.')), { once: true });
  });
}
