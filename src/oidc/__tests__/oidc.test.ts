import { OauthClient } from '../../entities/OauthClient';
import { toClientMetadata } from '../adapter';
import { renderLoginPage } from '../interaction.templates';
import { decryptSecret, encryptSecret } from '../secret-crypto';

describe('OIDC', () => {
  beforeAll(() => {
    process.env.OIDC_SECRETS_KEY = 'test-key-test-key-test-key';
  });

  it('cifra y descifra el secreto de cliente', () => {
    const enc = encryptSecret('s3cr3t');
    expect(enc).not.toContain('s3cr3t');
    expect(decryptSecret(enc)).toBe('s3cr3t');
  });

  it('rechaza un secreto manipulado', () => {
    const [iv, tag, data] = encryptSecret('s3cr3t').split('.');
    const forged = Buffer.from(data, 'base64url');
    forged[0] ^= 0xff;
    expect(() =>
      decryptSecret(`${iv}.${tag}.${forged.toString('base64url')}`)
    ).toThrow();
  });

  it('mapea OauthClient a metadatos con el secreto en claro', () => {
    const c = new OauthClient();
    c.clientId = 'abc';
    c.clientName = 'Fitkal App';
    c.clientSecretEncrypted = encryptSecret('s3cr3t');
    c.redirectUris = ['https://fitkal.app/cb'];
    const meta = toClientMetadata(c);
    expect(meta.client_secret).toBe('s3cr3t');
    expect(meta.redirect_uris).toEqual(['https://fitkal.app/cb']);
    expect(meta.response_types).toEqual(['code']);
  });

  it('un cliente público no expone secreto', () => {
    const c = new OauthClient();
    c.clientId = 'pub';
    c.clientName = 'Pub';
    c.tokenEndpointAuthMethod = 'none';
    expect(toClientMetadata(c).client_secret).toBeUndefined();
  });

  it('escapa HTML en la pantalla de login', () => {
    const html = renderLoginPage({
      uid: 'u',
      clientName: '<script>x</script>',
    });
    expect(html).not.toContain('<script>x</script>');
  });
});
