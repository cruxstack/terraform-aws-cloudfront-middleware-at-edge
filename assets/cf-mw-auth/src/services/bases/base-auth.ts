import axios from 'axios';
import { parseCookie, stringifySetCookie } from 'cookie';
import { Agent } from 'https';
import { parse as qsParse, stringify as qsStringify } from 'querystring';
import { AppConfig } from '../../commons/config';
import { AppError, AppErrorName } from '../../commons/errors';
import { AppJwtDecoderDecodedTokens, IJwtDecoder } from '../../commons/jwt-verifier';
import { logger } from '../../commons/logger';
import { encodeBase64, parseUrlSafeBase64, sleep, stringifyUrlSafeBase64 } from '../../commons/utils';
import { AppCognitoPkceData } from '../parse-auth';
import { IOpaPolicy } from '../../opa/opa-policy';
import type { CloudFrontHeaders, CloudFrontRequest, CloudFrontRequestResult } from 'aws-lambda';
import type { AppCookies, AppRequestData, AppRequestStateData, AppResponseInput, Cookies, ICloudFrontRequestService } from '../../commons/types';
import type { ICrypter } from '../../crypto/types';
import type { RequestOptions } from 'https';
import type { SetCookie } from 'cookie';

export interface CognitoTokenResponse {
  id_token: string;
  access_token: string;
  refresh_token?: string;
}

export interface IAuthOptions {
  config: AppConfig;
  crypter: ICrypter;
  decoder: IJwtDecoder;
  policy?: IOpaPolicy;
}

export interface IAuthPolicy<T = any, R = any> {
  evaluate: (input: T) => Promise<R[]>;
}

export interface AuthPolicyEvaluateInput {
  request: AppRequestData;
  tokens: AppJwtDecoderDecodedTokens;
}

export interface AuthPolicyEvaluateOutput {
  allowed: boolean;
  message?: string;
}

export abstract class BaseAuth implements ICloudFrontRequestService {
  protected readonly _config: AppConfig;

  protected readonly _crypter: ICrypter;

  protected readonly _decoder: IJwtDecoder;

  protected readonly _policy?: IAuthPolicy<AuthPolicyEvaluateInput, AuthPolicyEvaluateOutput>;

  private readonly _maxPkceCodeVerifierLength = 64;

  private readonly _maxAttempts = 5;

