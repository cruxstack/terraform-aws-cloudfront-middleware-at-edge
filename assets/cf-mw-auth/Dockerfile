# ------------------------------------------------------------------- base ---

FROM openpolicyagent/opa:1.23.3-static AS opa

FROM node:26.15.1-trixie-slim AS base

COPY --from=opa /opa /usr/bin/opa

RUN mkdir -p /opt/app
WORKDIR /opt/app

ENV NODE_ENV=development

# intentally not installing node_modules inside the /opt/app dir; this makes
# for a better experience when using image in development environment
ADD package*.json /opt/
RUN npm ci

ADD ./ ./

# -------------------------------------------------------------------- test ---

FROM base AS test

RUN npm run lint && npm run test && npm run opa-test

# ------------------------------------------------------------------- build ---

FROM test AS build

RUN npm run build

ARG SERVICE_POLICY_ENCODED=cGFja2FnZSBhdXRoX2F0X2VkZ2VfYXV0aHoKcmVzdWx0cyA6PSBbXQo=
RUN echo "$SERVICE_POLICY_ENCODED" | base64 -d > /opt/app/dist/policy.rego

RUN opa build -t wasm -e auth_at_edge_authz/results /opt/app/dist/policy.rego \
    && tar -zxv -C /opt/app/dist -f bundle.tar.gz '/policy.wasm'

# ----------------------------------------------------------------- package ---

FROM alpine:3.25.1 AS package

RUN apk add jq

ARG SERVICE_CONFIG_ENCODED=e30K

COPY --from=build /opt/app/dist /opt/app/dist
COPY --from=build /opt/package-lock.json /opt/app/dist/

RUN echo "$SERVICE_CONFIG_ENCODED" | base64 -d | jq > /opt/app/dist/configuration.json

RUN apk add zip \
    && cd /opt/app/dist \
    && zip -r /tmp/package.zip .
