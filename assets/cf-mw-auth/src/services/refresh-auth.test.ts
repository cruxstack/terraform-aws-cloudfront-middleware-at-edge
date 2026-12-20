import axios from 'axios';
import AxiosMockAdapter from 'axios-mock-adapter';
import { AppConfig, AppConfigSource } from '../commons/config';
import { decodeBase64, encodeBase64, stringifyUrlSafeBase64 } from '../commons/utils';
import { fixtures } from '../fixtures';
import { RefreshAuthService } from './refresh-auth';
import type { CloudFrontResultResponse } from 'aws-lambda';
import type { IJwtDecoder } from '../commons/jwt-verifier';
import type { ICrypter } from '../crypto/types';

const { mockAppAuthServiceConfig: mConfig, mockCookieTokens: mTokens, mockUserId: mUserId } = fixtures;
const cookiePrefix = `CognitoIdentityServiceProvider.${mConfig.cognitoIdpClientId}`;
const tokenUrl = `https://${mConfig.cognitoIdpDomain}/oauth2/token`;

const makeState = (redirectedFromUrl: string) => stringifyUrlSafeBase64(encodeBase64(JSON.stringify({ redirectedFromUrl })));

const makeRequest = (state: string, withRefreshToken = true) => ({
  headers: {
    cookie: [{
      key: 'cookie',
      value: [
        `${cookiePrefix}.LastAuthUser=${mUserId}`,
        `${cookiePrefix}.${mUserId}.accessToken=${mTokens.access}`,
        `${cookiePrefix}.${mUserId}.idToken=${mTokens.id}`,
        ...(withRefreshToken ? [`${cookiePrefix}.${mUserId}.refreshToken=${mTokens.refresh}`] : []),
      ].join('; '),
    }],
    host: [{ key: 'host', value: 'example.com' }],
  },
  querystring: `state=${state}`,
  uri: mConfig.redirectPathAuthRefresh,
}) as any;

describe('RefreshAuthService', () => {
  let mockAxios: AxiosMockAdapter;
  let crypter: ICrypter;
  let decoder: IJwtDecoder;
  let config: AppConfig;

  beforeEach(async () => {
    mockAxios = new AxiosMockAdapter(axios);
    crypter = {
      encrypt: jest.fn().mockImplementation((data) => encodeBase64(data)),
      decrypt: jest.fn().mockImplementation((data) => decodeBase64(data)),
      hash: jest.fn().mockImplementation(() => '1234567890123456'),
      generate: jest.fn().mockImplementation(() => '1234567890123456'),
    };
    decoder = {
      verify: jest.fn().mockResolvedValue({}),
      decode: jest.fn().mockResolvedValue({ accessToken: {}, idToken: {} }),
      decodeAccessToken: jest.fn().mockResolvedValue({}),
      decodeIdToken: jest.fn().mockResolvedValue({ 'cognito:username': mUserId }),
    };
    config = new AppConfig();
    await config.update(AppConfigSource.STATIC, mConfig);
  });

  afterEach(() => {
    mockAxios.restore();
  });

  it('should set new tokens and redirect back to the requested url', async () => {
    mockAxios.onPost(tokenUrl).reply(200, { id_token: 'new-id', access_token: 'new-access' }, { 'content-type': 'application/json' });
    const service = new RefreshAuthService({ config, crypter, decoder });

    const response = await service.handle(makeRequest(makeState('https://example.com/foo?bar=1'))) as CloudFrontResultResponse;

    expect(response.status).toEqual('307');
    expect(response.headers?.location?.[0]?.value).toEqual('https://example.com/foo?bar=1');
    const cookies = response.headers?.['set-cookie']?.map((x) => x.value) ?? [];
    expect(cookies).toContain(`${cookiePrefix}.${mUserId}.accessToken=new-access; Path=/; Secure; SameSite=Lax`);
    expect(cookies).toContain(`${cookiePrefix}.${mUserId}.idToken=new-id; Path=/; Secure; SameSite=Lax`);
    expect(cookies.some((x) => x.includes('.refreshToken='))).toBe(false);
    expect(new URLSearchParams(mockAxios.history.post[0]?.data).get('grant_type')).toEqual('refresh_token');
    expect(new URLSearchParams(mockAxios.history.post[0]?.data).get('refresh_token')).toEqual(mTokens.refresh);
  });

  it('should keep a rotated refresh token', async () => {
    mockAxios.onPost(tokenUrl).reply(200, { id_token: 'new-id', access_token: 'new-access', refresh_token: 'new-refresh' }, { 'content-type': 'application/json' });
    const service = new RefreshAuthService({ config, crypter, decoder });

    const response = await service.handle(makeRequest(makeState('https://example.com/foo'))) as CloudFrontResultResponse;

    const cookies = response.headers?.['set-cookie']?.map((x) => x.value) ?? [];
    expect(cookies).toContain(`${cookiePrefix}.${mUserId}.refreshToken=new-refresh; Path=/; Secure; SameSite=Lax`);
  });

  it('should send the user to sign in without a refresh token', async () => {
    const service = new RefreshAuthService({ config, crypter, decoder });

    const response = await service.handle(makeRequest(makeState('https://example.com/foo'), false)) as CloudFrontResultResponse;

    expect(response.status).toEqual('307');
    expect(response.headers?.location?.[0]?.value).toMatch(new RegExp(`^https://${mConfig.cognitoIdpDomain}/oauth2/authorize\\?`));
    expect(mockAxios.history.post).toHaveLength(0);
  });

  it('should send the user to sign in when cognito rejects the refresh token', async () => {
    mockAxios.onPost(tokenUrl).reply(400, { error: 'invalid_grant' }, { 'content-type': 'application/json' });
    const service = new RefreshAuthService({ config, crypter, decoder });

    const response = await service.handle(makeRequest(makeState('https://example.com/foo'))) as CloudFrontResultResponse;

    expect(response.headers?.location?.[0]?.value).toMatch(new RegExp(`^https://${mConfig.cognitoIdpDomain}/oauth2/authorize\\?`));
    expect(response.headers?.['set-cookie']).toBeUndefined();
    expect(mockAxios.history.post).toHaveLength(1);
  });

  it('should send the user to sign in when the new tokens fail verification', async () => {
    mockAxios.onPost(tokenUrl).reply(200, { id_token: 'new-id', access_token: 'new-access' }, { 'content-type': 'application/json' });
    decoder.decode = jest.fn().mockRejectedValue(new Error('invalid'));
    const service = new RefreshAuthService({ config, crypter, decoder });

    const response = await service.handle(makeRequest(makeState('https://example.com/foo'))) as CloudFrontResultResponse;

    expect(response.headers?.location?.[0]?.value).toMatch(new RegExp(`^https://${mConfig.cognitoIdpDomain}/oauth2/authorize\\?`));
  });

  it('should not redirect to another host', async () => {
    mockAxios.onPost(tokenUrl).reply(200, { id_token: 'new-id', access_token: 'new-access' }, { 'content-type': 'application/json' });
    const service = new RefreshAuthService({ config, crypter, decoder });

    for (const url of ['https://evil.example/foo', '//evil.example/foo', '/\\evil.example/foo', 'http://example.com/foo']) {
      const response = await service.handle(makeRequest(makeState(url))) as CloudFrontResultResponse;
      expect(response.headers?.location?.[0]?.value).toEqual('/');
    }
  });
});
