import { stringify as qsStringify } from 'querystring';
import { logger } from '../commons/logger';
import { BaseAuth } from './bases/base-auth';
import type { CloudFrontRequest, CloudFrontRequestResult } from 'aws-lambda';
import type { IAuthOptions } from './bases/base-auth';

export type IRevokeAuthOptions = IAuthOptions;

export class RevokeAuthService extends BaseAuth {
  constructor(opts: IRevokeAuthOptions) {
    super(opts);
    logger.debug('revoke-auth service initalized');
  }

  public readonly handle = async (event: CloudFrontRequest): Promise<CloudFrontRequestResult> => {
    const request = this._parseRequest(event);
    const { userId, userTokenRefresh } = request.cookies;

    if (userTokenRefresh) {
      try {
        await this._sendCognitoRevokeRequest(userTokenRefresh);
      } catch (err: unknown) {
        logger.warn({ error: err }, 'failed to revoke refresh token');
      }
    }

    // cognito's logout endpoint ends its own session too, so the next sign-in asks again
    const qs = qsStringify({
      client_id: this._config.cognitoIdpClientId,
      logout_uri: `https://${request.host}${this._config.redirectPathAuthSignOut}`,
    });

    return this._respondWithRedirect({
      request,
      response: {
        location: `https://${this._config.cognitoIdpDomain}/logout?${qs}`,
        cookies: this._buildClearedCookies(userId),
      },
    });
  };

  private readonly _sendCognitoRevokeRequest = async (refreshToken: string) => {
    const url = `https://${this._config.cognitoIdpDomain}/oauth2/revoke`;
    const data = {
      token: refreshToken,
      client_id: this._config.cognitoIdpClientId,
    };

    await this._sendCognitoRequestWithRetry(url, data, this._cognitoClientRequestOptions(), false);
  };
}