  constructor(opts: IAuthOptions) {
    this._config = opts.config;
    this._crypter = opts.crypter;
    this._decoder = opts.decoder;
    this._policy = opts.policy;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public handle = async (request: CloudFrontRequest): Promise<CloudFrontRequestResult> => {
    throw new AppError('not yet implemented', AppErrorName.UNKNOWN);
  };

  protected readonly _decryptState = async (data: string): Promise<AppRequestStateData> => {
    try {
      const context = { clientId: this._config.cognitoIdpId }; // todo: use something that is unique to the user session
      const encryptedData = parseUrlSafeBase64(data);
      const serializedData = await this._crypter.decrypt(encryptedData, context);
      const state = JSON.parse(serializedData || '{}');
      logger.debug({ state }, 'decrypted state');
      return state;
    } catch (err: unknown) {
      logger.warn({ error: err, state: data }, 'failed to deserialize state');
      return {};
    }
  };

  protected readonly _encryptState = async (data: AppRequestStateData): Promise<string> => {
    const context = { clientId: this._config.cognitoIdpId }; // todo: use something that is unique to the user session
    const serializedData = JSON.stringify(data || {});
    const encryptedData = await this._crypter.encrypt(serializedData, context) || '';
    return stringifyUrlSafeBase64(encryptedData);
  };

  protected readonly _requestedUrl = (request: AppRequestData) => {
    const url = `https://${request.host}${request.path}?${qsStringify(request.querystring)}`;
    return url.replace(/\?$/, ''); // strip trailing question mark if present
  };

  // keeps redirects on the host that received the request
  protected readonly _safeRedirectUrl = (url: string | undefined, host: string) => {
    try {
      const parsed = new URL(url || '/', `https://${host}`);
      return parsed.protocol === 'https:' && parsed.host === host ? (url || '/') : '/';
    } catch {
      return '/';
    }
  };

  protected readonly _respondWithLoginRedirect = async (input: AppResponseInput, redirectedFromUrl?: string) => {
    redirectedFromUrl ??= input.request.path === this._config.redirectPathAuthSignIn
      ? '/'
      : this._requestedUrl(input.request);
    const pkceData = this.__generatePkceData();
    const state: AppRequestStateData = {
      redirectedFromUrl,
      pkceCodeVerifier: pkceData.pkceCodeVerifier,
      pkceCodeChallenge: pkceData.pkceCodeChallenge,
    };

    const qs = qsStringify({
      client_id: this._config.cognitoIdpClientId,
      redirect_uri: `https://${input.request.host}${this._config.redirectPathAuthSignIn}`,
      response_type: 'code',
      scope: this._config.cognitoIdpClientScopes.join(' '),
      state: await this._encryptState(state),
      code_challenge_method: 'S256',
      code_challenge: state.pkceCodeChallenge,
    });

    return {
      status: '307',
      statusDescription: 'Temporary Redirect',
      headers: {
        location: [
          {
            key: 'location',
            value: `https://${this._config.cognitoIdpDomain}/oauth2/authorize?${qs}`,
          },
        ],
      },
    };
  };

  protected readonly _respondWithRefreshRedirect = async (input: AppResponseInput) => {
    const state = await this._encryptState({ redirectedFromUrl: this._requestedUrl(input.request) });
    const qs = qsStringify({ state });
    return this._respondWithRedirect({
      request: input.request,
      response: { location: `https://${input.request.host}${this._config.redirectPathAuthRefresh}?${qs}` },
    });
  };

  protected readonly _respondWithRedirect = (input: AppResponseInput) => {
    return {
      status: '307',
      headers: {
        location: [{
          key: 'location',
          value: input.response?.location || '/',
        }],
        'set-cookie': input.response?.cookies?.map(x => ({ key: 'set-cookie', value: x })) || [],
        'cache-control': [{
          key: 'cache-control',
          value: 'no-cache',
        }],
      },
    };
  };

  protected readonly _respondWithUnauthorized = (input: AppResponseInput) => {
    return {
      status: '403',
      headers: {},
      body: input.response?.body ?? 'unauthorized',
    };
  };

  protected readonly _parseRequest = (request: CloudFrontRequest): AppRequestData => {
    return {
      host: request.headers?.host?.[0]?.value || '',
      cookies: this.__parseCookies(request.headers),
      querystring: qsParse(request.querystring || '') || {},
      path: request.uri || '/',
    };
  };


  protected readonly _sendCognitoRequestWithRetry = async (url: string, data: Record<string, any>, options: RequestOptions, expectJson = true) => {
    let attempts = 0;
    while (true) {
      ++attempts;
      try {
        return await this._sendCognitoRequest(url, data, options, expectJson);
      } catch (err) {
        logger.debug({ error: err, attempt: attempts }, 'failed cognito request attempt');
        const status = axios.isAxiosError(err) ? err.response?.status ?? 0 : 0;
        if (status >= 400 && status < 500)
          throw new AppError(`cognito rejected the request: ${status}`, AppErrorName.COGNITO_ERROR);
        if (attempts >= this._maxAttempts)
          throw new AppError('failed cognito request', AppErrorName.COGNITO_ERROR);
        logger.debug('attempting request again after exponential backoff');
        await sleep(25 * (Math.pow(2, attempts) + Math.random() * attempts));
      }
    }
  };

  protected readonly _sendCognitoRequest = async (url: string, data: Record<string, any>, options: RequestOptions, expectJson = true) => {
    const response = await axios(url, {
      httpsAgent: new Agent({ keepAlive: true }),
      headers: options.headers as Record<string, string>,
      method: options.method || 'POST',
      data: data,
    });
    logger.debug({ response }, 'cognito request response');

    const contentType = String(response.headers['content-type'] ?? '');
    if (expectJson && !contentType.startsWith('application/json'))
      throw new AppError(`cognito responsed incorrect content-type: ${contentType}`, AppErrorName.COGNITO_ERROR);

    return {
      status: response.status,
      headers: response.headers as Record<string, any>,
      data: (await response.data) as { [k: string]: any },
    };
  };

  protected readonly _cognitoClientRequestOptions = (): RequestOptions => ({
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': `Basic ${encodeBase64(`${this._config.cognitoIdpClientId}:${this._config.cognitoIdpClientSecret}`)}`,
    },
  });

