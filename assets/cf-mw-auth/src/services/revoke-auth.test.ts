import axios from 'axios';
import AxiosMockAdapter from 'axios-mock-adapter';
import { AppConfig, AppConfigSource } from '../commons/config';
import { fixtures } from '../fixtures';
import { RevokeAuthService } from './revoke-auth';
import type { CloudFrontResultResponse } from 'aws-lambda';

const { mockAppAuthServiceConfig: mConfig, mockCookieTokens: mTokens, mockUserId: mUserId } = fixtures;
const cookiePrefix = `CognitoIdentityServiceProvider.${mConfig.cognitoIdpClientId}`;
const revokeUrl = `https://${mConfig.cognitoIdpDomain}/oauth2/revoke`;
const logoutUrl = `https://${mConfig.cognitoIdpDomain}/logout?client_id=${mConfig.cognitoIdpClientId}&logout_uri=https%3A%2F%2Fexample.com%2F`;
const expired = 'Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Lax';

const makeRequest = (cookies: string[]) => ({
  headers: {
    cookie: [{ key: 'cookie', value: cookies.join('; ') }],
    host: [{ key: 'host', value: 'example.com' }],
  },
  querystring: '',
  uri: mConfig.urlSignOut,
}) as any;

const signedInCookies = [
  'amplify-signin-with-hostedUI=true',
  `${cookiePrefix}.LastAuthUser=${mUserId}`,
  `${cookiePrefix}.${mUserId}.accessToken=${mTokens.access}`,
  `${cookiePrefix}.${mUserId}.idToken=${mTokens.id}`,
  `${cookiePrefix}.${mUserId}.refreshToken=${mTokens.refresh}`,
];

describe('RevokeAuthService', () => {
  let mockAxios: AxiosMockAdapter;
  let config: AppConfig;
  const crypter = {} as any;
  const decoder = {} as any;

  beforeEach(async () => {
    mockAxios = new AxiosMockAdapter(axios);
    config = new AppConfig();
    await config.update(AppConfigSource.STATIC, mConfig);
  });

  afterEach(() => {
    mockAxios.restore();
  });

  it('should revoke the refresh token, clear cookies and sign out of cognito', async () => {
    mockAxios.onPost(revokeUrl).reply(200, '');
    const service = new RevokeAuthService({ config, crypter, decoder });

    const response = await service.handle(makeRequest(signedInCookies)) as CloudFrontResultResponse;

    expect(response.status).toEqual('307');
    expect(response.headers?.location?.[0]?.value).toEqual(logoutUrl);
    const cookies = response.headers?.['set-cookie']?.map((x) => x.value) ?? [];
    expect(cookies).toEqual([
      `amplify-signin-with-hostedUI=; ${expired}`,
      `${cookiePrefix}.LastAuthUser=; ${expired}`,
      `${cookiePrefix}.${mUserId}.accessToken=; ${expired}`,
      `${cookiePrefix}.${mUserId}.idToken=; ${expired}`,
      `${cookiePrefix}.${mUserId}.refreshToken=; ${expired}`,
      `${cookiePrefix}.${mUserId}.tokenScopesString=; ${expired}`,
    ]);
    expect(mockAxios.history.post).toHaveLength(1);
    expect(new URLSearchParams(mockAxios.history.post[0]?.data).get('token')).toEqual(mTokens.refresh);
  });

  it('should still sign out when cognito rejects the revoke request', async () => {
    mockAxios.onPost(revokeUrl).reply(400, { error: 'unsupported_token_type' }, { 'content-type': 'application/json' });
    const service = new RevokeAuthService({ config, crypter, decoder });

    const response = await service.handle(makeRequest(signedInCookies)) as CloudFrontResultResponse;

    expect(response.headers?.location?.[0]?.value).toEqual(logoutUrl);
    expect(response.headers?.['set-cookie']).toHaveLength(6);
  });

  it('should sign out of cognito without cookies', async () => {
    const service = new RevokeAuthService({ config, crypter, decoder });

    const response = await service.handle(makeRequest([])) as CloudFrontResultResponse;

    expect(response.headers?.location?.[0]?.value).toEqual(logoutUrl);
    expect(response.headers?.['set-cookie']?.map((x) => x.value)).toEqual([
      `amplify-signin-with-hostedUI=; ${expired}`,
      `${cookiePrefix}.LastAuthUser=; ${expired}`,
    ]);
    expect(mockAxios.history.post).toHaveLength(0);
  });
});
