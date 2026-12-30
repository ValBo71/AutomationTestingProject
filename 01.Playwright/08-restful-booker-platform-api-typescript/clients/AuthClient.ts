import { APIResponse } from '@playwright/test';
import { ApiClient } from '../core/apiClient';
import { Api } from '../data/endpoints';
import { AdminCredentials } from '../data/testData';

export class AuthClient extends ApiClient {
  login(username: string, password: string): Promise<APIResponse> {
    return this.post(Api.auth.login, { data: { username, password } });
  }

  /**
   * The token goes in the body here, although login hands it out as a cookie.
   * Sending it back as a cookie alone is answered 400, not 200 - the auth
   * service reads its own token from a different place than every other
   * service does.
   */
  validate(token: string): Promise<APIResponse> {
    return this.post(Api.auth.validate, { data: { token } });
  }

  logout(token: string): Promise<APIResponse> {
    return this.post(Api.auth.logout, { data: { token } });
  }

  /**
   * Logs in as the published admin account and returns the raw token.
   * Throws rather than returning null: every authenticated test depends on
   * this, so a silent failure here would surface as a confusing 403 later.
   */
  async loginAsAdminAsync(): Promise<string> {
    const response = await this.login(AdminCredentials.username, AdminCredentials.password);
    if (!response.ok()) {
      throw new Error(`Admin login failed with ${response.status()}: ${await response.text()}`);
    }
    const token = tokenFromSetCookie(response);
    if (!token) {
      throw new Error(
        `Admin login answered ${response.status()} but set no token cookie. Body: "${await response.text()}"`
      );
    }
    return token;
  }
}

/**
 * Reads the session token out of a login response.
 *
 * Login answers 200 with an empty body; the token arrives only as
 * `Set-Cookie: token=...; Path=/`. (Until late 2026 the same endpoint answered
 * with `{"token": "..."}` in the body, which is why this lives in one place.)
 *
 * headersArray() rather than headers(): a response may carry several
 * Set-Cookie headers, and headers() folds them into one string that cannot be
 * split back reliably, because a cookie's Expires attribute contains a comma.
 */
export function tokenFromSetCookie(response: APIResponse): string | null {
  for (const header of response.headersArray()) {
    if (header.name.toLowerCase() !== 'set-cookie') continue;
    const match = /^\s*token=([^;]*)/.exec(header.value);
    if (match && match[1]) return match[1];
  }
  return null;
}
