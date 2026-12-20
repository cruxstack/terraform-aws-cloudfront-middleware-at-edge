import { AppConfig, AppConfigSource } from './commons/config';
import { logger } from './commons/logger';
import { OpaPolicy } from './opa/opa-policy';
import { UrlRewriter } from './services/url-rewriter';
import type { CloudFrontRequestEvent, CloudFrontRequestHandler } from 'aws-lambda';

const APP_CONFIGURATION_PATH = `${__dirname}/configuration.json`;
const APP_OPA_POLICY_PATH = `${__dirname}/policy.wasm`;

let service: UrlRewriter | undefined;

export const handle: CloudFrontRequestHandler = async (event: CloudFrontRequestEvent) => {
  if (!service) {
    const config = new AppConfig();
    await config.update(AppConfigSource.FILE, APP_CONFIGURATION_PATH);
    service = new UrlRewriter(config, await OpaPolicy.fromWasmFile(APP_OPA_POLICY_PATH));
  }

  const request = event.Records[0]?.cf?.request;
  if (!request) {
    logger.error({ lambdaEvent: event }, 'unexpected event');
    return;
  }

  return service.handle(request);
};