  protected readonly _buildTokenCookies = async (tokens: CognitoTokenResponse) => {
    const idTokenData = await this._decoder.decodeIdToken(tokens.id_token);
    const userId = String(idTokenData['cognito:username']);
    const names = this.__cookieNames(userId);
    const cookies: [string, string | undefined][] = [
      [names.hostedUi, 'true'],
      [names.lastAuthUser, userId],
      [names.accessToken, tokens.access_token],
      [names.idToken, tokens.id_token],
      [names.refreshToken, tokens.refresh_token],
      [names.scopes, this._config.cognitoIdpClientScopes.join(' ')],
    ];
    return cookies
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => stringifySetCookie({ name, value, ...this.__cookieAttributes }));
  };

  protected readonly _buildClearedCookies = (userId: string) => {
    const names = this.__cookieNames(userId);
    const keys = userId ? Object.values(names) : [names.hostedUi, names.lastAuthUser];
    return keys.map((name) => stringifySetCookie({ name, value: '', ...this.__cookieAttributes, expires: new Date(0) }));
  };

  protected readonly _readTokens = async (accessToken: string, idToken: string) => {
    let result: AppJwtDecoderDecodedTokens | undefined;
    try {
      result = await this._decoder.decode(accessToken, idToken);
    } catch {
      logger.debug({ accessToken, idToken }, 'failed to read tokens');
    }
    return result;
  };

  private readonly __cookieAttributes: Omit<SetCookie, 'name' | 'value'> = { path: '/', sameSite: 'lax', secure: true };

  private readonly __cookieNames = (userId: string) => {
    const prefix = `CognitoIdentityServiceProvider.${this._config.cognitoIdpClientId}`;
    return {
      hostedUi: 'amplify-signin-with-hostedUI',
      lastAuthUser: `${prefix}.LastAuthUser`,
      accessToken: `${prefix}.${userId}.accessToken`,
      idToken: `${prefix}.${userId}.idToken`,
      refreshToken: `${prefix}.${userId}.refreshToken`,
      scopes: `${prefix}.${userId}.tokenScopesString`,
    };
  };

  private readonly __getCookieNamesTemplate = (): AppCookies => {
    return Object.create({
      userId: '',
      userScopes: '',
      userTokenId: '',
      userTokenAccess: '',
      userTokenRefresh: '',
    });
  };

  private readonly __generatePkceData = (): AppCognitoPkceData => {
    const pkceCodeVerifier = this._crypter.generate(this._maxPkceCodeVerifierLength);
    const pkceCodeChallenge = stringifyUrlSafeBase64(this._crypter.hash(pkceCodeVerifier), true);
    return { pkceCodeVerifier, pkceCodeChallenge };
  };

  private readonly __parseCookies = (headers: CloudFrontHeaders): AppCookies => {
    const cookies = this.__getCookieNamesTemplate();
    const rawCookies = this.__parseCookiesFromHeaders(headers);
    const cognitoCookieKeyPrefix = `CognitoIdentityServiceProvider.${this._config.cognitoIdpClientId}`;

    cookies.userId = rawCookies[`${cognitoCookieKeyPrefix}.LastAuthUser`] || '';
    cookies.userScopes = rawCookies[`${cognitoCookieKeyPrefix}.${cookies.userId}.tokenScopesString`] || '';
    cookies.userTokenAccess = rawCookies[`${cognitoCookieKeyPrefix}.${cookies.userId}.accessToken`] || '';
    cookies.userTokenId = rawCookies[`${cognitoCookieKeyPrefix}.${cookies.userId}.idToken`] || '';
    cookies.userTokenRefresh = rawCookies[`${cognitoCookieKeyPrefix}.${cookies.userId}.refreshToken`] || '';

    return cookies;
  };

  private readonly __parseCookiesFromHeaders = (headers: CloudFrontHeaders): Cookies => {
    if (!headers.cookie)
      return {};

    return headers.cookie.reduce((obj, header) => Object.assign(obj, parseCookie(header.value)), {});
  };
}
