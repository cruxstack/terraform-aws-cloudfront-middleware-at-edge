import { logger } from '../commons/logger';
import { BaseAuth } from './bases/base-auth';
import type { CloudFrontRequest, CloudFrontRequestResult } from 'aws-lambda';
import type { CognitoTokenResponse, IAuthOptions } from './bases/base-auth';

export type IRefreshAuthOptions = IAuthOptions;

export class RefreshAuthService extends BaseAuth {
  constructor(opts: IRefreshAuthOptions) {
    super(opts);
    logger.debug('refresh-auth service initalized');
  }

  public readonly handle = async (event: CloudFrontRequest): Promise<CloudFrontRequestResult> => {
    const request = this._parseRequest(event);
    const state = await this._decryptState(String(request.querystring.state || ''));
    const location = this._safeRedirectUrl(state.redirectedFromUrl, request.host);
    const refreshToken = request.cookies.userTokenRefresh;

    if (!refreshToken)
      return this._respondWithLoginRedirect({ request }, location);

    let tokens: CognitoTokenResponse;
    try {
      tokens = await this._sendCognitoRefreshRequest(refreshToken);
    } catch (err: unknown) {
      logger.info({ error: err }, 'failed to refresh tokens');
      return this._respondWithLoginRedirect({ request }, location);
    }

    // tokens that fail verification would send check-auth straight back here
    if (!await this._readTokens(tokens.access_token, tokens.id_token))
      return this._respondWithLoginRedirect({ request }, location);

    return this._respondWithRedirect({
      request,
      response: {
        location,
        cookies: await this._buildTokenCookies(tokens),
      },
    });
  };

  private readonly _sendCognitoRefreshRequest = async (refreshToken: string) => {
    const url = `https://${this._config.cognitoIdpDomain}/oauth2/token`;
    const data = {
      grant_type: 'refresh_token',
      client_id: this._config.cognitoIdpClientId,
      refresh_token: refreshToken,
    };

    const response = await this._sendCognitoRequestWithRetry(url, data, this._cognitoClientRequestOptions());
    return response.data as CognitoTokenResponse;
  };
}
