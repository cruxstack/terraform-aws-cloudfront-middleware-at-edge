import { logger } from '../commons/logger';
import { BaseAuth } from './bases/base-auth';
import type { CloudFrontRequest, CloudFrontRequestResult } from 'aws-lambda';
import type { CognitoTokenResponse, IAuthOptions } from './bases/base-auth';

export interface AppCognitoPkceData {
  pkceCodeVerifier: string;
  pkceCodeChallenge: string;
}

export type IParseAuthOptions = IAuthOptions;

export class ParseAuthService extends BaseAuth {
  constructor(opt: IParseAuthOptions) {
    super(opt);
    logger.debug('parse-auth service initalized');
  }

  public readonly handle = async (event: CloudFrontRequest): Promise<CloudFrontRequestResult> => {
    const request = this._parseRequest(event);

    // if code is missing, request didn't come from cognito so send to login
    if (typeof request.querystring.code !== 'string')
      return this._respondWithLoginRedirect({ request });

    const state = await this._decryptState(String(request.querystring.state || ''));
    const userTokens = await this._sendCognitoTokenRequest(request.host, request.querystring.code, state as AppCognitoPkceData);
    const cognitoAmplifyCookies = await this._buildTokenCookies(userTokens);

    return this._respondWithRedirect({
      response: {
        location: this._safeRedirectUrl(state.redirectedFromUrl, request.host),
        cookies: cognitoAmplifyCookies,
      },
      request,
    });
  };

  private readonly _sendCognitoTokenRequest = async (domain: string, code: string, pkceData: AppCognitoPkceData) => {
    const url = `https://${this._config.cognitoIdpDomain}/oauth2/token`;
    const requestConfig = this._cognitoClientRequestOptions();
    const data = {
      grant_type: 'authorization_code',
      client_id: this._config.cognitoIdpClientId,
      redirect_uri: `https://${domain}${this._config.redirectPathAuthSignIn}`,
      code,
      code_verifier: pkceData.pkceCodeVerifier,
    };

    const response = await this._sendCognitoRequestWithRetry(url, data, requestConfig);
    return response.data as CognitoTokenResponse;
  };
}
